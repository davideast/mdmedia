import { mock } from 'bun:test';
import assert from 'node:assert/strict';

type Data = Record<string, unknown>;

const documents = new Map<string, Data>();
const storageBlobs = new Map<string, Buffer>();

class Ref {
  constructor(readonly path: string) {}
  get id() {
    return this.path.split('/').at(-1)!;
  }
  async get() {
    const data = documents.get(this.path);
    return {
      ref: this,
      id: this.id,
      exists: !!data,
      data: () => (data ? structuredClone(data) : undefined),
    };
  }
  async set(data: Data) {
    documents.set(this.path, structuredClone(data));
  }
  async update(patch: Data) {
    assert(documents.has(this.path), `Missing ${this.path}`);
    documents.set(this.path, { ...documents.get(this.path), ...structuredClone(patch) });
  }
  async delete() {
    documents.delete(this.path);
  }
}

class Query {
  constructor(
    readonly collection: string,
    readonly filters: Array<[string, string, unknown]> = [],
  ) {}
  doc(id: string) {
    return new Ref(`${this.collection}/${id}`);
  }
  where(field: string, op: string, value: unknown) {
    return new Query(this.collection, [...this.filters, [field, op, value]]);
  }
  async get() {
    const depth = this.collection.split('/').length + 1;
    const entries = [...documents.entries()]
      .filter(([path]) => path.startsWith(`${this.collection}/`) && path.split('/').length === depth)
      .filter(([, data]) =>
        this.filters.every(([field, op, expected]) => op === '==' && data[field] === expected),
      );
    return {
      empty: entries.length === 0,
      docs: entries.map(([path]) => {
        const ref = new Ref(path);
        return { id: ref.id, ref, data: () => structuredClone(documents.get(path)) };
      }),
    };
  }
}

const db = {
  collection: (name: string) => new Query(name),
  async runTransaction<T>(
    run: (tx: {
      get: (r: Ref) => ReturnType<Ref['get']>;
      set: (r: Ref, data: Data) => void;
      delete: (r: Ref) => void;
    }) => Promise<T>,
  ) {
    return run({
      get: (r) => r.get(),
      set: (r, d) => {
        documents.set(r.path, structuredClone(d));
      },
      delete: (r) => {
        documents.delete(r.path);
      },
    });
  },
};

const bucket = {
  file(path: string) {
    return {
      name: path,
      async save(data: Buffer | Uint8Array) {
        storageBlobs.set(path, Buffer.from(data));
      },
      async download(): Promise<[Buffer]> {
        return [Buffer.from(storageBlobs.get(path) ?? [])];
      },
      async delete() {
        storageBlobs.delete(path);
      },
    };
  },
  async deleteFiles({ prefix }: { prefix: string }) {
    for (const key of [...storageBlobs.keys()]) {
      if (key.startsWith(prefix)) storageBlobs.delete(key);
    }
  },
};

mock.module('../../../studio/src/lib/firebase-admin', () => ({
  adminDb: () => db,
  adminBucket: () => bucket,
  isAllowlisted: async () => true,
  verifyUser: async (header: string) =>
    header === 'Bearer alice-session'
      ? { uid: 'alice', email: 'alice@example.test' }
      : header === 'Bearer bob-session'
        ? { uid: 'bob', email: 'bob@example.test' }
        : null,
}));

const { generateApiKey } = await import('../../../studio/src/lib/api-key-token');
const { createApiKey } = await import('../../../studio/src/lib/api-keys');
const { createPrototype, deletePrototype } = await import(
  '../../../studio/src/lib/prototype-server'
);
const {
  createInMemoryPrototypeStateRateLimiter,
  createInMemoryPrototypeStateStore,
  setPrototypeStateRateLimiterForTests,
  setPrototypeStateStoreForTests,
} = await import('../../../studio/src/lib/prototypes/prototype-state-store-server');
const { MAX_PROTOTYPE_STATE_VALUE_BYTES, STUDIO_STATE_SOURCE_HEADER } = await import(
  '../../../studio/src/lib/prototypes/state'
);
const listRoute = await import(
  '../../../studio/src/app/api/v1/prototypes/[id]/state/route'
);
const keyRoute = await import(
  '../../../studio/src/app/api/v1/prototypes/[id]/state/[key]/route'
);

// Fresh key minted via createApiKey gets every scope including prototypes:call
const fresh = await createApiKey('alice', 'alice@example.test', 'state test');
const keyWithCallToken = fresh.token;

// Legacy key WITHOUT prototypes:call
const oldKey = generateApiKey();
const keyNoCallToken = oldKey.token;
documents.set(`apiKeys/${oldKey.keyId}`, {
  ownerUid: 'alice',
  ownerEmail: 'alice@example.test',
  hash: oldKey.hash,
  scopes: ['prototypes:read', 'prototypes:write'],
  revokedAt: null,
  lastUsedAt: Date.now(),
});

documents.set('allowlist/alice@example.test', { enabled: true });
documents.set('allowlist/bob@example.test', { enabled: true });

const created = await createPrototype('alice', { title: 'State App', template: 'vite-react' });
const pid = created.id;

const baseUrl = `http://localhost/api/v1/prototypes/${pid}/state`;

function reqList(token?: string) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  return listRoute.GET(new Request(baseUrl, { headers }), {
    params: Promise.resolve({ id: pid }),
  });
}

function reqGet(key: string, token?: string) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  return keyRoute.GET(new Request(`${baseUrl}/${encodeURIComponent(key)}`, { headers }), {
    params: Promise.resolve({ id: pid, key }),
  });
}

function reqPut(
  key: string,
  body: unknown,
  token?: string,
  extraHeaders?: Record<string, string>,
) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  return keyRoute.PUT(
    new Request(`${baseUrl}/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: pid, key }) },
  );
}

function reqDelete(key: string, token?: string) {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  return keyRoute.DELETE(
    new Request(`${baseUrl}/${encodeURIComponent(key)}`, { method: 'DELETE', headers }),
    { params: Promise.resolve({ id: pid, key }) },
  );
}

// 1. Auth & scope checks
{
  const unauth = await reqList();
  assert.equal(unauth.status, 401);

  const deniedList = await reqList(keyNoCallToken);
  assert.equal(deniedList.status, 403);
  const deniedListJson = (await deniedList.json()) as { error: { code: string } };
  assert.equal(deniedListJson.error.code, 'insufficient_scope');

  const deniedPut = await reqPut('bill', { value: 10 }, keyNoCallToken);
  assert.equal(deniedPut.status, 403);

  const deniedDel = await reqDelete('bill', keyNoCallToken);
  assert.equal(deniedDel.status, 403);

  const nonOwner = await reqList('bob-session');
  assert.equal(nonOwner.status, 404);
}

// 2. Empty list, 404 missing key, round-trip CRUD using real FirestorePrototypeStateStore (mocked adminDb)
{
  const emptyRes = await reqList(keyWithCallToken);
  assert.equal(emptyRes.status, 200);
  assert.deepEqual(await emptyRes.json(), { entries: [] });

  const missRes = await reqGet('bill', keyWithCallToken);
  assert.equal(missRes.status, 404);
  const missBody = (await missRes.json()) as { error: { code: string } };
  assert.equal(missBody.error.code, 'state_key_not_found');

  // Create key with ifVersion: 0 (create-only)
  const put1 = await reqPut('bill', { value: 84.5, ifVersion: 0 }, keyWithCallToken);
  assert.equal(put1.status, 200);
  const entry1 = (await put1.json()) as Record<string, unknown>;
  assert.equal(entry1.key, 'bill');
  assert.equal(entry1.value, 84.5);
  assert.equal(entry1.version, 1);
  assert.equal(entry1.updatedBy, 'api');

  // API key cannot spoof updatedBy: 'prototype' via header
  const spoof = await reqPut(
    'tipPercent',
    { value: 18 },
    keyWithCallToken,
    { [STUDIO_STATE_SOURCE_HEADER]: 'prototype' },
  );
  assert.equal(spoof.status, 200);
  assert.equal(((await spoof.json()) as { updatedBy: string }).updatedBy, 'api');

  // Signed-in user tab WITH header records updatedBy: 'prototype'
  const fromProto = await reqPut(
    'matrix',
    { value: [[1, 2], [3, null, 'ok']] },
    'alice-session',
    { [STUDIO_STATE_SOURCE_HEADER]: 'prototype' },
  );
  assert.equal(fromProto.status, 200);
  const matrixEntry = (await fromProto.json()) as {
    value: unknown;
    version: number;
    updatedBy: string;
  };
  assert.deepEqual(matrixEntry.value, [[1, 2], [3, null, 'ok']]);
  assert.equal(matrixEntry.version, 1);
  assert.equal(matrixEntry.updatedBy, 'prototype');

  // Stored document uses valueJson string (so nested arrays are valid in Firestore)
  const rawDoc = documents.get(`prototypes/${pid}/state/matrix`);
  assert.equal(typeof rawDoc?.valueJson, 'string');
  assert.equal(rawDoc?.ownerUid, 'alice');

  // Version conflict check (`ifVersion` stale)
  const conflict = await reqPut('bill', { value: 99, ifVersion: 0 }, keyWithCallToken);
  assert.equal(conflict.status, 409);
  const conflictBody = (await conflict.json()) as {
    error: { code: string; currentVersion: number };
  };
  assert.equal(conflictBody.error.code, 'state_version_conflict');
  assert.equal(conflictBody.error.currentVersion, 1);

  // Valid optimistic concurrency update (`ifVersion: 1` -> `version: 2`)
  const put2 = await reqPut('bill', { value: 120, ifVersion: 1 }, keyWithCallToken);
  assert.equal(put2.status, 200);
  assert.equal(((await put2.json()) as { version: number }).version, 2);

  // Explicit `null` is a valid state value
  const putNull = await reqPut('note', { value: null }, keyWithCallToken);
  assert.equal(putNull.status, 200);
  assert.equal(((await putNull.json()) as { value: unknown }).value, null);

  // List returns sorted entries
  const listRes = await reqList(keyWithCallToken);
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { entries: Array<{ key: string }> };
  assert.deepEqual(
    listBody.entries.map((e) => e.key),
    ['bill', 'matrix', 'note', 'tipPercent'],
  );

  // Non-owner cannot read or modify Alice's key
  assert.equal((await reqGet('bill', 'bob-session')).status, 404);
  assert.equal((await reqPut('bill', { value: 1 }, 'bob-session')).status, 404);
  assert.equal((await reqDelete('bill', 'bob-session')).status, 404);

  // Delete is idempotent 204
  const del1 = await reqDelete('note', keyWithCallToken);
  assert.equal(del1.status, 204);
  assert.equal((await reqGet('note', keyWithCallToken)).status, 404);
  assert.equal((await reqDelete('note', keyWithCallToken)).status, 204);
}

// 3. Validation errors (bad keys, forbidden keys, missing/extra fields, size limit)
{
  for (const badKey of ['1bad', '_hidden', 'has/slash', 'constructor', 'prototype', '__proto__', 'a'.repeat(65)]) {
    const res = await reqGet(badKey, keyWithCallToken);
    assert.equal(res.status, 400, `expected 400 for key "${badKey}"`);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'invalid_state_key');
  }

  const missingVal = await reqPut('bill', {}, keyWithCallToken);
  assert.equal(missingVal.status, 400);

  const extraField = await reqPut('bill', { value: 1, sneaky: true }, keyWithCallToken);
  assert.equal(extraField.status, 400);

  const badVer = await reqPut('bill', { value: 1, ifVersion: -1 }, keyWithCallToken);
  assert.equal(badVer.status, 400);

  const tooBig = await reqPut(
    'blob',
    { value: 'x'.repeat(MAX_PROTOTYPE_STATE_VALUE_BYTES + 10) },
    keyWithCallToken,
  );
  assert.equal(tooBig.status, 413);
  assert.equal(((await tooBig.json()) as { error: { code: string } }).error.code, 'state_value_too_large');

  const protoPollution = await reqPut(
    'safe',
    '{"value":{"__proto__":{"polluted":true}}}',
    keyWithCallToken,
  );
  assert.equal(protoPollution.status, 400);
}

// 4. Key-count limit via InMemoryPrototypeStateStore seam (maxKeys: 2)
{
  const smallStore = createInMemoryPrototypeStateStore({ maxKeys: 2 });
  setPrototypeStateStoreForTests(smallStore);
  assert.equal((await reqPut('a', { value: 1 }, keyWithCallToken)).status, 200);
  assert.equal((await reqPut('b', { value: 2 }, keyWithCallToken)).status, 200);
  // Updating existing key stays allowed at the limit
  assert.equal((await reqPut('a', { value: 10 }, keyWithCallToken)).status, 200);
  // Creating a 3rd key fails
  const third = await reqPut('c', { value: 3 }, keyWithCallToken);
  assert.equal(third.status, 400);
  assert.equal(
    ((await third.json()) as { error: { code: string } }).error.code,
    'state_key_limit_exceeded',
  );
  setPrototypeStateStoreForTests(null);
}

// 5. Write rate limit (per prototype, 429 + Retry-After)
{
  let clock = 100_000;
  setPrototypeStateRateLimiterForTests(
    createInMemoryPrototypeStateRateLimiter({ limit: 2, windowMs: 60_000, now: () => clock }),
  );
  assert.equal((await reqPut('r1', { value: 1 }, keyWithCallToken)).status, 200);
  assert.equal((await reqPut('r1', { value: 2 }, keyWithCallToken)).status, 200);
  const limited = await reqPut('r1', { value: 3 }, keyWithCallToken);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('Retry-After')) >= 1);
  // Reads are not blocked by write limiter
  assert.equal((await reqGet('r1', keyWithCallToken)).status, 200);
  // Window rolls over
  clock += 60_001;
  assert.equal((await reqPut('r1', { value: 4 }, keyWithCallToken)).status, 200);
  setPrototypeStateRateLimiterForTests(null);
}

// 6. Deleting the prototype removes its state subcollection
{
  assert.ok(documents.has(`prototypes/${pid}/state/bill`));
  await deletePrototype('alice', pid);
  const remainingStateDocs = [...documents.keys()].filter((k) =>
    k.startsWith(`prototypes/${pid}/state/`),
  );
  assert.deepEqual(remainingStateDocs, []);
}

console.log('PROTOTYPE_STATE_ROUTES_FIXTURE_OK');
