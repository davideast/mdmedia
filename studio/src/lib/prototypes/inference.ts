/**
 * Shared validation, constants, and rate-limit port for prototype-initiated
 * text inference (`POST /api/v1/prototypes/[id]/inference` and
 * `window.studio.ai.generate`).
 *
 * Pure TypeScript with no Node, Firebase, or React imports so both browser
 * bundles and API routes can share the exact contract.
 */

export const PROTOTYPE_INFERENCE_MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
  'gemini-4-neon',
] as const;

export type PrototypeInferenceModel = (typeof PROTOTYPE_INFERENCE_MODELS)[number];

export const DEFAULT_PROTOTYPE_INFERENCE_MODEL: PrototypeInferenceModel = 'gemini-4-hydrogen';

/** Combined raw character limit across `prompt` and `system`. */
export const MAX_PROTOTYPE_INFERENCE_INPUT_CHARS = 16_000;

/** Fixed server-side token cap passed to `generateContentStream`. */
export const MAX_PROTOTYPE_INFERENCE_OUTPUT_TOKENS = 4_096;

/** Hard safety cap on returned response text length in characters. */
export const MAX_PROTOTYPE_INFERENCE_OUTPUT_CHARS = 32_000;

/** Server-side timeout for a single prototype inference request. */
export const PROTOTYPE_INFERENCE_TIMEOUT_MS = 30_000;

/** Sliding-window allowance: 30 calls per minute per prototype (per server process). */
export const PROTOTYPE_INFERENCE_RATE_LIMIT_PER_MINUTE = 30;
export const PROTOTYPE_INFERENCE_RATE_WINDOW_MS = 60_000;

export const PROTOTYPE_INFERENCE_ALLOWED_KEYS = new Set([
  'prompt',
  'system',
  'json',
  'model',
]);

export interface PrototypeInferenceRequest {
  prompt: string;
  system?: string;
  json: boolean;
  model: PrototypeInferenceModel;
}

export interface PrototypeInferenceResponse {
  text: string;
  model: PrototypeInferenceModel;
}

/**
 * Per-prototype rate-limiter port.
 *
 * Callers receive `0` when the call is permitted or a positive retry delay in
 * milliseconds when the prototype has exhausted its window allowance.
 */
export interface PrototypeInferenceRateLimiter {
  take(prototypeId: string): number;
}

export class PrototypeInferenceValidationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PrototypeInferenceValidationError';
  }
}

export function isPrototypeInferenceModel(value: unknown): value is PrototypeInferenceModel {
  return (
    typeof value === 'string' &&
    (PROTOTYPE_INFERENCE_MODELS as readonly string[]).includes(value)
  );
}

/**
 * Parses and validates the JSON body for `POST /api/v1/prototypes/[id]/inference`.
 *
 * Rejects unsupported models (including `gemini-4-carbon` and `gemini-3.8-flash`),
 * unexpected keys (such as tools or conversation state), non-string/empty prompts,
 * non-boolean `json` flags, and combined `prompt` + `system` length above 16,000 chars.
 */
export function parsePrototypeInferenceRequest(
  body: Record<string, unknown>,
): PrototypeInferenceRequest {
  const unknownKeys = Object.keys(body).filter(
    (key) => !PROTOTYPE_INFERENCE_ALLOWED_KEYS.has(key) && body[key] !== undefined,
  );
  if (unknownKeys.length > 0) {
    throw new PrototypeInferenceValidationError(
      'invalid_inference_request',
      `Unsupported field(s): ${unknownKeys.join(', ')}. Allowed fields are prompt, system, json, and model.`,
    );
  }

  if (typeof body.prompt !== 'string' || body.prompt.trim().length === 0) {
    throw new PrototypeInferenceValidationError(
      'invalid_inference_request',
      'Provide a non-empty string `prompt`.',
    );
  }
  const prompt = body.prompt;

  let system: string | undefined;
  if (body.system !== undefined && body.system !== null) {
    if (typeof body.system !== 'string') {
      throw new PrototypeInferenceValidationError(
        'invalid_inference_request',
        '`system` must be a string when provided.',
      );
    }
    if (body.system.length > 0) {
      system = body.system;
    }
  }

  const totalChars = prompt.length + (system?.length ?? 0);
  if (totalChars > MAX_PROTOTYPE_INFERENCE_INPUT_CHARS) {
    throw new PrototypeInferenceValidationError(
      'prompt_too_long',
      `Combined prompt and system length must be at most ${MAX_PROTOTYPE_INFERENCE_INPUT_CHARS} characters (got ${totalChars}).`,
    );
  }

  let json = false;
  if (body.json !== undefined) {
    if (typeof body.json !== 'boolean') {
      throw new PrototypeInferenceValidationError(
        'invalid_inference_request',
        '`json` must be true or false when provided.',
      );
    }
    json = body.json;
  }

  let model: PrototypeInferenceModel = DEFAULT_PROTOTYPE_INFERENCE_MODEL;
  if (body.model !== undefined && body.model !== null) {
    if (typeof body.model !== 'string' || !body.model.trim()) {
      throw new PrototypeInferenceValidationError(
        'unsupported_model',
        `Model must be one of ${PROTOTYPE_INFERENCE_MODELS.join(', ')}.`,
      );
    }
    const trimmedModel = body.model.trim();
    if (!isPrototypeInferenceModel(trimmedModel)) {
      throw new PrototypeInferenceValidationError(
        'unsupported_model',
        `Model "${trimmedModel}" is not allowed for prototype inference. Allowed models: ${PROTOTYPE_INFERENCE_MODELS.join(', ')}.`,
      );
    }
    model = trimmedModel;
  }

  return {
    prompt,
    ...(system !== undefined && system.trim().length > 0 ? { system } : {}),
    json,
    model,
  };
}
