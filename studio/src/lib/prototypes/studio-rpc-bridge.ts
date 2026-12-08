/**
 * Host-side `postMessage` bridge for `window.studio.rpc`.
 *
 * Allows the Studio host tab (and tests) to list and invoke RPC methods
 * registered inside the preview iframe over `postMessage`. Every incoming
 * message is checked strictly against both `event.source === iframeWindow`
 * and `event.origin === expectedOrigin`, and outgoing requests are directed
 * exclusively to `expectedOrigin` (never `'*'`).
 *
 * Pure TypeScript with no Node or Firebase SDK imports.
 */

import {
  MAX_PROTOTYPE_RPC_ERROR_MESSAGE_LENGTH,
  MAX_PROTOTYPE_RPC_METHODS,
  PROTOTYPE_RPC_BRIDGE_TIMEOUT_MS,
  PROTOTYPE_RPC_BUILTIN_LIST,
  PrototypeRpcValidationError,
  normalizeRpcMethodList,
  validateRpcParams,
  validateRpcResult,
  type PrototypeRpcMethodDescriptor,
} from './rpc';
import type {
  StudioBridgeMessageHost,
  StudioBridgeTargetWindow,
} from './studio-ai-bridge';

export const STUDIO_RPC_REQUEST_CHANNEL = 'mdmedia.prototype-studio-rpc-request';
export const STUDIO_RPC_RESPONSE_CHANNEL = 'mdmedia.prototype-studio-rpc-response';
export const STUDIO_RPC_CHANGED_CHANNEL = 'mdmedia.prototype-studio-rpc-changed';

export class StudioRpcBridgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'StudioRpcBridgeError';
  }
}

export interface CreateStudioRpcHostBridgeOptions {
  /** Returns the current preview iframe's `contentWindow`. */
  getContentWindow: () => StudioBridgeTargetWindow | null | undefined;
  /** Returns the expected exact origin of the preview iframe. */
  getPreviewOrigin: () => string | null | undefined;
  /** Override host `window` event target for unit tests. */
  hostWindow?: StudioBridgeMessageHost;
  /** Default call timeout in ms (defaults to 18s). */
  defaultTimeoutMs?: number;
  /** Invoked whenever the guest emits a method registry change event. */
  onMethodsChanged?: (methods: PrototypeRpcMethodDescriptor[]) => void;
}

export interface StudioRpcCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface StudioRpcHostBridge {
  /** Calls the built-in `rpc.list` method inside the preview iframe. */
  listMethods(options?: StudioRpcCallOptions): Promise<PrototypeRpcMethodDescriptor[]>;
  /** Invokes a named RPC method (or `rpc.list`) inside the preview iframe. */
  call(
    method: string,
    params?: Record<string, unknown>,
    options?: StudioRpcCallOptions,
  ): Promise<unknown>;
  /** Last normalized method list reported by the preview iframe. */
  getLastKnownMethods(): PrototypeRpcMethodDescriptor[];
  /** Rejects all in-flight calls and removes the `message` listener. */
  dispose(): void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidTargetOrigin(origin: string | null | undefined): origin is string {
  if (typeof origin !== 'string') return false;
  const trimmed = origin.trim();
  return trimmed.length > 0 && trimmed !== 'null' && trimmed !== '*';
}

interface PendingRpcCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupSignal: () => void;
}

export function createStudioRpcHostBridge(
  options: CreateStudioRpcHostBridgeOptions,
): StudioRpcHostBridge {
  const hostWindow: StudioBridgeMessageHost | null =
    options.hostWindow ?? (typeof window !== 'undefined' ? window : null);
  const defaultTimeoutMs = Math.max(
    1,
    options.defaultTimeoutMs ?? PROTOTYPE_RPC_BRIDGE_TIMEOUT_MS,
  );
  const pending = new Map<string, PendingRpcCall>();
  let lastKnownMethods: PrototypeRpcMethodDescriptor[] = [];
  let seq = 0;
  let disposed = false;

  const normalizeIncomingMethods = (raw: unknown): PrototypeRpcMethodDescriptor[] | null => {
    try {
      const normalized = normalizeRpcMethodList(raw);
      return normalized.slice(0, MAX_PROTOTYPE_RPC_METHODS);
    } catch {
      return null;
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
    if (!isPlainRecord(data)) return;

    if (data.channel === STUDIO_RPC_CHANGED_CHANNEL) {
      const next = normalizeIncomingMethods(data.methods);
      if (next !== null) {
        lastKnownMethods = next;
        options.onMethodsChanged?.(next);
      }
      return;
    }

    if (data.channel !== STUDIO_RPC_RESPONSE_CHANNEL) return;
    const requestId = typeof data.requestId === 'string' ? data.requestId : '';
    if (!requestId) return;
    const entry = pending.get(requestId);
    if (!entry) return;

    pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.cleanupSignal();

    if (data.ok === true) {
      try {
        const sanitized = validateRpcResult(data.result);
        entry.resolve(sanitized);
      } catch (err) {
        if (err instanceof PrototypeRpcValidationError) {
          entry.reject(new StudioRpcBridgeError(err.code, err.message));
        } else {
          entry.reject(
            new StudioRpcBridgeError(
              'rpc_invalid_result',
              'RPC handler returned an invalid JSON result.',
            ),
          );
        }
      }
      return;
    }

    const errObj = isPlainRecord(data.error) ? data.error : null;
    const code =
      errObj && typeof errObj.code === 'string' && errObj.code.trim()
        ? errObj.code.trim().slice(0, 64)
        : 'rpc_handler_error';
    const message =
      errObj && typeof errObj.message === 'string' && errObj.message.trim()
        ? errObj.message.trim().slice(0, MAX_PROTOTYPE_RPC_ERROR_MESSAGE_LENGTH)
        : 'Prototype RPC call failed.';
    entry.reject(new StudioRpcBridgeError(code, message));
  };

  hostWindow?.addEventListener('message', onMessage);

  const call = (
    method: string,
    params: Record<string, unknown> = {},
    callOptions: StudioRpcCallOptions = {},
  ): Promise<unknown> => {
    if (disposed) {
      return Promise.reject(
        new StudioRpcBridgeError('rpc_bridge_disposed', 'RPC bridge has been disposed.'),
      );
    }
    if (typeof method !== 'string' || !method.trim()) {
      return Promise.reject(
        new StudioRpcBridgeError('invalid_rpc_method', 'RPC method name must be a non-empty string.'),
      );
    }
    const cleanMethod = method.trim();

    if (callOptions.signal?.aborted) {
      return Promise.reject(
        new StudioRpcBridgeError('rpc_aborted', 'RPC call was aborted.'),
      );
    }

    const iframeWindow = options.getContentWindow();
    const expectedOrigin = options.getPreviewOrigin();
    if (!iframeWindow || !hostWindow || !isValidTargetOrigin(expectedOrigin)) {
      return Promise.reject(
        new StudioRpcBridgeError(
          'prototype_offline',
          'Live preview iframe window is not currently available.',
        ),
      );
    }

    let safeParams: Record<string, unknown>;
    try {
      safeParams = validateRpcParams(undefined, params);
    } catch (err) {
      if (err instanceof PrototypeRpcValidationError) {
        return Promise.reject(new StudioRpcBridgeError(err.code, err.message));
      }
      return Promise.reject(
        new StudioRpcBridgeError('invalid_rpc_params', 'RPC params must be a JSON object.'),
      );
    }

    const timeoutMs = Math.max(1, callOptions.timeoutMs ?? defaultTimeoutMs);
    const requestId = `srpc_${Date.now()}_${++seq}_${Math.random().toString(36).slice(2, 8)}`;

    return new Promise<unknown>((resolve, reject) => {
      const cleanupSignal = () => {
        if (callOptions.signal) {
          callOptions.signal.removeEventListener('abort', onAbort);
        }
      };

      const onAbort = () => {
        if (!pending.has(requestId)) return;
        pending.delete(requestId);
        clearTimeout(timer);
        cleanupSignal();
        reject(new StudioRpcBridgeError('rpc_aborted', 'RPC call was aborted.'));
      };

      const timer = setTimeout(() => {
        if (!pending.has(requestId)) return;
        pending.delete(requestId);
        cleanupSignal();
        reject(
          new StudioRpcBridgeError(
            'rpc_timeout',
            `Timed out waiting for prototype RPC method "${cleanMethod}".`,
          ),
        );
      }, timeoutMs);

      pending.set(requestId, { resolve, reject, timer, cleanupSignal });
      callOptions.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        iframeWindow.postMessage(
          {
            channel: STUDIO_RPC_REQUEST_CHANNEL,
            requestId,
            method: cleanMethod,
            params: safeParams,
          },
          expectedOrigin,
        );
      } catch (err) {
        pending.delete(requestId);
        clearTimeout(timer);
        cleanupSignal();
        reject(
          new StudioRpcBridgeError(
            'prototype_offline',
            err instanceof Error ? err.message : 'Failed to message preview iframe.',
          ),
        );
      }
    });
  };

  return {
    async listMethods(callOptions?: StudioRpcCallOptions): Promise<PrototypeRpcMethodDescriptor[]> {
      const result = await call(PROTOTYPE_RPC_BUILTIN_LIST, {}, callOptions);
      if (!isPlainRecord(result) || !Array.isArray(result.methods)) {
        throw new StudioRpcBridgeError(
          'rpc_invalid_result',
          'Built-in rpc.list returned an unexpected shape.',
        );
      }
      const normalized = normalizeRpcMethodList(result.methods);
      lastKnownMethods = normalized;
      return normalized;
    },
    call,
    getLastKnownMethods() {
      return lastKnownMethods.map((m) => ({
        name: m.name,
        description: m.description,
        params: {
          type: 'object',
          properties: m.params.properties ? { ...m.params.properties } : {},
          required: m.params.required ? [...m.params.required] : [],
          ...(typeof m.params.additionalProperties === 'boolean'
            ? { additionalProperties: m.params.additionalProperties }
            : {}),
        },
      }));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      hostWindow?.removeEventListener('message', onMessage);
      for (const [, entry] of pending) {
        clearTimeout(entry.timer);
        entry.cleanupSignal();
        entry.reject(new StudioRpcBridgeError('rpc_bridge_disposed', 'RPC bridge has been disposed.'));
      }
      pending.clear();
    },
  };
}
