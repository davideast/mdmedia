/**
 * Server-side Prototype Model adapter bridging `@inbrowser/model`'s
 * `ModelRequest` / `ModelEvent` contract to Studio's shared `@google/genai`
 * Interactions stream engine (`interactions-stream.ts`).
 */

import type { Content, FunctionDeclaration, Interactions, Part } from '@google/genai';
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
