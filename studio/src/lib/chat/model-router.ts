/**
 * Auto model routing for Studio Chat.
 *
 * When a person picks "Auto", the server asks the Gemini Decisions API two
 * closed questions about the latest user message and maps the answers to a chat
 * model. The Decisions model only chooses; the reply still comes from a normal
 * chat model.
 *
 * Everything here is pure TypeScript on Web APIs (`fetch`, `AbortController`),
 * so it runs unchanged in Node, Bun and the browser. The API key and the
 * `fetch` implementation are passed in by the caller.
 */

import {
  AUTO_CHAT_MODEL,
  type ChatModelName,
  type ChatRoutingAnswers,
  type ChatRoutingFallbackReason,
  type ChatRoutingRecord,
  type ChatRoutingTier,
} from './types';

export const ROUTING_DECISION_MODEL = 'gemini-decision-1';

/** Routing must never noticeably delay a turn; past this the default model is used. */
export const ROUTING_TIMEOUT_MS = 800;

/** Longer messages are truncated before routing to keep the call small and fast. */
export const ROUTING_MAX_MESSAGE_CHARS = 4_000;

const DECISIONS_BASE_URL = 'https://generativelanguage.googleapis.com';
const REASONING_QUESTION = 'reasoning';
const TOOLS_QUESTION = 'needs_tools';

// ---------------------------------------------------------------------------
// Decisions API wire shapes (the subset routing uses)
// ---------------------------------------------------------------------------

export interface ScoreDecisionQuestion {
  type: 'score';
  instructions: string;
  /** Ordered levels; index `i` is numeric level `i`. */
  criteria: string[];
}

export interface NoulDecisionQuestion {
  type: 'noul';
  instructions: string;
  criteria?: { true_description?: string; false_description?: string };
}

export type DecisionQuestion = ScoreDecisionQuestion | NoulDecisionQuestion;

export interface DecisionsRequest {
  model: string;
  input: string;
  questions: Record<string, DecisionQuestion>;
}

export interface DecisionsResponse {
  answers?: Record<string, Record<string, unknown> | undefined>;
  /**
   * Present instead of `answers` when the request was refused with HTTP 400.
   * A code in `DECISIONS_BLOCK_CODES` means input safety filters blocked it.
   */
  error?: { code?: string; message?: string };
  /** When `block_reason` is set the input was blocked and no answers are returned. */
  prompt_feedback?: { block_reason?: string; block_reason_message?: string };
}

/** Error codes the API returns when input safety filters block a request. */
export const DECISIONS_BLOCK_CODES: readonly string[] = [
  'safety',
  'prohibited_content',
  'blocklist',
  'image_safety',
  'content_blocked',
];

function isBlockedResponse(response: DecisionsResponse): boolean {
  return (
    Boolean(response.prompt_feedback?.block_reason) ||
    (typeof response.error?.code === 'string' && DECISIONS_BLOCK_CODES.includes(response.error.code))
  );
}

/** The network boundary. Tests pass a fake; production passes a fetch-backed client. */
export interface ChatDecisionsClient {
  create(request: DecisionsRequest, options: { signal: AbortSignal }): Promise<DecisionsResponse>;
}

export interface FetchDecisionsClientOptions {
  apiKey: string;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}

export function createFetchDecisionsClient(options: FetchDecisionsClientOptions): ChatDecisionsClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url = `${(options.baseUrl ?? DECISIONS_BASE_URL).replace(/\/+$/, '')}/v1beta/decisions`;
  return {
    async create(request, { signal }) {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          'x-goog-api-key': options.apiKey,
        },
        body: JSON.stringify(request),
        signal,
      });
      if (response.status === 400) {
        // A blocked input is reported as a 400 with an error code, not as answers.
        const body = (await response.json().catch(() => null)) as DecisionsResponse | null;
        if (body && isBlockedResponse(body)) return body;
      }
      if (!response.ok) {
        throw new Error(`Decisions request failed with HTTP ${response.status}`);
      }
      return (await response.json()) as DecisionsResponse;
    },
  };
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

/** Where the message was sent. Each surface has its own wording for the questions. */
export type ChatRoutingSurface = 'chat' | 'prototype';

/** What routing is allowed to see: the latest message, not the thread. */
export interface ChatRoutingInput {
  text: string;
  /** Kinds of the Studio items attached to the message, e.g. `narration`, `tree-doc`. */
  referenceKinds: readonly string[];
  slashCommand: string | null;
  /** Defaults to `chat`. The prototype builder always works with tools. */
  surface?: ChatRoutingSurface;
}

const SURFACE_WORDING: Record<
  ChatRoutingSurface,
  { context: string[]; reasoningCriteria: string[] }
> = {
  chat: {
    context: [
      'A person sent this message to the assistant inside a media studio application.',
      'The studio holds their narrations, videos, images, music, sound effects, video analyses, storyboards and document trees.',
    ],
    reasoningCriteria: [
      'Light: a greeting or thanks, a quick factual or definitional question, or one simple action such as finding, opening or playing a single item.',
      'Ordinary: a normal request that takes some thought or a few steps, such as summarizing or explaining one item, drafting or rewriting a short passage, or creating one piece of media from a clear brief.',
      'Complex: analysis or planning with several steps, comparing or combining several items, long or careful writing, critique and restructuring, or work where a subtle mistake would matter.',
    ],
  },
  prototype: {
    context: [
      'A person sent this message to an assistant that builds and edits a small web app prototype by writing its code.',
      'The assistant reads and changes files in the app and can use items from the person\'s media studio.',
    ],
    reasoningCriteria: [
      'Light: a question about the app, or a tiny change such as editing text, a colour, spacing or a label.',
      'Ordinary: one contained feature or fix in an existing app, or a simple single-screen app from a clear brief.',
      'Complex: building an app with several features or screens, game or simulation logic, intricate state, a change across many files, or a bug whose cause is unclear.',
    ],
  },
};

/** Surfaces where every turn uses tools, so routing never goes below the tool floor. */
function surfaceRequiresTools(surface: ChatRoutingSurface | undefined): boolean {
  return surface === 'prototype';
}

export function buildRoutingRequest(input: ChatRoutingInput): DecisionsRequest {
  const text = input.text.trim().slice(0, ROUTING_MAX_MESSAGE_CHARS);
  const kinds = [...new Set(input.referenceKinds)];
  const wording = SURFACE_WORDING[input.surface ?? 'chat'];
  return {
    model: ROUTING_DECISION_MODEL,
    input: [
      ...wording.context,
      '',
      `Message: ${text || '(no text)'}`,
      `Attached studio items: ${kinds.length > 0 ? kinds.join(', ') : 'none'}`,
      `Slash command: ${input.slashCommand ? `/${input.slashCommand}` : 'none'}`,
    ].join('\n'),
    questions: {
      [REASONING_QUESTION]: {
        type: 'score',
        instructions:
          'Rate how much reasoning the assistant needs to respond to this message well.',
        criteria: wording.reasoningCriteria,
      },
      [TOOLS_QUESTION]: {
        type: 'noul',
        instructions:
          "Does responding to this message require the assistant to use studio tools: searching, reading, opening, playing, creating or changing the person's studio items?",
        criteria: {
          true_description:
            "The message asks about, refers to, or acts on the person's studio items or the view they have open, or asks for new media or a document to be made.",
          false_description:
            'The message can be answered from general knowledge or from the conversation alone.',
        },
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Policy: answers -> model
// ---------------------------------------------------------------------------

const TIER_ORDER: readonly ChatRoutingTier[] = ['light', 'ordinary', 'complex'];

/**
 * The whole routing policy. `gemini-4-carbon` and `gemini-3.8-flash` are
 * deliberately absent: Auto never selects them.
 */
export const ROUTING_POLICY: {
  readonly models: Readonly<Record<ChatRoutingTier, ChatModelName>>;
  /** Expected reasoning score (0..2) at or above which a message is at least this tier. */
  readonly minScore: Readonly<Record<Exclude<ChatRoutingTier, 'light'>, number>>;
  /** Lowest tier allowed when the message needs tools or carries a slash command. */
  readonly toolFloor: ChatRoutingTier;
  /** Probability of needing tools at or above which tools are assumed. */
  readonly toolsFromProbability: number;
  /** Below this confidence in the reasoning rating, routing falls back to the default model. */
  readonly minReasoningConfidence: number;
} = {
  models: {
    light: 'gemini-3.5-flash-lite',
    ordinary: 'gemini-4-hydrogen',
    complex: 'gemini-4-neon',
  },
  minScore: { ordinary: 0.5, complex: 1.35 },
  toolFloor: 'ordinary',
  toolsFromProbability: 0.4,
  minReasoningConfidence: 0.4,
};

/**
 * The model Auto uses when routing cannot answer: the operator's configured
 * model if there is one, otherwise the ordinary tier's model.
 */
export function routingFallbackModel(configuredModel: string | null | undefined): string {
  return configuredModel?.trim() || ROUTING_POLICY.models.ordinary;
}

export function tierFromReasoningScore(score: number): ChatRoutingTier {
  if (score >= ROUTING_POLICY.minScore.complex) return 'complex';
  if (score >= ROUTING_POLICY.minScore.ordinary) return 'ordinary';
  return 'light';
}

function higherTier(a: ChatRoutingTier, b: ChatRoutingTier): ChatRoutingTier {
  return TIER_ORDER.indexOf(a) >= TIER_ORDER.indexOf(b) ? a : b;
}

export type ChatModelChoice =
  | { model: ChatModelName; tier: ChatRoutingTier; toolsNeeded: boolean }
  | { fallbackReason: Extract<ChatRoutingFallbackReason, 'low_confidence'> };

/** Pure mapping from the router's answers to a model. */
export function chooseModelFromAnswers(
  answers: ChatRoutingAnswers,
  context: { slashCommand: string | null; toolsRequired?: boolean },
): ChatModelChoice {
  if (answers.reasoning.confidence < ROUTING_POLICY.minReasoningConfidence) {
    return { fallbackReason: 'low_confidence' };
  }
  const toolsNeeded =
    Boolean(context.slashCommand) ||
    Boolean(context.toolsRequired) ||
    answers.needsTools.probability >= ROUTING_POLICY.toolsFromProbability;
  const rated = tierFromReasoningScore(answers.reasoning.score);
  const tier = toolsNeeded ? higherTier(rated, ROUTING_POLICY.toolFloor) : rated;
  return { model: ROUTING_POLICY.models[tier], tier, toolsNeeded };
}

// ---------------------------------------------------------------------------
// Response
// ---------------------------------------------------------------------------

function unitInterval(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : null;
}

/**
 * Reads the two answers out of a Decisions response. Returns `'blocked'` when
 * the input was blocked, and `null` when the response is not usable.
 */
export function readRoutingAnswers(response: DecisionsResponse): ChatRoutingAnswers | 'blocked' | null {
  if (isBlockedResponse(response)) return 'blocked';
  const reasoning = response.answers?.[REASONING_QUESTION];
  const tools = response.answers?.[TOOLS_QUESTION];
  if (!reasoning || !tools) return null;

  const score = reasoning.score;
  const maxScore = TIER_ORDER.length - 1;
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > maxScore) {
    return null;
  }
  const reasoningConfidence = unitInterval(reasoning.confidence);
  const toolsProbability = unitInterval(tools.noul);
  const toolsConfidence = unitInterval(tools.confidence);
  if (reasoningConfidence === null || toolsProbability === null || toolsConfidence === null) {
    return null;
  }
  return {
    reasoning: { score, confidence: reasoningConfidence },
    needsTools: { probability: toolsProbability, confidence: toolsConfidence },
  };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export interface RouteChatModelParams {
  client: ChatDecisionsClient;
  input: ChatRoutingInput;
  /** Used whenever routing cannot produce a confident answer in time. */
  defaultModel: string;
  /** The turn's signal; aborting it cancels the routing call. */
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => number;
}

export interface ChatRoutingOutcome {
  model: string;
  routing: ChatRoutingRecord;
}

/**
 * Chooses a model for one user message. Never throws and never waits longer
 * than `timeoutMs`: any failure resolves to `defaultModel` with a reason.
 */
export async function routeChatModel(params: RouteChatModelParams): Promise<ChatRoutingOutcome> {
  const now = params.now ?? Date.now;
  const timeoutMs = params.timeoutMs ?? ROUTING_TIMEOUT_MS;
  const started = now();

  const fallback = (
    fallbackReason: ChatRoutingFallbackReason,
    answers: ChatRoutingAnswers | null = null,
  ): ChatRoutingOutcome => ({
    model: params.defaultModel,
    routing: {
      mode: AUTO_CHAT_MODEL,
      tier: null,
      toolsNeeded: null,
      answers,
      fallbackReason,
      latencyMs: Math.max(0, Math.round(now() - started)),
    },
  });

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (params.signal?.aborted) controller.abort();
  else params.signal?.addEventListener('abort', onOuterAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve('timeout');
    }, timeoutMs);
  });

  try {
    const request = buildRoutingRequest(params.input);
    const settled = await Promise.race([
      params.client.create(request, { signal: controller.signal }).then(
        (response) => ({ response }),
        () => 'error' as const,
      ),
      timedOut,
    ]);
    if (settled === 'timeout' || settled === 'error') return fallback(settled);

    const answers = readRoutingAnswers(settled.response);
    if (answers === 'blocked') return fallback('blocked');
    if (answers === null) return fallback('error');

    const choice = chooseModelFromAnswers(answers, {
      slashCommand: params.input.slashCommand,
      toolsRequired: surfaceRequiresTools(params.input.surface),
    });
    if ('fallbackReason' in choice) return fallback(choice.fallbackReason, answers);

    return {
      model: choice.model,
      routing: {
        mode: AUTO_CHAT_MODEL,
        tier: choice.tier,
        toolsNeeded: choice.toolsNeeded,
        answers,
        fallbackReason: null,
        latencyMs: Math.max(0, Math.round(now() - started)),
      },
    };
  } catch {
    return fallback('error');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    params.signal?.removeEventListener('abort', onOuterAbort);
  }
}
