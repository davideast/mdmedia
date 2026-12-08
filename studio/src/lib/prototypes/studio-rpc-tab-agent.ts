/**
 * Host-side RPC tab lifecycle manager.
 *
 * Coordinates three responsibilities for a single open Studio prototype tab:
 * 1. Periodic session heartbeats (`POST .../rpc/session`) carrying the preview
 *    iframe's registered RPC method list so callers know the tab is live and
 *    can keep a persisted method manifest across offline sessions (`probed`).
 * 2. Sequential FIFO queue draining from a live Firestore listener on
 *    `prototypes/{id}/rpcCalls`, waiting until the preview has answered
 *    `rpc.list` and registered each call's method before claiming it (`POST
 *    .../claim`), executing inside the claim lease over `postMessage`, and
 *    posting the result (`POST .../result`).
 * 3. Immediate best-effort keepalive disconnect when the tab unmounts or closes
 *    so external agents observe `online: false` right away.
 *
 * Pure browser-compatible TypeScript with injected Firebase/fetch seams so all
 * ordering, readiness, grace expiry, racing, and cleanup paths can be unit-tested
 * without a browser or network.
 */

import {
  PROTOTYPE_RPC_BUILTIN_LIST,
  PROTOTYPE_RPC_CLAIM_LEASE_MS,
  PROTOTYPE_RPC_HEARTBEAT_INTERVAL_MS,
  type PrototypeRpcCallStatus,
  type PrototypeRpcMethodDescriptor,
} from './rpc';
import { StudioRpcBridgeError, type StudioRpcHostBridge } from './studio-rpc-bridge';

/** Wait up to 15s after first `rpc.list` probe before failing calls whose method never registers. */
export const PROTOTYPE_RPC_MISSING_METHOD_GRACE_MS = 15_000;

export interface ObservedRpcCallDoc {
  id: string;
  method: string;
  params: Record<string, unknown>;
  status: PrototypeRpcCallStatus;
  createdAt?: number;
  expiresAt: number;
}

export interface PrototypeRpcTabAgentOptions {
  /** Base API path for the prototype (e.g. `/api/v1/prototypes/<id>`). */
  apiPath: string;
  /** Unique identifier for this open browser tab/session. */
  tabId?: string;
  /** Host-side `postMessage` bridge connected to the preview iframe. */
  bridge: Pick<StudioRpcHostBridge, 'listMethods' | 'call' | 'getLastKnownMethods'>;
  /** Retrieves the current user's Firebase ID token (returns null if signed out). */
  getIdToken: () => Promise<string | null>;
  /**
   * Subscribes to the prototype's `rpcCalls` collection and pushes snapshots
   * into `onCalls`. Returns the unsubscribe function.
   */
  subscribeCalls: (onCalls: (calls: readonly ObservedRpcCallDoc[]) => void) => () => void;
  /** Fetch implementation (defaults to global `fetch`). */
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  /** Interval between heartbeats in ms (defaults to 10s, well inside the 30s TTL). */
  heartbeatIntervalMs?: number;
  /** Debounce delay for coalescing back-to-back `register()` updates (defaults to 120ms). */
  methodChangeDebounceMs?: number;
  /** Timeout for probing `rpc.list` during heartbeat (defaults to 2s). */
  listProbeTimeoutMs?: number;
  /** Grace window before a queued call for an unregistered method fails as `rpc_method_not_found`. */
  missingMethodGraceMs?: number;
  /** Claim lease duration safety cap in ms (defaults to `PROTOTYPE_RPC_CLAIM_LEASE_MS`). */
  claimLeaseMs?: number;
  /** Clock function for checking expiry/grace timers (defaults to `Date.now`). */
  now?: () => number;
}

export interface PrototypeRpcTabAgent {
  readonly tabId: string;
  /** Immediately requests a coalesced heartbeat with an updated method list. */
  notifyMethodsChanged(methods: readonly PrototypeRpcMethodDescriptor[]): void;
  /** Manually sends one heartbeat cycle (returns `true` if posted successfully). */
  sendHeartbeat(): Promise<boolean>;
  /** Best-effort synchronous keepalive disconnect for `pagehide` / `beforeunload`. */
  sendDisconnectKeepalive(): void;
  /** Stops heartbeats, detaches the listener, and sends disconnect. */
  dispose(): void;
}

function generateTabId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `tab_${crypto.randomUUID().replaceAll('-', '').slice(0, 20)}`;
  }
  return `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sortCallsOldestFirst(calls: readonly ObservedRpcCallDoc[]): ObservedRpcCallDoc[] {
  return [...calls].sort((a, b) => {
    const ca = typeof a.createdAt === 'number' && Number.isFinite(a.createdAt) ? a.createdAt : 0;
    const cb = typeof b.createdAt === 'number' && Number.isFinite(b.createdAt) ? b.createdAt : 0;
    if (ca !== cb) return ca - cb;
    return a.id.localeCompare(b.id);
  });
}

export function createPrototypeRpcTabAgent(
  options: PrototypeRpcTabAgentOptions,
): PrototypeRpcTabAgent {
  const tabId = options.tabId?.trim() || generateTabId();
  const fetchFn =
    options.fetchImpl ?? ((url: string, init: RequestInit) => fetch(url, init));
  const heartbeatIntervalMs = Math.max(
    10,
    options.heartbeatIntervalMs ?? PROTOTYPE_RPC_HEARTBEAT_INTERVAL_MS,
  );
  const methodChangeDebounceMs = Math.max(
    0,
    options.methodChangeDebounceMs ?? 120,
  );
  const listProbeTimeoutMs = Math.max(10, options.listProbeTimeoutMs ?? 2_000);
  const missingMethodGraceMs = Math.max(
    0,
    options.missingMethodGraceMs ?? PROTOTYPE_RPC_MISSING_METHOD_GRACE_MS,
  );
  const claimLeaseMs = Math.max(1_000, options.claimLeaseMs ?? PROTOTYPE_RPC_CLAIM_LEASE_MS);
  const now = options.now ?? Date.now;

  const sessionUrl = `${options.apiPath}/rpc/session`;
  const handledOrSeenIds = new Set<string>();
  const latestPendingById = new Map<string, ObservedRpcCallDoc>();
  let latestMethods: PrototypeRpcMethodDescriptor[] = options.bridge.getLastKnownMethods();
  let registeredNames = new Set<string>(latestMethods.map((m) => m.name));
  let firstReadyAt: number | null = null;
  let cachedToken: string | null = null;
  let disposed = false;
  let disconnectedSent = false;
  let draining = false;
  let drainRequested = false;
  let emptyProbeStreak = 0;
  let pendingHeartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  const activeAbortController = new AbortController();

  const markMethods = (methods: readonly PrototypeRpcMethodDescriptor[], ready: boolean): void => {
    latestMethods = [...methods];
    registeredNames = new Set(methods.map((m) => m.name));
    if (ready && firstReadyAt === null) {
      firstReadyAt = now();
    }
  };

  const resolveToken = async (): Promise<string | null> => {
    try {
      const token = await options.getIdToken();
      if (token) {
        cachedToken = token;
        return token;
      }
      return null;
    } catch {
      return null;
    }
  };

  const clearGraceTimer = () => {
    if (graceTimer !== null) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
  };

  const scheduleGraceRetry = (delayMs: number) => {
    if (disposed || graceTimer !== null) return;
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (!disposed) void pumpQueue();
    }, Math.max(5, delayMs));
  };

  const isMethodReady = (method: string): boolean =>
    method === PROTOTYPE_RPC_BUILTIN_LIST || registeredNames.has(method);

  const claimAndPostMissingMethod = async (doc: ObservedRpcCallDoc): Promise<void> => {
    if (disposed) return;
    handledOrSeenIds.add(doc.id);
    latestPendingById.delete(doc.id);

    const token = await resolveToken();
    if (!token || disposed) return;

    const claimUrl = `${options.apiPath}/rpc/calls/${encodeURIComponent(doc.id)}/claim`;
    const claimRes = await fetchFn(claimUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ tabId }),
      signal: activeAbortController.signal,
    }).catch(() => null);
    if (!claimRes || !claimRes.ok || disposed) return;
    const claimBody = (await claimRes.json().catch(() => null)) as { claimed?: boolean } | null;
    if (!claimBody || claimBody.claimed !== true) return;

    const resultToken = (await resolveToken()) ?? token;
    const resultUrl = `${options.apiPath}/rpc/calls/${encodeURIComponent(doc.id)}/result`;
    await fetchFn(resultUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resultToken}`,
      },
      body: JSON.stringify({
        tabId,
        ok: false,
        error: {
          code: 'rpc_method_not_found',
          message: `RPC method "${doc.method}" was not registered by this prototype.`,
        },
      }),
    }).catch(() => {});
  };

  const executeSingleCall = async (doc: ObservedRpcCallDoc): Promise<void> => {
    if (disposed) return;
    if (doc.status !== 'pending') return;
    if (typeof doc.expiresAt === 'number' && doc.expiresAt <= now()) {
      latestPendingById.delete(doc.id);
      return;
    }
    if (handledOrSeenIds.has(doc.id)) return;
    handledOrSeenIds.add(doc.id);
    latestPendingById.delete(doc.id);

    try {
      const token = await resolveToken();
      if (!token || disposed) return;

      const claimUrl = `${options.apiPath}/rpc/calls/${encodeURIComponent(doc.id)}/claim`;
      const claimRes = await fetchFn(claimUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ tabId }),
        signal: activeAbortController.signal,
      });

      if (!claimRes.ok) {
        // 409 already claimed by another tab, 410 expired, 404 deleted: do NOT execute.
        return;
      }

      const claimBody = (await claimRes.json().catch(() => null)) as {
        claimed?: boolean;
        call?: {
          method?: string;
          params?: Record<string, unknown>;
          leaseExpiresAt?: number | null;
          expiresAt?: number;
        };
      } | null;

      if (!claimBody || claimBody.claimed !== true) return;

      const method =
        typeof claimBody.call?.method === 'string' ? claimBody.call.method : doc.method;
      const params = isPlainRecord(claimBody.call?.params)
        ? claimBody.call.params
        : isPlainRecord(doc.params)
          ? doc.params
          : {};

      const leaseDeadline =
        typeof claimBody.call?.leaseExpiresAt === 'number' &&
        Number.isFinite(claimBody.call.leaseExpiresAt)
          ? claimBody.call.leaseExpiresAt
          : now() + claimLeaseMs;
      const leaseSafetyBudget = Math.max(500, leaseDeadline - now() - 1_000);
      const execTimeoutMs = Math.max(500, Math.min(claimLeaseMs - 1_000, leaseSafetyBudget));

      let resultPayload:
        | { tabId: string; ok: true; result: unknown }
        | { tabId: string; ok: false; error: { code: string; message: string } };

      try {
        const result = await options.bridge.call(method, params, {
          timeoutMs: execTimeoutMs,
          signal: activeAbortController.signal,
        });
        resultPayload = { tabId, ok: true, result };
      } catch (err) {
        const code =
          err instanceof StudioRpcBridgeError ? err.code : 'rpc_handler_error';
        const message =
          err instanceof Error && err.message
            ? err.message
            : 'Prototype RPC handler threw an error.';
        resultPayload = { tabId, ok: false, error: { code, message } };
      }

      if (disposed) return;
      const resultToken = (await resolveToken()) ?? token;
      const resultUrl = `${options.apiPath}/rpc/calls/${encodeURIComponent(doc.id)}/result`;
      await fetchFn(resultUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${resultToken}`,
        },
        body: JSON.stringify(resultPayload),
      }).catch(() => {});
    } catch {
      // Suppress transient claim/network failure; server handles expiry/lease automatically.
    }
  };

  const pumpQueue = async (): Promise<void> => {
    if (disposed || firstReadyAt === null) return;
    if (draining) {
      drainRequested = true;
      return;
    }
    draining = true;
    try {
      while (!disposed) {
        drainRequested = false;
        const at = now();
        const queued: ObservedRpcCallDoc[] = [];
        for (const [id, doc] of latestPendingById.entries()) {
          if (handledOrSeenIds.has(id) || doc.status !== 'pending') {
            latestPendingById.delete(id);
            continue;
          }
          if (typeof doc.expiresAt === 'number' && doc.expiresAt <= at) {
            latestPendingById.delete(id);
            continue;
          }
          queued.push(doc);
        }
        if (queued.length === 0) break;

        const ordered = sortCallsOldestFirst(queued);
        const head = ordered[0]!;

        if (isMethodReady(head.method)) {
          await executeSingleCall(head);
          continue;
        }

        // Method is not yet registered. Wait up to `missingMethodGraceMs` after the
        // preview first answered `rpc.list`, doing one last live probe before failing.
        const elapsed = at - firstReadyAt;
        if (elapsed < missingMethodGraceMs) {
          scheduleGraceRetry(missingMethodGraceMs - elapsed);
          break;
        }

        try {
          const fresh = await options.bridge.listMethods({
            timeoutMs: listProbeTimeoutMs,
            signal: activeAbortController.signal,
          });
          markMethods(fresh, true);
        } catch {
          // Keep current registry if probe fails transiently.
        }
        if (disposed) break;

        if (isMethodReady(head.method)) {
          await executeSingleCall(head);
          continue;
        }

        await claimAndPostMissingMethod(head);
      }
    } finally {
      draining = false;
      if (drainRequested && !disposed) {
        drainRequested = false;
        void pumpQueue();
      }
    }
  };

  const postSession = async (
    methods: readonly PrototypeRpcMethodDescriptor[],
    probed: boolean,
  ): Promise<boolean> => {
    if (disposed) return false;
    const token = await resolveToken();
    if (!token || disposed) return false;
    try {
      const res = await fetchFn(sessionUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ tabId, methods, probed }),
        signal: activeAbortController.signal,
      });
      if (res.ok) {
        disconnectedSent = false;
      }
      return res.ok;
    } catch {
      return false;
    }
  };

  const sendHeartbeat = async (): Promise<boolean> => {
    if (disposed) return false;
    let probed = false;
    let answered = false;
    try {
      const liveMethods = await options.bridge.listMethods({
        timeoutMs: listProbeTimeoutMs,
        signal: activeAbortController.signal,
      });
      answered = true;
      markMethods(liveMethods, true);
      if (liveMethods.length > 0) {
        emptyProbeStreak = 0;
        probed = true;
      } else {
        // Avoid wiping a saved manifest on the very first boot heartbeat before
        // the prototype's React effect registers its methods.
        emptyProbeStreak += 1;
        probed = emptyProbeStreak >= 2;
      }
    } catch {
      // Keep last known methods if preview iframe hasn't finished booting yet.
      latestMethods = options.bridge.getLastKnownMethods();
      probed = false;
    }
    if (disposed) return false;
    const ok = await postSession(latestMethods, probed);
    if (answered && !disposed) {
      void pumpQueue();
    }
    return ok;
  };

  const unsubscribeCalls = options.subscribeCalls((calls) => {
    if (disposed) return;
    // Prune handled IDs no longer present in the live snapshot when collection shrinks.
    if (handledOrSeenIds.size > 128 && !draining) {
      const currentIds = new Set(calls.map((c) => c.id));
      for (const seenId of [...handledOrSeenIds]) {
        if (!currentIds.has(seenId)) handledOrSeenIds.delete(seenId);
      }
    }
    const activeIds = new Set<string>();
    const at = now();
    for (const call of calls) {
      if (call.status !== 'pending') continue;
      if (typeof call.expiresAt === 'number' && call.expiresAt <= at) continue;
      activeIds.add(call.id);
      if (!handledOrSeenIds.has(call.id)) {
        latestPendingById.set(call.id, call);
      }
    }
    // Drop pending calls removed or canceled remotely before they were claimed.
    for (const oldId of [...latestPendingById.keys()]) {
      if (!activeIds.has(oldId)) latestPendingById.delete(oldId);
    }
    if (latestPendingById.size > 0 && firstReadyAt !== null) {
      void pumpQueue();
    }
  });

  const sendDisconnectKeepalive = () => {
    if (disconnectedSent || !cachedToken) return;
    disconnectedSent = true;
    try {
      void fetchFn(sessionUrl, {
        method: 'POST',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cachedToken}`,
        },
        body: JSON.stringify({ tabId, disconnect: true }),
      }).catch(() => {});
    } catch {
      // Best-effort during page unload
    }
  };

  // Start initial heartbeat and periodic timer
  void sendHeartbeat();
  heartbeatInterval = setInterval(() => {
    void sendHeartbeat();
  }, heartbeatIntervalMs);

  return {
    tabId,
    notifyMethodsChanged(methods) {
      if (disposed) return;
      clearGraceTimer();
      markMethods(methods, true);
      emptyProbeStreak = methods.length === 0 ? 2 : 0;
      if (pendingHeartbeatTimer !== null) {
        clearTimeout(pendingHeartbeatTimer);
      }
      pendingHeartbeatTimer = setTimeout(() => {
        pendingHeartbeatTimer = null;
        if (disposed) return;
        void postSession(latestMethods, true);
      }, methodChangeDebounceMs);
      if (latestPendingById.size > 0) {
        void pumpQueue();
      }
    },
    sendHeartbeat,
    sendDisconnectKeepalive,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearGraceTimer();
      if (pendingHeartbeatTimer !== null) {
        clearTimeout(pendingHeartbeatTimer);
        pendingHeartbeatTimer = null;
      }
      if (heartbeatInterval !== null) {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
      }
      activeAbortController.abort();
      try {
        unsubscribeCalls();
      } catch {
        // Ignore unsubscribe error
      }
      sendDisconnectKeepalive();
    },
  };
}
