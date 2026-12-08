/**
 * Server-side Studio `/slash` tool turn runner for Prototype 1:1 timelines.
 *
 * Executes Studio `/` commands (`/image`, `/video`, `/music`, `/narrate`,
 * `/analyze`, `/doc`, `/find`, `/open`) directly inside a prototype's dedicated
 * timeline (`prototypes/{id}/turns/{turnId}`) without creating or mutating any
 * thread in `chatThreads`. Staged action cards store `prototypeId` on
 * `chatStagedActions/{callId}` so `/api/v1/chat/actions/[callId]/confirm`
 * updates the card directly on the prototype turn.
 */

import { randomUUID } from 'node:crypto';
import { hasScope, type Caller } from '../api-auth';
import {
  buildActiveViewPromptBlock,
  buildReferencedItemsPromptBlock,
  computeSlashStepToolChoice,
  createChatSseReadableStream,
  MAX_TOOL_STEPS,
} from '../chat/chat-agent-server';
import {
  getServerChatStore,
  type ActionCardPart,
  type ChatStorePort,
} from '../chat/chat-store-server';
import {
  configuredChatModel,
  defaultInteractionsClient,
  isAbortError,
  runSingleInteractionStep,
  type ChatInteractionsClient,
  type InteractionFunctionResultStep,
  type InteractionInput,
} from '../chat/interactions-stream';
import {
  extractLeadingPrototypeSlashCommand,
  getSlashCommand,
  isPrototypeSlashCommandId,
} from '../chat/slash-commands';
import {
  executeChatToolCall,
  getAllowedToolsForCaller,
  getChatTool,
  toGeminiFunctionDeclarations,
} from '../chat/tools';
import {
  DEFAULT_CHAT_EFFORT,
  isChatEffortLevel,
  isChatModelName,
  orderChatResultParts,
  type ActiveViewContext,
  type ChatEffortLevel,
  type ChatEntityReference,
  type ChatModelName,
  type ChatResultPart,
  type ChatSseEvent,
  type SlashCommandId,
} from '../chat/types';
import { validMediaId } from '../image-request';
import {
  prototypePath,
  type PrototypeTemplateId,
  type PrototypeTurnRecord,
} from '../prototype';
import {
  getPrototype,
  getPrototypeTurnActionCard,
  listPrototypeTurns,
  mergePreservedPrototypeResultParts,
  PrototypeError,
  savePrototypeTurn,
  updatePrototypeTurnActionCard,
} from '../prototype-server';

export interface PrototypeTurnStoreMeta {
  id: string;
  ownerUid: string;
  title: string;
  template: PrototypeTemplateId;
  revision: number;
}

export interface PrototypeTurnStorePort {
  getPrototypeMeta(uid: string, prototypeId: string): Promise<PrototypeTurnStoreMeta>;
  listTurns(uid: string, prototypeId: string): Promise<PrototypeTurnRecord[]>;
  saveTurn(
    uid: string,
    prototypeId: string,
    turn: Record<string, unknown>,
  ): Promise<PrototypeTurnRecord>;
  getTurnActionCard(
    uid: string,
    prototypeId: string,
    turnId: string,
    callId: string,
  ): Promise<ActionCardPart | null>;
  updateTurnActionCard(
    uid: string,
    prototypeId: string,
    turnId: string,
    callId: string,
    updater: (current: ActionCardPart) => ActionCardPart,
  ): Promise<ActionCardPart | null>;
}

const serverPrototypeTurnStore: PrototypeTurnStorePort = {
  async getPrototypeMeta(uid, prototypeId) {
    const resource = await getPrototype(uid, prototypeId);
    return {
      id: resource.id,
      ownerUid: uid,
      title: resource.title,
      template: resource.template,
      revision: resource.prototype.revision,
    };
  },
  async listTurns(uid, prototypeId) {
    const { turns } = await listPrototypeTurns(uid, prototypeId);
    return turns;
  },
  async saveTurn(uid, prototypeId, body) {
    const { turn } = await savePrototypeTurn(uid, prototypeId, body);
    return turn;
  },
  async getTurnActionCard(uid, prototypeId, turnId, callId) {
    return getPrototypeTurnActionCard(uid, prototypeId, turnId, callId);
  },
  async updateTurnActionCard(uid, prototypeId, turnId, callId, updater) {
    return updatePrototypeTurnActionCard(uid, prototypeId, turnId, callId, updater);
  },
};

export function getServerPrototypeTurnStore(): PrototypeTurnStorePort {
  return serverPrototypeTurnStore;
}

export function createInMemoryPrototypeTurnStore(
  initialPrototypes: readonly PrototypeTurnStoreMeta[] = [],
): PrototypeTurnStorePort {
  const protos = new Map<string, PrototypeTurnStoreMeta>(
    initialPrototypes.map((p) => [p.id, { ...p }]),
  );
  const turnsByProto = new Map<string, Map<string, PrototypeTurnRecord>>();

  const requireProto = (uid: string, prototypeId: string): PrototypeTurnStoreMeta => {
    const found = protos.get(prototypeId);
    if (!found || found.ownerUid !== uid) {
      throw new PrototypeError(
        404,
        'prototype_not_found',
        'No prototype of yours with that id.',
      );
    }
    return found;
  };

  return {
    async getPrototypeMeta(uid, prototypeId) {
      return { ...requireProto(uid, prototypeId) };
    },
    async listTurns(uid, prototypeId) {
      requireProto(uid, prototypeId);
      const map = turnsByProto.get(prototypeId);
      if (!map) return [];
      return [...map.values()].sort(
        (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
      );
    },
    async saveTurn(uid, prototypeId, body) {
      requireProto(uid, prototypeId);
      let map = turnsByProto.get(prototypeId);
      if (!map) {
        map = new Map();
        turnsByProto.set(prototypeId, map);
      }
      const turnId =
        typeof body.id === 'string' && body.id.trim()
          ? body.id.trim()
          : `turn_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
      const existing = map.get(turnId);
      const now = Date.now();
      const incomingParts = Array.isArray(body.resultParts)
        ? (body.resultParts as ChatResultPart[])
        : existing?.resultParts;
      const mergedParts = mergePreservedPrototypeResultParts(
        existing?.resultParts,
        incomingParts,
      );

      const record: PrototypeTurnRecord = {
        id: turnId,
        userPrompt: String(body.userPrompt ?? existing?.userPrompt ?? ''),
        assistantText: String(body.assistantText ?? existing?.assistantText ?? ''),
        status: (body.status as PrototypeTurnRecord['status']) ?? existing?.status ?? 'completed',
        model: (body.model as ChatModelName | null) ?? existing?.model ?? null,
        ...((body.autoModel ?? existing?.autoModel) === true ? { autoModel: true } : {}),
        effort: (body.effort as ChatEffortLevel | null) ?? existing?.effort ?? null,
        interactionId:
          typeof body.interactionId === 'string'
            ? body.interactionId
            : (existing?.interactionId ?? null),
        ...(Array.isArray(body.references) && body.references.length > 0
          ? { references: body.references as ChatEntityReference[] }
          : existing?.references
            ? { references: existing.references }
            : {}),
        ...(body.slashCommand !== undefined
          ? { slashCommand: body.slashCommand as SlashCommandId | null }
          : existing?.slashCommand !== undefined
            ? { slashCommand: existing.slashCommand }
            : {}),
        ...(mergedParts && mergedParts.length > 0 ? { resultParts: mergedParts } : {}),
        thoughtSummary:
          (body.thoughtSummary as PrototypeTurnRecord['thoughtSummary']) ??
          existing?.thoughtSummary ??
          null,
        toolActivities: Array.isArray(body.toolActivities)
          ? (body.toolActivities as PrototypeTurnRecord['toolActivities'])
          : (existing?.toolActivities ?? []),
        turnTrace:
          (body.turnTrace as PrototypeTurnRecord['turnTrace']) ?? existing?.turnTrace ?? null,
        checkpointId: existing?.checkpointId ?? null,
        errorMessage:
          typeof body.errorMessage === 'string' ? body.errorMessage : null,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      map.set(turnId, record);
      return { ...record };
    },
    async getTurnActionCard(uid, prototypeId, turnId, callId) {
      requireProto(uid, prototypeId);
      const turn = turnsByProto.get(prototypeId)?.get(turnId);
      if (!turn?.resultParts) return null;
      return (
        turn.resultParts.find(
          (p): p is ActionCardPart => p.kind === 'action-card' && p.callId === callId,
        ) ?? null
      );
    },
    async updateTurnActionCard(uid, prototypeId, turnId, callId, updater) {
      requireProto(uid, prototypeId);
      const map = turnsByProto.get(prototypeId);
      const turn = map?.get(turnId);
      if (!map || !turn?.resultParts) return null;
      let updated: ActionCardPart | null = null;
      const nextParts = turn.resultParts.map((p) => {
        if (p.kind === 'action-card' && p.callId === callId) {
          updated = updater(p);
          return updated;
        }
        return p;
      });
      if (!updated) return null;
      map.set(turnId, {
        ...turn,
        resultParts: nextParts,
        updatedAt: Date.now(),
      });
      return updated;
    },
  };
}

function buildPrototypeStudioSystemInstruction(slashCommand: SlashCommandId): string {
  const entry = getSlashCommand(slashCommand);
  const lines = [
    'You are the Studio assistant running an inline `/` Studio tool command inside an interactive Prototype workspace.',
    'Keep responses concise, calm, and grounded in Studio items and the active prototype.',
    'When [Active Studio View] or [Referenced Studio Items] is present, call Context Tools (`read_prototype`, `read_tree_document`, `read_media_item`, `read_storyboard`, `read_character`, `read_production`, `read_production_cut`, `read_playlist`, `search_library`) whenever you need source code, Markdown docs, transcripts, or storyboard beats.',
    'Paid media generations (`analyze_video`, `create_narration`, `generate_image`, `generate_video`, `generate_music`) and document writes (`insert_media_into_document`, `upsert_tree_document`) stage an interactive confirmation card rendered below your message. Briefly confirm what was staged so the user can click the action button on the card below.',
  ];
  if (entry?.toolName) {
    lines.push(
      `The user invoked /${entry.command}, requesting help via \`${entry.toolName}\` (${entry.summary}). Gather any needed context first if required, then invoke \`${entry.toolName}\`.`,
    );
  }
  return lines.join('\n\n');
}

export interface RunPrototypeStudioTurnParams {
  caller: Caller;
  prototypeId: string;
  turnId?: string;
  text: string;
  slashCommand?: SlashCommandId | null;
  references?: ChatEntityReference[];
  origin: string;
  signal: AbortSignal;
  model?: string;
  /** True when Auto model chose `model`; recorded on the turn. */
  autoModel?: boolean;
  effort?: ChatEffortLevel | null;
  chatStore?: ChatStorePort;
  prototypeTurnStore?: PrototypeTurnStorePort;
  interactionsClient?: ChatInteractionsClient;
  onEvent?: (event: ChatSseEvent) => void | Promise<void>;
}

export interface RunPrototypeStudioTurnResult {
  aborted: boolean;
  events: ChatSseEvent[];
  turn: PrototypeTurnRecord | null;
}

export function resolvePrototypeStudioTurnCommand(
  rawText: string,
  explicitSlashCommand?: SlashCommandId | null,
): { slashCommand: SlashCommandId; remainingText: string } {
  let effectiveSlash: SlashCommandId | null = explicitSlashCommand ?? null;
  let effectiveUserText = rawText.trim();
  if (!effectiveSlash) {
    const leading = extractLeadingPrototypeSlashCommand(effectiveUserText);
    if (leading.slashCommand) {
      effectiveSlash = leading.slashCommand.command;
      effectiveUserText = leading.remainingText;
    }
  }

  if (!effectiveSlash || !isPrototypeSlashCommandId(effectiveSlash)) {
    throw new PrototypeError(
      400,
      'invalid_slash_command',
      'Provide a supported Studio slash command (/image, /video, /music, /narrate, /analyze, /doc, /find, /open).',
    );
  }

  return {
    slashCommand: effectiveSlash,
    remainingText: effectiveUserText,
  };
}

export async function runPrototypeStudioTurn(
  params: RunPrototypeStudioTurnParams,
): Promise<RunPrototypeStudioTurnResult> {
  const { caller, prototypeId, origin, signal, onEvent } = params;
  if (!hasScope(caller, 'prototypes:write')) {
    throw new PrototypeError(
      403,
      'insufficient_scope',
      'This API key cannot prototypes write.',
    );
  }
  if (!hasScope(caller, 'chat:use')) {
    throw new PrototypeError(
      403,
      'insufficient_scope',
      'This API key cannot chat use.',
    );
  }

  const chatStore = params.chatStore ?? getServerChatStore();
  const protoStore = params.prototypeTurnStore ?? getServerPrototypeTurnStore();
  const interactionsClient = params.interactionsClient ?? defaultInteractionsClient();
  const model = params.model?.trim() || configuredChatModel();
  const effort: ChatEffortLevel =
    params.effort && isChatEffortLevel(params.effort) ? params.effort : DEFAULT_CHAT_EFFORT;
  const normalizedModel: ChatModelName | null = isChatModelName(model) ? model : null;

  const { slashCommand: effectiveSlash, remainingText: effectiveUserText } =
    resolvePrototypeStudioTurnCommand(params.text, params.slashCommand);

  const protoMeta = await protoStore.getPrototypeMeta(caller.uid, prototypeId);

  const turnId =
    params.turnId && validMediaId(params.turnId)
      ? params.turnId
      : `turn_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const syntheticThreadId = `prototype:${protoMeta.id}`;

  const events: ChatSseEvent[] = [];
  const emit = async (event: ChatSseEvent) => {
    events.push(event);
    if (onEvent) {
      await onEvent(event);
    }
  };

  if (signal.aborted) {
    return { aborted: true, events, turn: null };
  }

  const viewContext: ActiveViewContext = {
    surface: 'prototype',
    route: prototypePath(protoMeta.id),
    prototypeId: protoMeta.id,
    title: protoMeta.title,
    template: protoMeta.template,
    revision: protoMeta.revision,
  };

  const userPromptDisplay =
    params.text.trim() ||
    `/${effectiveSlash}${params.references?.length ? ` ${params.references.map((r) => `#${r.title}`).join(' ')}` : ''}`;

  await emit({
    type: 'turn.start',
    threadId: syntheticThreadId,
    userMessageId: `${turnId}_u`,
    assistantMessageId: turnId,
  });

  const allowedTools = getAllowedToolsForCaller(caller).filter(
    (t) => t.name !== 'create_prototype' && t.name !== 'drive_prototype',
  );
  const allowedToolNames = new Set(allowedTools.map((t) => t.name));
  const geminiTools = toGeminiFunctionDeclarations(allowedTools);
  const systemInstruction = buildPrototypeStudioSystemInstruction(effectiveSlash);

  const viewBlock = buildActiveViewPromptBlock(viewContext);
  const referencedBlock = buildReferencedItemsPromptBlock(params.references);
  const promptLine =
    effectiveUserText ||
    (params.references?.length
      ? `Run /${effectiveSlash} using the referenced Studio items.`
      : `Run /${effectiveSlash} for prototype "${protoMeta.title}".`);
  let stepInput: InteractionInput = [
    viewBlock,
    referencedBlock,
    promptLine,
  ]
    .filter(Boolean)
    .join('\n\n');

  let previousInteractionId: string | undefined;
  let latestInteractionId: string | null = null;
  let assistantText = '';
  let hasPersistedPendingTurn = false;
  const collectedResultParts: ChatResultPart[] = [];
  const seenMediaEmbedKeys = new Set<string>();
  const thoughtHeadlines: string[] = [];
  const seenHeadlines = new Set<string>();
  const toolActivities: PrototypeTurnRecord['toolActivities'] = [];
  let thoughtStartedAt: number | null = null;
  let totalThoughtDurationMs = 0;
  let thoughtBlockOpen = false;

  const persistTurnSnapshot = async (
    status: PrototypeTurnRecord['status'],
    finalInteractionId: string | null,
    errorMessage: string | null = null,
  ): Promise<PrototypeTurnRecord> => {
    const thoughtSummary =
      thoughtHeadlines.length > 0 || totalThoughtDurationMs > 0
        ? {
            durationMs: Math.max(1, totalThoughtDurationMs),
            steps: [...thoughtHeadlines],
          }
        : null;
    const orderedParts = orderChatResultParts(collectedResultParts);
    return protoStore.saveTurn(caller.uid, protoMeta.id, {
      id: turnId,
      userPrompt: userPromptDisplay,
      assistantText: assistantText.trim(),
      status,
      model: normalizedModel,
      ...(params.autoModel ? { autoModel: true } : {}),
      effort,
      interactionId: finalInteractionId,
      slashCommand: effectiveSlash,
      ...(params.references && params.references.length > 0
        ? { references: params.references }
        : {}),
      ...(orderedParts.length > 0 ? { resultParts: orderedParts } : {}),
      thoughtSummary,
      toolActivities,
      errorMessage,
    });
  };

  const closeThoughtBlockIfOpen = async () => {
    if (!thoughtBlockOpen) return;
    const elapsed = thoughtStartedAt !== null ? Math.max(1, Date.now() - thoughtStartedAt) : 1;
    totalThoughtDurationMs += elapsed;
    thoughtBlockOpen = false;
    thoughtStartedAt = null;
    await emit({ type: 'thought.done', durationMs: totalThoughtDurationMs });
  };

  const persistAbortedIfStarted = async (): Promise<PrototypeTurnRecord | null> => {
    if (!hasPersistedPendingTurn && !collectedResultParts.some((p) => p.kind === 'action-card')) {
      return null;
    }
    return persistTurnSnapshot('aborted', null).catch(() => null);
  };

  try {
    for (let stepIdx = 0; stepIdx <= MAX_TOOL_STEPS; stepIdx++) {
      if (signal.aborted) {
        const partial = await persistAbortedIfStarted();
        return { aborted: true, events, turn: partial };
      }

      const allowToolsThisStep = stepIdx < MAX_TOOL_STEPS && geminiTools.length > 0;
      const toolChoice = allowToolsThisStep
        ? computeSlashStepToolChoice(stepIdx, effectiveSlash, allowedTools, allowedToolNames)
        : 'none';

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
        onThoughtStart: () => {
          if (thoughtStartedAt === null) thoughtStartedAt = Date.now();
        },
        onHeadline: (headline) => {
          if (headline && !seenHeadlines.has(headline)) {
            seenHeadlines.add(headline);
            thoughtHeadlines.push(headline);
          }
        },
        onThoughtDelta: async ({ headline, delta }) => {
          if (!thoughtBlockOpen) {
            thoughtBlockOpen = true;
            thoughtStartedAt = Date.now();
          }
          await emit({ type: 'thought.delta', headline, delta });
        },
        onTextDelta: async (chunk) => {
          await closeThoughtBlockIfOpen();
          assistantText += chunk;
          await emit({ type: 'text.delta', text: chunk });
        },
      });

      if (stepResult.aborted || signal.aborted) {
        const partial = await persistAbortedIfStarted();
        return { aborted: true, events, turn: partial };
      }

      latestInteractionId = stepResult.interactionId;
      const stepFunctionCalls = stepResult.functionCalls;

      if (stepFunctionCalls.length === 0 || !allowToolsThisStep) {
        await closeThoughtBlockIfOpen();
        break;
      }

      await closeThoughtBlockIfOpen();

      const functionResultSteps: InteractionFunctionResultStep[] = [];
      for (const fnCall of stepFunctionCalls) {
        if (signal.aborted) {
          const partial = await persistAbortedIfStarted();
          return { aborted: true, events, turn: partial };
        }

        const safeCallId =
          fnCall.id && validMediaId(fnCall.id)
            ? fnCall.id
            : `call_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
        const toolDef = getChatTool(fnCall.name);
        const runningLabel = toolDef?.runningLabel ?? `Running ${fnCall.name}…`;

        await emit({
          type: 'tool.start',
          callId: safeCallId,
          toolName: fnCall.name,
          label: runningLabel,
        });

        const outcome = await executeChatToolCall(fnCall.name, fnCall.arguments, {
          caller,
          origin,
          threadId: syntheticThreadId,
          messageId: turnId,
          callId: safeCallId,
          viewContext,
          references: params.references,
          model: normalizedModel,
          effort,
          confirmedByUser: false,
          signal,
        });

        toolActivities.push({
          callId: safeCallId,
          toolName: fnCall.name,
          label: runningLabel.replace(/…$/, ''),
          ok: !outcome.isError,
          details: { operation: 'tool' },
        });

        if (outcome.stagedPayload && !outcome.isError) {
          const now = Date.now();
          await chatStore.putStagedAction(caller.uid, {
            callId: safeCallId,
            threadId: syntheticThreadId,
            prototypeId: protoMeta.id,
            messageId: turnId,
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
            hasPersistedPendingTurn = true;
            await persistTurnSnapshot('pending', null);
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

    const persistedTurn = await persistTurnSnapshot('completed', latestInteractionId);

    await emit({
      type: 'turn.done',
      assistantMessage: {
        id: persistedTurn.id,
        ownerUid: caller.uid,
        role: 'assistant',
        text: persistedTurn.assistantText,
        thoughtSummary: persistedTurn.thoughtSummary
          ? {
              durationMs: persistedTurn.thoughtSummary.durationMs,
              steps: persistedTurn.thoughtSummary.steps,
            }
          : null,
        ...(persistedTurn.resultParts ? { resultParts: persistedTurn.resultParts } : {}),
        interactionId: null,
        model: persistedTurn.model,
        effort: persistedTurn.effort,
        createdAt: persistedTurn.createdAt,
      },
      threadTitle: protoMeta.title,
    });

    return {
      aborted: false,
      events,
      turn: persistedTurn,
    };
  } catch (error) {
    if (isAbortError(error, signal)) {
      const partial = await persistAbortedIfStarted();
      return { aborted: true, events, turn: partial };
    }
    await closeThoughtBlockIfOpen();
    const code =
      error &&
      typeof error === 'object' &&
      'code' in error &&
      typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : 'studio_turn_failed';
    const message =
      error instanceof Error && error.message
        ? error.message
        : 'Studio command could not complete.';
    const failedTurn = await persistTurnSnapshot('failed', null, message).catch(() => null);
    await emit({
      type: 'turn.error',
      code,
      message,
    });
    return {
      aborted: false,
      events,
      turn: failedTurn,
    };
  }
}

export function createPrototypeStudioTurnSseStream(
  params: Omit<RunPrototypeStudioTurnParams, 'onEvent'>,
): ReadableStream<Uint8Array> {
  return createChatSseReadableStream(params.signal, (onEvent) =>
    runPrototypeStudioTurn({
      ...params,
      onEvent,
    }),
  );
}
