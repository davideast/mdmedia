/**
 * Browser `ModelClient` implementation (`@inbrowser/model`) for Studio Prototypes.
 *
 * Streams model responses from `POST /api/v1/prototypes/[id]/model` (backed by
 * Studio's shared `@google/genai` Interactions stream engine) and tracks
 * `lastInteractionId` across both multi-step ReAct tool loops AND cross-turn /
 * post-reload `AgentSession` history so follow-up steps transmit compact
 * `deltaMessages` + `previousInteractionId`.
 */

import type {
  ModelClient,
  ModelEvent,
  ModelMessage,
  ModelRequest,
  ModelUsage,
} from '@inbrowser/model';
import { studioFetch } from '../media-client';
import {
  DEFAULT_CHAT_EFFORT,
  DEFAULT_CHAT_MODEL,
  normalizeEffortForModel,
  type ChatEffortLevel,
  type ChatEntityReference,
  type ChatModelName,
} from '../chat/types';
import type {
  PrototypeModelSseEnvelope,
  PrototypeModelStepMeta,
} from './protocol';

export interface PrototypeModelClientConfig {
  model?: ChatModelName;
  effort?: ChatEffortLevel;
}

export interface CreateStudioPrototypeModelClientOptions extends PrototypeModelClientConfig {
  prototypeId: string;
  supportsTools?: boolean;
  initialInteractionId?: string | null;
  initialSyncedMessages?: readonly ModelMessage[];
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  maxTransientRetries?: number;
  retryDelayMs?: number;
}

export class PrototypeModelHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'PrototypeModelHttpError';
  }
}

export type PrototypeModelStepMetaSnapshot = PrototypeModelStepMeta;

export interface StudioPrototypeModelClient extends ModelClient {
  setSupportsTools(enabled: boolean): void;
  setDriveMode(enabled: boolean): void;
  getLastInteractionId(): string | null;
  setLastInteractionId(
    interactionId: string | null,
    syncedMessages?: readonly ModelMessage[],
  ): void;
  getLatestStepUsage(): ModelUsage | null;
  getLastStepModelMeta(): PrototypeModelStepMetaSnapshot | null;
  getModelConfig(): { model: ChatModelName; effort: ChatEffortLevel };
  setModelConfig(next: PrototypeModelClientConfig): void;
  setActiveReferences(references?: readonly ChatEntityReference[]): void;
  runDriveRecon(input: {
    systemPrompt: string;
    userPrompt: string;
    signal: AbortSignal;
  }): Promise<string>;
}

function fingerprintMessage(msg: ModelMessage): string {
  return JSON.stringify({
    role: msg.role,
    text: msg.text ?? '',
    toolCalls: msg.toolCalls && msg.toolCalls.length > 0 ? msg.toolCalls : null,
    toolCallId: msg.toolCallId ?? null,
    name: msg.name ?? null,
    resultJson: msg.resultJson ?? null,
  });
}

function isPrefixMatch(prefix: readonly string[], full: readonly string[]): boolean {
  if (prefix.length === 0 || prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== full[i]) return false;
  }
  return true;
}

function isSyntheticRepairMessage(msg: ModelMessage | undefined): boolean {
  return (
    msg?.role === 'user' &&
    typeof msg.text === 'string' &&
    msg.text.trimStart().startsWith('<verification_failed')
  );
}

const TRAILING_DRIVE_RECON_BLOCK_RE = /\n\n<drive_recon\b[\s\S]*?<\/drive_recon>\s*$/;

function stripTrailingDriveReconFromMessage(msg: ModelMessage): ModelMessage {
  if (msg.role !== 'user' || typeof msg.text !== 'string') {
    return msg;
  }
  const stripped = msg.text.replace(TRAILING_DRIVE_RECON_BLOCK_RE, '');
  return stripped === msg.text ? msg : { ...msg, text: stripped };
}

/**
 * Strips any trailing in-turn tool messages (`assistant` with `toolCalls`, `tool`
 * results, and Stage 3 `<verification_failed>` repair pairs) down to
 * `[...priorCompletedTurns, currentTurnUser]` so we can compute the exact compacted
 * history prefix `AgentSession` will send on the next turn.
 */
function sliceTurnBaseMessages(nonSystemMessages: readonly ModelMessage[]): ModelMessage[] {
  let end = nonSystemMessages.length;
  while (end > 0) {
    const candidate = nonSystemMessages[end - 1];
    if (!candidate) break;
    if (candidate.role === 'tool') {
      end -= 1;
      continue;
    }
    if (
      candidate.role === 'assistant' &&
      Array.isArray(candidate.toolCalls) &&
      candidate.toolCalls.length > 0
    ) {
      end -= 1;
      continue;
    }
    if (isSyntheticRepairMessage(candidate)) {
      end -= 1;
      const preceding = nonSystemMessages[end - 1];
      if (preceding?.role === 'assistant') {
        end -= 1;
      }
      continue;
    }
    break;
  }
  return nonSystemMessages.slice(0, end);
}

function parseSseEnvelopeBlock(rawBlock: string): PrototypeModelSseEnvelope | null {
  if (!rawBlock.trim()) return null;
  const dataLines: string[] = [];
  for (const line of rawBlock.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length === 0) return null;
  try {
    const parsed = JSON.parse(dataLines.join('\n')) as Partial<PrototypeModelSseEnvelope>;
    if (parsed && typeof parsed === 'object' && parsed.event && typeof parsed.event === 'object') {
      return parsed as PrototypeModelSseEnvelope;
    }
  } catch {
    // Ignore comment or malformed frames
  }
  return null;
}

async function* streamSseEnvelopes(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<PrototypeModelSseEnvelope, void, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const rawBlock = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
        const envelope = parseSseEnvelopeBlock(rawBlock);
        if (envelope) {
          yield envelope;
        }
      }
    }
    buffer += decoder.decode();
    const trailing = parseSseEnvelopeBlock(buffer);
    if (trailing) {
      yield trailing;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Reader already released
    }
  }
}

function isRetryableTransportError(error: unknown): boolean {
  const statusProp = (error as { status?: unknown } | null | undefined)?.status;
  if (typeof statusProp === 'number' && Number.isFinite(statusProp)) {
    return statusProp === 408 || statusProp === 429 || statusProp >= 500;
  }
  const msg = error instanceof Error ? error.message : String(error ?? '');
  const statusMatch = /\((\d{3})\)/.exec(msg);
  if (statusMatch) {
    const status = Number(statusMatch[1]);
    return status === 408 || status === 429 || status >= 500;
  }
  return true;
}

function waitForRetryDelay(delayMs: number, signal: AbortSignal): Promise<void> {
  if (delayMs <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function defaultAuthenticatedSseFetch(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const response = await studioFetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new PrototypeModelHttpError(
      response.status,
      body?.error?.message ?? `Prototype model request failed (${response.status}).`,
    );
  }
  return response;
}

export function createStudioPrototypeModelClient(
  options: CreateStudioPrototypeModelClientOptions,
): StudioPrototypeModelClient {
  let explicitModel: ChatModelName | undefined = options.model;
  let explicitEffort: ChatEffortLevel | undefined = options.effort;
  let supportsTools = options.supportsTools ?? true;
  let driveMode = false;
  let activeReferences: readonly ChatEntityReference[] | undefined;
  let lastInteractionId: string | null = options.initialInteractionId ?? null;

  const initialFp = options.initialSyncedMessages
    ? options.initialSyncedMessages
        .filter((m) => m.role !== 'system')
        .map(fingerprintMessage)
    : [];
  let syncedStepFingerprints: string[] = [...initialFp];
  let syncedCompactedCandidates: string[][] = initialFp.length > 0 ? [[...initialFp]] : [];
  const maxRetries = Math.max(0, options.maxTransientRetries ?? 1);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 400);
  let latestStepUsage: ModelUsage | null = null;
  let lastStepModelMeta: PrototypeModelStepMetaSnapshot | null = null;
  let cumulativeTurnAssistantText = '';
  let accumulatedUsage: {
    promptTokens: number;
    outputTokens: number;
    cachedTokens: number;
    reasoningTokens: number;
    hasCached: boolean;
    hasReasoning: boolean;
  } = {
    promptTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
    hasCached: false,
    hasReasoning: false,
  };

  function resetAccumulatedTurnState() {
    cumulativeTurnAssistantText = '';
    accumulatedUsage = {
      promptTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
      hasCached: false,
      hasReasoning: false,
    };
  }

  const fetchFn = options.fetchImpl ?? defaultAuthenticatedSseFetch;
  const endpoint = `/api/v1/prototypes/${encodeURIComponent(options.prototypeId)}/model`;

  return {
    get id() {
      return `studio-gemini:${explicitModel ?? DEFAULT_CHAT_MODEL}`;
    },
    get supportsTools() {
      return supportsTools;
    },
    setSupportsTools(enabled) {
      supportsTools = Boolean(enabled);
    },
    setDriveMode(enabled) {
      driveMode = Boolean(enabled);
    },
    getLastInteractionId() {
      return lastInteractionId;
    },
    setLastInteractionId(interactionId, syncedMessages) {
      lastInteractionId = interactionId;
      const nextFp = syncedMessages
        ? syncedMessages.filter((m) => m.role !== 'system').map(fingerprintMessage)
        : [];
      syncedStepFingerprints = [...nextFp];
      syncedCompactedCandidates = nextFp.length > 0 ? [[...nextFp]] : [];
      lastStepModelMeta = null;
      resetAccumulatedTurnState();
    },
    getLatestStepUsage() {
      return latestStepUsage ? { ...latestStepUsage } : null;
    },
    getLastStepModelMeta() {
      return lastStepModelMeta ? { ...lastStepModelMeta } : null;
    },
    getModelConfig() {
      const resolvedModel = explicitModel ?? DEFAULT_CHAT_MODEL;
      return {
        model: resolvedModel,
        effort: normalizeEffortForModel(resolvedModel, explicitEffort ?? DEFAULT_CHAT_EFFORT),
      };
    },
    setModelConfig(next) {
      if ('model' in next) explicitModel = next.model;
      if ('effort' in next) explicitEffort = next.effort;
      lastStepModelMeta = null;
    },
    setActiveReferences(references) {
      activeReferences =
        references && references.length > 0 ? [...references] : undefined;
    },
    async runDriveRecon(input) {
      const response = await fetchFn(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: input.signal,
        body: JSON.stringify({
          driveRecon: true,
          model: 'gemini-3.5-flash-lite',
          effort: 'minimal',
          toolUseEnabled: false,
          tools: [],
          messages: [
            { role: 'system', text: input.systemPrompt },
            { role: 'user', text: input.userPrompt },
          ],
        }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new PrototypeModelHttpError(
          response.status,
          body?.error?.message ?? `Drive recon request failed (${response.status}).`,
        );
      }
      if (!response.body) {
        throw new Error('Recon model stream returned an empty body.');
      }

      let text = '';
      for await (const parsed of streamSseEnvelopes(response.body)) {
        const ev = parsed.event;
        if (ev.kind === 'text') {
          text += ev.text;
        } else if (ev.kind === 'error') {
          throw new Error(ev.message || 'Drive recon model error.');
        }
      }
      return text;
    },
    async *chat(req: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
      latestStepUsage = null;
      const nonSystemMessages = req.messages.filter((m) => m.role !== 'system');
      const requestFingerprints = nonSystemMessages.map(fingerprintMessage);
      let matchedPrefixLength = 0;

      if (
        lastInteractionId &&
        syncedStepFingerprints.length < requestFingerprints.length &&
        isPrefixMatch(syncedStepFingerprints, requestFingerprints)
      ) {
        matchedPrefixLength = syncedStepFingerprints.length;
      } else if (lastInteractionId) {
        for (const candidateFp of syncedCompactedCandidates) {
          if (
            candidateFp.length < requestFingerprints.length &&
            isPrefixMatch(candidateFp, requestFingerprints)
          ) {
            matchedPrefixLength = candidateFp.length;
            break;
          }
        }
      }

      const canUseDelta = Boolean(lastInteractionId) && matchedPrefixLength > 0;
      const deltaMessages = canUseDelta ? nonSystemMessages.slice(matchedPrefixLength) : null;

      if (
        !canUseDelta &&
        (syncedStepFingerprints.length > 0 || syncedCompactedCandidates.length > 0) &&
        !isPrefixMatch(syncedStepFingerprints, requestFingerprints) &&
        !syncedCompactedCandidates.some((fp) => isPrefixMatch(fp, requestFingerprints))
      ) {
        // History was rewound or replaced; clear stale interaction pointer
        lastInteractionId = null;
        syncedStepFingerprints = [];
        syncedCompactedCandidates = [];
        lastStepModelMeta = null;
        resetAccumulatedTurnState();
      }

      // If this request starts a brand-new user turn (not an in-turn Stage 3 repair prompt),
      // reset per-turn accumulators. On `<verification_failed`, only clear discarded text.
      const tailMessage = nonSystemMessages[nonSystemMessages.length - 1];
      if (isSyntheticRepairMessage(tailMessage)) {
        cumulativeTurnAssistantText = '';
      } else if (tailMessage?.role === 'user') {
        lastStepModelMeta = null;
        resetAccumulatedTurnState();
      }

      const normalizedExplicitEffort = explicitEffort
        ? normalizeEffortForModel(explicitModel ?? DEFAULT_CHAT_MODEL, explicitEffort)
        : undefined;

      const payload: Record<string, unknown> = {
        messages: req.messages,
        ...(canUseDelta && lastInteractionId && deltaMessages
          ? {
              previousInteractionId: lastInteractionId,
              deltaMessages,
            }
          : {}),
        tools: req.tools,
        toolUseEnabled: req.toolUseEnabled,
        ...(driveMode ? { driveMode: true } : {}),
        ...(activeReferences && activeReferences.length > 0
          ? { references: activeReferences }
          : {}),
        ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
        ...(explicitModel ? { model: explicitModel } : {}),
        ...(normalizedExplicitEffort ? { effort: normalizedExplicitEffort } : {}),
      };

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        latestStepUsage = null;
        let response: Response;
        try {
          response = await fetchFn(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal,
          });
          if (!response.ok) {
            const body = await response.json().catch(() => null);
            throw new PrototypeModelHttpError(
              response.status,
              body?.error?.message ?? `Prototype model request failed (${response.status}).`,
            );
          }
        } catch (error) {
          if (signal.aborted) return;
          if (attempt < maxRetries && isRetryableTransportError(error)) {
            await waitForRetryDelay(retryDelayMs * (attempt + 1), signal);
            if (signal.aborted) return;
            continue;
          }
          yield {
            kind: 'error',
            message: error instanceof Error ? error.message : 'Model request failed.',
          };
          return;
        }

        if (!response.body) {
          if (attempt < maxRetries && !signal.aborted) {
            await waitForRetryDelay(retryDelayMs * (attempt + 1), signal);
            if (signal.aborted) return;
            continue;
          }
          yield { kind: 'error', message: 'Empty model stream response.' };
          return;
        }

        let stepAssistantText = '';
        const stepToolCalls: NonNullable<ModelMessage['toolCalls']> = [];
        let stepUsageReceived = false;
        let emittedCommittedEvent = false;
        let retryStreamDrop = false;

        try {
          for await (const parsed of streamSseEnvelopes(response.body)) {
            if (parsed.meta && typeof parsed.meta.resolvedModel === 'string') {
              lastStepModelMeta = {
                resolvedModel: parsed.meta.resolvedModel,
                resolvedEffort: parsed.meta.resolvedEffort,
                ...(parsed.meta.fallbackFrom ? { fallbackFrom: parsed.meta.fallbackFrom } : {}),
              };
            }
            const ev = parsed.event;

            if (ev.kind === 'text') {
              emittedCommittedEvent = true;
              stepAssistantText += ev.text;
              yield ev;
            } else if (ev.kind === 'tool_call') {
              emittedCommittedEvent = true;
              stepToolCalls.push({
                id: ev.id,
                name: ev.name,
                args: ev.args,
                ...(ev.signature ? { signature: ev.signature } : {}),
              });
              yield ev;
            } else if (ev.kind === 'usage') {
              stepUsageReceived = true;
              latestStepUsage = { ...ev.usage };
              accumulatedUsage.promptTokens += ev.usage.promptTokens ?? 0;
              accumulatedUsage.outputTokens += ev.usage.outputTokens ?? 0;
              if (ev.usage.cachedTokens !== undefined) {
                accumulatedUsage.cachedTokens += ev.usage.cachedTokens;
                accumulatedUsage.hasCached = true;
              }
              if (ev.usage.reasoningTokens !== undefined) {
                accumulatedUsage.reasoningTokens += ev.usage.reasoningTokens;
                accumulatedUsage.hasReasoning = true;
              }
              cumulativeTurnAssistantText += stepAssistantText;

              if (parsed.interactionId) {
                lastInteractionId = parsed.interactionId;
                const stepAssistantMsg: ModelMessage = {
                  role: 'assistant',
                  ...(stepAssistantText ? { text: stepAssistantText } : {}),
                  ...(stepToolCalls.length > 0 ? { toolCalls: stepToolCalls } : {}),
                };
                syncedStepFingerprints = [
                  ...requestFingerprints,
                  fingerprintMessage(stepAssistantMsg),
                ];

                if (stepToolCalls.length === 0) {
                  // Turn settled! Record compacted `[...turns, user, assistant(...)]`
                  // candidates (both stripped `<drive_recon>` for `AgentSession` history and
                  // raw turn base, across final-step and cumulative assistant text).
                  const turnBaseMessages = sliceTurnBaseMessages(nonSystemMessages);
                  const strippedTurnBase = turnBaseMessages
                    .map(stripTrailingDriveReconFromMessage)
                    .map(fingerprintMessage);
                  const rawTurnBase = turnBaseMessages.map(fingerprintMessage);
                  const baseVariants = isPrefixMatch(strippedTurnBase, rawTurnBase)
                    ? [strippedTurnBase]
                    : [strippedTurnBase, rawTurnBase];

                  const nextCandidates: string[][] = [];
                  for (const baseVariant of baseVariants) {
                    nextCandidates.push([
                      ...baseVariant,
                      fingerprintMessage({
                        role: 'assistant',
                        text: stepAssistantText,
                      }),
                    ]);
                    if (cumulativeTurnAssistantText !== stepAssistantText) {
                      nextCandidates.push([
                        ...baseVariant,
                        fingerprintMessage({
                          role: 'assistant',
                          text: cumulativeTurnAssistantText,
                        }),
                      ]);
                    }
                  }
                  syncedCompactedCandidates = nextCandidates;
                }
              } else if (parsed.interactionId === null || !req.toolUseEnabled) {
                // Direct content-stream turns (`toolUseEnabled === false`) do not advance
                // a server-side Gemini Interaction; clear any prior pointer so a subsequent
                // tool-enabled turn starts a fresh Interactions chain with full history + workspace.
                lastInteractionId = null;
                syncedStepFingerprints = [];
                syncedCompactedCandidates = [];
              }

              // Only emit `usage` on the final step of a turn (`stepToolCalls.length === 0`)
              // so `@inbrowser/agent` does not record duplicate/empty intermediate assistant turns.
              if (stepToolCalls.length === 0) {
                const finalUsage: ModelUsage = {
                  promptTokens: accumulatedUsage.promptTokens,
                  outputTokens: accumulatedUsage.outputTokens,
                  ...(accumulatedUsage.hasCached
                    ? { cachedTokens: accumulatedUsage.cachedTokens }
                    : {}),
                  ...(accumulatedUsage.hasReasoning
                    ? { reasoningTokens: accumulatedUsage.reasoningTokens }
                    : {}),
                };
                resetAccumulatedTurnState();
                yield { kind: 'usage', usage: finalUsage };
              }
            } else if (ev.kind === 'error') {
              stepUsageReceived = true;
              resetAccumulatedTurnState();
              yield ev;
            } else if (ev.kind === 'thinking') {
              yield ev;
            } else {
              emittedCommittedEvent = true;
              yield ev;
            }
          }
        } catch (readError) {
          if (signal.aborted) return;
          if (
            !emittedCommittedEvent &&
            !stepUsageReceived &&
            attempt < maxRetries &&
            isRetryableTransportError(readError)
          ) {
            retryStreamDrop = true;
          } else {
            yield {
              kind: 'error',
              message:
                readError instanceof Error ? readError.message : 'Model stream interrupted.',
            };
            return;
          }
        }

        if (retryStreamDrop) {
          await waitForRetryDelay(retryDelayMs * (attempt + 1), signal);
          if (signal.aborted) return;
          continue;
        }

        if (!stepUsageReceived && !signal.aborted) {
          if (!emittedCommittedEvent) {
            if (attempt < maxRetries) {
              await waitForRetryDelay(retryDelayMs * (attempt + 1), signal);
              if (signal.aborted) return;
              continue;
            }
            resetAccumulatedTurnState();
            yield {
              kind: 'error',
              code: 'empty_model_stream',
              message: 'Model stream closed before returning a response.',
            };
            return;
          }

          if (stepToolCalls.length === 0) {
            resetAccumulatedTurnState();
            yield {
              kind: 'usage',
              usage: { promptTokens: 0, outputTokens: 0 },
            };
          }
        }
        return;
      }
    },
  };
}
