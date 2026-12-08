/**
 * Multi-step Gemini Interactions streaming agent loop for Studio Contextual Chat.
 *
 * Implements:
 * - SSE framing (`formatSseEvent`, `parseSseFrames`)
 * - Progressive thought summary extraction (`extractThoughtHeadline`)
 * - Compact Tier-1 `[Active Studio View]` context injection
 * - Step-0 `/slash` command `tool_choice` pinning (`single` & `context-then-tool`), reverting to `auto` on Steps 1..4
 * - Automatic Step-0 fallback to compact transcript replay when `previous_interaction_id` expires (400/404)
 * - Staged action persistence (`chatStagedActions/{callId}`) and `StoredChatMessage` persistence
 * - Clean `AbortSignal` cancellation
 * - Auto model routing: when the requested model is `auto`, one routing call per user turn picks the model
 */

import { randomUUID } from 'node:crypto';
import type { Caller } from '../api-auth';
import { validMediaId } from '../image-request';
import {
  deriveThreadTitle,
  getServerChatStore,
  type ChatStorePort,
} from './chat-store-server';
import { defaultDecisionsClient } from './decisions-client-server';
import {
  configuredChatModel,
  defaultInteractionsClient,
  extractThoughtHeadline,
  isAbortError,
  runSingleInteractionStep,
  type ChatInteractionsClient,
  type InteractionFunctionResultStep,
  type InteractionInput,
  type InteractionToolChoice,
} from './interactions-stream';
import { routeChatModel, routingFallbackModel, type ChatDecisionsClient } from './model-router';
import { recommendedToolForReferenceKind } from './references';
import { extractLeadingSlashCommand, getSlashCommand } from './slash-commands';
import {
  executeChatToolCall,
  getAllowedToolsForCaller,
  getChatTool,
  toGeminiFunctionDeclarations,
  type ChatToolDefinition,
} from './tools';
import {
  AUTO_CHAT_MODEL,
  DEFAULT_CHAT_EFFORT,
  DEFAULT_CHAT_MODEL,
  formatActiveViewPillLabel,
  formatClockSeconds,
  isChatEffortLevel,
  isChatModelName,
  orderChatResultParts,
  type ActiveViewContext,
  type ChatEffortLevel,
  type ChatEntityReference,
  type ChatModelName,
  type ChatResultPart,
  type ChatRoutingRecord,
  type ChatSseEvent,
  type ChatThreadSummary,
  type SlashCommandId,
  type StoredChatMessage,
} from './types';

export {
  DEFAULT_CHAT_EFFORT,
  DEFAULT_CHAT_MODEL,
  configuredChatModel,
  extractThoughtHeadline,
  type ChatDecisionsClient,
  type ChatInteractionsClient,
};
export const MAX_TOOL_STEPS = 5;

interface ChatTurnClients {
  interactionsClient?: ChatInteractionsClient;
  decisionsClient?: ChatDecisionsClient;
}

let chatTurnClientsForTests: ChatTurnClients | null = null;

/**
 * Replaces the network clients for turns that do not pass their own, so API
 * route tests can run a whole turn without the network. Pass `null` to restore.
 */
export function setChatTurnClientsForTests(clients: ChatTurnClients | null): void {
  chatTurnClientsForTests = clients;
}

/** The Decisions client to route with: the test override if set, else the environment's. */
export function resolveChatDecisionsClient(): ChatDecisionsClient {
  return chatTurnClientsForTests?.decisionsClient ?? defaultDecisionsClient();
}

export function computeSlashStepToolChoice(
  stepIndex: number,
  slashCommand: SlashCommandId | null | undefined,
  allowedTools: readonly ChatToolDefinition[],
  allowedToolNames: ReadonlySet<string>,
): InteractionToolChoice {
  if (stepIndex > 0) return 'auto';
  const entry = getSlashCommand(slashCommand);
  if (!entry?.toolName || !allowedToolNames.has(entry.toolName)) {
    return 'auto';
  }
  if (entry.pinMode === 'single') {
    return {
      allowed_tools: {
        mode: 'any',
        tools: [entry.toolName],
      },
    };
  }
  if (entry.pinMode === 'context-then-tool') {
    const contextReaders = allowedTools
      .filter((t) => t.kind === 'context' && t.policy === 'auto-read')
      .map((t) => t.name);
    const tools = Array.from(new Set([...contextReaders, entry.toolName]));
    return {
      allowed_tools: {
        mode: 'any',
        tools,
      },
    };
  }
  return 'auto';
}

export function formatSseEvent(event: ChatSseEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function parseSseFrames(raw: string): ChatSseEvent[] {
  const events: ChatSseEvent[] = [];
  const blocks = raw.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    try {
      const parsed = JSON.parse(dataLines.join('\n')) as ChatSseEvent;
      if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
        events.push(parsed);
      }
    } catch {
      // Ignore malformed or comment frames
    }
  }
  return events;
}

export function buildActiveViewPromptBlock(viewContext: ActiveViewContext | null): string | null {
  if (!viewContext) return null;
  const lines: string[] = ['[Active Studio View]'];
  lines.push(`surface: ${viewContext.surface}`);
  lines.push(`route: ${viewContext.route}`);

  switch (viewContext.surface) {
    case 'analysis': {
      lines.push(`itemId: ${viewContext.itemId}`);
      lines.push(`title: ${viewContext.title}`);
      if (viewContext.status) lines.push(`status: ${viewContext.status}`);
      if (viewContext.sourceVideoId) lines.push(`sourceVideoId: ${viewContext.sourceVideoId}`);
      if (viewContext.sourceYoutubeUrl) lines.push(`sourceYoutubeUrl: ${viewContext.sourceYoutubeUrl}`);
      const clock = formatClockSeconds(viewContext.playheadSeconds);
      if (clock) lines.push(`playhead: ${clock} (${viewContext.playheadSeconds}s)`);
      break;
    }
    case 'tree-doc': {
      lines.push(`treeId: ${viewContext.treeId}`);
      if (viewContext.treeTitle) lines.push(`treeTitle: ${viewContext.treeTitle}`);
      lines.push(`docPath: ${viewContext.docPath}`);
      if (viewContext.docTitle) lines.push(`docTitle: ${viewContext.docTitle}`);
      if (viewContext.activeHeading) lines.push(`activeHeading: ${viewContext.activeHeading}`);
      if (viewContext.selectionExcerpt) {
        lines.push(`selectedText: ${JSON.stringify(viewContext.selectionExcerpt.slice(0, 600))}`);
      }
      break;
    }
    case 'narration': {
      lines.push(`itemId: ${viewContext.itemId}`);
      lines.push(`title: ${viewContext.title}`);
      if (viewContext.voiceName) lines.push(`voice: ${viewContext.voiceName}`);
      const clock = formatClockSeconds(viewContext.playheadSeconds);
      if (clock) lines.push(`playhead: ${clock} (${viewContext.playheadSeconds}s)`);
      break;
    }
    case 'video':
    case 'image':
    case 'music': {
      lines.push(`itemId: ${viewContext.itemId}`);
      lines.push(`title: ${viewContext.title}`);
      if (viewContext.status) lines.push(`status: ${viewContext.status}`);
      if (viewContext.generationId) lines.push(`generationId: ${viewContext.generationId}`);
      const clock = formatClockSeconds(viewContext.playheadSeconds);
      if (clock) lines.push(`playhead: ${clock} (${viewContext.playheadSeconds}s)`);
      break;
    }
    case 'composer': {
      lines.push(`draftKind: ${viewContext.draftKind}`);
      if (viewContext.draftTitle) lines.push(`draftTitle: ${viewContext.draftTitle}`);
      if (viewContext.promptExcerpt) {
        lines.push(`promptExcerpt: ${JSON.stringify(viewContext.promptExcerpt.slice(0, 400))}`);
      }
      if (viewContext.selectedSourceId) lines.push(`selectedSourceId: ${viewContext.selectedSourceId}`);
      break;
    }
    case 'cut': {
      lines.push(`productionId: ${viewContext.productionId}`);
      lines.push(`cutId: ${viewContext.cutId}`);
      lines.push(`title: ${viewContext.title}`);
      if (viewContext.activeSceneId) lines.push(`activeSceneId: ${viewContext.activeSceneId}`);
      const clock = formatClockSeconds(viewContext.playheadSeconds);
      if (clock) lines.push(`playhead: ${clock} (${viewContext.playheadSeconds}s)`);
      break;
    }
    case 'storyboard': {
      lines.push(`storyboardId: ${viewContext.storyboardId}`);
      lines.push(`title: ${viewContext.title}`);
      if (typeof viewContext.selectedShotIndex === 'number') {
        lines.push(`selectedShotIndex: ${viewContext.selectedShotIndex}`);
      }
      break;
    }
    case 'prototype': {
      lines.push(`prototypeId: ${viewContext.prototypeId}`);
      lines.push(`title: ${viewContext.title}`);
      if (viewContext.template) lines.push(`template: ${viewContext.template}`);
      if (typeof viewContext.revision === 'number') {
        lines.push(`revision: ${viewContext.revision}`);
      }
      break;
    }
    case 'library':
    case 'activity':
    case 'playlist': {
      if (viewContext.title) lines.push(`title: ${viewContext.title}`);
      if (viewContext.activeFilter) lines.push(`activeFilter: ${viewContext.activeFilter}`);
      if (viewContext.playlistId) lines.push(`playlistId: ${viewContext.playlistId}`);
      break;
    }
  }

  return lines.join('\n');
}

export function buildReferencedItemsPromptBlock(
  references: readonly ChatEntityReference[] | undefined,
): string | null {
  if (!references || references.length === 0) return null;
  const lines: string[] = ['[Referenced Studio Items]'];
  for (const ref of references) {
    const tool = recommendedToolForReferenceKind(ref.kind);
    const parts = [
      `- kind=${ref.kind}`,
      `title=${JSON.stringify(ref.title)}`,
      `uri=${ref.uri}`,
      `id=${JSON.stringify(ref.id)}`,
      ...(ref.subId ? [`subId=${JSON.stringify(ref.subId)}`] : []),
      ...(ref.characterKind ? [`characterKind=${ref.characterKind}`] : []),
      ...(ref.metaLabel ? [`meta=${JSON.stringify(ref.metaLabel)}`] : []),
      `href=${ref.href}`,
      ...(ref.isLocalDraft ? ['localDraft=true'] : [`inspectWith=${tool}`]),
    ];
    lines.push(parts.join(' '));
  }
  return lines.join('\n');
}

export function buildRecentThreadMediaPromptBlock(
  messages: readonly StoredChatMessage[],
): string | null {
  if (messages.length === 0) return null;
  const byKey = new Map<
    string,
    { mediaType: string; itemId: string; generationId: string | null; title: string }
  >();

  for (const msg of messages) {
    if (!msg.resultParts) continue;
    for (const part of msg.resultParts) {
      if (
        part.kind === 'action-card' &&
        part.mediaType &&
        part.itemId &&
        part.state !== 'staged' &&
        part.state !== 'canceled' &&
        part.state !== 'failed'
      ) {
        const key = `${part.mediaType}:${part.itemId}`;
        byKey.delete(key);
        byKey.set(key, {
          mediaType: part.mediaType,
          itemId: part.itemId,
          generationId: part.generationId ?? null,
          title: part.title,
        });
      } else if (part.kind === 'media-embed' && part.itemId) {
        const key = `${part.mediaType}:${part.itemId}`;
        const prev = byKey.get(key);
        byKey.delete(key);
        byKey.set(key, {
          mediaType: part.mediaType,
          itemId: part.itemId,
          generationId: part.generationId ?? prev?.generationId ?? null,
          title: part.title || prev?.title || part.itemId,
        });
      }
    }
  }

  if (byKey.size === 0) return null;
  const entries = [...byKey.values()].slice(-8);
  const lines: string[] = ['[Recent Thread Media Items]'];
  entries.forEach((entry, index) => {
    const isLatest = index === entries.length - 1;
    const fields = [
      `- ${entry.mediaType}`,
      `title=${JSON.stringify(entry.title)}`,
      `itemId=${JSON.stringify(entry.itemId)}`,
      ...(entry.generationId ? [`generationId=${JSON.stringify(entry.generationId)}`] : []),
      `uri=mdmedia://${entry.mediaType}/${entry.itemId}`,
      ...(isLatest ? ['(latest)'] : []),
    ];
    lines.push(fields.join(' '));
  });
  return lines.join('\n');
}

function buildSystemInstruction(slashCommand: SlashCommandId | null): string {
  const base = [
    'You are the contextual Studio assistant inside mdmedia Studio.',
    'Keep responses concise, calm, editorial, and grounded in actual Studio items.',
    'When [Active Studio View], [Referenced Studio Items], or [Recent Thread Media Items] is present, call Context Tools (`read_media_item`, `read_tree_document`, `read_tree`, `read_production`, `read_production_cut`, `read_storyboard`, `read_character`, `read_playlist`, `read_prototype`, `search_library`, `list_activity`, `list_prototype_rpc_methods`, `read_prototype_state`) whenever you need full transcripts, analysis answers, document Markdown, storyboard beats, character sheets, cut timelines, playlist items, prototype source files, prototype RPC methods, or persisted prototype state. To update persistent prototype state (`window.studio.state`) whether open or offline, use `write_prototype_state`. To call a registered RPC method on a prototype (or queue it while offline), use `call_prototype_rpc_method` after checking `list_prototype_rpc_methods`.',
    'When citing Studio items in your prose, format them as Markdown links with their canonical `mdmedia://` URI (for example `[The overnight process](mdmedia://narration/nar_123)`, `[Storage Doc](mdmedia://tree-doc/tree_1/arch/storage.md)`, `[Episode 1](mdmedia://production/prod_1)`, `[Opening Board](mdmedia://storyboard/sb_1)`, `[Pricing App](mdmedia://prototype/pt_1)`, or `[Rick](mdmedia://character/rick@1)`) so the UI renders interactive type-differentiated entity chips.',
    'When the user asks to modify, adjust, refine, or create a new version of an existing image, video, music track, or analysis (from [Active Studio View], [Referenced Studio Items], or [Recent Thread Media Items]), pass `targetItemId` to `generate_image`, `generate_video`, `generate_music`, or `analyze_video` instead of creating a separate standalone item. For `generate_image`, use `action: "refine"` (with `fromGenerationId` when available) to edit details while preserving composition and style, `action: "regenerate"` for a fresh version on the same item, and omit `targetItemId` (`action: "initial"`) only when the user wants a separate new image.',
    'Paid media generations (`analyze_video`, `create_narration`, `generate_image`, `generate_video`, `generate_music`), interactive prototypes (`create_prototype`, `drive_prototype`), and document writes (`insert_media_into_document`, `upsert_tree_document`) stage an interactive confirmation card rendered below your message. When the user asks to interact with, test, click, fill, inspect, or drive an existing prototype (from [Active Studio View] or [Referenced Studio Items]), call `drive_prototype` instead of `create_prototype`. Never claim a staged job has already completed, and never say the card is "above"—briefly confirm what was staged so the user can click the action button on the card below.',
  ];
  const entry = getSlashCommand(slashCommand);
  if (entry?.toolName) {
    base.push(
      `The user invoked /${entry.command}, requesting help via \`${entry.toolName}\` (${entry.summary}). Gather any needed context first if required, then invoke \`${entry.toolName}\`.`,
    );
  }
  return base.join('\n\n');
}

function buildCompactHistoryTranscript(messages: readonly StoredChatMessage[]): string {
  if (messages.length === 0) return '';
  const recent = messages.slice(-16);
  const lines = ['[Previous Thread History]'];
  for (const msg of recent) {
    const speaker = msg.role === 'user' ? 'User' : 'Assistant';
    const snippet = msg.text.trim().slice(0, 1500);
    if (snippet) {
      lines.push(`${speaker}: ${snippet}`);
    }
    if (msg.references && msg.references.length > 0) {
      const refNotes = msg.references
        .map((r) => `${r.uri} (${JSON.stringify(r.title)})`)
        .join(', ');
      lines.push(`${speaker} references: ${refNotes}`);
    }
    if (msg.resultParts && msg.resultParts.length > 0) {
      const cardNotes = msg.resultParts
        .map((p) => {
          if (p.kind === 'action-card') {
            const ids = [
              p.itemId ? `itemId=${JSON.stringify(p.itemId)}` : null,
              p.generationId ? `generationId=${JSON.stringify(p.generationId)}` : null,
            ]
              .filter(Boolean)
              .join(' ');
            return `[ActionCard ${p.toolName} state=${p.state}${ids ? ` ${ids}` : ''} title=${JSON.stringify(p.title)}]`;
          }
          if (p.kind === 'media-embed') {
            const genSuffix = p.generationId ? ` generationId=${JSON.stringify(p.generationId)}` : '';
            return `[MediaEmbed mdmedia://${p.mediaType}/${p.itemId}${genSuffix} title=${JSON.stringify(p.title)}]`;
          }
          return null;
        })
        .filter(Boolean);
      if (cardNotes.length > 0) {
        lines.push(`${speaker} attachments: ${cardNotes.join(', ')}`);
      }
    }
  }
  return lines.join('\n');
}

export interface RunChatTurnParams {
  caller: Caller;
  threadId: string;
  text: string;
  slashCommand?: SlashCommandId | null;
  viewContext?: ActiveViewContext | null;
  contextBadge?: { label: string; href?: string } | null;
  references?: ChatEntityReference[];
  threadTitleHint?: string | null;
  userMessageId?: string;
  assistantMessageId?: string;
  origin: string;
  signal: AbortSignal;
  store?: ChatStorePort;
  interactionsClient?: ChatInteractionsClient;
  /** Used only when `model` is `auto`. */
  decisionsClient?: ChatDecisionsClient;
  /** A model name, or `auto` to let routing pick one for this user message. */
  model?: string;
  effort?: ChatEffortLevel | null;
  onEvent?: (event: ChatSseEvent) => void | Promise<void>;
}

export interface RunChatTurnResult {
  aborted: boolean;
  events: ChatSseEvent[];
  userMessage: StoredChatMessage;
  assistantMessage: StoredChatMessage | null;
  thread: ChatThreadSummary;
}

export async function runChatTurn(params: RunChatTurnParams): Promise<RunChatTurnResult> {
  const {
    caller,
    threadId,
    origin,
    signal,
    onEvent,
  } = params;
  const chatStore = params.store ?? getServerChatStore();
  const interactionsClient =
    params.interactionsClient ??
    chatTurnClientsForTests?.interactionsClient ??
    defaultInteractionsClient();
  const requestedModel = params.model?.trim();
  const autoRoute = requestedModel === AUTO_CHAT_MODEL;
  // With Auto this is only the starting value; routing replaces it once, below,
  // before the first model step, and it then stays fixed for every tool step.
  let model = autoRoute ? configuredChatModel() : requestedModel || configuredChatModel();
  let routing: ChatRoutingRecord | null = null;
  const effort: ChatEffortLevel =
    params.effort && isChatEffortLevel(params.effort) ? params.effort : DEFAULT_CHAT_EFFORT;
  let normalizedModel: ChatModelName | null = isChatModelName(model) ? model : null;

  const events: ChatSseEvent[] = [];
  const emit = async (event: ChatSseEvent) => {
    events.push(event);
    if (onEvent) {
      await onEvent(event);
    }
  };

  // Resolve explicit or leading `/command` token
  let effectiveSlashCommand: SlashCommandId | null = params.slashCommand ?? null;
  let effectiveUserText = params.text.trim();
  if (!effectiveSlashCommand) {
    const parsedLeading = extractLeadingSlashCommand(effectiveUserText);
    if (parsedLeading.slashCommand && parsedLeading.slashCommand.pinMode !== 'client-only') {
      effectiveSlashCommand = parsedLeading.slashCommand.command;
      if (parsedLeading.remainingText) {
        effectiveUserText = parsedLeading.remainingText;
      }
    }
  }

  const viewContext = params.viewContext ?? null;
  const fallbackTitleSource =
    effectiveUserText || params.text || params.references?.[0]?.title || '';
  const initialTitle =
    params.threadTitleHint?.trim() ||
    deriveThreadTitle(fallbackTitleSource, 'New chat');

  const thread = await chatStore.ensureThread(caller.uid, {
    id: threadId,
    title: initialTitle,
    lastSurface: viewContext?.surface ?? null,
  });

  // Load prior messages BEFORE appending the new user message so Step-0 fallback & thread media context have clean history
  const priorMessages =
    thread.messageCount > 0 || Boolean(thread.lastInteractionId)
      ? await chatStore.listMessages(caller.uid, thread.id)
      : [];

  const userMessageId =
    params.userMessageId && validMediaId(params.userMessageId)
      ? params.userMessageId
      : `msg_u_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const assistantMessageId =
    params.assistantMessageId && validMediaId(params.assistantMessageId)
      ? params.assistantMessageId
      : `msg_a_${randomUUID().replace(/-/g, '').slice(0, 20)}`;

  const resolvedBadge =
    params.contextBadge !== undefined
      ? params.contextBadge
      : viewContext
        ? (() => {
            const label = formatActiveViewPillLabel(viewContext);
            return label ? { label, href: viewContext.route } : null;
          })()
        : null;

  const userMessage: StoredChatMessage = {
    id: userMessageId,
    ownerUid: caller.uid,
    role: 'user',
    text: params.text.trim(),
    slashCommand: effectiveSlashCommand,
    contextBadge: resolvedBadge,
    ...(params.references && params.references.length > 0
      ? { references: params.references }
      : {}),
    createdAt: Date.now(),
  };

  const shouldUpdateTitle = thread.messageCount === 0 || thread.title === 'New chat';
  const appendedUser = await chatStore.appendMessage(caller.uid, thread.id, userMessage, {
    ...(shouldUpdateTitle ? { title: initialTitle } : {}),
    lastSurface: viewContext?.surface ?? thread.lastSurface,
  });
  let currentThread = appendedUser.thread;

  if (signal.aborted) {
    return {
      aborted: true,
      events,
      userMessage,
      assistantMessage: null,
      thread: currentThread,
    };
  }

  await emit({
    type: 'turn.start',
    threadId: currentThread.id,
    userMessageId,
    assistantMessageId,
  });

  if (autoRoute) {
    // One routing call per user message. It sees only this message, never the
    // thread, and cannot fail the turn: any problem resolves to the default model.
    const outcome = await routeChatModel({
      client:
        params.decisionsClient ?? resolveChatDecisionsClient(),
      input: {
        text: effectiveUserText || params.text,
        referenceKinds: (params.references ?? []).map((reference) => reference.kind),
        slashCommand: effectiveSlashCommand,
      },
      defaultModel: routingFallbackModel(process.env.STUDIO_CHAT_MODEL),
      signal,
    });
    model = outcome.model;
    routing = outcome.routing;
    normalizedModel = isChatModelName(model) ? model : null;
  }

  const allowedTools = getAllowedToolsForCaller(caller);
  const allowedToolNames = new Set(allowedTools.map((t) => t.name));
  const geminiTools = toGeminiFunctionDeclarations(allowedTools);
  const systemInstruction = buildSystemInstruction(effectiveSlashCommand);

  const viewBlock = buildActiveViewPromptBlock(viewContext);
  const referencedBlock = buildReferencedItemsPromptBlock(params.references);
  const recentMediaBlock = buildRecentThreadMediaPromptBlock(priorMessages);
  const userPromptLine =
    effectiveUserText ||
    params.text.trim() ||
    (params.references && params.references.length > 0
      ? 'Please inspect and summarize the referenced Studio item(s).'
      : '');
  const baseUserTurnInput = [viewBlock, referencedBlock, recentMediaBlock, userPromptLine]
    .filter(Boolean)
    .join('\n\n');

  const computeStepToolChoice = (stepIndex: number): InteractionToolChoice =>
    computeSlashStepToolChoice(
      stepIndex,
      effectiveSlashCommand,
      allowedTools,
      allowedToolNames,
    );

  let previousInteractionId: string | undefined = currentThread.lastInteractionId ?? undefined;
  let latestInteractionId: string | null = currentThread.lastInteractionId;
  let stepInput: InteractionInput = baseUserTurnInput;

  // If there was no `lastInteractionId` on an existing thread that already had messages, include compact history
  if (!previousInteractionId && priorMessages.length > 0) {
    const replayBlock = buildCompactHistoryTranscript(priorMessages);
    if (replayBlock) {
      stepInput = `${replayBlock}\n\n${baseUserTurnInput}`;
    }
  }

  let assistantText = '';
  const assistantCreatedAt = Math.max(Date.now(), userMessage.createdAt + 1);
  const collectedResultParts: ChatResultPart[] = [];
  const seenMediaEmbedKeys = new Set<string>();
  const thoughtHeadlines: string[] = [];
  const seenHeadlines = new Set<string>();
  let thoughtStartedAt: number | null = null;
  let totalThoughtDurationMs = 0;
  let thoughtBlockOpen = false;

  const persistAssistantSnapshot = async (
    finalInteractionId: string | null,
    updateThreadInteractionId: boolean,
  ): Promise<StoredChatMessage> => {
    const thoughtSummary =
      thoughtHeadlines.length > 0 || totalThoughtDurationMs > 0
        ? {
            durationMs: Math.max(1, totalThoughtDurationMs),
            steps: [...thoughtHeadlines],
          }
        : null;
    const orderedParts = orderChatResultParts(collectedResultParts);
    const snapshot: StoredChatMessage = {
      id: assistantMessageId,
      ownerUid: caller.uid,
      role: 'assistant',
      text: assistantText.trim(),
      thoughtSummary,
      ...(orderedParts.length > 0 ? { resultParts: orderedParts } : {}),
      interactionId: finalInteractionId,
      model: normalizedModel,
      effort,
      ...(routing ? { routing } : {}),
      createdAt: assistantCreatedAt,
    };
    const persisted = await chatStore.appendMessage(caller.uid, currentThread.id, snapshot, {
      ...(updateThreadInteractionId ? { lastInteractionId: finalInteractionId } : {}),
      lastSurface: viewContext?.surface ?? currentThread.lastSurface,
    });
    currentThread = persisted.thread;
    return persisted.message;
  };

  const flushPartialIfNonEmpty = async (): Promise<StoredChatMessage | null> => {
    if (!collectedResultParts.some((p) => p.kind === 'action-card')) {
      return null;
    }
    try {
      return await persistAssistantSnapshot(null, false);
    } catch {
      return null;
    }
  };

  const closeThoughtBlockIfOpen = async () => {
    if (!thoughtBlockOpen) return;
    const elapsed = thoughtStartedAt !== null ? Math.max(1, Date.now() - thoughtStartedAt) : 1;
    totalThoughtDurationMs += elapsed;
    thoughtBlockOpen = false;
    thoughtStartedAt = null;
    await emit({ type: 'thought.done', durationMs: totalThoughtDurationMs });
  };

  const recordHeadline = (headline: string | null) => {
    if (!headline || seenHeadlines.has(headline)) return;
    seenHeadlines.add(headline);
    thoughtHeadlines.push(headline);
  };

  try {
    for (let stepIdx = 0; stepIdx <= MAX_TOOL_STEPS; stepIdx++) {
      if (signal.aborted) {
        return {
          aborted: true,
          events,
          userMessage,
          assistantMessage: null,
          thread: currentThread,
        };
      }

      const allowToolsThisStep = stepIdx < MAX_TOOL_STEPS && geminiTools.length > 0;
      const toolChoice = allowToolsThisStep ? computeStepToolChoice(stepIdx) : 'none';

      const stepResult = await runSingleInteractionStep({
        interactionsClient,
        model,
        input: stepInput,
        systemInstruction,
        tools: geminiTools,
        toolChoice,
        effort,
        previousInteractionId,
        signal,
        ...(stepIdx === 0 && Boolean(previousInteractionId)
          ? {
              buildExpiredFallbackInput: () => {
                const replayBlock = buildCompactHistoryTranscript(priorMessages);
                return replayBlock ? `${replayBlock}\n\n${baseUserTurnInput}` : baseUserTurnInput;
              },
            }
          : {}),
        onThoughtStart: () => {
          if (thoughtStartedAt === null) {
            thoughtStartedAt = Date.now();
          }
        },
        onHeadline: (headline) => {
          recordHeadline(headline);
        },
        onThoughtDelta: async ({ headline, delta }) => {
          if (!thoughtBlockOpen) {
            thoughtBlockOpen = true;
            thoughtStartedAt = Date.now();
          }
          await emit({
            type: 'thought.delta',
            headline,
            delta,
          });
        },
        onTextDelta: async (chunk) => {
          await closeThoughtBlockIfOpen();
          assistantText += chunk;
          await emit({ type: 'text.delta', text: chunk });
        },
      });

      if (stepResult.aborted) {
        const partial = await flushPartialIfNonEmpty();
        return {
          aborted: true,
          events,
          userMessage,
          assistantMessage: partial,
          thread: currentThread,
        };
      }

      if (stepResult.expiredFallbackUsed) {
        previousInteractionId = undefined;
      }
      latestInteractionId = stepResult.interactionId;
      const stepFunctionCalls = stepResult.functionCalls;

      if (stepFunctionCalls.length === 0 || !allowToolsThisStep) {
        await closeThoughtBlockIfOpen();
        break;
      }

      await closeThoughtBlockIfOpen();

      // Execute each requested tool call and assemble FunctionResultStep[]
      const functionResultSteps: InteractionFunctionResultStep[] = [];
      for (const fnCall of stepFunctionCalls) {
        if (signal.aborted) {
          return {
            aborted: true,
            events,
            userMessage,
            assistantMessage: null,
            thread: currentThread,
          };
        }

        const safeCallId =
          fnCall.id && validMediaId(fnCall.id)
            ? fnCall.id
            : `call_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
        const toolDef = getChatTool(fnCall.name);

        await emit({
          type: 'tool.start',
          callId: safeCallId,
          toolName: fnCall.name,
          label: toolDef?.runningLabel ?? `Running ${fnCall.name}…`,
        });

        const outcome = await executeChatToolCall(fnCall.name, fnCall.arguments, {
          caller,
          origin,
          threadId: currentThread.id,
          messageId: assistantMessageId,
          callId: safeCallId,
          viewContext,
          references: params.references,
          model: normalizedModel,
          effort,
          confirmedByUser: false,
          signal,
        });

        if (signal.aborted) {
          return {
            aborted: true,
            events,
            userMessage,
            assistantMessage: null,
            thread: currentThread,
          };
        }

        if (outcome.stagedPayload && !outcome.isError) {
          const now = Date.now();
          await chatStore.putStagedAction(caller.uid, {
            callId: safeCallId,
            threadId: currentThread.id,
            messageId: assistantMessageId,
            ownerUid: caller.uid,
            toolName: fnCall.name,
            validatedInput: outcome.stagedPayload.validatedInput,
            state: 'staged',
            generationId: null,
            resultItemId: null,
            targetRoute: outcome.stagedPayload.targetRoute ?? null,
            createdAt: now,
            updatedAt: now,
          });
        }

        if (outcome.clientAction && !outcome.isError) {
          await emit({
            type: 'client.action',
            action: outcome.clientAction,
          });
        }

        const rawUiParts = outcome.uiParts ?? [];
        const uiParts = rawUiParts.filter((part) => {
          if (part.kind !== 'media-embed') return true;
          const key = `${part.mediaType}:${part.itemId}`;
          if (seenMediaEmbedKeys.has(key)) return false;
          seenMediaEmbedKeys.add(key);
          return true;
        });
        if (uiParts.length > 0) {
          collectedResultParts.push(...uiParts);
          if (uiParts.some((part) => part.kind === 'action-card')) {
            await persistAssistantSnapshot(null, false);
          }
        }

        await emit({
          type: 'tool.result',
          callId: safeCallId,
          toolName: fnCall.name,
          parts: uiParts,
        });

        functionResultSteps.push({
          type: 'function_result',
          call_id: fnCall.id || safeCallId,
          name: fnCall.name,
          ...(outcome.isError ? { is_error: true } : {}),
          result: outcome.modelSummary,
        });
      }

      previousInteractionId = latestInteractionId ?? undefined;
      stepInput = functionResultSteps;
    }

    if (signal.aborted) {
      const partial = await flushPartialIfNonEmpty();
      return {
        aborted: true,
        events,
        userMessage,
        assistantMessage: partial,
        thread: currentThread,
      };
    }

    const persistedMessage = await persistAssistantSnapshot(latestInteractionId, true);

    await emit({
      type: 'turn.done',
      assistantMessage: persistedMessage,
      threadTitle: currentThread.title,
    });

    return {
      aborted: false,
      events,
      userMessage,
      assistantMessage: persistedMessage,
      thread: currentThread,
    };
  } catch (error) {
    if (isAbortError(error, signal)) {
      const partial = await flushPartialIfNonEmpty();
      return {
        aborted: true,
        events,
        userMessage,
        assistantMessage: partial,
        thread: currentThread,
      };
    }

    await closeThoughtBlockIfOpen();
    const code =
      error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : 'chat_turn_failed';
    const message =
      error instanceof Error && error.message
        ? error.message
        : 'Studio Chat could not complete this turn.';

    await emit({
      type: 'turn.error',
      code,
      message,
    });

    return {
      aborted: false,
      events,
      userMessage,
      assistantMessage: null,
      thread: currentThread,
    };
  }
}

export function createChatSseReadableStream(
  signal: AbortSignal,
  runWithSink: (emit: (event: ChatSseEvent) => void) => Promise<unknown>,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const safeEnqueue = (event: ChatSseEvent) => {
        if (closed || signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(formatSseEvent(event)));
        } catch {
          closed = true;
        }
      };

      try {
        await runWithSink(safeEnqueue);
      } catch (err) {
        if (!signal.aborted) {
          safeEnqueue({
            type: 'turn.error',
            code: 'internal_error',
            message: err instanceof Error ? err.message : 'Unexpected streaming error.',
          });
        }
      } finally {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // Stream already closed by reader disconnect
          }
        }
      }
    },
  });
}

export function createChatTurnSseStream(params: Omit<RunChatTurnParams, 'onEvent'>): ReadableStream<Uint8Array> {
  return createChatSseReadableStream(params.signal, (onEvent) =>
    runChatTurn({
      ...params,
      onEvent,
    }),
  );
}
