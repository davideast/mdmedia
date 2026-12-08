/**
 * Storage port, Firestore implementation, in-memory test implementation, and
 * per-process write rate limiter for persistent prototype state
 * (`prototypes/{id}/state/{key}`).
 *
 * Server-only module: all writes happen through `/api/v1/prototypes/[id]/state*`
 * using the Firebase Admin SDK; client listeners have read-only access under
 * owner checks (`firestore.modules.rules`).
 */

import { adminDb } from '../firebase-admin';
import { createRateLimiter } from '../rate-limit';
import {
  MAX_PROTOTYPE_STATE_KEYS,
  PROTOTYPE_STATE_WRITE_RATE_LIMIT_PER_MINUTE,
  PROTOTYPE_STATE_WRITE_RATE_WINDOW_MS,
  assertValidStateKey,
  toStateEntry,
  type PrototypeStateDocument,
  type PrototypeStateEntry,
  type PrototypeStateRateLimiter,
  type PrototypeStateUpdatedBy,
} from './state';

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export class PrototypeStateStoreError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly currentVersion?: number | null,
  ) {
    super(message);
    this.name = 'PrototypeStateStoreError';
  }
}

export interface SetPrototypeStateInput {
  valueJson: string;
  updatedBy: PrototypeStateUpdatedBy;
  ifVersion?: number;
}

export interface PrototypeStateStorePort {
  listEntries(uid: string, prototypeId: string): Promise<PrototypeStateEntry[]>;
  getEntry(uid: string, prototypeId: string, key: string): Promise<PrototypeStateEntry | null>;
  setEntry(
    uid: string,
    prototypeId: string,
    key: string,
    input: SetPrototypeStateInput,
  ): Promise<PrototypeStateEntry>;
  deleteEntry(uid: string, prototypeId: string, key: string): Promise<void>;
}

function assertValidPrototypeId(raw: string): string {
  if (!raw || !SAFE_ID_RE.test(raw)) {
    throw new PrototypeStateStoreError(404, 'prototype_not_found', 'Prototype not found.');
  }
  return raw;
}

function stateCol(prototypeId: string) {
  return adminDb().collection(`prototypes/${prototypeId}/state`);
}

function cloneEntry(entry: PrototypeStateEntry): PrototypeStateEntry {
  return structuredClone(entry);
}

/* -------------------------------------------------------------------------- */
/* In-memory implementation (unit / route tests)                              */
/* -------------------------------------------------------------------------- */

export interface InMemoryPrototypeStateStoreOptions {
  maxKeys?: number;
  now?: () => number;
}

export class InMemoryPrototypeStateStore implements PrototypeStateStorePort {
  private readonly docs = new Map<string, Map<string, PrototypeStateDocument>>();
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(options: InMemoryPrototypeStateStoreOptions = {}) {
    this.maxKeys = options.maxKeys ?? MAX_PROTOTYPE_STATE_KEYS;
    this.now = options.now ?? Date.now;
  }

  private bucket(prototypeId: string): Map<string, PrototypeStateDocument> {
    let map = this.docs.get(prototypeId);
    if (!map) {
      map = new Map();
      this.docs.set(prototypeId, map);
    }
    return map;
  }

  async listEntries(uid: string, prototypeId: string): Promise<PrototypeStateEntry[]> {
    const pid = assertValidPrototypeId(prototypeId);
    const map = this.docs.get(pid);
    if (!map) return [];
    const entries: PrototypeStateEntry[] = [];
    for (const doc of map.values()) {
      if (doc.ownerUid !== uid) continue;
      entries.push(toStateEntry(doc));
    }
    entries.sort((a, b) => a.key.localeCompare(b.key));
    return entries.map(cloneEntry);
  }

  async getEntry(
    uid: string,
    prototypeId: string,
    key: string,
  ): Promise<PrototypeStateEntry | null> {
    const pid = assertValidPrototypeId(prototypeId);
    const cleanKey = assertValidStateKey(key);
    const doc = this.docs.get(pid)?.get(cleanKey);
    if (!doc || doc.ownerUid !== uid) return null;
    return cloneEntry(toStateEntry(doc));
  }

  async setEntry(
    uid: string,
    prototypeId: string,
    key: string,
    input: SetPrototypeStateInput,
  ): Promise<PrototypeStateEntry> {
    const pid = assertValidPrototypeId(prototypeId);
    const cleanKey = assertValidStateKey(key);
    const map = this.bucket(pid);
    const existing = map.get(cleanKey);
    const ownedExisting = existing && existing.ownerUid === uid ? existing : undefined;
    const currentVersion = ownedExisting ? ownedExisting.version : 0;

    if (existing && existing.ownerUid !== uid) {
      throw new PrototypeStateStoreError(404, 'prototype_not_found', 'Prototype not found.');
    }

    if (input.ifVersion !== undefined && input.ifVersion !== currentVersion) {
      throw new PrototypeStateStoreError(
        409,
        'state_version_conflict',
        `State key "${cleanKey}" is at version ${currentVersion}, expected ${input.ifVersion}.`,
        currentVersion,
      );
    }

    if (!ownedExisting) {
      let ownedCount = 0;
      for (const doc of map.values()) {
        if (doc.ownerUid === uid) ownedCount += 1;
      }
      if (ownedCount >= this.maxKeys) {
        throw new PrototypeStateStoreError(
          400,
          'state_key_limit_exceeded',
          `Prototype may store at most ${this.maxKeys} state keys.`,
        );
      }
    }

    const nextDoc: PrototypeStateDocument = {
      key: cleanKey,
      valueJson: input.valueJson,
      version: currentVersion + 1,
      updatedAt: this.now(),
      updatedBy: input.updatedBy,
      ownerUid: uid,
    };
    map.set(cleanKey, nextDoc);
    return cloneEntry(toStateEntry(nextDoc));
  }

  async deleteEntry(uid: string, prototypeId: string, key: string): Promise<void> {
    const pid = assertValidPrototypeId(prototypeId);
    const cleanKey = assertValidStateKey(key);
    const map = this.docs.get(pid);
    if (!map) return;
    const existing = map.get(cleanKey);
    if (existing && existing.ownerUid === uid) {
      map.delete(cleanKey);
    }
  }

  keyCount(prototypeId: string): number {
    return this.docs.get(prototypeId)?.size ?? 0;
  }
}

export function createInMemoryPrototypeStateStore(
  options?: InMemoryPrototypeStateStoreOptions,
): InMemoryPrototypeStateStore {
  return new InMemoryPrototypeStateStore(options);
}

/* -------------------------------------------------------------------------- */
/* Firestore implementation                                                   */
/* -------------------------------------------------------------------------- */

export class FirestorePrototypeStateStore implements PrototypeStateStorePort {
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(options: { maxKeys?: number; now?: () => number } = {}) {
    this.maxKeys = options.maxKeys ?? MAX_PROTOTYPE_STATE_KEYS;
    this.now = options.now ?? Date.now;
  }

  async listEntries(uid: string, prototypeId: string): Promise<PrototypeStateEntry[]> {
    const pid = assertValidPrototypeId(prototypeId);
    const snap = await stateCol(pid).where('ownerUid', '==', uid).get();
    const entries: PrototypeStateEntry[] = [];
    for (const doc of snap.docs) {
      const data = doc.data() as Partial<PrototypeStateDocument> | undefined;
      if (!data || data.ownerUid !== uid) continue;
      if (typeof data.valueJson !== 'string' || typeof data.version !== 'number') continue;
      entries.push(
        toStateEntry({
          key: typeof data.key === 'string' && data.key ? data.key : doc.id,
          valueJson: data.valueJson,
          version: data.version,
          updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : 0,
          updatedBy: data.updatedBy === 'prototype' ? 'prototype' : 'api',
          ownerUid: data.ownerUid,
        }),
      );
    }
    entries.sort((a, b) => a.key.localeCompare(b.key));
    return entries;
  }

  async getEntry(
    uid: string,
    prototypeId: string,
    key: string,
  ): Promise<PrototypeStateEntry | null> {
    const pid = assertValidPrototypeId(prototypeId);
    const cleanKey = assertValidStateKey(key);
    const snap = await stateCol(pid).doc(cleanKey).get();
    const data = snap.data() as Partial<PrototypeStateDocument> | undefined;
    if (!snap.exists || !data || data.ownerUid !== uid) return null;
    if (typeof data.valueJson !== 'string' || typeof data.version !== 'number') return null;
    return toStateEntry({
      key: typeof data.key === 'string' && data.key ? data.key : cleanKey,
      valueJson: data.valueJson,
      version: data.version,
      updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : 0,
      updatedBy: data.updatedBy === 'prototype' ? 'prototype' : 'api',
      ownerUid: data.ownerUid,
    });
  }

  async setEntry(
    uid: string,
    prototypeId: string,
    key: string,
    input: SetPrototypeStateInput,
  ): Promise<PrototypeStateEntry> {
    const pid = assertValidPrototypeId(prototypeId);
    const cleanKey = assertValidStateKey(key);
    const ref = stateCol(pid).doc(cleanKey);

    // Count existing keys before opening the transaction so we can reject
    // writes that would create a new key past the per-prototype cap without
    // reading the whole collection inside a single-document transaction seam.
    const existingSnap = await stateCol(pid).where('ownerUid', '==', uid).get();
    const existingKeys = new Set(existingSnap.docs.map((d) => d.id));
    const isLikelyNew = !existingKeys.has(cleanKey);
    if (isLikelyNew && existingKeys.size >= this.maxKeys) {
      throw new PrototypeStateStoreError(
        400,
        'state_key_limit_exceeded',
        `Prototype may store at most ${this.maxKeys} state keys.`,
      );
    }

    const saved = await adminDb().runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.data() as Partial<PrototypeStateDocument> | undefined;
      if (snap.exists && existing && existing.ownerUid !== uid) {
        throw new PrototypeStateStoreError(404, 'prototype_not_found', 'Prototype not found.');
      }
      const currentVersion =
        snap.exists && existing && typeof existing.version === 'number' ? existing.version : 0;

      if (input.ifVersion !== undefined && input.ifVersion !== currentVersion) {
        throw new PrototypeStateStoreError(
          409,
          'state_version_conflict',
          `State key "${cleanKey}" is at version ${currentVersion}, expected ${input.ifVersion}.`,
          currentVersion,
        );
      }

      const nextDoc: PrototypeStateDocument = {
        key: cleanKey,
        valueJson: input.valueJson,
        version: currentVersion + 1,
        updatedAt: this.now(),
        updatedBy: input.updatedBy,
        ownerUid: uid,
      };
      tx.set(ref, nextDoc);
      return nextDoc;
    });

    return toStateEntry(saved);
  }

  async deleteEntry(uid: string, prototypeId: string, key: string): Promise<void> {
    const pid = assertValidPrototypeId(prototypeId);
    const cleanKey = assertValidStateKey(key);
    const ref = stateCol(pid).doc(cleanKey);
    const snap = await ref.get();
    const data = snap.data() as Partial<PrototypeStateDocument> | undefined;
    if (snap.exists && data?.ownerUid === uid) {
      await ref.delete().catch(() => {});
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Rate limiter (in memory, per server process)                               */
/* -------------------------------------------------------------------------- */

/**
 * In-memory sliding-window limiter for prototype state writes.
 * Note: state is held in memory **per server process** (not shared across
 * multiple Cloud Run instances).
 */
export function createInMemoryPrototypeStateRateLimiter(options?: {
  limit?: number;
  windowMs?: number;
  now?: () => number;
}): PrototypeStateRateLimiter {
  const limiter = createRateLimiter({
    limit: options?.limit ?? PROTOTYPE_STATE_WRITE_RATE_LIMIT_PER_MINUTE,
    windowMs: options?.windowMs ?? PROTOTYPE_STATE_WRITE_RATE_WINDOW_MS,
    now: options?.now,
  });
  return {
    take(prototypeId: string): number {
      return limiter.take(prototypeId);
    },
  };
}

const defaultStateStore = new FirestorePrototypeStateStore();
let testStateStoreOverride: PrototypeStateStorePort | null = null;
let defaultStateRateLimiter: PrototypeStateRateLimiter =
  createInMemoryPrototypeStateRateLimiter();
let testStateRateLimiterOverride: PrototypeStateRateLimiter | null = null;

export function getPrototypeStateStore(): PrototypeStateStorePort {
  return testStateStoreOverride ?? defaultStateStore;
}

export function setPrototypeStateStoreForTests(store: PrototypeStateStorePort | null): void {
  testStateStoreOverride = store;
}

export function setPrototypeStateRateLimiterForTests(
  limiter: PrototypeStateRateLimiter | null,
): void {
  testStateRateLimiterOverride = limiter;
}

export function resetPrototypeStateRateLimiterForTests(): void {
  testStateRateLimiterOverride = null;
  defaultStateRateLimiter = createInMemoryPrototypeStateRateLimiter();
}

export function consumePrototypeStateWriteRateLimit(prototypeId: string): number {
  const limiter = testStateRateLimiterOverride ?? defaultStateRateLimiter;
  return limiter.take(prototypeId);
}

export async function cleanupPrototypeStateSubcollection(prototypeId: string): Promise<void> {
  try {
    const snap = await stateCol(prototypeId).get();
    await Promise.all(snap.docs.map((doc) => doc.ref.delete().catch(() => {})));
  } catch {
    // Best-effort cleanup on prototype deletion
  }
}
