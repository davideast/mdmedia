/**
 * Server-side Prototype Model adapter bridging `@inbrowser/model`'s
 * `ModelRequest` / `ModelEvent` contract to Studio's shared `@google/genai`
 * Interactions stream engine (`interactions-stream.ts`).
 */

import {
  ThinkingLevel,
  type Content,
  type FunctionDeclaration,
  type Interactions,
  type Part,
} from '@google/genai';
import type {
  ModelEvent,
  ModelMessage,
  ReasoningEffort,
  ToolSpec,
} from '@inbrowser/model';
import type { Caller } from '../api-auth';
import {
  configuredChatModel,
  defaultContentStreamClient,
  defaultInteractionsClient,
  isAbortError,
  runSingleInteractionStep,
  runStreamingContentStep,
  type ChatContentStreamClient,
  type ChatInteractionsClient,
  type ExtractedFunctionCall,
  type InteractionStepUsage,
} from '../chat/interactions-stream';
import {
  DEFAULT_CHAT_EFFORT,
  isChatEffortLevel,
  isChatModelName,
  normalizeEffortForModel,
  type ChatEffortLevel,
  type ChatModelName,
} from '../chat/types';
import {
  type PrototypeModelSseEnvelope,
  type PrototypeModelStepMeta,
} from './protocol';
import {
  MAX_PROTOTYPE_INFERENCE_OUTPUT_CHARS,
  MAX_PROTOTYPE_INFERENCE_OUTPUT_TOKENS,
  PROTOTYPE_INFERENCE_RATE_LIMIT_PER_MINUTE,
  PROTOTYPE_INFERENCE_RATE_WINDOW_MS,
  PROTOTYPE_INFERENCE_TIMEOUT_MS,
  type PrototypeInferenceRateLimiter,
  type PrototypeInferenceRequest,
  type PrototypeInferenceResponse,
} from './inference';
import { createRateLimiter } from '../rate-limit';
import { resolvePrototypeStudioReferencesBlock } from './prototype-studio-context-server';

export type { PrototypeModelSseEnvelope, PrototypeModelStepMeta };

export function formatPrototypeModelSseFrame(envelope: PrototypeModelSseEnvelope): string {
  return `event: model\ndata: ${JSON.stringify(envelope)}\n\n`;
}

export function parsePrototypeModelSseFrames(raw: string): PrototypeModelSseEnvelope[] {
  const results: PrototypeModelSseEnvelope[] = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    try {
      const parsed = JSON.parse(dataLines.join('\n')) as PrototypeModelSseEnvelope;
      if (parsed && typeof parsed === 'object' && parsed.event && typeof parsed.event.kind === 'string') {
        results.push(parsed);
      }
    } catch {
      // Ignore partial or comment frames
    }
  }
  return results;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mapReasoningEffortToChatEffort(
  explicitEffort: unknown,
  reasoningEffort: ReasoningEffort | undefined,
): ChatEffortLevel {
  if (isChatEffortLevel(explicitEffort)) return explicitEffort;
  switch (reasoningEffort) {
    case 'off':
      return 'minimal';
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
      return 'high';
    default:
      return DEFAULT_CHAT_EFFORT;
  }
}

function toGeminiTools(tools: readonly ToolSpec[], toolUseEnabled: boolean): Interactions.Function[] {
  if (!toolUseEnabled || tools.length === 0) return [];
  return tools
    .filter((spec) => spec?.type === 'function' && Boolean(spec.function?.name))
    .map((spec) => ({
      type: 'function',
      name: spec.function.name,
      description: spec.function.description ?? '',
      parameters: isPlainObject(spec.function.parameters) ? spec.function.parameters : { type: 'object' },
    }));
}

export function convertMessagesToInteractionSteps(
  messages: readonly ModelMessage[],
): Interactions.Step[] {
  const steps: Interactions.Step[] = [];
  for (const msg of messages) {
    if (msg.role === 'system') continue;
    if (msg.role === 'user') {
      steps.push({
        type: 'user_input',
        content: [{ type: 'text', text: msg.text ?? '' }],
      });
      continue;
    }
    if (msg.role === 'assistant') {
      if (msg.text) {
        steps.push({
          type: 'model_output',
          content: [{ type: 'text', text: msg.text }],
        });
      }
      if (Array.isArray(msg.toolCalls)) {
        for (const call of msg.toolCalls) {
          steps.push({
            type: 'function_call',
            id: call.id,
            name: call.name,
            arguments: isPlainObject(call.args) ? call.args : {},
          });
        }
      }
      continue;
    }
    if (msg.role === 'tool') {
      steps.push({
        type: 'function_result',
        call_id: msg.toolCallId ?? '',
        name: msg.name ?? '',
        result: msg.resultJson ?? '{}',
      });
    }
  }
  return steps;
}

function buildStepInputFromDelta(
  deltaMessages: readonly ModelMessage[],
): Interactions.CreateModelInteractionParamsStreaming['input'] {
  // Strip any leading assistant echo that already lives inside `previous_interaction_id`
  let startIdx = 0;
  while (startIdx < deltaMessages.length && deltaMessages[startIdx]?.role === 'assistant') {
    startIdx++;
  }
  const effective = deltaMessages.slice(startIdx).filter((m) => m.role !== 'system');
  if (effective.length === 1 && effective[0]?.role === 'user') {
    return effective[0].text ?? '';
  }
  if (effective.length > 0 && effective.every((m) => m.role === 'tool')) {
    return effective.map(
      (m): Interactions.FunctionResultStep => ({
        type: 'function_result',
        call_id: m.toolCallId ?? '',
        name: m.name ?? '',
        result: m.resultJson ?? '{}',
      }),
    );
  }
  return convertMessagesToInteractionSteps(effective);
}

function buildStepInputFromFullHistory(
  messages: readonly ModelMessage[],
): Interactions.CreateModelInteractionParamsStreaming['input'] {
  const nonSystem = messages.filter((m) => m.role !== 'system');
  if (nonSystem.length === 1 && nonSystem[0]?.role === 'user') {
    return nonSystem[0].text ?? '';
  }
  return convertMessagesToInteractionSteps(nonSystem);
}

let testInteractionsClientOverride: ChatInteractionsClient | null = null;
let testContentStreamClientOverride: ChatContentStreamClient | null = null;

export function setPrototypeInteractionsClientForTests(
  client: ChatInteractionsClient | null,
): void {
  testInteractionsClientOverride = client;
}

export function setPrototypeContentStreamClientForTests(
  client: ChatContentStreamClient | null,
): void {
  testContentStreamClientOverride = client;
}

function toContentStreamFunctionDeclarations(
  tools: readonly ToolSpec[],
  toolUseEnabled: boolean,
): FunctionDeclaration[] {
  if (!toolUseEnabled || tools.length === 0) return [];
  return tools
    .filter((spec) => spec?.type === 'function' && Boolean(spec.function?.name))
    .map((spec) => ({
      name: spec.function.name,
      description: spec.function.description ?? '',
      parametersJsonSchema: isPlainObject(spec.function.parameters)
        ? spec.function.parameters
        : { type: 'object' },
    }));
}

function parseToolResponsePayload(resultJson: string | undefined): Record<string, unknown> {
  if (typeof resultJson !== 'string' || !resultJson.trim()) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(resultJson);
    if (isPlainObject(parsed)) {
      return parsed;
    }
    return { output: parsed };
  } catch {
    return { output: resultJson };
  }
}

function buildContentStreamContents(
  messages: readonly ModelMessage[],
  includeTools: boolean,
): Content[] {
  const out: Content[] = [];
  const appendParts = (role: 'user' | 'model', parts: Part[]) => {
    if (parts.length === 0) return;
    const prev = out[out.length - 1];
    if (prev && prev.role === role && Array.isArray(prev.parts)) {
      const lastPrevPart = prev.parts[prev.parts.length - 1];
      const firstNextPart = parts[0];
      if (
        parts.length === 1 &&
        lastPrevPart &&
        typeof lastPrevPart.text === 'string' &&
        !lastPrevPart.functionCall &&
        !lastPrevPart.functionResponse &&
        firstNextPart &&
        typeof firstNextPart.text === 'string' &&
        !firstNextPart.functionCall &&
        !firstNextPart.functionResponse
      ) {
        lastPrevPart.text = `${lastPrevPart.text}\n\n${firstNextPart.text}`;
        return;
      }
      prev.parts.push(...parts);
      return;
    }
    out.push({ role, parts: [...parts] });
  };

  for (const msg of messages) {
    if (!msg || msg.role === 'system') continue;
    if (msg.role === 'user') {
      const text = typeof msg.text === 'string' ? msg.text : '';
      if (!text.trim()) continue;
      appendParts('user', [{ text }]);
      continue;
    }
    if (msg.role === 'assistant') {
      const parts: Part[] = [];
      const text = typeof msg.text === 'string' ? msg.text : '';
      if (text.trim()) {
        parts.push({ text });
      }
      if (includeTools && Array.isArray(msg.toolCalls)) {
        for (const call of msg.toolCalls) {
          if (!call?.name) continue;
          parts.push({
            functionCall: {
              ...(call.id ? { id: call.id } : {}),
              name: call.name,
              args: isPlainObject(call.args) ? call.args : {},
            },
            ...(call.signature ? { thoughtSignature: call.signature } : {}),
          });
        }
      }
      appendParts('model', parts);
      continue;
    }
    if (msg.role === 'tool' && includeTools) {
      if (!msg.name) continue;
      appendParts('user', [
        {
          functionResponse: {
            ...(msg.toolCallId ? { id: msg.toolCallId } : {}),
            name: msg.name,
            response: parseToolResponsePayload(msg.resultJson),
          },
        },
      ]);
    }
  }
  return out;
}

const FAST_FIRST_TOKEN_TIMEOUT_MS = 20_000;
const DEEP_BUILD_FIRST_TOKEN_TIMEOUT_MS = 40_000;

export function resolvePrototypeFirstTokenTimeoutMs(params: {
  model: string;
  effort: ChatEffortLevel;
  driveMode: boolean;
  overrideMs?: number;
}): number {
  if (params.overrideMs !== undefined) {
    return params.overrideMs;
  }
  if (
    params.driveMode ||
    params.model === 'gemini-4-argon' ||
    params.effort === 'minimal' ||
    params.effort === 'low'
  ) {
    return FAST_FIRST_TOKEN_TIMEOUT_MS;
  }
  return DEEP_BUILD_FIRST_TOKEN_TIMEOUT_MS;
}

const GEMINI_4_MODELS: ReadonlySet<string> = new Set([
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-4-argon',
  'gemini-4-hydrogen',
]);

function nextFallbackModel(currentModel: string): ChatModelName | null {
  if (GEMINI_4_MODELS.has(currentModel)) return 'gemini-3.8-flash';
  if (currentModel === 'gemini-3.8-flash') return 'gemini-3.5-flash-lite';
  return null;
}

function clampDriveOrFallbackEffort(
  targetModel: string,
  requestedEffort: ChatEffortLevel,
): ChatEffortLevel {
  return normalizeEffortForModel(
    targetModel,
    requestedEffort === 'minimal' ? 'minimal' : 'low',
  );
}

function isTransientPreStreamError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const status =
    'status' in error && typeof (error as { status?: unknown }).status === 'number'
      ? (error as { status: number }).status
      : undefined;
  if (status === 429 || status === 503 || status === 504) return true;
  const msg = error instanceof Error ? error.message : String(error);
  return /\b(429|503|504|DEADLINE_EXCEEDED|UNAVAILABLE|RESOURCE_EXHAUSTED)\b/i.test(msg);
}

export interface StreamPrototypeModelStepOptions {
  requestBody: Record<string, unknown>;
  caller?: Caller;
  origin?: string;
  defaultModel?: string;
  defaultEffort?: ChatEffortLevel;
  firstTokenTimeoutMs?: number;
  signal: AbortSignal;
  interactionsClient?: ChatInteractionsClient;
  contentStreamClient?: ChatContentStreamClient;
  onEnvelope: (envelope: PrototypeModelSseEnvelope) => void | Promise<void>;
}

export async function streamPrototypeModelStep(
  options: StreamPrototypeModelStepOptions,
): Promise<void> {
  const { requestBody, signal, onEnvelope } = options;

  const rawMessages = Array.isArray(requestBody.messages)
    ? (requestBody.messages as ModelMessage[])
    : [];
  const rawDeltaMessages = Array.isArray(requestBody.deltaMessages)
    ? (requestBody.deltaMessages as ModelMessage[])
    : null;
  const rawTools = Array.isArray(requestBody.tools) ? (requestBody.tools as ToolSpec[]) : [];
  const toolUseEnabled = requestBody.toolUseEnabled !== false && rawTools.length > 0;

  const driveMode = requestBody.driveMode === true;
  const requestedModel = typeof requestBody.model === 'string' ? requestBody.model.trim() : '';
  const resolvedDefaultModel =
    options.defaultModel && isChatModelName(options.defaultModel)
      ? options.defaultModel
      : undefined;
  const configuredModel = configuredChatModel();
  const model: ChatModelName = isChatModelName(requestedModel)
    ? requestedModel
    : resolvedDefaultModel ??
      (isChatModelName(configuredModel) ? configuredModel : 'gemini-3.8-flash');

  const rawRequestedEffort = mapReasoningEffortToChatEffort(
    requestBody.effort ?? options.defaultEffort,
    typeof requestBody.reasoningEffort === 'string'
      ? (requestBody.reasoningEffort as ReasoningEffort)
      : undefined,
  );

  const systemParts = rawMessages
    .filter((m) => m && m.role === 'system' && typeof m.text === 'string' && m.text.trim())
    .map((m) => m.text!.trim());

  if (options.caller && requestBody.references !== undefined && requestBody.references !== null) {
    const resolvedRefsBlock = await resolvePrototypeStudioReferencesBlock({
      caller: options.caller,
      references: requestBody.references,
      origin: options.origin ?? 'http://localhost:3100',
      signal,
    });
    if (resolvedRefsBlock) {
      systemParts.push(resolvedRefsBlock);
    }
  }

  const systemInstruction = systemParts.length > 0 ? systemParts.join('\n\n') : undefined;

  const hasExplicitInteractionsOverride =
    options.interactionsClient !== undefined || testInteractionsClientOverride !== null;
  const useDirectContentStream =
    options.contentStreamClient !== undefined ||
    testContentStreamClientOverride !== null ||
    !hasExplicitInteractionsOverride;

  let activeModel: ChatModelName = model;
  let activeEffort: ChatEffortLevel = driveMode
    ? clampDriveOrFallbackEffort(activeModel, rawRequestedEffort)
    : normalizeEffortForModel(activeModel, rawRequestedEffort);
  const visitedModels = new Set<ChatModelName>([activeModel]);
  let usedModelFallback = false;

  const tryAdvanceFallback = (): boolean => {
    const candidate = nextFallbackModel(activeModel);
    if (!candidate || visitedModels.has(candidate)) {
      return false;
    }
    visitedModels.add(candidate);
    usedModelFallback = true;
    activeModel = candidate;
    activeEffort = clampDriveOrFallbackEffort(activeModel, rawRequestedEffort);
    return true;
  };

  try {
    while (true) {
      if (signal.aborted) return;

      const attemptFirstTokenTimeoutMs = resolvePrototypeFirstTokenTimeoutMs({
        model: activeModel,
        effort: activeEffort,
        driveMode,
        overrideMs: options.firstTokenTimeoutMs,
      });

      const attemptAbortController = new AbortController();
      const onCallerAbort = () => attemptAbortController.abort();
      signal.addEventListener('abort', onCallerAbort, { once: true });

      let receivedFirstEvent = false;
      let timedOutWaitingForFirstToken = false;
      let firstTokenTimer: ReturnType<typeof setTimeout> | null =
        attemptFirstTokenTimeoutMs > 0
          ? setTimeout(() => {
              if (!receivedFirstEvent && !signal.aborted) {
                timedOutWaitingForFirstToken = true;
                attemptAbortController.abort();
              }
            }, attemptFirstTokenTimeoutMs)
          : null;

      const markFirstEvent = () => {
        if (!receivedFirstEvent) {
          receivedFirstEvent = true;
          if (firstTokenTimer !== null) {
            clearTimeout(firstTokenTimer);
            firstTokenTimer = null;
          }
        }
      };

      const onThoughtDelta = async ({ delta }: { delta: string }) => {
        markFirstEvent();
        if (delta) {
          await onEnvelope({ event: { kind: 'thinking', text: delta } });
        }
      };
      const onTextDelta = async (text: string) => {
        markFirstEvent();
        if (text) {
          await onEnvelope({ event: { kind: 'text', text } });
        }
      };

      try {
        let stepOutcome: {
          aborted: boolean;
          functionCalls: ExtractedFunctionCall[];
          usage: InteractionStepUsage;
          interactionId: string | null;
        };

        try {
          if (useDirectContentStream) {
            const contentStreamClient =
              options.contentStreamClient ??
              testContentStreamClientOverride ??
              defaultContentStreamClient();
            const rawContents = buildContentStreamContents(rawMessages, toolUseEnabled);
            const functionDeclarations = toContentStreamFunctionDeclarations(rawTools, toolUseEnabled);
            const streamResult = await runStreamingContentStep({
              contentStreamClient,
              model: activeModel,
              rawContents,
              functionDeclarations,
              systemInstruction,
              effort: activeEffort,
              signal: attemptAbortController.signal,
              onFirstModelEvent: markFirstEvent,
              onThoughtDelta,
              onTextDelta,
            });
            stepOutcome = {
              aborted: streamResult.aborted,
              functionCalls: streamResult.functionCalls,
              usage: streamResult.usage,
              interactionId: null,
            };
          } else {
            const interactionsClient =
              options.interactionsClient ?? testInteractionsClientOverride ?? defaultInteractionsClient();

            const previousInteractionId =
              !usedModelFallback &&
              typeof requestBody.previousInteractionId === 'string' &&
              requestBody.previousInteractionId.trim() &&
              rawDeltaMessages &&
              rawDeltaMessages.length > 0
                ? requestBody.previousInteractionId.trim()
                : undefined;

            const initialInput = previousInteractionId
              ? buildStepInputFromDelta(rawDeltaMessages!)
              : buildStepInputFromFullHistory(rawMessages);

            const geminiTools = toGeminiTools(rawTools, toolUseEnabled);

            const stepResult = await runSingleInteractionStep({
              interactionsClient,
              model: activeModel,
              input: initialInput,
              systemInstruction,
              tools: geminiTools,
              toolChoice: geminiTools.length > 0 ? 'auto' : undefined,
              effort: activeEffort,
              previousInteractionId,
              signal: attemptAbortController.signal,
              onFirstModelEvent: markFirstEvent,
              ...(previousInteractionId
                ? {
                    buildExpiredFallbackInput: () => buildStepInputFromFullHistory(rawMessages),
                  }
                : {}),
              onThoughtDelta,
              onTextDelta,
            });
            stepOutcome = {
              aborted: stepResult.aborted,
              functionCalls: stepResult.functionCalls,
              usage: stepResult.usage,
              interactionId: stepResult.interactionId,
            };
          }
        } catch (stepError) {
          if (signal.aborted) {
            return;
          }
          if (
            !receivedFirstEvent &&
            (timedOutWaitingForFirstToken || isTransientPreStreamError(stepError)) &&
            tryAdvanceFallback()
          ) {
            continue;
          }
          if (timedOutWaitingForFirstToken && !receivedFirstEvent) {
            await onEnvelope({
              event: {
                kind: 'error',
                code: 'model_first_token_timeout',
                message: `Model ${activeModel} did not respond within ${Math.max(1, Math.round(attemptFirstTokenTimeoutMs / 1000))}s.`,
              },
            });
            return;
          }
          throw stepError;
        }

        if (signal.aborted) {
          return;
        }
        if (timedOutWaitingForFirstToken && !receivedFirstEvent) {
          if (tryAdvanceFallback()) {
            continue;
          }
          await onEnvelope({
            event: {
              kind: 'error',
              code: 'model_first_token_timeout',
              message: `Model ${activeModel} did not respond within ${Math.max(1, Math.round(attemptFirstTokenTimeoutMs / 1000))}s.`,
            },
          });
          return;
        }
        if (stepOutcome.aborted) {
          return;
        }

        for (const fnCall of stepOutcome.functionCalls) {
          await onEnvelope({
            event: {
              kind: 'tool_call',
              id: fnCall.id,
              name: fnCall.name,
              args: fnCall.arguments,
              ...(fnCall.signature ? { signature: fnCall.signature } : {}),
            },
          });
        }

        await onEnvelope({
          event: {
            kind: 'usage',
            usage: stepOutcome.usage,
          },
          interactionId: stepOutcome.interactionId,
          meta: {
            resolvedModel: activeModel,
            resolvedEffort: activeEffort,
            ...(activeModel !== model ? { fallbackFrom: model } : {}),
          },
        });
        return;
      } finally {
        if (firstTokenTimer !== null) {
          clearTimeout(firstTokenTimer);
          firstTokenTimer = null;
        }
        signal.removeEventListener('abort', onCallerAbort);
      }
    }
  } catch (error) {
    if (isAbortError(error, signal)) return;
    const code =
      error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code
        : 'prototype_model_error';
    const message =
      error instanceof Error && error.message
        ? error.message
        : 'Prototype model call failed.';
    await onEnvelope({
      event: {
        kind: 'error',
        code,
        message,
      },
    });
  }
}

const DEFAULT_SSE_KEEPALIVE_INTERVAL_MS = 10_000;

export interface CreatePrototypeModelSseStreamOptions
  extends Omit<StreamPrototypeModelStepOptions, 'onEnvelope'> {
  keepaliveIntervalMs?: number;
}

export function createPrototypeModelSseStream(
  options: CreatePrototypeModelSseStreamOptions,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const keepaliveMs = options.keepaliveIntervalMs ?? DEFAULT_SSE_KEEPALIVE_INTERVAL_MS;
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const enqueueRaw = (frame: string) => {
        if (closed || options.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(frame));
        } catch {
          closed = true;
        }
      };
      const enqueue = (envelope: PrototypeModelSseEnvelope) => {
        enqueueRaw(formatPrototypeModelSseFrame(envelope));
      };

      const keepaliveTimer =
        keepaliveMs > 0
          ? setInterval(() => {
              enqueueRaw(': keepalive\n\n');
            }, keepaliveMs)
          : null;

      try {
        await streamPrototypeModelStep({
          ...options,
          onEnvelope: enqueue,
        });
      } finally {
        if (keepaliveTimer !== null) {
          clearInterval(keepaliveTimer);
        }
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

export class PrototypeInferenceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'PrototypeInferenceError';
  }
}

/**
 * In-memory sliding-window rate limiter for prototype inference.
 *
 * NOTE: Limits are enforced **per server process** (held in memory in this
 * Node process and reset on server restart). Kept behind the
 * `PrototypeInferenceRateLimiter` interface so a distributed store can be
 * substituted without altering callers.
 */
export function createInMemoryPrototypeInferenceRateLimiter(options?: {
  limit?: number;
  windowMs?: number;
  now?: () => number;
}): PrototypeInferenceRateLimiter {
  const limiter = createRateLimiter({
    limit: options?.limit ?? PROTOTYPE_INFERENCE_RATE_LIMIT_PER_MINUTE,
    windowMs: options?.windowMs ?? PROTOTYPE_INFERENCE_RATE_WINDOW_MS,
    now: options?.now,
  });
  return {
    take(prototypeId: string): number {
      return limiter.take(prototypeId);
    },
  };
}

let defaultInferenceRateLimiter: PrototypeInferenceRateLimiter =
  createInMemoryPrototypeInferenceRateLimiter();
let testInferenceRateLimiterOverride: PrototypeInferenceRateLimiter | null = null;
let testInferenceTimeoutMsOverride: number | null = null;

export function setPrototypeInferenceRateLimiterForTests(
  limiter: PrototypeInferenceRateLimiter | null,
): void {
  testInferenceRateLimiterOverride = limiter;
}

export function resetPrototypeInferenceRateLimiterForTests(): void {
  testInferenceRateLimiterOverride = null;
  defaultInferenceRateLimiter = createInMemoryPrototypeInferenceRateLimiter();
}

export function setPrototypeInferenceTimeoutMsForTests(timeoutMs: number | null): void {
  testInferenceTimeoutMsOverride = timeoutMs;
}

export function consumePrototypeInferenceRateLimit(prototypeId: string): number {
  const limiter = testInferenceRateLimiterOverride ?? defaultInferenceRateLimiter;
  return limiter.take(prototypeId);
}

const JSON_OBJECT_SYSTEM_INSTRUCTION =
  'Respond with a single valid JSON object only. Do not wrap the output in markdown code fences or commentary.';

function sanitizeInferenceErrorMessage(raw: string): string {
  return raw
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[redacted]')
    .replace(/([?&]key=)[^&\s]+/gi, '$1[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .trim()
    .slice(0, 300);
}

function toInferenceError(error: unknown): PrototypeInferenceError {
  if (error instanceof PrototypeInferenceError) {
    return error;
  }
  const status =
    error && typeof error === 'object' && 'status' in error && typeof (error as { status?: unknown }).status === 'number'
      ? (error as { status: number }).status
      : undefined;
  const rawMessage = error instanceof Error && error.message ? error.message : String(error || 'Model call failed.');
  const safeMessage = sanitizeInferenceErrorMessage(rawMessage) || 'Model call failed.';

  if (status === 429 || /\b(429|RESOURCE_EXHAUSTED)\b/i.test(rawMessage)) {
    return new PrototypeInferenceError(
      429,
      'upstream_rate_limited',
      'Model capacity is temporarily limited. Try again shortly.',
    );
  }
  if (status === 504 || /\b(504|DEADLINE_EXCEEDED)\b/i.test(rawMessage)) {
    return new PrototypeInferenceError(
      504,
      'inference_timeout',
      'The model timed out before completing a response.',
    );
  }
  if (
    status === 400 ||
    status === 422 ||
    /\b(prohibited_content|safety|blocked)\b/i.test(rawMessage)
  ) {
    return new PrototypeInferenceError(
      422,
      'inference_blocked',
      safeMessage,
    );
  }
  return new PrototypeInferenceError(
    502,
    'inference_failed',
    `Inference failed: ${safeMessage}`,
  );
}

export interface RunPrototypeInferenceOptions {
  request: PrototypeInferenceRequest;
  signal?: AbortSignal;
  timeoutMs?: number;
  contentStreamClient?: ChatContentStreamClient;
}

/**
 * Single-turn, stateless text inference for running Studio prototypes.
 *
 * Reuses the existing `ChatContentStreamClient` seam (`testContentStreamClientOverride`
 * / `defaultContentStreamClient()`) with no tools, no thinking output, and no
 * conversation state.
 */
export async function runPrototypeInference(
  options: RunPrototypeInferenceOptions,
): Promise<PrototypeInferenceResponse> {
  const { request, signal } = options;
  if (signal?.aborted) {
    throw new PrototypeInferenceError(499, 'inference_aborted', 'Inference request was aborted.');
  }

  const effectiveTimeoutMs = Math.max(
    1,
    options.timeoutMs ?? testInferenceTimeoutMsOverride ?? PROTOTYPE_INFERENCE_TIMEOUT_MS,
  );
  const client =
    options.contentStreamClient ??
    testContentStreamClientOverride ??
    defaultContentStreamClient();

  const systemInstruction = request.json
    ? request.system
      ? `${request.system}\n\n${JSON_OBJECT_SYSTEM_INSTRUCTION}`
      : JSON_OBJECT_SYSTEM_INSTRUCTION
    : request.system;

  const thinkingLevel =
    request.model === 'gemini-3.5-flash-lite'
      ? ThinkingLevel.MINIMAL
      : ThinkingLevel.LOW;

  const attemptController = new AbortController();
  const onCallerAbort = () => attemptController.abort();
  signal?.addEventListener('abort', onCallerAbort, { once: true });

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      attemptController.abort();
      reject(
        new PrototypeInferenceError(
          504,
          'inference_timeout',
          `Inference timed out after ${Math.max(1, Math.round(effectiveTimeoutMs / 1000))} seconds.`,
        ),
      );
    }, effectiveTimeoutMs);
  });

  const execute = async (): Promise<PrototypeInferenceResponse> => {
    const stream = await client.generateContentStream({
      model: request.model,
      contents: [{ role: 'user', parts: [{ text: request.prompt }] }],
      config: {
        ...(systemInstruction ? { systemInstruction } : {}),
        ...(request.json ? { responseMimeType: 'application/json' } : {}),
        maxOutputTokens: MAX_PROTOTYPE_INFERENCE_OUTPUT_TOKENS,
        abortSignal: attemptController.signal,
        thinkingConfig: {
          includeThoughts: false,
          thinkingLevel,
        },
      },
    });

    const textChunks: string[] = [];
    let collectedChars = 0;

    for await (const chunk of stream) {
      if (timedOut) {
        throw new PrototypeInferenceError(
          504,
          'inference_timeout',
          `Inference timed out after ${Math.max(1, Math.round(effectiveTimeoutMs / 1000))} seconds.`,
        );
      }
      if (signal?.aborted) {
        throw new PrototypeInferenceError(499, 'inference_aborted', 'Inference request was aborted.');
      }

      const parts = chunk?.candidates?.[0]?.content?.parts;
      if (!Array.isArray(parts)) continue;
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        // Never emit thinking output or tool calls to prototype callers.
        if (part.thought === true) continue;
        if (typeof part.text !== 'string' || !part.text) continue;
        const remaining = MAX_PROTOTYPE_INFERENCE_OUTPUT_CHARS - collectedChars;
        if (remaining <= 0) break;
        const slice = part.text.length > remaining ? part.text.slice(0, remaining) : part.text;
        textChunks.push(slice);
        collectedChars += slice.length;
      }
      if (collectedChars >= MAX_PROTOTYPE_INFERENCE_OUTPUT_CHARS) {
        break;
      }
    }

    const text = textChunks.join('');
    if (!text.trim()) {
      throw new PrototypeInferenceError(
        502,
        'empty_model_response',
        'The model returned an empty response.',
      );
    }

    return {
      text,
      model: request.model,
    };
  };

  const executionPromise = execute();
  // Prevent unhandled rejection if timeout settles the race first.
  executionPromise.catch(() => {});

  try {
    return await Promise.race([executionPromise, timeoutPromise]);
  } catch (error) {
    if (timedOut) {
      throw new PrototypeInferenceError(
        504,
        'inference_timeout',
        `Inference timed out after ${Math.max(1, Math.round(effectiveTimeoutMs / 1000))} seconds.`,
      );
    }
    if (signal?.aborted || isAbortError(error, attemptController.signal)) {
      throw new PrototypeInferenceError(499, 'inference_aborted', 'Inference request was aborted.');
    }
    throw toInferenceError(error);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    signal?.removeEventListener('abort', onCallerAbort);
  }
}
