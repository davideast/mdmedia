/**
 * Host-side `postMessage` bridge for `window.studio.state`.
 *
 * Subscribes once to the prototype's `state` documents (via an injected
 * listener seam so tests need no Firebase SDK), caches entries, answers
 * guest `get` calls directly from the cache once the initial snapshot arrives,
 * pushes live snapshot changes into the preview iframe, and relays `set` and
 * `delete` writes to `/api/v1/prototypes/[id]/state/[key]`.
 *
 * Every incoming message is validated strictly against both
 * `event.source === iframeWindow` and `event.origin === expectedOrigin`, and
 * outgoing frames target `expectedOrigin` exclusively (never `'*'`).
 *
 * Pure TypeScript with no Node or Firebase SDK imports.
 */

import {
  PrototypeStateValidationError,
  STUDIO_STATE_SOURCE_HEADER,
  assertValidStateKey,
  validateAndSerializeStateValue,
  type PrototypeStateEntry,
} from './state';
import type {
  StudioBridgeMessageHost,
  StudioBridgeTargetWindow,
} from './studio-ai-bridge';

export const STUDIO_STATE_REQUEST_CHANNEL = 'mdmedia.prototype-studio-state-request';
export const STUDIO_STATE_RESPONSE_CHANNEL = 'mdmedia.prototype-studio-state-response';
export const STUDIO_STATE_SYNC_CHANNEL = 'mdmedia.prototype-studio-state-sync';

export const STUDIO_STATE_PREVIEW_ONLY_MESSAGE =
  'State works only in the Studio preview.';

export const STUDIO_STATE_HOST_TIMEOUT_MS = 15_000;
const MAX_IN_FLIGHT_REQUESTS = 32;

export interface StudioStateResponseErrorPayload {
  code: string;
  message: string;
  status?: number;
  currentVersion?: number;
}

export interface AttachStudioStateBridgeOptions {
  /** Base API path for the prototype (e.g. `/api/v1/prototypes/<id>`). */
  apiPath: string;
  /** Returns the active preview iframe's `contentWindow`. */
  getContentWindow: () => StudioBridgeTargetWindow | null | undefined;
  /** Returns the expected exact origin of the preview iframe. */
  getPreviewOrigin: () => string | null | undefined;
  /** Session-authenticated `fetch` implementation used for `PUT` / `DELETE` (and fallback `GET`). */
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
  /**
   * Subscribes to the prototype's `state` collection and calls `onEntries` with
   * the full set of current entries on every snapshot. Returns unsubscribe fn.
   */
  subscribeEntries: (onEntries: (entries: readonly PrototypeStateEntry[]) => void) => () => void;
  /** Override host `window` event target for unit tests. */
  hostWindow?: StudioBridgeMessageHost;
  /** Override timeout for waiting on the initial snapshot / HTTP writes in ms. */
  timeoutMs?: number;
}

export interface StudioStateHostBridge {
  /** Current cached entries keyed by state key. */
  getCachedEntries(): PrototypeStateEntry[];
  /** Whether the initial Firestore snapshot has arrived. */
  hasInitialSnapshot(): boolean;
  /** Stops the listener, aborts in-flight calls, and removes message handling. */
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

function entryKeySignature(entry: PrototypeStateEntry): string {
  return `${entry.version}:${entry.updatedAt}:${entry.updatedBy}:${JSON.stringify(entry.value)}`;
}

function defaultErrorForStatus(status: number): { code: string; message: string } {
  switch (status) {
    case 400:
      return { code: 'invalid_state_request', message: 'Invalid state request.' };
    case 401:
      return { code: 'unauthenticated', message: 'Please sign in to Studio to use prototype state.' };
    case 403:
      return { code: 'forbidden', message: 'Not authorized to access prototype state.' };
    case 404:
      return { code: 'prototype_not_found', message: 'Prototype or state key not found.' };
    case 409:
      return { code: 'state_version_conflict', message: 'State entry version conflict.' };
    case 413:
      return { code: 'state_value_too_large', message: 'State value exceeds the 64 KB limit.' };
    case 429:
      return { code: 'rate_limited', message: 'State write rate limit exceeded. Try again shortly.' };
    default:
      return { code: 'state_failed', message: 'Prototype state request failed.' };
  }
}

async function readErrorPayload(res: Response): Promise<StudioStateResponseErrorPayload> {
  const fallback = defaultErrorForStatus(res.status);
  try {
    const body = (await res.json()) as {
      error?: { code?: unknown; message?: unknown; currentVersion?: unknown };
    } | null;
    const err = body?.error;
    if (err && typeof err === 'object') {
      const payload: StudioStateResponseErrorPayload = {
        code: typeof err.code === 'string' && err.code.trim() ? err.code.trim() : fallback.code,
        message:
          typeof err.message === 'string' && err.message.trim()
            ? err.message.trim()
            : fallback.message,
        status: res.status,
      };
      if (typeof err.currentVersion === 'number') {
        payload.currentVersion = err.currentVersion;
      }
      return payload;
    }
  } catch {
    // Non-JSON error response; fall back to status default.
  }
  return { ...fallback, status: res.status };
}

export function attachStudioStateHostBridge(
  options: AttachStudioStateBridgeOptions,
): StudioStateHostBridge {
  const host: StudioBridgeMessageHost =
    options.hostWindow ?? (typeof window !== 'undefined' ? window : {
      addEventListener() {},
      removeEventListener() {},
    });
  const timeoutMs = Math.max(25, options.timeoutMs ?? STUDIO_STATE_HOST_TIMEOUT_MS);

  const cache = new Map<string, PrototypeStateEntry>();
  const signatures = new Map<string, string>();
  const readyWaiters: Array<() => void> = [];
  const activeControllers = new Set<AbortController>();
  let snapshotLoaded = false;
  let inFlight = 0;
  let disposed = false;

  const postToPreview = (payload: unknown): void => {
    if (disposed) return;
    const targetWindow = options.getContentWindow();
    const targetOrigin = options.getPreviewOrigin();
    if (!targetWindow || !isValidTargetOrigin(targetOrigin)) return;
    try {
      targetWindow.postMessage(payload, targetOrigin);
    } catch {
      // Ignore postMessage failure if iframe navigated mid-flight.
    }
  };

  const replyOk = (requestId: string, data: unknown): void => {
    postToPreview({
      channel: STUDIO_STATE_RESPONSE_CHANNEL,
      requestId,
      ok: true,
      data,
    });
  };

  const replyErr = (requestId: string, error: StudioStateResponseErrorPayload): void => {
    postToPreview({
      channel: STUDIO_STATE_RESPONSE_CHANNEL,
      requestId,
      ok: false,
      error,
    });
  };

  const pushFullSnapshot = (): void => {
    const entries = [...cache.values()].sort((a, b) => a.key.localeCompare(b.key));
    postToPreview({
      channel: STUDIO_STATE_SYNC_CHANNEL,
      kind: 'snapshot',
      entries,
    });
  };

  const flushReadyWaiters = (): void => {
    while (readyWaiters.length > 0) {
      const waiter = readyWaiters.shift();
      waiter?.();
    }
  };

  const waitForInitialSnapshot = (): Promise<boolean> => {
    if (snapshotLoaded) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        const idx = readyWaiters.indexOf(onReady);
        if (idx >= 0) readyWaiters.splice(idx, 1);
        resolve(snapshotLoaded);
      }, Math.min(timeoutMs, 5_000));
      const onReady = () => {
        clearTimeout(timer);
        resolve(true);
      };
      readyWaiters.push(onReady);
    });
  };

  const applyServerEntryToCache = (entry: PrototypeStateEntry): void => {
    const nextSig = entryKeySignature(entry);
    const prev = cache.get(entry.key);
    // Avoid moving cache backwards if an older HTTP reply lands after a newer snapshot.
    if (prev && prev.version > entry.version) return;
    if (signatures.get(entry.key) === nextSig) return;
    cache.set(entry.key, entry);
    signatures.set(entry.key, nextSig);
  };

  const unsubscribe = options.subscribeEntries((incoming) => {
    if (disposed) return;
    const isFirst = !snapshotLoaded;
    const nextKeys = new Set<string>();
    const changed: PrototypeStateEntry[] = [];
    const removed: string[] = [];

    for (const entry of incoming) {
      if (!entry || typeof entry.key !== 'string') continue;
      nextKeys.add(entry.key);
      const sig = entryKeySignature(entry);
      if (signatures.get(entry.key) !== sig) {
        cache.set(entry.key, entry);
        signatures.set(entry.key, sig);
        changed.push(entry);
      }
    }

    for (const existingKey of [...cache.keys()]) {
      if (!nextKeys.has(existingKey)) {
        cache.delete(existingKey);
        signatures.delete(existingKey);
        removed.push(existingKey);
      }
    }

    snapshotLoaded = true;
    flushReadyWaiters();

    if (isFirst) {
      pushFullSnapshot();
      return;
    }

    for (const entry of changed) {
      postToPreview({
        channel: STUDIO_STATE_SYNC_CHANNEL,
        kind: 'upsert',
        entry,
      });
    }
    for (const key of removed) {
      postToPreview({
        channel: STUDIO_STATE_SYNC_CHANNEL,
        kind: 'delete',
        key,
      });
    }
  });

  const handleGet = async (requestId: string, rawKey: unknown): Promise<void> => {
    let key: string;
    try {
      key = assertValidStateKey(rawKey);
    } catch (error) {
      if (error instanceof PrototypeStateValidationError) {
        replyErr(requestId, { code: error.code, message: error.message, status: error.status });
        return;
      }
      throw error;
    }

    const ready = await waitForInitialSnapshot();
    if (disposed) return;
    if (ready) {
      const hit = cache.get(key);
      replyOk(requestId, hit ? { exists: true, entry: hit } : { exists: false });
      return;
    }

    // Fallback direct fetch if listener has not emitted its initial snapshot yet.
    const controller = new AbortController();
    activeControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await options.fetchImpl(
        `${options.apiPath}/state/${encodeURIComponent(key)}`,
        { method: 'GET', signal: controller.signal },
      );
      if (disposed) return;
      if (res.status === 404) {
        replyOk(requestId, { exists: false });
        return;
      }
      if (!res.ok) {
        replyErr(requestId, await readErrorPayload(res));
        return;
      }
      const entry = (await res.json()) as PrototypeStateEntry;
      applyServerEntryToCache(entry);
      replyOk(requestId, { exists: true, entry });
    } catch (error) {
      if (disposed) return;
      const aborted = controller.signal.aborted;
      replyErr(requestId, {
        code: aborted ? 'state_timeout' : 'state_failed',
        message: aborted
          ? 'Timed out reading prototype state.'
          : error instanceof Error && error.message
            ? error.message
            : 'Could not read prototype state.',
      });
    } finally {
      clearTimeout(timer);
      activeControllers.delete(controller);
    }
  };

  const handleSet = async (
    requestId: string,
    rawKey: unknown,
    rawValue: unknown,
    rawIfVersion: unknown,
  ): Promise<void> => {
    let key: string;
    let value: unknown;
    let ifVersion: number | undefined;
    try {
      key = assertValidStateKey(rawKey);
      value = validateAndSerializeStateValue(rawValue).value;
      if (rawIfVersion !== undefined) {
        if (
          typeof rawIfVersion !== 'number' ||
          !Number.isInteger(rawIfVersion) ||
          rawIfVersion < 0
        ) {
          throw new PrototypeStateValidationError(
            400,
            'invalid_state_request',
            'ifVersion must be a non-negative integer.',
          );
        }
        ifVersion = rawIfVersion;
      }
    } catch (error) {
      if (error instanceof PrototypeStateValidationError) {
        replyErr(requestId, { code: error.code, message: error.message, status: error.status });
        return;
      }
      throw error;
    }

    const controller = new AbortController();
    activeControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const payload: Record<string, unknown> = { value };
      if (ifVersion !== undefined) payload.ifVersion = ifVersion;
      const res = await options.fetchImpl(
        `${options.apiPath}/state/${encodeURIComponent(key)}`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            [STUDIO_STATE_SOURCE_HEADER]: 'prototype',
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        },
      );
      if (disposed) return;
      if (!res.ok) {
        replyErr(requestId, await readErrorPayload(res));
        return;
      }
      const entry = (await res.json()) as PrototypeStateEntry;
      applyServerEntryToCache(entry);
      replyOk(requestId, { entry });
    } catch (error) {
      if (disposed) return;
      const aborted = controller.signal.aborted;
      replyErr(requestId, {
        code: aborted ? 'state_timeout' : 'state_failed',
        message: aborted
          ? 'Timed out saving prototype state.'
          : error instanceof Error && error.message
            ? error.message
            : 'Could not save prototype state.',
      });
    } finally {
      clearTimeout(timer);
      activeControllers.delete(controller);
    }
  };

  const handleDelete = async (requestId: string, rawKey: unknown): Promise<void> => {
    let key: string;
    try {
      key = assertValidStateKey(rawKey);
    } catch (error) {
      if (error instanceof PrototypeStateValidationError) {
        replyErr(requestId, { code: error.code, message: error.message, status: error.status });
        return;
      }
      throw error;
    }

    const controller = new AbortController();
    activeControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await options.fetchImpl(
        `${options.apiPath}/state/${encodeURIComponent(key)}`,
        { method: 'DELETE', signal: controller.signal },
      );
      if (disposed) return;
      if (!res.ok && res.status !== 204) {
        replyErr(requestId, await readErrorPayload(res));
        return;
      }
      cache.delete(key);
      signatures.delete(key);
      replyOk(requestId, { deleted: true });
    } catch (error) {
      if (disposed) return;
      const aborted = controller.signal.aborted;
      replyErr(requestId, {
        code: aborted ? 'state_timeout' : 'state_failed',
        message: aborted
          ? 'Timed out deleting prototype state.'
          : error instanceof Error && error.message
            ? error.message
            : 'Could not delete prototype state.',
      });
    } finally {
      clearTimeout(timer);
      activeControllers.delete(controller);
    }
  };

  const onMessage = (event: MessageEvent): void => {
    if (disposed) return;
    const expectedWindow = options.getContentWindow();
    const expectedOrigin = options.getPreviewOrigin();
    if (!expectedWindow || !isValidTargetOrigin(expectedOrigin)) return;
    if (event.source !== (expectedWindow as unknown)) return;
    if (event.origin !== expectedOrigin) return;

    const data = event.data;
    if (!isPlainRecord(data) || data.channel !== STUDIO_STATE_REQUEST_CHANNEL) return;

    const op = typeof data.op === 'string' ? data.op : '';
    if (op === 'ready') {
      if (snapshotLoaded) pushFullSnapshot();
      return;
    }

    const requestId = typeof data.requestId === 'string' ? data.requestId.trim() : '';
    if (!requestId || requestId.length > 128) return;

    if (inFlight >= MAX_IN_FLIGHT_REQUESTS) {
      replyErr(requestId, {
        code: 'too_many_state_requests',
        message: 'Too many concurrent state requests are in flight.',
        status: 429,
      });
      return;
    }

    inFlight += 1;
    const done = () => {
      inFlight = Math.max(0, inFlight - 1);
    };

    if (op === 'get') {
      void handleGet(requestId, data.key).finally(done);
    } else if (op === 'set') {
      void handleSet(requestId, data.key, data.value, data.ifVersion).finally(done);
    } else if (op === 'delete') {
      void handleDelete(requestId, data.key).finally(done);
    } else {
      replyErr(requestId, {
        code: 'invalid_state_request',
        message: `Unsupported state operation "${op}".`,
        status: 400,
      });
      done();
    }
  };

  host.addEventListener('message', onMessage);

  return {
    getCachedEntries() {
      return [...cache.values()].sort((a, b) => a.key.localeCompare(b.key));
    },
    hasInitialSnapshot() {
      return snapshotLoaded;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      host.removeEventListener('message', onMessage);
      for (const controller of activeControllers) {
        controller.abort();
      }
      activeControllers.clear();
      flushReadyWaiters();
      try {
        unsubscribe();
      } catch {
        // Ignore listener teardown errors
      }
    },
  };
}
