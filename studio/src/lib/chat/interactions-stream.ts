/**
 * Shared single-step Gemini Interactions streaming engine used across Studio
 * Contextual Chat (`chat-agent-server.ts`) and Studio Prototypes
 * (`prototype-model-server.ts`).
 *
 * Ensures a single `@google/genai` (`createGeminiClient()`) inference
 * implementation powers every conversational and agentic loop in Studio.
 */

import {
  ThinkingLevel,
  type Content,
  type FunctionDeclaration,
  type GenerateContentParameters,
  type GenerateContentResponse,
  type Interactions,
} from '@google/genai';
import { createGeminiClient } from 'mdmedia/tts';
import { extractThoughtHeadline } from './thought-headline';
import {
  DEFAULT_CHAT_EFFORT,
  DEFAULT_CHAT_MODEL,
  normalizeEffortForModel,
  type ChatEffortLevel,
} from './types';

export { extractThoughtHeadline };

export type InteractionInput =
  Interactions.CreateModelInteractionParamsStreaming['input'];
export type InteractionToolChoice = Interactions.GenerationConfig['tool_choice'];
export type InteractionFunctionResultStep = Interactions.FunctionResultStep;
export type InteractionFunction = Interactions.Function;

export interface ChatInteractionsClient {
  create(
    params: Interactions.CreateModelInteractionParamsStreaming,
    options?: { maxRetries?: number; fetchOptions?: { signal?: AbortSignal } },
  ): Promise<AsyncIterable<Interactions.InteractionSSEEvent>>;
}

export interface ChatContentStreamClient {
  generateContentStream(
    params: GenerateContentParameters,
  ): Promise<AsyncIterable<GenerateContentResponse>>;
}

export function defaultInteractionsClient(): ChatInteractionsClient {
  const client = createGeminiClient();
  return {
    create(params, options) {
      return client.interactions.create({ ...params, stream: true }, options);
    },
  };
}

export function defaultContentStreamClient(): ChatContentStreamClient {
  const client = createGeminiClient();
  return {
    generateContentStream(params) {
      return client.models.generateContentStream(params);
    },
  };
}

export function configuredChatModel(): string {
  return process.env.STUDIO_CHAT_MODEL?.trim() || DEFAULT_CHAT_MODEL;
}

export function isExpiredInteractionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const status = Number(
    (error as { status?: unknown; code?: unknown }).status ??
      (error as { code?: unknown }).code,
  );
  if (status === 400 || status === 404) return true;
  const msg = String((error as { message?: unknown }).message ?? '');
  return /\b(404|400)\b|not[_\s-]?found|expired|previous_interaction_id/i.test(msg);
}

export function isAbortError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (!error || typeof error !== 'object') return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError';
}

export interface ExtractedFunctionCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  signature?: string;
}

interface PendingFunctionCallAcc {
  id: string;
  name: string;
  initialArgs: Record<string, unknown>;
  argChunks: string;
}

export interface InteractionStepUsage {
  promptTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
}

export interface RunSingleInteractionStepParams {
  interactionsClient: ChatInteractionsClient;
  model: string;
  input: Interactions.CreateModelInteractionParamsStreaming['input'];
  systemInstruction?: string;
  tools?: Interactions.Function[];
  toolChoice?: Interactions.GenerationConfig['tool_choice'];
  effort?: ChatEffortLevel;
  previousInteractionId?: string;
  signal: AbortSignal;
  /**
   * Optional fallback input builder invoked once if `previousInteractionId`
   * fails with a 400/404 expired-interaction error before any delta streamed.
   */
  buildExpiredFallbackInput?: () => Interactions.CreateModelInteractionParamsStreaming['input'];
  onFirstModelEvent?: () => void | Promise<void>;
  onThoughtStart?: () => void | Promise<void>;
  onThoughtDelta?: (info: {
    headline: string;
    combined: string;
    delta: string;
  }) => void | Promise<void>;
  onHeadline?: (headline: string | null) => void | Promise<void>;
  onTextDelta?: (text: string) => void | Promise<void>;
}

export interface RunSingleInteractionStepResult {
  aborted: boolean;
  interactionId: string | null;
  expiredFallbackUsed: boolean;
  functionCalls: ExtractedFunctionCall[];
  usage: InteractionStepUsage;
}

export async function runSingleInteractionStep(
  params: RunSingleInteractionStepParams,
): Promise<RunSingleInteractionStepResult> {
  const {
    interactionsClient,
    model,
    systemInstruction,
    tools = [],
    toolChoice,
    effort = DEFAULT_CHAT_EFFORT,
    signal,
  } = params;
  const effectiveEffort = normalizeEffortForModel(model, effort);

  let currentPrevId = params.previousInteractionId;
  let currentInput = params.input;
  let latestInteractionId = currentPrevId ?? null;
  let expiredFallbackUsed = false;
  let retriedExpired = false;

  const buildRequestPayload = (
    prevId: string | undefined,
    inputPayload: Interactions.CreateModelInteractionParamsStreaming['input'],
  ): Interactions.CreateModelInteractionParamsStreaming => ({
    model,
    input: inputPayload,
    ...(systemInstruction ? { system_instruction: systemInstruction } : {}),
    store: true,
    stream: true,
    ...(tools.length > 0 ? { tools } : {}),
    ...(prevId ? { previous_interaction_id: prevId } : {}),
    generation_config: {
      thinking_summaries: 'auto',
      ...(effectiveEffort !== 'auto' ? { thinking_level: effectiveEffort } : {}),
      ...(tools.length > 0 && toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    },
  });

  while (true) {
    const thoughtByStepIndex = new Map<number, string>();
    const pendingCallsByIndex = new Map<number, PendingFunctionCallAcc>();
    let completedSteps: Interactions.Step[] | undefined;
    let completedUsage: Interactions.Usage | undefined;
    let emittedAnyEventInAttempt = false;
    let stepFunctionCalls: ExtractedFunctionCall[] = [];

    try {
      const stream = await interactionsClient.create(
        buildRequestPayload(currentPrevId, currentInput),
        { maxRetries: 0, fetchOptions: { signal } },
      );

      for await (const rawEvent of stream) {
        if (signal.aborted) {
          return {
            aborted: true,
            interactionId: latestInteractionId,
            expiredFallbackUsed,
            functionCalls: [],
            usage: { promptTokens: 0, outputTokens: 0 },
          };
        }

        const event = rawEvent as Interactions.InteractionSSEEvent & {
          event_type: string;
          index?: number;
          step?: Interactions.Step;
          delta?: Record<string, unknown>;
          interaction?: {
            id?: string;
            status?: string;
            steps?: Interactions.Step[];
            usage?: Interactions.Usage;
          };
          error?: { code?: string | number; message?: string };
        };

        if (event.event_type === 'interaction.created') {
          if (event.interaction?.id) {
            latestInteractionId = event.interaction.id;
          }
          continue;
        }

        if (event.event_type === 'interaction.status_update') {
          const statusInteractionId = (event as { interaction_id?: unknown }).interaction_id;
          if (typeof statusInteractionId === 'string' && statusInteractionId) {
            latestInteractionId = statusInteractionId;
          }
          continue;
        }

        if (event.event_type === 'error') {
          const err = new Error(event.error?.message || 'Gemini interaction stream failed.');
          (err as Error & { code?: unknown }).code = event.error?.code;
          throw err;
        }

        if (event.event_type === 'step.start' && event.step) {
          await params.onFirstModelEvent?.();
          const idx = event.index ?? 0;
          if (event.step.type === 'function_call') {
            pendingCallsByIndex.set(idx, {
              id: event.step.id,
              name: event.step.name,
              initialArgs:
                event.step.arguments && typeof event.step.arguments === 'object'
                  ? (event.step.arguments as Record<string, unknown>)
                  : {},
              argChunks: '',
            });
          } else if (event.step.type === 'thought') {
            await params.onThoughtStart?.();
          }
          continue;
        }

        if (event.event_type === 'step.delta' && event.delta) {
          await params.onFirstModelEvent?.();
          const idx = event.index ?? 0;
          const deltaType = event.delta.type;

          if (deltaType === 'thought_summary') {
            const contentObj = event.delta.content as { text?: string } | string | undefined;
            const deltaText =
              typeof contentObj === 'string'
                ? contentObj
                : typeof contentObj?.text === 'string'
                  ? contentObj.text
                  : typeof event.delta.text === 'string'
                    ? event.delta.text
                    : '';
            if (deltaText) {
              emittedAnyEventInAttempt = true;
              const combined = (thoughtByStepIndex.get(idx) ?? '') + deltaText;
              thoughtByStepIndex.set(idx, combined);
              const headline = extractThoughtHeadline(combined) ?? 'Thinking…';
              if (/^\s*\*\*[^*]+\*\*/.test(combined)) {
                await params.onHeadline?.(headline);
              }
              await params.onThoughtDelta?.({
                headline,
                combined,
                delta: deltaText,
              });
            }
            continue;
          }

          if (deltaType === 'text') {
            const chunk = typeof event.delta.text === 'string' ? event.delta.text : '';
            if (chunk) {
              emittedAnyEventInAttempt = true;
              await params.onTextDelta?.(chunk);
            }
            continue;
          }

          if (deltaType === 'arguments_delta') {
            const pending = pendingCallsByIndex.get(idx);
            if (pending && typeof event.delta.arguments === 'string') {
              pending.argChunks += event.delta.arguments;
            }
            continue;
          }
        }

        if (event.event_type === 'step.stop') {
          const idx = event.index ?? 0;
          const accumulatedThought = thoughtByStepIndex.get(idx);
          if (accumulatedThought) {
            await params.onHeadline?.(extractThoughtHeadline(accumulatedThought));
          }
          continue;
        }

        if (event.event_type === 'interaction.completed') {
          await params.onFirstModelEvent?.();
          if (event.interaction?.id) {
            latestInteractionId = event.interaction.id;
          }
          completedSteps = event.interaction?.steps;
          completedUsage = event.interaction?.usage;
          continue;
        }
      }

      for (const [, text] of thoughtByStepIndex) {
        await params.onHeadline?.(extractThoughtHeadline(text));
      }

      if (completedSteps && completedSteps.length > 0) {
        for (const s of completedSteps) {
          if (s.type === 'thought' && Array.isArray(s.summary)) {
            for (const item of s.summary) {
              if (
                item &&
                typeof item === 'object' &&
                'text' in item &&
                typeof item.text === 'string'
              ) {
                await params.onHeadline?.(extractThoughtHeadline(item.text));
              }
            }
          }
        }

        const completedFnCalls = completedSteps.filter(
          (s): s is Interactions.FunctionCallStep => s.type === 'function_call',
        );
        if (completedFnCalls.length > 0) {
          stepFunctionCalls = completedFnCalls.map((fn) => ({
            id: fn.id,
            name: fn.name,
            arguments:
              fn.arguments && typeof fn.arguments === 'object'
                ? (fn.arguments as Record<string, unknown>)
                : {},
          }));
        }

        // Fallback when model_output text was only present on `interaction.completed.steps`
        if (!emittedAnyEventInAttempt && stepFunctionCalls.length === 0) {
          for (const s of completedSteps) {
            if (s.type === 'model_output' && Array.isArray(s.content)) {
              for (const part of s.content) {
                if (
                  part &&
                  typeof part === 'object' &&
                  part.type === 'text' &&
                  typeof part.text === 'string' &&
                  part.text
                ) {
                  await params.onTextDelta?.(part.text);
                }
              }
            }
          }
        }
      }

      if (stepFunctionCalls.length === 0 && pendingCallsByIndex.size > 0) {
        stepFunctionCalls = [...pendingCallsByIndex.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, pending]) => {
            let parsedArgs = pending.initialArgs;
            if (pending.argChunks.trim()) {
              try {
                const parsed = JSON.parse(pending.argChunks);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  parsedArgs = parsed as Record<string, unknown>;
                }
              } catch {
                // Keep initialArgs if delta JSON was partial
              }
            }
            return {
              id: pending.id,
              name: pending.name,
              arguments: parsedArgs,
            };
          });
      }

      const usage: InteractionStepUsage = {
        promptTokens: completedUsage?.total_input_tokens ?? 0,
        outputTokens: completedUsage?.total_output_tokens ?? 0,
        ...(typeof completedUsage?.total_cached_tokens === 'number'
          ? { cachedTokens: completedUsage.total_cached_tokens }
          : {}),
        ...(typeof completedUsage?.total_thought_tokens === 'number'
          ? { reasoningTokens: completedUsage.total_thought_tokens }
          : {}),
      };

      return {
        aborted: false,
        interactionId: latestInteractionId,
        expiredFallbackUsed,
        functionCalls: stepFunctionCalls,
        usage,
      };
    } catch (err) {
      if (isAbortError(err, signal)) {
        return {
          aborted: true,
          interactionId: latestInteractionId,
          expiredFallbackUsed,
          functionCalls: [],
          usage: { promptTokens: 0, outputTokens: 0 },
        };
      }

      if (
        !retriedExpired &&
        Boolean(currentPrevId) &&
        !emittedAnyEventInAttempt &&
        params.buildExpiredFallbackInput &&
        isExpiredInteractionError(err)
      ) {
        retriedExpired = true;
        expiredFallbackUsed = true;
        currentPrevId = undefined;
        latestInteractionId = null;
        currentInput = params.buildExpiredFallbackInput();
        continue;
      }

      throw err;
    }
  }
}

function toGeminiThinkingLevel(effort: ChatEffortLevel): ThinkingLevel | undefined {
  switch (effort) {
    case 'minimal':
      return ThinkingLevel.MINIMAL;
    case 'low':
      return ThinkingLevel.LOW;
    case 'medium':
      return ThinkingLevel.MEDIUM;
    case 'high':
      return ThinkingLevel.HIGH;
    case 'auto':
    default:
      return undefined;
  }
}

export interface StreamingContentTurnMessage {
  role: 'user' | 'model';
  text: string;
}

export interface RunStreamingContentStepParams {
  contentStreamClient: ChatContentStreamClient;
  model: string;
  contents?: ReadonlyArray<StreamingContentTurnMessage>;
  rawContents?: Content[];
  functionDeclarations?: FunctionDeclaration[];
  systemInstruction?: string;
  effort?: ChatEffortLevel;
  signal: AbortSignal;
  onFirstModelEvent?: () => void | Promise<void>;
  onThoughtStart?: () => void | Promise<void>;
  onThoughtDelta?: (info: {
    headline: string;
    combined: string;
    delta: string;
  }) => void | Promise<void>;
  onHeadline?: (headline: string | null) => void | Promise<void>;
  onTextDelta?: (text: string) => void | Promise<void>;
}

export interface RunStreamingContentStepResult {
  aborted: boolean;
  functionCalls: ExtractedFunctionCall[];
  usage: InteractionStepUsage;
}

export async function runStreamingContentStep(
  params: RunStreamingContentStepParams,
): Promise<RunStreamingContentStepResult> {
  const {
    contentStreamClient,
    model,
    contents = [],
    rawContents,
    functionDeclarations,
    systemInstruction,
    effort = DEFAULT_CHAT_EFFORT,
    signal,
  } = params;
  const effectiveEffort = normalizeEffortForModel(model, effort);
  const thinkingLevel = toGeminiThinkingLevel(effectiveEffort);

  const formattedContents: Content[] = rawContents
    ? [...rawContents]
    : contents.map((entry) => ({
        role: entry.role,
        parts: [{ text: entry.text }],
      }));

  let thoughtStarted = false;
  let combinedThought = '';
  let promptTokens = 0;
  let outputTokens = 0;
  let cachedTokens: number | undefined;
  let reasoningTokens: number | undefined;
  const stepFunctionCalls: ExtractedFunctionCall[] = [];

  try {
    const stream = await contentStreamClient.generateContentStream({
      model,
      contents: formattedContents,
      config: {
        ...(systemInstruction ? { systemInstruction } : {}),
        ...(functionDeclarations && functionDeclarations.length > 0
          ? { tools: [{ functionDeclarations }] }
          : {}),
        abortSignal: signal,
        thinkingConfig: {
          includeThoughts: true,
          ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
        },
      },
    });

    for await (const chunk of stream) {
      if (signal.aborted) {
        return {
          aborted: true,
          functionCalls: [],
          usage: { promptTokens: 0, outputTokens: 0 },
        };
      }

      if (chunk.usageMetadata) {
        if (typeof chunk.usageMetadata.promptTokenCount === 'number') {
          promptTokens = chunk.usageMetadata.promptTokenCount;
        }
        if (typeof chunk.usageMetadata.candidatesTokenCount === 'number') {
          outputTokens = chunk.usageMetadata.candidatesTokenCount;
        }
        if (typeof chunk.usageMetadata.cachedContentTokenCount === 'number') {
          cachedTokens = chunk.usageMetadata.cachedContentTokenCount;
        }
        if (typeof chunk.usageMetadata.thoughtsTokenCount === 'number') {
          reasoningTokens = chunk.usageMetadata.thoughtsTokenCount;
        }
      }

      const parts = chunk.candidates?.[0]?.content?.parts;
      if (!Array.isArray(parts)) continue;

      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;

        if (
          part.functionCall &&
          typeof part.functionCall.name === 'string' &&
          part.functionCall.name
        ) {
          await params.onFirstModelEvent?.();
          const callId =
            typeof part.functionCall.id === 'string' && part.functionCall.id
              ? part.functionCall.id
              : `call_${stepFunctionCalls.length + 1}_${part.functionCall.name}`;
          const callArgs =
            part.functionCall.args &&
            typeof part.functionCall.args === 'object' &&
            !Array.isArray(part.functionCall.args)
              ? (part.functionCall.args as Record<string, unknown>)
              : {};
          const signature =
            typeof part.thoughtSignature === 'string' && part.thoughtSignature
              ? part.thoughtSignature
              : undefined;
          stepFunctionCalls.push({
            id: callId,
            name: part.functionCall.name,
            arguments: callArgs,
            ...(signature ? { signature } : {}),
          });
        }

        const partText = typeof part.text === 'string' ? part.text : '';
        if (!partText) continue;

        await params.onFirstModelEvent?.();

        if (part.thought === true) {
          if (!thoughtStarted) {
            thoughtStarted = true;
            await params.onThoughtStart?.();
          }
          if (/^\s*\*\*[^*]+\*\*/.test(partText)) {
            combinedThought = partText;
          } else {
            combinedThought += partText;
          }
          const headline = extractThoughtHeadline(combinedThought) ?? 'Thinking…';
          if (/^\s*\*\*[^*]+\*\*/.test(combinedThought)) {
            await params.onHeadline?.(headline);
          }
          await params.onThoughtDelta?.({
            headline,
            combined: combinedThought,
            delta: partText,
          });
        } else {
          await params.onTextDelta?.(partText);
        }
      }
    }

    if (combinedThought) {
      await params.onHeadline?.(extractThoughtHeadline(combinedThought));
    }

    return {
      aborted: false,
      functionCalls: stepFunctionCalls,
      usage: {
        promptTokens,
        outputTokens,
        ...(cachedTokens !== undefined ? { cachedTokens } : {}),
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
      },
    };
  } catch (err) {
    if (isAbortError(err, signal)) {
      return {
        aborted: true,
        functionCalls: [],
        usage: { promptTokens: 0, outputTokens: 0 },
      };
    }
    throw err;
  }
}
