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
  MAX_PROTOTYPE_RPC_QUEUED_CALLS,
  PROTOTYPE_RPC_CALL_TIMEOUT_MS,
  PROTOTYPE_RPC_CLAIM_LEASE_MS,
  PROTOTYPE_RPC_DEFAULT_QUEUE_TTL_MS,
  PROTOTYPE_RPC_RESULT_RETENTION_MS,
  PROTOTYPE_RPC_SESSION_TTL_MS,
  type PrototypeRpcCallRecord,
  type PrototypeRpcManifestRecord,
  type PrototypeRpcMethodDescriptor,
  type PrototypeRpcSessionRecord,
  validateRpcResult,
} from './rpc';

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const FIRESTORE_POLL_INTERVAL_MS = 120;
const RPC_TAB_LOST_MESSAGE =
  'The browser tab running this RPC call did not finish before its lease expired.';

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

  /** Deletes a call record if pending/terminal; rejects active running calls with 409. */
  removeCall(
    uid: string,
    prototypeId: string,
    callId: string,
  ): Promise<{ previousStatus: PrototypeRpcCallRecord['status'] }>;

  /** Deletes a call document unconditionally (best-effort internal cleanup & tests). */
  deleteCall(uid: string, prototypeId: string, callId: string): Promise<void>;

  /** Lists calls for a prototype, sorted newest-first, after reconciling expiry/leases. */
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
  return status === 'completed' || status === 'error' || status === 'expired';
}

function resolveLeaseDeadline(record: Pick<PrototypeRpcCallRecord, 'claimedAt' | 'leaseExpiresAt' | 'updatedAt'>, claimLeaseMs: number): number {
  if (typeof record.leaseExpiresAt === 'number' && Number.isFinite(record.leaseExpiresAt)) {
    return record.leaseExpiresAt;
  }
  const base = typeof record.claimedAt === 'number' ? record.claimedAt : record.updatedAt;
  return base + claimLeaseMs;
}

function reconcileCallState(
  record: PrototypeRpcCallRecord,
  at: number,
  claimLeaseMs: number,
  retentionMs: number,
): 'keep' | 'expired' | 'tab_lost' | 'delete' {
  if (isTerminalCallStatus(record.status)) {
    const finishedAt =
      typeof record.completedAt === 'number' ? record.completedAt : record.updatedAt;
    return finishedAt + retentionMs <= at ? 'delete' : 'keep';
  }
  if (record.status === 'pending' && record.expiresAt <= at) {
    return 'expired';
  }
  if (record.status === 'claimed' && resolveLeaseDeadline(record, claimLeaseMs) <= at) {
    return 'tab_lost';
  }
  return 'keep';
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
  claimLeaseMs?: number;
  resultRetentionMs?: number;
  maxQueuedCalls?: number;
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
  private readonly claimLeaseMs: number;
  private readonly resultRetentionMs: number;
  private readonly maxQueuedCalls: number;

  constructor(options: InMemoryPrototypeRpcStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.sessionTtlMs = options.sessionTtlMs ?? PROTOTYPE_RPC_SESSION_TTL_MS;
    this.claimLeaseMs = options.claimLeaseMs ?? PROTOTYPE_RPC_CLAIM_LEASE_MS;
    this.resultRetentionMs = options.resultRetentionMs ?? PROTOTYPE_RPC_RESULT_RETENTION_MS;
    this.maxQueuedCalls = options.maxQueuedCalls ?? MAX_PROTOTYPE_RPC_QUEUED_CALLS;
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
      const action = reconcileCallState(rec, at, this.claimLeaseMs, this.resultRetentionMs);
      if (action === 'delete') {
        bucket.delete(id);
      } else if (action === 'expired') {
        rec.status = 'expired';
        rec.updatedAt = at;
        rec.completedAt = at;
        this.emitCall(prototypeId, rec);
      } else if (action === 'tab_lost') {
        rec.status = 'error';
        rec.errorCode = 'rpc_tab_lost';
        rec.errorMessage = RPC_TAB_LOST_MESSAGE;
        rec.result = null;
        rec.updatedAt = at;
        rec.completedAt = at;
        this.emitCall(prototypeId, rec);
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
    const at = this.now();
    this.pruneExpiredCalls(pid, at);
    const bucket = this.calls.get(pid);
    if (!bucket) return 0;
    let count = 0;
    for (const call of bucket.values()) {
      if (call.ownerUid !== uid) continue;
      if (call.status === 'pending' || call.status === 'claimed') count += 1;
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
    ttlMs = PROTOTYPE_RPC_DEFAULT_QUEUE_TTL_MS,
  ): Promise<PrototypeRpcCallRecord> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const at = this.now();
    this.pruneExpiredCalls(pid, at);
    const bucket = this.callBucket(pid);
    let activeCount = 0;
    for (const existing of bucket.values()) {
      if (existing.ownerUid === uid && (existing.status === 'pending' || existing.status === 'claimed')) {
        activeCount += 1;
      }
    }
    if (activeCount >= this.maxQueuedCalls) {
      throw new PrototypeRpcStoreError(
        429,
        'rpc_queue_full',
        `RPC queue is full (${this.maxQueuedCalls} unfinished calls). Wait for queued calls to finish or delete them before enqueueing more.`,
      );
    }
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
      leaseExpiresAt: null,
      result: null,
      errorCode: null,
      errorMessage: null,
      createdAt: at,
      updatedAt: at,
      completedAt: null,
      expiresAt: at + Math.max(1, ttlMs),
    };
    bucket.set(id, record);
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
    if (existing.status === 'pending' && existing.expiresAt <= at) {
      existing.status = 'expired';
      existing.updatedAt = at;
      existing.completedAt = at;
      this.emitCall(pid, existing);
      return { claimed: false, reason: 'expired', status: existing.status };
    }
    if (existing.status === 'claimed' && resolveLeaseDeadline(existing, this.claimLeaseMs) <= at) {
      existing.status = 'error';
      existing.errorCode = 'rpc_tab_lost';
      existing.errorMessage = RPC_TAB_LOST_MESSAGE;
      existing.result = null;
      existing.updatedAt = at;
      existing.completedAt = at;
      this.emitCall(pid, existing);
      return { claimed: false, reason: 'completed', status: existing.status };
    }
    if (isTerminalCallStatus(existing.status)) {
      return {
        claimed: false,
        reason: existing.status === 'expired' ? 'expired' : 'completed',
        status: existing.status,
      };
    }
    if (existing.status !== 'pending') {
      return { claimed: false, reason: 'already_claimed', status: existing.status };
    }
    existing.status = 'claimed';
    existing.claimedBy = tid;
    existing.claimedAt = at;
    existing.leaseExpiresAt = at + this.claimLeaseMs;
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
    const at = this.now();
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
    if (resolveLeaseDeadline(existing, this.claimLeaseMs) <= at) {
      existing.status = 'error';
      existing.result = null;
      existing.errorCode = 'rpc_tab_lost';
      existing.errorMessage = RPC_TAB_LOST_MESSAGE;
      existing.updatedAt = at;
      existing.completedAt = at;
      this.emitCall(pid, existing);
      throw new PrototypeRpcStoreError(
        410,
        'rpc_call_expired',
        'The claim lease for this RPC call has expired.',
      );
    }
    if (input.ok) {
      const safeResult = validateRpcResult(input.result);
      existing.status = 'completed';
      existing.result = safeResult;
      existing.errorCode = null;
      existing.errorMessage = null;
      existing.updatedAt = at;
      existing.completedAt = at;
    } else {
      existing.status = 'error';
      existing.result = null;
      existing.errorCode = input.errorCode.trim().slice(0, 64) || 'rpc_handler_error';
      existing.errorMessage =
        input.errorMessage.trim().slice(0, MAX_PROTOTYPE_RPC_ERROR_MESSAGE_LENGTH) ||
        'RPC handler threw an error.';
      existing.updatedAt = at;
      existing.completedAt = at;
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
    this.pruneExpiredCalls(pid, this.now());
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
    this.pruneExpiredCalls(pid, this.now());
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

  async removeCall(
    uid: string,
    prototypeId: string,
    callId: string,
  ): Promise<{ previousStatus: PrototypeRpcCallRecord['status'] }> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const cid = assertValidId(callId, 'callId', 'rpc_call_not_found');
    this.pruneExpiredCalls(pid, this.now());
    const bucket = this.calls.get(pid);
    const existing = bucket?.get(cid);
    if (!existing || existing.ownerUid !== uid) {
      throw new PrototypeRpcStoreError(404, 'rpc_call_not_found', 'RPC call not found.');
    }
    if (existing.status === 'claimed') {
      throw new PrototypeRpcStoreError(
        409,
        'rpc_call_in_flight',
        'Cannot cancel an RPC call while a tab holds an active claim on it.',
      );
    }
    const previousStatus = existing.status;
    bucket!.delete(cid);
    return { previousStatus };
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
    this.pruneExpiredCalls(pid, this.now());
    const bucket = this.calls.get(pid);
    if (!bucket) return [];
    return [...bucket.values()]
      .filter((r) => r.ownerUid === uid)
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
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
  private readonly claimLeaseMs: number;
  private readonly resultRetentionMs: number;
  private readonly maxQueuedCalls: number;
  private readonly now: () => number;

  constructor(
    options: {
      sessionTtlMs?: number;
      claimLeaseMs?: number;
      resultRetentionMs?: number;
      maxQueuedCalls?: number;
      now?: () => number;
    } = {},
  ) {
    this.sessionTtlMs = options.sessionTtlMs ?? PROTOTYPE_RPC_SESSION_TTL_MS;
    this.claimLeaseMs = options.claimLeaseMs ?? PROTOTYPE_RPC_CLAIM_LEASE_MS;
    this.resultRetentionMs = options.resultRetentionMs ?? PROTOTYPE_RPC_RESULT_RETENTION_MS;
    this.maxQueuedCalls = options.maxQueuedCalls ?? MAX_PROTOTYPE_RPC_QUEUED_CALLS;
    this.now = options.now ?? Date.now;
  }

  private decodeStoredCall(raw: unknown): PrototypeRpcCallRecord | null {
    if (!raw || typeof raw !== 'object') return null;
    const data = raw as PrototypeRpcCallRecord & { resultJson?: string | null };
    const out: PrototypeRpcCallRecord = cloneRecord(data);
    delete (out as { resultJson?: unknown }).resultJson;
    if (out.status === 'completed' && typeof data.resultJson === 'string') {
      try {
        out.result = JSON.parse(data.resultJson);
      } catch {
        out.result = data.result ?? null;
      }
    }
    return out;
  }

  private async reconcileAllCalls(
    uid: string | null,
    prototypeId: string,
    at: number,
  ): Promise<PrototypeRpcCallRecord[]> {
    const snap =
      uid !== null
        ? await callsCol(prototypeId).where('ownerUid', '==', uid).get()
        : await callsCol(prototypeId).get();
    const kept: PrototypeRpcCallRecord[] = [];
    const writes: Promise<unknown>[] = [];

    for (const doc of snap.docs) {
      const rec = this.decodeStoredCall(doc.data());
      if (!rec) continue;
      if (uid !== null && rec.ownerUid !== uid) continue;
      const action = reconcileCallState(rec, at, this.claimLeaseMs, this.resultRetentionMs);
      if (action === 'delete') {
        writes.push(doc.ref.delete().catch(() => {}));
        continue;
      }
      if (action === 'expired') {
        const next: PrototypeRpcCallRecord = {
          ...rec,
          status: 'expired',
          updatedAt: at,
          completedAt: at,
        };
        writes.push(
          doc.ref
            .set(next)
            .then(() => notifyCallWaiters(prototypeId, next))
            .catch(() => {}),
        );
        kept.push(next);
        continue;
      }
      if (action === 'tab_lost') {
        const next: PrototypeRpcCallRecord = {
          ...rec,
          status: 'error',
          errorCode: 'rpc_tab_lost',
          errorMessage: RPC_TAB_LOST_MESSAGE,
          result: null,
          updatedAt: at,
          completedAt: at,
        };
        writes.push(
          doc.ref
            .set(next)
            .then(() => notifyCallWaiters(prototypeId, next))
            .catch(() => {}),
        );
        kept.push(next);
        continue;
      }
      kept.push(rec);
    }

    if (writes.length > 0) {
      await Promise.all(writes);
    }
    return kept;
  }

  private pruneExpiredCalls(prototypeId: string, at: number): void {
    void this.reconcileAllCalls(null, prototypeId, at).catch(() => {});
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
    const calls = await this.reconcileAllCalls(uid, pid, at);
    return calls.filter((c) => c.status === 'pending' || c.status === 'claimed').length;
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
    ttlMs = PROTOTYPE_RPC_DEFAULT_QUEUE_TTL_MS,
  ): Promise<PrototypeRpcCallRecord> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const at = this.now();
    const calls = await this.reconcileAllCalls(uid, pid, at);
    const activeCount = calls.filter(
      (c) => c.status === 'pending' || c.status === 'claimed',
    ).length;
    if (activeCount >= this.maxQueuedCalls) {
      throw new PrototypeRpcStoreError(
        429,
        'rpc_queue_full',
        `RPC queue is full (${this.maxQueuedCalls} unfinished calls). Wait for queued calls to finish or delete them before enqueueing more.`,
      );
    }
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
      leaseExpiresAt: null,
      result: null,
      errorCode: null,
      errorMessage: null,
      createdAt: at,
      updatedAt: at,
      completedAt: null,
      expiresAt: at + Math.max(1, ttlMs),
    };
    await callsCol(pid).doc(id).set(record);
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

    let notified: PrototypeRpcCallRecord | null = null;
    const outcome = await adminDb().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = this.decodeStoredCall(snap.data());
      if (!snap.exists || !existing || existing.ownerUid !== uid) {
        throw new PrototypeRpcStoreError(404, 'rpc_call_not_found', 'RPC call not found.');
      }
      const at = this.now();
      if (existing.status === 'pending' && existing.expiresAt <= at) {
        const expired: PrototypeRpcCallRecord = {
          ...existing,
          status: 'expired',
          updatedAt: at,
          completedAt: at,
        };
        tx.set(ref, expired);
        notified = expired;
        return { claimed: false as const, reason: 'expired' as const, status: 'expired' };
      }
      if (existing.status === 'claimed' && resolveLeaseDeadline(existing, this.claimLeaseMs) <= at) {
        const lost: PrototypeRpcCallRecord = {
          ...existing,
          status: 'error',
          errorCode: 'rpc_tab_lost',
          errorMessage: RPC_TAB_LOST_MESSAGE,
          result: null,
          updatedAt: at,
          completedAt: at,
        };
        tx.set(ref, lost);
        notified = lost;
        return { claimed: false as const, reason: 'completed' as const, status: 'error' };
      }
      if (isTerminalCallStatus(existing.status)) {
        return {
          claimed: false as const,
          reason: existing.status === 'expired' ? ('expired' as const) : ('completed' as const),
          status: existing.status,
        };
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
        leaseExpiresAt: at + this.claimLeaseMs,
        updatedAt: at,
      };
      tx.set(ref, updated);
      return { claimed: true as const, call: cloneRecord(updated) };
    });
    if (notified) notifyCallWaiters(pid, notified);
    return outcome;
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
    let lostRecord: PrototypeRpcCallRecord | null = null;

    const updated = await adminDb().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = this.decodeStoredCall(snap.data());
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
      if (resolveLeaseDeadline(existing, this.claimLeaseMs) <= at) {
        lostRecord = {
          ...existing,
          status: 'error',
          result: null,
          errorCode: 'rpc_tab_lost',
          errorMessage: RPC_TAB_LOST_MESSAGE,
          updatedAt: at,
          completedAt: at,
        };
        tx.set(ref, lostRecord);
        return null;
      }
      const next: PrototypeRpcCallRecord = input.ok
        ? {
            ...existing,
            status: 'completed',
            result: safeResult,
            errorCode: null,
            errorMessage: null,
            updatedAt: at,
            completedAt: at,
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
            completedAt: at,
          };
      // Store result as JSON string so arbitrary valid JSON (including nested arrays) stays Firestore-safe.
      const toStore = input.ok
        ? { ...next, result: null, resultJson: JSON.stringify(safeResult) }
        : { ...next, resultJson: null };
      tx.set(ref, toStore);
      return next;
    });

    if (lostRecord) {
      notifyCallWaiters(pid, lostRecord);
      throw new PrototypeRpcStoreError(
        410,
        'rpc_call_expired',
        'The claim lease for this RPC call has expired.',
      );
    }

    notifyCallWaiters(pid, updated!);
    return cloneRecord(updated!);
  }

  async getCall(
    uid: string,
    prototypeId: string,
    callId: string,
  ): Promise<PrototypeRpcCallRecord | null> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const cid = assertValidId(callId, 'callId', 'rpc_call_not_found');
    const ref = callsCol(pid).doc(cid);
    const snap = await ref.get();
    const rec = this.decodeStoredCall(snap.data());
    if (!snap.exists || !rec || rec.ownerUid !== uid) return null;
    const at = this.now();
    const action = reconcileCallState(rec, at, this.claimLeaseMs, this.resultRetentionMs);
    if (action === 'delete') {
      await ref.delete().catch(() => {});
      return null;
    }
    if (action === 'expired') {
      const next: PrototypeRpcCallRecord = {
        ...rec,
        status: 'expired',
        updatedAt: at,
        completedAt: at,
      };
      await ref.set(next).catch(() => {});
      notifyCallWaiters(pid, next);
      return cloneRecord(next);
    }
    if (action === 'tab_lost') {
      const next: PrototypeRpcCallRecord = {
        ...rec,
        status: 'error',
        errorCode: 'rpc_tab_lost',
        errorMessage: RPC_TAB_LOST_MESSAGE,
        result: null,
        updatedAt: at,
        completedAt: at,
      };
      await ref.set(next).catch(() => {});
      notifyCallWaiters(pid, next);
      return cloneRecord(next);
    }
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

  async removeCall(
    uid: string,
    prototypeId: string,
    callId: string,
  ): Promise<{ previousStatus: PrototypeRpcCallRecord['status'] }> {
    const pid = assertValidId(prototypeId, 'prototypeId', 'prototype_not_found');
    const cid = assertValidId(callId, 'callId', 'rpc_call_not_found');
    const ref = callsCol(pid).doc(cid);

    return adminDb().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = this.decodeStoredCall(snap.data());
      if (!snap.exists || !existing || existing.ownerUid !== uid) {
        throw new PrototypeRpcStoreError(404, 'rpc_call_not_found', 'RPC call not found.');
      }
      const at = this.now();
      const action = reconcileCallState(existing, at, this.claimLeaseMs, this.resultRetentionMs);
      if (existing.status === 'claimed' && action === 'keep') {
        throw new PrototypeRpcStoreError(
          409,
          'rpc_call_in_flight',
          'Cannot cancel an RPC call while a tab holds an active claim on it.',
        );
      }
      tx.delete(ref);
      const previousStatus =
        action === 'expired' ? 'expired' : action === 'tab_lost' ? 'error' : existing.status;
      return { previousStatus };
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
    const calls = await this.reconcileAllCalls(uid, pid, this.now());
    calls.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    return calls.map((r) => cloneRecord(r));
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

export function serializeRpcCallSummary(record: PrototypeRpcCallRecord) {
  return {
    callId: record.id,
    id: record.id,
    prototypeId: record.prototypeId,
    method: record.method,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    claimedBy: record.claimedBy ?? null,
    claimedAt: record.claimedAt ?? null,
    leaseExpiresAt: record.leaseExpiresAt ?? null,
    completedAt: record.completedAt ?? null,
    expiresAt: record.expiresAt,
    hasResult: record.status === 'completed',
    errorCode: record.status === 'error' ? (record.errorCode ?? 'rpc_handler_error') : null,
    errorMessage: record.status === 'error' ? (record.errorMessage ?? null) : null,
  };
}

export function serializeRpcCallDetail(record: PrototypeRpcCallRecord) {
  const base = {
    callId: record.id,
    id: record.id,
    prototypeId: record.prototypeId,
    method: record.method,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    claimedBy: record.claimedBy ?? null,
    claimedAt: record.claimedAt ?? null,
    leaseExpiresAt: record.leaseExpiresAt ?? null,
    completedAt: record.completedAt ?? null,
    expiresAt: record.expiresAt,
  };
  if (record.status === 'completed') {
    return { ...base, result: record.result ?? null };
  }
  if (record.status === 'error') {
    return {
      ...base,
      error: {
        code: record.errorCode || 'rpc_handler_error',
        message: record.errorMessage || 'Prototype RPC handler failed.',
      },
    };
  }
  return base;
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
