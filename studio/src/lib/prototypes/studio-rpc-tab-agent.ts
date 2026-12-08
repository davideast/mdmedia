/**
 * Tab-side RPC lifecycle coordinator for an open Studio prototype tab.
 *
 * Orchestrates:
 * 1. Periodic session heartbeats (`POST .../rpc/session`) carrying the preview
 *    iframe's registered method list (`rpc.list`), plus debounced immediate
 *    updates whenever the guest calls `register()` / `unregister()`.
 * 2. Live handling of pending call records delivered by a Firestore listener
 *    port (`prototypes/{id}/rpcCalls`).
 * 3. Atomic claim via `POST .../rpc/calls/[callId]/claim`, executing the method
 *    over the host `StudioRpcHostBridge` only if this tab won the claim, and
 *    posting the outcome to `POST .../rpc/calls/[callId]/result`.
 * 4. Clean teardown on unmount/close: stops timers, detaches the listener, and
 *    sends `{ tabId, disconnect: true }` with `keepalive: true` so the last
 *    closed tab flips the prototype offline right away.
 *
 * Pure TypeScript with no Firebase SDK imports inside the core coordinator so
 * every transition is deterministically testable without network access.
 */

import {
  PROTOTYPE_RPC_BRIDGE_TIMEOUT_MS,
  PROTOTYPE_RPC_HEARTBEAT_INTERVAL_MS,
  type PrototypeRpcCallStatus,
  type PrototypeRpcMethodDescriptor,
} from './rpc';
import { StudioRpcBridgeError, type StudioRpcHostBridge } from './studio-rpc-bridge';

export interface ObservedRpcCallDoc {
  id: string;
  method: string;
  params: Record<string, unknown>;
  status: PrototypeRpcCallStatus;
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
  /** Clock function for checking `expiresAt` (defaults to `Date.now`). */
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
  const now = options.now ?? Date.now;

  const sessionUrl = `${options.apiPath}/rpc/session`;
  const claimedOrSeenIds = new Set<string>();
  let latestMethods: PrototypeRpcMethodDescriptor[] = options.bridge.getLastKnownMethods();
  let cachedToken: string | null = null;
  let disposed = false;
  let disconnectedSent = false;
  let inFlightCalls = 0;
  let emptyProbeStreak = 0;
  let pendingHeartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  const activeAbortController = new AbortController();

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
    try {
      const liveMethods = await options.bridge.listMethods({
        timeoutMs: listProbeTimeoutMs,
        signal: activeAbortController.signal,
      });
      latestMethods = liveMethods;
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
    return postSession(latestMethods, probed);
  };

  const handlePendingCall = async (doc: ObservedRpcCallDoc): Promise<void> => {
    if (disposed) return;
    if (doc.status !== 'pending') return;
    if (typeof doc.expiresAt === 'number' && doc.expiresAt <= now()) return;
    if (claimedOrSeenIds.has(doc.id)) return;
    claimedOrSeenIds.add(doc.id);

    inFlightCalls += 1;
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
      const expiresAt =
        typeof claimBody.call?.expiresAt === 'number' ? claimBody.call.expiresAt : doc.expiresAt;
      const remainingMs =
        typeof expiresAt === 'number' && Number.isFinite(expiresAt)
          ? Math.max(500, Math.min(PROTOTYPE_RPC_BRIDGE_TIMEOUT_MS, expiresAt - now()))
          : PROTOTYPE_RPC_BRIDGE_TIMEOUT_MS;

      let resultPayload:
        | { tabId: string; ok: true; result: unknown }
        | { tabId: string; ok: false; error: { code: string; message: string } };

      try {
        const result = await options.bridge.call(method, params, {
          timeoutMs: remainingMs,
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
      // Suppress transient claim/network failure; server expires call automatically.
    } finally {
      inFlightCalls = Math.max(0, inFlightCalls - 1);
    }
  };

  const unsubscribeCalls = options.subscribeCalls((calls) => {
    if (disposed) return;
    // Prune handled IDs no longer present in the live snapshot when collection shrinks.
    if (claimedOrSeenIds.size > 128 && inFlightCalls === 0) {
      const currentIds = new Set(calls.map((c) => c.id));
      for (const seenId of [...claimedOrSeenIds]) {
        if (!currentIds.has(seenId)) claimedOrSeenIds.delete(seenId);
      }
    }
    for (const call of calls) {
      if (call.status === 'pending' && !claimedOrSeenIds.has(call.id)) {
        void handlePendingCall(call);
      }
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
      latestMethods = [...methods];
      emptyProbeStreak = methods.length === 0 ? 2 : 0;
      if (pendingHeartbeatTimer !== null) {
        clearTimeout(pendingHeartbeatTimer);
      }
      pendingHeartbeatTimer = setTimeout(() => {
        pendingHeartbeatTimer = null;
        if (disposed) return;
        void postSession(latestMethods, true);
      }, methodChangeDebounceMs);
    },
    sendHeartbeat,
    sendDisconnectKeepalive,
    dispose() {
      if (disposed) return;
      disposed = true;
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
