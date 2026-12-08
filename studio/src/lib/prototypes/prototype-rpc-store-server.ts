/**
 * Server-side storage port and implementations (`FirestorePrototypeRpcStore`
 * and `InMemoryPrototypeRpcStore`) for live prototype RPC sessions and call
 * coordination.
 *
 * Collections under `prototypes/{id}`:
 * - `prototypes/{id}/rpcSessions/{tabId}` — per-tab heartbeat + method registry (TTL 30s)
 * - `prototypes/{id}/rpcCalls/{callId}`   — short-lived pending/claimed call records
 *
 * Security notes:
 * - Only the Admin SDK writes to these subcollections (Firestore rules deny
 *   all client writes; `rpcCalls` allows owner-only reads so tabs can listen live).
 * - Claiming a pending call is atomic (Firestore transaction / synchronous in-memory
 *   check-and-set) so two open tabs for the same prototype can never both run a call.
 * - Completed and expired call records are deleted immediately after their caller
 *   collects the outcome (or pruned opportunistically when stale) so `rpcCalls` does
 *   not accumulate unbounded documents.
 */

import { randomUUID } from 'node:crypto';
import { adminDb } from '../firebase-admin';
import {
  MAX_PROTOTYPE_RPC_ERROR_MESSAGE_LENGTH,
  PROTOTYPE_RPC_CALL_TIMEOUT_MS,
  PROTOTYPE_RPC_SESSION_TTL_MS,
  type PrototypeRpcCallRecord,
  type PrototypeRpcManifestRecord,
  type PrototypeRpcMethodDescriptor,
  type PrototypeRpcSessionRecord,
  validateRpcResult,
} from './rpc';

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const STALE_CALL_SWEEP_GRACE_MS = 60_000;
const FIRESTORE_POLL_INTERVAL_MS = 120;

export class PrototypeRpcStoreError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PrototypeRpcStoreError';
  }
}

export interface LivePrototypeRpcSessionView {
  prototypeId: string;
  tabId: string;
  methods: PrototypeRpcMethodDescriptor[];
  activeTabs: number;
  updatedAt: number;
  expiresAt: number;
}

export type PrototypeRpcClaimOutcome =
  | { claimed: true; call: PrototypeRpcCallRecord }
  | { claimed: false; reason: 'already_claimed' | 'expired' | 'completed'; status: string };

export type PrototypeRpcResultInput =
  | { ok: true; tabId: string; result: unknown }
  | { ok: false; tabId: string; errorCode: string; errorMessage: string };

export interface UpsertRpcSessionOptions {
  /**
   * Set `true` only when the heartbeat carries a live method list obtained from
   * a successful `rpc.list` probe or a `register()`/`unregister()` event inside
   * the preview iframe. Un-probed heartbeats refresh presence without wiping the
   * saved manifest.
   */
  probed?: boolean;
}

export interface PrototypeRpcStorePort {
  /** Refreshes a tab's live RPC heartbeat and advertised method descriptors. */
  upsertSession(
    uid: string,
    prototypeId: string,
    tabId: string,
    methods: PrototypeRpcMethodDescriptor[],
    options?: UpsertRpcSessionOptions,
  ): Promise<PrototypeRpcSessionRecord>;

  /** Returns the persisted last-known probed method manifest, or `null` if never probed. */
  getMethodManifest(
    uid: string,
    prototypeId: string,
  ): Promise<PrototypeRpcManifestRecord | null>;

  /** Counts unfinished (`pending` / non-expired or `claimed`) calls waiting on a prototype. */
  countQueuedCalls(uid: string, prototypeId: string): Promise<number>;

  /** Removes a tab's session immediately when the page unmounts or closes. */
  removeSession(uid: string, prototypeId: string, tabId: string): Promise<void>;

  /** Returns the freshest non-expired session for `prototypeId`, or `null` if offline. */
  getActiveSession(
    uid: string,
    prototypeId: string,
  ): Promise<LivePrototypeRpcSessionView | null>;

  /** Enqueues a pending RPC call document under `prototypes/{id}/rpcCalls/{callId}`. */
  createCall(
    uid: string,
    prototypeId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<PrototypeRpcCallRecord>;

  /** Atomically transitions a `pending` call to `claimed` for a single winning tab. */
  claimCall(
    uid: string,
    prototypeId: string,
    callId: string,
    tabId: string,
  ): Promise<PrototypeRpcClaimOutcome>;

  /** Records the terminal result (or error) from the tab that claimed `callId`. */
  completeCall(
    uid: string,
    prototypeId: string,
    callId: string,
    input: PrototypeRpcResultInput,
  ): Promise<PrototypeRpcCallRecord>;

  /** Reads a call record if present and owned by `uid`. */
  getCall(
    uid: string,
    prototypeId: string,
    callId: string,
  ): Promise<PrototypeRpcCallRecord | null>;

  /** Waits until a call reaches `completed` or `error`, or returns `null` on timeout/abort. */
  waitForCallOutcome(
    uid: string,
    prototypeId: string,
    callId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<PrototypeRpcCallRecord | null>;

  /** Deletes a completed or expired call document so the collection stays bounded. */
  deleteCall(uid: string, prototypeId: string, callId: string): Promise<void>;

  /** Lists active call IDs/records for a prototype (primarily diagnostics & tests). */
  listCalls(uid: string, prototypeId: string): Promise<PrototypeRpcCallRecord[]>;
}

function assertValidId(value: string, label: string, code: string): string {
  const trimmed = value.trim();
  if (!SAFE_ID_RE.test(trimmed)) {
    throw new PrototypeRpcStoreError(400, code, `Invalid ${label}.`);
  }
  return trimmed;
}

function cloneRecord<T>(value: T): T {
  return structuredClone(value);
}

function methodListsEqual(
  a: readonly PrototypeRpcMethodDescriptor[],
  b: readonly PrototypeRpcMethodDescriptor[],
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Normalizes tabId strings presented by prototype tabs.
 */
export function parseRpcTabId(raw: unknown): string {
  if (typeof raw !== 'string' || !SAFE_ID_RE.test(raw.trim())) {
    throw new PrototypeRpcStoreError(
      400,
      'invalid_tab_id',
      'Provide a valid alphanumeric `tabId` (1–128 characters).',
    );
  }
  return raw.trim();
}

export function isTerminalCallStatus(status: PrototypeRpcCallRecord['status']): boolean {
  return status === 'completed' || status === 'error';
}

/* -------------------------------------------------------------------------- */
/* In-memory event bus shared by single-process waiters                       */
/* -------------------------------------------------------------------------- */

const callWaiters = new Map<string, Set<(record: PrototypeRpcCallRecord) => void>>();

function notifyCallWaiters(prototypeId: string, record: PrototypeRpcCallRecord): void {
  const key = `${prototypeId}/${record.id}`;
  const listeners = callWaiters.get(key);
  if (!listeners || listeners.size === 0) return;
  for (const fn of [...listeners]) {
    try {
      fn(record);
    } catch {
      // Never let a listener error break completion.
    }
  }
}

function subscribeCallWaiter(
  prototypeId: string,
  callId: string,
  fn: (record: PrototypeRpcCallRecord) => void,
): () => void {
  const key = `${prototypeId}/${callId}`;
  let listeners = callWaiters.get(key);
  if (!listeners) {
    listeners = new Set();
    callWaiters.set(key, listeners);
  }
  listeners.add(fn);
  return () => {
    const set = callWaiters.get(key);
    if (!set) return;
    set.delete(fn);
    if (set.size === 0) callWaiters.delete(key);
  };
}

/* -------------------------------------------------------------------------- */
/* In-memory implementation (unit & route tests, zero network)                */
/* -------------------------------------------------------------------------- */

export interface InMemoryPrototypeRpcStoreOptions {
  now?: () => number;
  sessionTtlMs?: number;
}

export class InMemoryPrototypeRpcStore implements PrototypeRpcStorePort {
  private readonly sessions = new Map<string, Map<string, PrototypeRpcSessionRecord>>();
  private readonly manifests = new Map<string, PrototypeRpcManifestRecord>();
  private readonly manifestWrites = new Map<string, number>();
  private readonly calls = new Map<string, Map<string, PrototypeRpcCallRecord>>();
  private readonly waiters = new Map<string, Set<(call: PrototypeRpcCallRecord) => void>>();
  private readonly protoListeners = new Map<string, Set<(call: PrototypeRpcCallRecord) => void>>();
  private readonly now: () => number;
  private readonly sessionTtlMs: number;

  constructor(options: InMemoryPrototypeRpcStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.sessionTtlMs = options.sessionTtlMs ?? PROTOTYPE_RPC_SESSION_TTL_MS;
  }

  private sessionBucket(prototypeId: string): Map<string, PrototypeRpcSessionRecord> {
    let bucket = this.sessions.get(prototypeId);
    if (!bucket) {
      bucket = new Map();
      this.sessions.set(prototypeId, bucket);
    }
    return bucket;
  }

  private callBucket(prototypeId: string): Map<string, PrototypeRpcCallRecord> {
    let bucket = this.calls.get(prototypeId);
    if (!bucket) {
      bucket = new Map();
      this.calls.set(prototypeId, bucket);
    }
    return bucket;
  }

  private emitCall(prototypeId: string, record: PrototypeRpcCallRecord): void {
    const key = `${prototypeId}/${record.id}`;
    const listeners = this.waiters.get(key);
    if (listeners) {
      for (const fn of [...listeners]) {
        fn(cloneRecord(record));
      }
    }
    const pListeners = this.protoListeners.get(prototypeId);
    if (pListeners) {
      for (const fn of [...pListeners]) {
        fn(cloneRecord(record));
      }
    }
  }

  private pruneExpiredCalls(prototypeId: string, at: number): void {
    const bucket = this.calls.get(prototypeId);
    if (!bucket) return;
    for (const [id, rec] of bucket.entries()) {
      if (rec.expiresAt + STALE_CALL_SWEEP_GRACE_MS <= at) {
        bucket.delete(id);
      }
    }
  }

  async upsertSession(
    uid: string,
    prototypeId: string,
    tabId: string,
    methods: PrototypeRpcMethodDescriptor[],
    options?: UpsertRpcSessionOptions,
  ): Promise<PrototypeRpcSessionRecord> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const tid = parseRpcTabId(tabId);
    const at = this.now();
    const bucket = this.sessionBucket(pid);
    for (const [key, entry] of bucket.entries()) {
      if (entry.expiresAt <= at) bucket.delete(key);
    }
    this.pruneExpiredCalls(pid, at);
    const clonedMethods = cloneRecord(methods);
    const record: PrototypeRpcSessionRecord = {
      prototypeId: pid,
      ownerUid: uid,
      tabId: tid,
      methods: clonedMethods,
      updatedAt: at,
      expiresAt: at + this.sessionTtlMs,
    };
    bucket.set(tid, record);
    if (options?.probed === true) {
      const existing = this.manifests.get(pid);
      if (
        !existing ||
        existing.ownerUid !== uid ||
        !methodListsEqual(existing.methods, clonedMethods)
      ) {
        this.manifests.set(pid, {
          prototypeId: pid,
          ownerUid: uid,
          methods: cloneRecord(clonedMethods),
          updatedAt: at,
        });
        this.manifestWrites.set(pid, (this.manifestWrites.get(pid) ?? 0) + 1);
      }
    }
    return cloneRecord(record);
  }

  async getMethodManifest(
    uid: string,
    prototypeId: string,
  ): Promise<PrototypeRpcManifestRecord | null> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const existing = this.manifests.get(pid);
    if (!existing || existing.ownerUid !== uid) return null;
    return cloneRecord(existing);
  }

  async countQueuedCalls(uid: string, prototypeId: string): Promise<number> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const bucket = this.calls.get(pid);
    if (!bucket) return 0;
    const at = this.now();
    let count = 0;
    for (const call of bucket.values()) {
      if (call.ownerUid !== uid) continue;
      if (call.status === 'pending' && call.expiresAt > at) count += 1;
      else if (call.status === 'claimed') count += 1;
    }
    return count;
  }

  async removeSession(uid: string, prototypeId: string, tabId: string): Promise<void> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const tid = parseRpcTabId(tabId);
    const bucket = this.sessions.get(pid);
    const existing = bucket?.get(tid);
    if (existing && existing.ownerUid === uid) {
      bucket!.delete(tid);
    }
  }

  async getActiveSession(
    uid: string,
    prototypeId: string,
  ): Promise<LivePrototypeRpcSessionView | null> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const bucket = this.sessions.get(pid);
    if (!bucket || bucket.size === 0) return null;
    const at = this.now();
    const fresh: PrototypeRpcSessionRecord[] = [];
    for (const [tid, entry] of bucket.entries()) {
      if (entry.expiresAt <= at || at - entry.updatedAt > this.sessionTtlMs) {
        bucket.delete(tid);
        continue;
      }
      if (entry.ownerUid === uid) {
        fresh.push(entry);
      }
    }
    if (fresh.length === 0) return null;
    fresh.sort((a, b) => b.updatedAt - a.updatedAt || b.tabId.localeCompare(a.tabId));
    const newest = fresh[0]!;
    return {
      prototypeId: pid,
      tabId: newest.tabId,
      methods: cloneRecord(newest.methods),
      activeTabs: fresh.length,
      updatedAt: newest.updatedAt,
      expiresAt: newest.expiresAt,
    };
  }

  async createCall(
    uid: string,
    prototypeId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = PROTOTYPE_RPC_CALL_TIMEOUT_MS,
  ): Promise<PrototypeRpcCallRecord> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const at = this.now();
    this.pruneExpiredCalls(pid, at);
    const id = `call_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    const record: PrototypeRpcCallRecord = {
      id,
      prototypeId: pid,
      ownerUid: uid,
      method,
      params: cloneRecord(params),
      status: 'pending',
      claimedBy: null,
      claimedAt: null,
      result: null,
      errorCode: null,
      errorMessage: null,
      createdAt: at,
      updatedAt: at,
      expiresAt: at + Math.max(1, timeoutMs),
    };
    this.callBucket(pid).set(id, record);
    this.emitCall(pid, record);
    return cloneRecord(record);
  }

  async claimCall(
    uid: string,
    prototypeId: string,
    callId: string,
    tabId: string,
  ): Promise<PrototypeRpcClaimOutcome> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const cid = assertValidId(callId, 'callId', 'rpc_call_not_found');
    const tid = parseRpcTabId(tabId);
    const existing = this.calls.get(pid)?.get(cid);
    if (!existing || existing.ownerUid !== uid) {
      throw new PrototypeRpcStoreError(404, 'rpc_call_not_found', 'RPC call not found.');
    }
    const at = this.now();
    if (isTerminalCallStatus(existing.status)) {
      return { claimed: false, reason: 'completed', status: existing.status };
    }
    if (existing.expiresAt <= at) {
      return { claimed: false, reason: 'expired', status: existing.status };
    }
    if (existing.status !== 'pending') {
      return { claimed: false, reason: 'already_claimed', status: existing.status };
    }
    existing.status = 'claimed';
    existing.claimedBy = tid;
    existing.claimedAt = at;
    existing.updatedAt = at;
    this.emitCall(pid, existing);
    return { claimed: true, call: cloneRecord(existing) };
  }

  async completeCall(
    uid: string,
    prototypeId: string,
    callId: string,
    input: PrototypeRpcResultInput,
  ): Promise<PrototypeRpcCallRecord> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const cid = assertValidId(callId, 'callId', 'rpc_call_not_found');
    const tid = parseRpcTabId(input.tabId);
    const existing = this.calls.get(pid)?.get(cid);
    if (!existing || existing.ownerUid !== uid) {
      throw new PrototypeRpcStoreError(404, 'rpc_call_not_found', 'RPC call not found.');
    }
    if (isTerminalCallStatus(existing.status)) {
      throw new PrototypeRpcStoreError(
        409,
        'rpc_call_already_completed',
        'This RPC call has already completed.',
      );
    }
    if (existing.status !== 'claimed' || existing.claimedBy !== tid) {
      throw new PrototypeRpcStoreError(
        409,
        'rpc_call_not_claimed',
        'Claim the RPC call with this tab before posting a result.',
      );
    }
    const at = this.now();
    if (input.ok) {
      const safeResult = validateRpcResult(input.result);
      existing.status = 'completed';
      existing.result = safeResult;
      existing.errorCode = null;
      existing.errorMessage = null;
      existing.updatedAt = at;
    } else {
      existing.status = 'error';
      existing.result = null;
      existing.errorCode = input.errorCode.trim().slice(0, 64) || 'rpc_handler_error';
      existing.errorMessage =
        input.errorMessage.trim().slice(0, MAX_PROTOTYPE_RPC_ERROR_MESSAGE_LENGTH) ||
        'RPC handler threw an error.';
      existing.updatedAt = at;
    }
    this.emitCall(pid, existing);
    return cloneRecord(existing);
  }

  async getCall(
    uid: string,
    prototypeId: string,
    callId: string,
  ): Promise<PrototypeRpcCallRecord | null> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const cid = assertValidId(callId, 'callId', 'rpc_call_not_found');
    const rec = this.calls.get(pid)?.get(cid);
    if (!rec || rec.ownerUid !== uid) return null;
    return cloneRecord(rec);
  }

  async waitForCallOutcome(
    uid: string,
    prototypeId: string,
    callId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<PrototypeRpcCallRecord | null> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const cid = assertValidId(callId, 'callId', 'rpc_call_not_found');
    const current = this.calls.get(pid)?.get(cid);
    if (current && current.ownerUid === uid && isTerminalCallStatus(current.status)) {
      return cloneRecord(current);
    }
    if (signal?.aborted) return null;

    const key = `${pid}/${cid}`;
    return new Promise<PrototypeRpcCallRecord | null>((resolve) => {
      let settled = false;
      const done = (value: PrototypeRpcCallRecord | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const set = this.waiters.get(key);
        if (set) {
          set.delete(onUpdate);
          if (set.size === 0) this.waiters.delete(key);
        }
        resolve(value);
      };

      const onUpdate = (rec: PrototypeRpcCallRecord) => {
        if (rec.ownerUid !== uid) return;
        if (isTerminalCallStatus(rec.status)) {
          done(cloneRecord(rec));
        }
      };

      const onAbort = () => done(null);

      let set = this.waiters.get(key);
      if (!set) {
        set = new Set();
        this.waiters.set(key, set);
      }
      set.add(onUpdate);
      signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => done(null), Math.max(1, timeoutMs));
    });
  }

  async deleteCall(uid: string, prototypeId: string, callId: string): Promise<void> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const cid = assertValidId(callId, 'callId', 'rpc_call_not_found');
    const bucket = this.calls.get(pid);
    const existing = bucket?.get(cid);
    if (existing && existing.ownerUid === uid) {
      bucket!.delete(cid);
    }
  }

  async listCalls(uid: string, prototypeId: string): Promise<PrototypeRpcCallRecord[]> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const bucket = this.calls.get(pid);
    if (!bucket) return [];
    return [...bucket.values()]
      .filter((r) => r.ownerUid === uid)
      .map((r) => cloneRecord(r));
  }

  /** Test helper returning active calls including newly queued ones across subscribers. */
  onCallCreatedOrUpdated(
    prototypeId: string,
    callId: string,
    listener: (call: PrototypeRpcCallRecord) => void,
  ): () => void {
    const key = `${prototypeId}/${callId}`;
    let set = this.waiters.get(key);
    if (!set) {
      set = new Set();
      this.waiters.set(key, set);
    }
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (set!.size === 0) this.waiters.delete(key);
    };
  }

  /** Subscribes to call create/update events for a prototype (test helper). */
  onPrototypeCall(
    prototypeId: string,
    listener: (call: PrototypeRpcCallRecord) => void,
  ): () => void {
    let set = this.protoListeners.get(prototypeId);
    if (!set) {
      set = new Set();
      this.protoListeners.set(prototypeId, set);
    }
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (set!.size === 0) this.protoListeners.delete(prototypeId);
    };
  }

  /** Returns the total stored call doc count (ignoring uid, for cleanup assertions). */
  callCount(prototypeId: string): number {
    return this.calls.get(prototypeId)?.size ?? 0;
  }

  /** Returns the total stored session doc count (for expiry assertions). */
  sessionCount(prototypeId: string): number {
    return this.sessions.get(prototypeId)?.size ?? 0;
  }

  manifestWriteCount(prototypeId: string): number {
    return this.manifestWrites.get(prototypeId) ?? 0;
  }
}

export function createInMemoryPrototypeRpcStore(
  options?: InMemoryPrototypeRpcStoreOptions,
): InMemoryPrototypeRpcStore {
  return new InMemoryPrototypeRpcStore(options);
}

/* -------------------------------------------------------------------------- */
/* Firestore Admin SDK implementation                                         */
/* -------------------------------------------------------------------------- */

function sessionsCol(prototypeId: string) {
  return adminDb().collection(`prototypes/${prototypeId}/rpcSessions`);
}

function callsCol(prototypeId: string) {
  return adminDb().collection(`prototypes/${prototypeId}/rpcCalls`);
}

function manifestDoc(prototypeId: string) {
  return adminDb().collection(`prototypes/${prototypeId}/rpcManifest`).doc('current');
}

export class FirestorePrototypeRpcStore implements PrototypeRpcStorePort {
  private readonly sessionTtlMs: number;
  private readonly now: () => number;

  constructor(options: { sessionTtlMs?: number; now?: () => number } = {}) {
    this.sessionTtlMs = options.sessionTtlMs ?? PROTOTYPE_RPC_SESSION_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  private pruneExpiredCalls(prototypeId: string, at: number): void {
    void callsCol(prototypeId)
      .get()
      .then((snap) => {
        const stale = snap.docs.filter((doc) => {
          const data = doc.data() as Partial<PrototypeRpcCallRecord> | undefined;
          return (
            typeof data?.expiresAt === 'number' &&
            data.expiresAt + STALE_CALL_SWEEP_GRACE_MS <= at
          );
        });
        return Promise.all(stale.map((d) => d.ref.delete().catch(() => {})));
      })
      .catch(() => {});
  }

  async upsertSession(
    uid: string,
    prototypeId: string,
    tabId: string,
    methods: PrototypeRpcMethodDescriptor[],
    options?: UpsertRpcSessionOptions,
  ): Promise<PrototypeRpcSessionRecord> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const tid = parseRpcTabId(tabId);
    const at = this.now();
    const clonedMethods = cloneRecord(methods);
    const record: PrototypeRpcSessionRecord = {
      prototypeId: pid,
      ownerUid: uid,
      tabId: tid,
      methods: clonedMethods,
      updatedAt: at,
      expiresAt: at + this.sessionTtlMs,
    };
    await sessionsCol(pid).doc(tid).set(record);
    if (options?.probed === true) {
      const mRef = manifestDoc(pid);
      const mSnap = await mRef.get();
      const existing = mSnap.data() as Partial<PrototypeRpcManifestRecord> | undefined;
      const existingMethods = Array.isArray(existing?.methods) ? existing.methods : null;
      const unchanged =
        mSnap.exists &&
        existing?.ownerUid === uid &&
        existingMethods !== null &&
        methodListsEqual(existingMethods, clonedMethods);
      if (!unchanged) {
        const nextManifest: PrototypeRpcManifestRecord = {
          prototypeId: pid,
          ownerUid: uid,
          methods: cloneRecord(clonedMethods),
          updatedAt: at,
        };
        await mRef.set(nextManifest);
      }
    }
    this.pruneExpiredCalls(pid, at);
    return record;
  }

  async getMethodManifest(
    uid: string,
    prototypeId: string,
  ): Promise<PrototypeRpcManifestRecord | null> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const snap = await manifestDoc(pid).get();
    const data = snap.data() as Partial<PrototypeRpcManifestRecord> | undefined;
    if (!snap.exists || !data || data.ownerUid !== uid) return null;
    return {
      prototypeId: pid,
      ownerUid: uid,
      methods: Array.isArray(data.methods) ? cloneRecord(data.methods) : [],
      updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : 0,
    };
  }

  async countQueuedCalls(uid: string, prototypeId: string): Promise<number> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const at = this.now();
    const snap = await callsCol(pid).where('ownerUid', '==', uid).get();
    let count = 0;
    for (const doc of snap.docs) {
      const data = doc.data() as Partial<PrototypeRpcCallRecord> | undefined;
      if (!data || data.ownerUid !== uid) continue;
      if (data.status === 'pending' && typeof data.expiresAt === 'number' && data.expiresAt > at) {
        count += 1;
      } else if (data.status === 'claimed') {
        count += 1;
      }
    }
    return count;
  }

  async removeSession(uid: string, prototypeId: string, tabId: string): Promise<void> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const tid = parseRpcTabId(tabId);
    const ref = sessionsCol(pid).doc(tid);
    const snap = await ref.get();
    const data = snap.data() as Partial<PrototypeRpcSessionRecord> | undefined;
    if (snap.exists && data?.ownerUid === uid) {
      await ref.delete().catch(() => {});
    }
  }

  async getActiveSession(
    uid: string,
    prototypeId: string,
  ): Promise<LivePrototypeRpcSessionView | null> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const at = this.now();
    const snap = await sessionsCol(pid).where('ownerUid', '==', uid).get();
    const fresh: PrototypeRpcSessionRecord[] = [];
    const staleDeletes: Promise<unknown>[] = [];
    for (const doc of snap.docs) {
      const data = doc.data() as PrototypeRpcSessionRecord | undefined;
      if (!data || data.ownerUid !== uid) continue;
      if (
        typeof data.updatedAt !== 'number' ||
        typeof data.expiresAt !== 'number' ||
        data.expiresAt <= at ||
        at - data.updatedAt > this.sessionTtlMs
      ) {
        staleDeletes.push(doc.ref.delete().catch(() => {}));
        continue;
      }
      fresh.push(data);
    }
    if (staleDeletes.length > 0) {
      void Promise.all(staleDeletes);
    }
    if (fresh.length === 0) return null;
    fresh.sort((a, b) => b.updatedAt - a.updatedAt || b.tabId.localeCompare(a.tabId));
    const newest = fresh[0]!;
    return {
      prototypeId: pid,
      tabId: newest.tabId,
      methods: Array.isArray(newest.methods) ? cloneRecord(newest.methods) : [],
      activeTabs: fresh.length,
      updatedAt: newest.updatedAt,
      expiresAt: newest.expiresAt,
    };
  }

  async createCall(
    uid: string,
    prototypeId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = PROTOTYPE_RPC_CALL_TIMEOUT_MS,
  ): Promise<PrototypeRpcCallRecord> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const at = this.now();
    const id = `call_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    const record: PrototypeRpcCallRecord = {
      id,
      prototypeId: pid,
      ownerUid: uid,
      method,
      params: cloneRecord(params),
      status: 'pending',
      claimedBy: null,
      claimedAt: null,
      result: null,
      errorCode: null,
      errorMessage: null,
      createdAt: at,
      updatedAt: at,
      expiresAt: at + Math.max(1, timeoutMs),
    };
    await callsCol(pid).doc(id).set(record);
    this.pruneExpiredCalls(pid, at);
    return cloneRecord(record);
  }

  async claimCall(
    uid: string,
    prototypeId: string,
    callId: string,
    tabId: string,
  ): Promise<PrototypeRpcClaimOutcome> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const cid = assertValidId(callId, 'callId', 'rpc_call_not_found');
    const tid = parseRpcTabId(tabId);
    const ref = callsCol(pid).doc(cid);

    return adminDb().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.data() as PrototypeRpcCallRecord | undefined;
      if (!snap.exists || !existing || existing.ownerUid !== uid) {
        throw new PrototypeRpcStoreError(404, 'rpc_call_not_found', 'RPC call not found.');
      }
      const at = this.now();
      if (isTerminalCallStatus(existing.status)) {
        return { claimed: false as const, reason: 'completed' as const, status: existing.status };
      }
      if (existing.expiresAt <= at) {
        return { claimed: false as const, reason: 'expired' as const, status: existing.status };
      }
      if (existing.status !== 'pending') {
        return {
          claimed: false as const,
          reason: 'already_claimed' as const,
          status: existing.status,
        };
      }
      const updated: PrototypeRpcCallRecord = {
        ...existing,
        status: 'claimed',
        claimedBy: tid,
        claimedAt: at,
        updatedAt: at,
      };
      tx.set(ref, updated);
      return { claimed: true as const, call: cloneRecord(updated) };
    });
  }

  async completeCall(
    uid: string,
    prototypeId: string,
    callId: string,
    input: PrototypeRpcResultInput,
  ): Promise<PrototypeRpcCallRecord> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const cid = assertValidId(callId, 'callId', 'rpc_call_not_found');
    const tid = parseRpcTabId(input.tabId);
    const ref = callsCol(pid).doc(cid);

    const safeResult = input.ok ? validateRpcResult(input.result) : null;

    const updated = await adminDb().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.data() as PrototypeRpcCallRecord | undefined;
      if (!snap.exists || !existing || existing.ownerUid !== uid) {
        throw new PrototypeRpcStoreError(404, 'rpc_call_not_found', 'RPC call not found.');
      }
      if (isTerminalCallStatus(existing.status)) {
        throw new PrototypeRpcStoreError(
          409,
          'rpc_call_already_completed',
          'This RPC call has already completed.',
        );
      }
      if (existing.status !== 'claimed' || existing.claimedBy !== tid) {
        throw new PrototypeRpcStoreError(
          409,
          'rpc_call_not_claimed',
          'Claim the RPC call with this tab before posting a result.',
        );
      }
      const at = this.now();
      const next: PrototypeRpcCallRecord = input.ok
        ? {
            ...existing,
            status: 'completed',
            result: safeResult,
            errorCode: null,
            errorMessage: null,
            updatedAt: at,
          }
        : {
            ...existing,
            status: 'error',
            result: null,
            errorCode: input.errorCode.trim().slice(0, 64) || 'rpc_handler_error',
            errorMessage:
              input.errorMessage.trim().slice(0, MAX_PROTOTYPE_RPC_ERROR_MESSAGE_LENGTH) ||
              'RPC handler threw an error.',
            updatedAt: at,
          };
      tx.set(ref, next);
      return next;
    });

    notifyCallWaiters(pid, updated);
    return cloneRecord(updated);
  }

  async getCall(
    uid: string,
    prototypeId: string,
    callId: string,
  ): Promise<PrototypeRpcCallRecord | null> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const cid = assertValidId(callId, 'callId', 'rpc_call_not_found');
    const snap = await callsCol(pid).doc(cid).get();
    const data = snap.data() as PrototypeRpcCallRecord | undefined;
    if (!snap.exists || !data || data.ownerUid !== uid) return null;
    return cloneRecord(data);
  }

  async waitForCallOutcome(
    uid: string,
    prototypeId: string,
    callId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<PrototypeRpcCallRecord | null> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const cid = assertValidId(callId, 'callId', 'rpc_call_not_found');
    if (signal?.aborted) return null;

    const existing = await this.getCall(uid, pid, cid);
    if (existing && isTerminalCallStatus(existing.status)) {
      return existing;
    }

    return new Promise<PrototypeRpcCallRecord | null>((resolve) => {
      let settled = false;
      let pollTimer: ReturnType<typeof setTimeout> | null = null;
      const finish = (value: PrototypeRpcCallRecord | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        if (pollTimer !== null) clearTimeout(pollTimer);
        signal?.removeEventListener('abort', onAbort);
        unsub();
        resolve(value);
      };

      const onAbort = () => finish(null);
      const unsub = subscribeCallWaiter(pid, cid, (rec) => {
        if (rec.ownerUid === uid && isTerminalCallStatus(rec.status)) {
          finish(cloneRecord(rec));
        }
      });

      const poll = async () => {
        if (settled) return;
        try {
          const snap = await this.getCall(uid, pid, cid);
          if (snap && isTerminalCallStatus(snap.status)) {
            finish(snap);
            return;
          }
        } catch {
          // Ignore transient read failure and retry until deadline.
        }
        if (!settled) {
          pollTimer = setTimeout(() => {
            void poll();
          }, FIRESTORE_POLL_INTERVAL_MS);
        }
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      const deadlineTimer = setTimeout(() => finish(null), Math.max(1, timeoutMs));
      pollTimer = setTimeout(() => {
        void poll();
      }, FIRESTORE_POLL_INTERVAL_MS);
    });
  }

  async deleteCall(uid: string, prototypeId: string, callId: string): Promise<void> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const cid = assertValidId(callId, 'callId', 'rpc_call_not_found');
    const ref = callsCol(pid).doc(cid);
    const snap = await ref.get();
    const data = snap.data() as Partial<PrototypeRpcCallRecord> | undefined;
    if (snap.exists && data?.ownerUid === uid) {
      await ref.delete().catch(() => {});
    }
  }

  async listCalls(uid: string, prototypeId: string): Promise<PrototypeRpcCallRecord[]> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const snap = await callsCol(pid).where('ownerUid', '==', uid).get();
    return snap.docs
      .map((d) => d.data() as PrototypeRpcCallRecord)
      .filter((r) => r && r.ownerUid === uid);
  }
}

/* -------------------------------------------------------------------------- */
/* Store singleton + test override seams                                      */
/* -------------------------------------------------------------------------- */

const defaultRpcStore = new FirestorePrototypeRpcStore();
let testRpcStoreOverride: PrototypeRpcStorePort | null = null;
let testRpcCallTimeoutMsOverride: number | null = null;

export function getPrototypeRpcStore(): PrototypeRpcStorePort {
  return testRpcStoreOverride ?? defaultRpcStore;
}

export function setPrototypeRpcStoreForTests(store: PrototypeRpcStorePort | null): void {
  testRpcStoreOverride = store;
}

export function getPrototypeRpcCallTimeoutMs(): number {
  return testRpcCallTimeoutMsOverride ?? PROTOTYPE_RPC_CALL_TIMEOUT_MS;
}

export function setPrototypeRpcCallTimeoutMsForTests(timeoutMs: number | null): void {
  testRpcCallTimeoutMsOverride = timeoutMs;
}

export async function cleanupPrototypeRpcSubcollections(prototypeId: string): Promise<void> {
  try {
    const [sessionSnap, callSnap] = await Promise.all([
      sessionsCol(prototypeId).get(),
      callsCol(prototypeId).get(),
    ]);
    await Promise.all([
      ...sessionSnap.docs.map((doc) => doc.ref.delete().catch(() => {})),
      ...callSnap.docs.map((doc) => doc.ref.delete().catch(() => {})),
      manifestDoc(prototypeId).delete().catch(() => {}),
    ]);
  } catch {
    // Best-effort cleanup on prototype deletion
  }
}
