/**
 * Host-side `postMessage` relay for `window.studio.ai.generate(...)`.
 *
 * Accepts inference requests strictly from the active preview iframe whose
 * `event.source` matches `getContentWindow()` and whose `event.origin` matches
 * `getPreviewOrigin()`. Forwards validated requests to
 * `POST /api/v1/prototypes/[id]/inference` using the caller's signed-in session
 * fetch function and replies exclusively to the preview iframe's exact origin.
 *
 * Pure TypeScript (no Node or Firebase SDK imports) so it runs in browser
 * bundles and Bun unit tests without shims.
 */

import {
  PROTOTYPE_INFERENCE_TIMEOUT_MS,
  PrototypeInferenceValidationError,
  parsePrototypeInferenceRequest,
  type PrototypeInferenceResponse,
} from './inference';

export const STUDIO_AI_REQUEST_CHANNEL = 'mdmedia.prototype-studio-ai-request';
export const STUDIO_AI_RESPONSE_CHANNEL = 'mdmedia.prototype-studio-ai-response';

/** Default client-side relay timeout, slightly longer than the 30s server limit so HTTP 504 wins cleanly. */
export const STUDIO_AI_HOST_TIMEOUT_MS = PROTOTYPE_INFERENCE_TIMEOUT_MS + 2_000;

/** Default guest-side `window.studio.ai.generate` timeout (embedded in preview script). */
export const STUDIO_AI_GUEST_TIMEOUT_MS = PROTOTYPE_INFERENCE_TIMEOUT_MS + 5_000;

export const STUDIO_AI_PREVIEW_ONLY_MESSAGE =
  'Inference works only in the Studio preview.';

const MAX_IN_FLIGHT_REQUESTS = 16;

export interface StudioBridgeMessageHost {
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

export interface StudioBridgeTargetWindow {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface StudioAiResponseErrorPayload {
  code: string;
  message: string;
  status?: number;
}

export type StudioAiResponseEnvelope =
  | {
      channel: typeof STUDIO_AI_RESPONSE_CHANNEL;
      requestId: string;
      ok: true;
      data: PrototypeInferenceResponse;
    }
  | {
      channel: typeof STUDIO_AI_RESPONSE_CHANNEL;
      requestId: string;
      ok: false;
      error: StudioAiResponseErrorPayload;
    };

export interface AttachStudioAiRelayOptions {
  /** URL path for the inference endpoint (e.g. `/api/v1/prototypes/<id>/inference`). */
  endpoint: string;
  /** Returns the current preview iframe's `contentWindow`. */
  getContentWindow: () => StudioBridgeTargetWindow | null | undefined;
  /** Returns the expected exact origin of the preview iframe (e.g. `http://ctr-3000.localhost:3103`). */
  getPreviewOrigin: () => string | null | undefined;
  /** Session-authenticated `fetch` implementation used to call `POST /inference`. */
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  /** Override host `window` event target for unit tests. */
  hostWindow?: StudioBridgeMessageHost;
  /** Override relay timeout in ms for deterministic tests. */
  timeoutMs?: number;
  /** Optional hook to surface bridge errors or diagnostics if needed. */
  onError?: (error: StudioAiResponseErrorPayload) => void;
}

export interface StudioAiHostRelay {
  dispose(): void;
  inFlightCount(): number;
}

function defaultErrorForStatus(status: number): { code: string; message: string } {
  switch (status) {
    case 400:
      return { code: 'invalid_inference_request', message: 'Invalid inference request.' };
    case 401:
      return { code: 'unauthenticated', message: 'Please sign in to Studio to use inference.' };
    case 403:
      return { code: 'forbidden', message: 'Not authorized to run inference for this prototype.' };
    case 404:
      return { code: 'prototype_not_found', message: 'Prototype was not found.' };
    case 422:
      return { code: 'inference_blocked', message: 'The inference request could not be completed.' };
    case 429:
      return {
        code: 'rate_limited',
        message: 'Too many inference requests. Wait a moment and try again.',
      };
    case 499:
      return { code: 'inference_aborted', message: 'Inference request was aborted.' };
    case 504:
      return { code: 'inference_timeout', message: 'Inference timed out before completing.' };
    default:
      return {
        code: 'inference_failed',
        message: `Inference request failed (HTTP ${status}).`,
      };
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidTargetOrigin(origin: string | null | undefined): origin is string {
  if (typeof origin !== 'string') return false;
  const trimmed = origin.trim();
  return trimmed.length > 0 && trimmed !== 'null' && trimmed !== '*';
}

function postReply(
  target: StudioBridgeTargetWindow,
  targetOrigin: string,
  envelope: StudioAiResponseEnvelope,
): void {
  try {
    target.postMessage(envelope, targetOrigin);
  } catch {
    // Ignore failure if the iframe navigated away or closed.
  }
}

/**
 * Installs a host-side `message` listener that relays `window.studio.ai.generate`
 * calls from the preview iframe to `POST /api/v1/prototypes/[id]/inference`.
 */
export function attachStudioAiHostRelay(options: AttachStudioAiRelayOptions): StudioAiHostRelay {
  const hostWindow: StudioBridgeMessageHost | null =
    options.hostWindow ?? (typeof window !== 'undefined' ? window : null);
  const timeoutMs = Math.max(1, options.timeoutMs ?? STUDIO_AI_HOST_TIMEOUT_MS);
  const inFlight = new Map<string, AbortController>();
  let disposed = false;

  const handleRequest = async (
    requestId: string,
    rawPayload: unknown,
    targetWindow: StudioBridgeTargetWindow,
    targetOrigin: string,
  ): Promise<void> => {
    const replyError = (error: StudioAiResponseErrorPayload) => {
      options.onError?.(error);
      if (disposed) return;
      // Never leak a late response into a different iframe instance or origin.
      if (options.getContentWindow() !== targetWindow) return;
      if (options.getPreviewOrigin() !== targetOrigin) return;
      postReply(targetWindow, targetOrigin, {
        channel: STUDIO_AI_RESPONSE_CHANNEL,
        requestId,
        ok: false,
        error,
      });
    };

    if (!isPlainRecord(rawPayload)) {
      replyError({
        code: 'invalid_inference_request',
        message: 'Inference payload must be a JSON object with a `prompt` string.',
        status: 400,
      });
      return;
    }

    let validated;
    try {
      validated = parsePrototypeInferenceRequest(rawPayload);
    } catch (err) {
      if (err instanceof PrototypeInferenceValidationError) {
        replyError({ code: err.code, message: err.message, status: 400 });
        return;
      }
      replyError({
        code: 'invalid_inference_request',
        message: err instanceof Error ? err.message : 'Invalid inference request.',
        status: 400,
      });
      return;
    }

    if (inFlight.has(requestId)) {
      return;
    }
    if (inFlight.size >= MAX_IN_FLIGHT_REQUESTS) {
      replyError({
        code: 'too_many_concurrent_requests',
        message: 'Too many inference requests are already in flight.',
        status: 429,
      });
      return;
    }

    const controller = new AbortController();
    inFlight.set(requestId, controller);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const requestBody: Record<string, unknown> = {
        prompt: validated.prompt,
        ...(validated.system !== undefined ? { system: validated.system } : {}),
        ...(validated.json ? { json: true } : {}),
        model: validated.model,
      };
      const fetchPromise = options.fetchImpl(options.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });
      // Also guard against fetch implementations that ignore AbortSignal.
      const timeoutRace = new Promise<never>((_, reject) => {
        const onAbort = () => {
          reject(new Error(timedOut ? 'timeout' : 'aborted'));
        };
        if (controller.signal.aborted) {
          onAbort();
          return;
        }
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });
      fetchPromise.catch(() => {});

      const response = await Promise.race([fetchPromise, timeoutRace]);
      if (disposed) return;

      if (!response.ok) {
        const fallback = defaultErrorForStatus(response.status);
        let code = fallback.code;
        let message = fallback.message;
        const parsedBody = await response.json().catch(() => null);
        if (isPlainRecord(parsedBody) && isPlainRecord(parsedBody.error)) {
          if (typeof parsedBody.error.code === 'string' && parsedBody.error.code.trim()) {
            code = parsedBody.error.code.trim();
          }
          if (typeof parsedBody.error.message === 'string' && parsedBody.error.message.trim()) {
            message = parsedBody.error.message.trim().slice(0, 400);
          }
        }
        replyError({ code, message, status: response.status });
        return;
      }

      const payload = await response.json().catch(() => null);
      if (
        !isPlainRecord(payload) ||
        typeof payload.text !== 'string' ||
        typeof payload.model !== 'string'
      ) {
        replyError({
          code: 'invalid_response',
          message: 'Studio returned an unexpected inference response.',
          status: 502,
        });
        return;
      }

      if (disposed) return;
      if (options.getContentWindow() !== targetWindow) return;
      if (options.getPreviewOrigin() !== targetOrigin) return;

      postReply(targetWindow, targetOrigin, {
        channel: STUDIO_AI_RESPONSE_CHANNEL,
        requestId,
        ok: true,
        data: {
          text: payload.text,
          model: payload.model as PrototypeInferenceResponse['model'],
        },
      });
    } catch (err) {
      if (disposed) return;
      if (timedOut) {
        replyError({
          code: 'inference_timeout',
          message: `Inference timed out after ${Math.max(1, Math.round(timeoutMs / 1000))} seconds.`,
          status: 504,
        });
        return;
      }
      if (controller.signal.aborted) {
        replyError({
          code: 'inference_aborted',
          message: 'Inference request was aborted.',
          status: 499,
        });
        return;
      }
      const message =
        err instanceof Error && err.message
          ? `Could not reach Studio inference service: ${err.message.slice(0, 200)}`
          : 'Could not reach Studio inference service.';
      replyError({ code: 'network_error', message, status: 502 });
    } finally {
      clearTimeout(timer);
      inFlight.delete(requestId);
    }
  };

  const onMessage = (event: MessageEvent) => {
    if (disposed) return;
    const iframeWindow = options.getContentWindow();
    const expectedOrigin = options.getPreviewOrigin();
    if (!iframeWindow || !isValidTargetOrigin(expectedOrigin)) return;
    // Strict source and origin checks: ignore messages from any other frame or origin.
    if (event.source !== iframeWindow) return;
    if (event.origin !== expectedOrigin) return;

    const data = event.data;
    if (!isPlainRecord(data) || data.channel !== STUDIO_AI_REQUEST_CHANNEL) return;
    const requestId = typeof data.requestId === 'string' ? data.requestId.trim() : '';
    if (!requestId || requestId.length > 128) return;

    void handleRequest(requestId, data.payload, iframeWindow, expectedOrigin);
  };

  hostWindow?.addEventListener('message', onMessage);

  return {
    inFlightCount() {
      return inFlight.size;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      hostWindow?.removeEventListener('message', onMessage);
      for (const controller of inFlight.values()) {
        controller.abort();
      }
      inFlight.clear();
    },
  };
}
