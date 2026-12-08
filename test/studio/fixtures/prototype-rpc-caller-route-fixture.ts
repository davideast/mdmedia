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
  orderBy() {
    return this;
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
  async deleteFiles() {},
};

mock.module('../../../studio/src/lib/firebase-admin', () => ({
  adminDb: () => db,
  adminBucket: () => bucket,
  isAllowlisted: async () => true,
  verifyUser: async (header: string) =>
    header === 'Bearer owner'
      ? { uid: 'owner', email: 'owner@example.test' }
      : header === 'Bearer other'
        ? { uid: 'other', email: 'other@example.test' }
        : null,
}));

const { API_KEY_SCOPES, generateApiKey } = await import('../../../studio/src/lib/api-key-token');
const { createApiKey } = await import('../../../studio/src/lib/api-keys');
assert(API_KEY_SCOPES.includes('prototypes:call'), 'API_KEY_SCOPES must contain prototypes:call');

// Key WITHOUT prototypes:call (simulating an older key minted before this feature)
const oldKey = generateApiKey();
documents.set(`apiKeys/${oldKey.keyId}`, {
  ownerUid: 'owner',
  ownerEmail: 'owner@example.test',
  hash: oldKey.hash,
  scopes: ['prototypes:read', 'prototypes:write'],
  revokedAt: null,
  lastUsedAt: Date.now(),
});

// Fresh key minted by createApiKey() automatically receives prototypes:call
const freshKey = await createApiKey('owner', 'owner@example.test', 'CLI test');
assert(freshKey.key.scopes.includes('prototypes:call'), 'New key must include prototypes:call');

const { createPrototype } = await import('../../../studio/src/lib/prototype-server');
const {
  createInMemoryPrototypeRpcStore,
  setPrototypeRpcCallTimeoutMsForTests,
  setPrototypeRpcStoreForTests,
} = await import('../../../studio/src/lib/prototypes/prototype-rpc-store-server');
const { MAX_PROTOTYPE_RPC_PARAMS_BYTES } = await import('../../../studio/src/lib/prototypes/rpc');
const rpcRoute = await import('../../../studio/src/app/api/v1/prototypes/[id]/rpc/route');
const callsListRoute = await import(
  '../../../studio/src/app/api/v1/prototypes/[id]/rpc/calls/route'
);
const callDetailRoute = await import(
  '../../../studio/src/app/api/v1/prototypes/[id]/rpc/calls/[callId]/route'
);

let clock = 1_000_000;
const store = createInMemoryPrototypeRpcStore({ now: () => clock });
setPrototypeRpcStoreForTests(store);
setPrototypeRpcCallTimeoutMsForTests(200);

const proto = await createPrototype('owner', { title: 'Tip Splitter' });
const ctx = { params: Promise.resolve({ id: proto.id }) };

const makeGet = (auth?: string) =>
  new Request(`http://localhost/api/v1/prototypes/${proto.id}/rpc`, {
    method: 'GET',
    headers: auth ? { Authorization: auth } : {},
  });

const makePost = (body: unknown, auth?: string) =>
  new Request(`http://localhost/api/v1/prototypes/${proto.id}/rpc`, {
    method: 'POST',
    headers: {
      ...(auth ? { Authorization: auth } : {}),
      'Content-Type': 'application/json',
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

// 1. Unauthenticated -> 401
assert.equal((await rpcRoute.GET(makeGet(), ctx)).status, 401);
assert.equal((await rpcRoute.POST(makePost({ method: 'getTotals' }), ctx)).status, 401);

// 2. API key without prototypes:call -> 403 insufficient_scope
const oldGet = await rpcRoute.GET(makeGet(`Bearer ${oldKey.token}`), ctx);
assert.equal(oldGet.status, 403);
assert.equal(((await oldGet.json()) as { error: { code: string } }).error.code, 'insufficient_scope');

const oldPost = await rpcRoute.POST(
  makePost({ method: 'getTotals' }, `Bearer ${oldKey.token}`),
  ctx,
);
assert.equal(oldPost.status, 403);
assert.equal(
  ((await oldPost.json()) as { error: { code: string } }).error.code,
  'insufficient_scope',
);

// 3. Non-owner -> 404
assert.equal((await rpcRoute.GET(makeGet('Bearer other'), ctx)).status, 404);
assert.equal(
  (await rpcRoute.POST(makePost({ method: 'getTotals' }, 'Bearer other'), ctx)).status,
  404,
);

// 4. Prototype offline before first probe -> GET /rpc answers 200 with online: false and empty methods
const offlineGet = await rpcRoute.GET(makeGet(`Bearer ${freshKey.token}`), ctx);
assert.equal(offlineGet.status, 200);
const offlineGetJson = (await offlineGet.json()) as {
  online: boolean;
  activeTabs: number;
  methods: unknown[];
  methodsUpdatedAt: number | null;
  queuedCalls: number;
};
assert.equal(offlineGetJson.online, false);
assert.equal(offlineGetJson.activeTabs, 0);
assert.deepEqual(offlineGetJson.methods, []);
assert.equal(offlineGetJson.methodsUpdatedAt, null);
assert.equal(offlineGetJson.queuedCalls, 0);

const offlinePost = await rpcRoute.POST(
  makePost({ method: 'getTotals', params: {} }, `Bearer ${freshKey.token}`),
  ctx,
);
assert.equal(offlinePost.status, 409);
assert.equal(
  ((await offlinePost.json()) as { error: { code: string } }).error.code,
  'rpc_methods_unknown',
);

// Seed a fresh heartbeat
const methods = [
  {
    name: 'setBill',
    description: 'Set the bill amount in dollars',
    params: {
      type: 'object' as const,
      properties: {
        amount: { type: 'number' as const, description: 'Bill subtotal' },
      },
      required: ['amount'],
    },
  },
  {
    name: 'getTotals',
    description: 'Get the current totals',
    params: { type: 'object' as const, properties: {}, required: [] },
  },
  {
    name: 'boom',
    description: 'Throws a handler error',
    params: { type: 'object' as const, properties: {}, required: [] },
  },
  {
    name: 'oversizedResult',
    description: 'Reports an oversized result error',
    params: { type: 'object' as const, properties: {}, required: [] },
  },
  {
    name: 'slow',
    description: 'Never resolves',
    params: { type: 'object' as const, properties: {}, required: [] },
  },
];
await store.upsertSession('owner', proto.id, 'tab_1', methods, { probed: true });
const savedManifestTime = clock;
// An un-probed empty heartbeat must not erase the saved method manifest
clock += 1_000;
await store.upsertSession('owner', proto.id, 'tab_1', [], { probed: false });
// Refreshing back with identical methods should be a no-op write on the manifest
await store.upsertSession('owner', proto.id, 'tab_1', methods, { probed: true });
assert.equal(store.manifestWriteCount(proto.id), 1);

// 5. GET rpc while online lists methods and cache-control header
const liveGet = await rpcRoute.GET(makeGet(`Bearer ${freshKey.token}`), ctx);
assert.equal(liveGet.status, 200);
assert.equal(liveGet.headers.get('cache-control'), 'no-store');
const liveList = (await liveGet.json()) as {
  prototypeId: string;
  methods: Array<{ name: string }>;
  builtinMethods: string[];
  activeTabs: number;
};
assert.equal(liveList.prototypeId, proto.id);
assert.deepEqual(
  liveList.methods.map((m) => m.name),
  ['setBill', 'getTotals', 'boom', 'oversizedResult', 'slow'],
);
assert.deepEqual(liveList.builtinMethods, ['rpc.list']);
assert.equal(liveList.activeTabs, 1);

// 6. Unknown method -> 404 rpc_method_not_found
const unknownRes = await rpcRoute.POST(
  makePost({ method: 'doesNotExist', params: {} }, `Bearer ${freshKey.token}`),
  ctx,
);
assert.equal(unknownRes.status, 404);
assert.equal(
  ((await unknownRes.json()) as { error: { code: string } }).error.code,
  'rpc_method_not_found',
);

// 7. Invalid request keys / JSON / missing required param / wrong primitive type / >64 KB params
const badJson = await rpcRoute.POST(makePost('{broken', `Bearer ${freshKey.token}`), ctx);
assert.equal(badJson.status, 400);

const extraField = await rpcRoute.POST(
  makePost({ method: 'getTotals', extra: 1 }, `Bearer ${freshKey.token}`),
  ctx,
);
assert.equal(extraField.status, 400);

const missingParam = await rpcRoute.POST(
  makePost({ method: 'setBill', params: {} }, `Bearer ${freshKey.token}`),
  ctx,
);
assert.equal(missingParam.status, 400);
assert.equal(
  ((await missingParam.json()) as { error: { code: string } }).error.code,
  'invalid_rpc_params',
);

const wrongType = await rpcRoute.POST(
  makePost({ method: 'setBill', params: { amount: '100' } }, `Bearer ${freshKey.token}`),
  ctx,
);
assert.equal(wrongType.status, 400);
assert.equal(
  ((await wrongType.json()) as { error: { code: string } }).error.code,
  'invalid_rpc_params',
);

const hugeParams = await rpcRoute.POST(
  makePost(
    {
      method: 'getTotals',
      params: { blob: 'x'.repeat(MAX_PROTOTYPE_RPC_PARAMS_BYTES + 100) },
    },
    `Bearer ${freshKey.token}`,
  ),
  ctx,
);
assert.equal(hugeParams.status, 413);
assert.equal(
  ((await hugeParams.json()) as { error: { code: string } }).error.code,
  'rpc_params_too_large',
);

// 8. Wire simulated tab listener to answer pending calls
const unsub = store.onPrototypeCall(proto.id, (call) => {
  if (call.status !== 'pending') return;
  if (call.method === 'slow') return; // intentionally ignore so timeout triggers
  queueMicrotask(async () => {
    const claimed = await store.claimCall('owner', proto.id, call.id, 'tab_1');
    if (!claimed.claimed) return;
    if (call.method === 'setBill') {
      await store.completeCall('owner', proto.id, call.id, {
        ok: true,
        tabId: 'tab_1',
        result: { bill: call.params.amount, total: Number(call.params.amount) * 1.18 },
      });
    } else if (call.method === 'rpc.list') {
      await store.completeCall('owner', proto.id, call.id, {
        ok: true,
        tabId: 'tab_1',
        result: { methods },
      });
    } else if (call.method === 'boom') {
      await store.completeCall('owner', proto.id, call.id, {
        ok: false,
        tabId: 'tab_1',
        errorCode: 'rpc_handler_error',
        errorMessage: 'Bill cannot be negative',
      });
    } else if (call.method === 'oversizedResult') {
      await store.completeCall('owner', proto.id, call.id, {
        ok: false,
        tabId: 'tab_1',
        errorCode: 'rpc_result_too_large',
        errorMessage: 'RPC result exceeds the 256 KB limit.',
      });
    }
  });
});

// Success with API key — retains call doc and includes callId
const okRes = await rpcRoute.POST(
  makePost({ method: 'setBill', params: { amount: 100 } }, `Bearer ${freshKey.token}`),
  ctx,
);
assert.equal(okRes.status, 200);
const okJson = (await okRes.json()) as { result: unknown; callId: string };
assert.deepEqual(okJson.result, { bill: 100, total: 118 });
assert.ok(okJson.callId.startsWith('call_'));
assert.equal(store.callCount(proto.id), 1, 'Completed call doc must be retained');

// Fetch retained result via GET /rpc/calls/[callId]
const fetchRetained = await callDetailRoute.GET(
  new Request(`http://localhost/api/v1/prototypes/${proto.id}/rpc/calls/${okJson.callId}`, {
    headers: { Authorization: `Bearer ${freshKey.token}` },
  }),
  { params: Promise.resolve({ id: proto.id, callId: okJson.callId }) },
);
assert.equal(fetchRetained.status, 200);
const retainedBody = (await fetchRetained.json()) as {
  callId: string;
  status: string;
  result: unknown;
};
assert.equal(retainedBody.callId, okJson.callId);
assert.equal(retainedBody.status, 'completed');
assert.deepEqual(retainedBody.result, { bill: 100, total: 118 });

// Scope check on /rpc/calls and /rpc/calls/[callId]
const scopeDeniedCalls = await callsListRoute.GET(
  new Request(`http://localhost/api/v1/prototypes/${proto.id}/rpc/calls`, {
    headers: { Authorization: `Bearer ${oldKey.token}` },
  }),
  ctx,
);
assert.equal(scopeDeniedCalls.status, 403);

// Success with built-in rpc.list and browser session auth
clock += 10;
const listCallRes = await rpcRoute.POST(
  makePost({ method: 'rpc.list', params: {} }, 'Bearer owner'),
  ctx,
);
assert.equal(listCallRes.status, 200);
const listCallBody = (await listCallRes.json()) as {
  callId: string;
  result: { methods: Array<{ name: string }> };
};
assert.equal(listCallBody.result.methods.length, 5);
assert.ok(listCallBody.callId.startsWith('call_'));

// Handler error -> 422 rpc_handler_error with message (retained as status: 'error')
clock += 10;
const errRes = await rpcRoute.POST(
  makePost({ method: 'boom', params: {} }, `Bearer ${freshKey.token}`),
  ctx,
);
assert.equal(errRes.status, 422);
const errBody = (await errRes.json()) as { error: { code: string; message: string } };
assert.equal(errBody.error.code, 'rpc_handler_error');
assert.equal(errBody.error.message, 'Bill cannot be negative');

// Oversized result error -> 422 rpc_result_too_large
clock += 10;
const bigRes = await rpcRoute.POST(
  makePost({ method: 'oversizedResult', params: {} }, `Bearer ${freshKey.token}`),
  ctx,
);
assert.equal(bigRes.status, 422);
assert.equal(
  ((await bigRes.json()) as { error: { code: string } }).error.code,
  'rpc_result_too_large',
);

// Slow call while tab is online -> 202 { callId, status: 'running' }, call KEPT
clock += 10;
setPrototypeRpcCallTimeoutMsForTests(40);
const slowRes = await rpcRoute.POST(
  makePost({ method: 'slow', params: {} }, `Bearer ${freshKey.token}`),
  ctx,
);
assert.equal(slowRes.status, 202);
const slowBody = (await slowRes.json()) as { callId: string; status: string };
assert.equal(slowBody.status, 'running');
assert.ok(slowBody.callId.startsWith('call_'));
assert.ok(slowRes.headers.get('location')?.endsWith(`/rpc/calls/${slowBody.callId}`));

// Complete slow call asynchronously during GET /rpc/calls/[callId]?wait=1 long-poll
const pollPromise = callDetailRoute.GET(
  new Request(`http://localhost/api/v1/prototypes/${proto.id}/rpc/calls/${slowBody.callId}?wait=1`, {
    headers: { Authorization: `Bearer ${freshKey.token}` },
  }),
  { params: Promise.resolve({ id: proto.id, callId: slowBody.callId }) },
);
setTimeout(async () => {
  const claimed = await store.claimCall('owner', proto.id, slowBody.callId, 'tab_1');
  if (claimed.claimed) {
    await store.completeCall('owner', proto.id, slowBody.callId, {
      ok: true,
      tabId: 'tab_1',
      result: { delayed: true },
    });
  }
}, 20);
const pollRes = await pollPromise;
assert.equal(pollRes.status, 200);
const pollBody = (await pollRes.json()) as { status: string; result: unknown };
assert.equal(pollBody.status, 'completed');
assert.deepEqual(pollBody.result, { delayed: true });

// GET /rpc/calls lists newest first WITHOUT raw result payloads
const listedRes = await callsListRoute.GET(
  new Request(`http://localhost/api/v1/prototypes/${proto.id}/rpc/calls`, {
    headers: { Authorization: `Bearer ${freshKey.token}` },
  }),
  ctx,
);
assert.equal(listedRes.status, 200);
const listedBody = (await listedRes.json()) as {
  calls: Array<{ callId: string; status: string; hasResult: boolean; result?: unknown }>;
};
assert.equal(listedBody.calls.length, 5);
assert.equal(listedBody.calls[0]!.callId, slowBody.callId);
assert.equal(listedBody.calls[0]!.hasResult, true);
assert.equal('result' in listedBody.calls[0]!, false);

// wait: false while online returns 202 queued immediately
const asyncRes = await rpcRoute.POST(
  makePost({ method: 'slow', params: {}, wait: false }, `Bearer ${freshKey.token}`),
  ctx,
);
assert.equal(asyncRes.status, 202);
const asyncBody = (await asyncRes.json()) as { callId: string; status: string };
assert.equal(asyncBody.status, 'queued');

// Cancel the queued pending call via DELETE -> 204
const cancelRes = await callDetailRoute.DELETE(
  new Request(`http://localhost/api/v1/prototypes/${proto.id}/rpc/calls/${asyncBody.callId}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${freshKey.token}` },
  }),
  { params: Promise.resolve({ id: proto.id, callId: asyncBody.callId }) },
);
assert.equal(cancelRes.status, 204);
assert.equal(
  (
    await callDetailRoute.GET(
      new Request(`http://localhost/api/v1/prototypes/${proto.id}/rpc/calls/${asyncBody.callId}`, {
        headers: { Authorization: `Bearer ${freshKey.token}` },
      }),
      { params: Promise.resolve({ id: proto.id, callId: asyncBody.callId }) },
    )
  ).status,
  404,
);

// Stop simulated responder before offline checks
unsub();

// Advance clock > 30s -> session expires -> GET /rpc stays 200 with online: false & saved methods
clock += 30_001;
const staleGet = await rpcRoute.GET(makeGet(`Bearer ${freshKey.token}`), ctx);
assert.equal(staleGet.status, 200);
const staleBody = (await staleGet.json()) as {
  online: boolean;
  activeTabs: number;
  methods: Array<{ name: string }>;
  methodsUpdatedAt: number | null;
  queuedCalls: number;
};
assert.equal(staleBody.online, false);
assert.equal(staleBody.activeTabs, 0);
assert.equal(staleBody.methods.length, methods.length);
assert.equal(staleBody.methodsUpdatedAt, savedManifestTime);
assert.equal(staleBody.queuedCalls, 0);

// Offline POST /rpc with saved manifest -> immediate 202 queued with callId and TTL
const queuedOffline = await rpcRoute.POST(
  makePost({ method: 'setBill', params: { amount: 250 }, ttlSeconds: 5 }, `Bearer ${freshKey.token}`),
  ctx,
);
assert.equal(queuedOffline.status, 202);
const queuedBody = (await queuedOffline.json()) as {
  callId: string;
  status: string;
  createdAt: number;
  expiresAt: number;
};
assert.equal(queuedBody.status, 'queued');
assert.equal(queuedBody.expiresAt - queuedBody.createdAt, 5_000);
const withQueuedGet = (await (
  await rpcRoute.GET(makeGet(`Bearer ${freshKey.token}`), ctx)
).json()) as { queuedCalls: number };
assert.equal(withQueuedGet.queuedCalls, 1);

// Bad ttlSeconds rejected with 400
assert.equal(
  (
    await rpcRoute.POST(
      makePost({ method: 'getTotals', ttlSeconds: 0 }, `Bearer ${freshKey.token}`),
      ctx,
    )
  ).status,
  400,
);
assert.equal(
  (
    await rpcRoute.POST(
      makePost({ method: 'getTotals', ttlSeconds: 7 * 86_400 + 1 }, `Bearer ${freshKey.token}`),
      ctx,
    )
  ).status,
  400,
);

// Expiry: advance clock 6 seconds past ttlSeconds -> becomes expired and never claimable
clock += 6_000;
const expiredFetch = await callDetailRoute.GET(
  new Request(`http://localhost/api/v1/prototypes/${proto.id}/rpc/calls/${queuedBody.callId}`, {
    headers: { Authorization: `Bearer ${freshKey.token}` },
  }),
  { params: Promise.resolve({ id: proto.id, callId: queuedBody.callId }) },
);
assert.equal(expiredFetch.status, 200);
assert.equal(((await expiredFetch.json()) as { status: string }).status, 'expired');
const claimExpired = await store.claimCall('owner', proto.id, queuedBody.callId, 'tab_late');
assert.equal(claimExpired.claimed, false);
assert.equal(claimExpired.reason, 'expired');

// Claim lease loss (at-most-once): active claimed call rejects DELETE (409),
// and after 60s without /result turns into error with rpc_tab_lost.
const leaseQueued = (await (
  await rpcRoute.POST(
    makePost({ method: 'getTotals', params: {} }, `Bearer ${freshKey.token}`),
    ctx,
  )
).json()) as { callId: string };
const wonLease = await store.claimCall('owner', proto.id, leaseQueued.callId, 'tab_crash');
assert.equal(wonLease.claimed, true);
assert.equal(
  (
    await callDetailRoute.DELETE(
      new Request(`http://localhost/api/v1/prototypes/${proto.id}/rpc/calls/${leaseQueued.callId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${freshKey.token}` },
      }),
      { params: Promise.resolve({ id: proto.id, callId: leaseQueued.callId }) },
    )
  ).status,
  409,
);
clock += 60_001;
const lostFetch = (await (
  await callDetailRoute.GET(
    new Request(`http://localhost/api/v1/prototypes/${proto.id}/rpc/calls/${leaseQueued.callId}`, {
      headers: { Authorization: `Bearer ${freshKey.token}` },
    }),
    { params: Promise.resolve({ id: proto.id, callId: leaseQueued.callId }) },
  )
).json()) as { status: string; error: { code: string } };
assert.equal(lostFetch.status, 'error');
assert.equal(lostFetch.error.code, 'rpc_tab_lost');
// Second tab cannot re-claim a lost call
const secondTabClaim = await store.claimCall('owner', proto.id, leaseQueued.callId, 'tab_2');
assert.equal(secondTabClaim.claimed, false);
// Finished call CAN be deleted
assert.equal(
  (
    await callDetailRoute.DELETE(
      new Request(`http://localhost/api/v1/prototypes/${proto.id}/rpc/calls/${leaseQueued.callId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${freshKey.token}` },
      }),
      { params: Promise.resolve({ id: proto.id, callId: leaseQueued.callId }) },
    )
  ).status,
  204,
);

// Queue cap (429 rpc_queue_full)
const cappedStore = createInMemoryPrototypeRpcStore({ maxQueuedCalls: 2, now: () => clock });
await cappedStore.upsertSession('owner', proto.id, 'tab_cap', methods, { probed: true });
await cappedStore.removeSession('owner', proto.id, 'tab_cap');
setPrototypeRpcStoreForTests(cappedStore);
assert.equal(
  (await rpcRoute.POST(makePost({ method: 'getTotals' }, `Bearer ${freshKey.token}`), ctx)).status,
  202,
);
assert.equal(
  (await rpcRoute.POST(makePost({ method: 'getTotals' }, `Bearer ${freshKey.token}`), ctx)).status,
  202,
);
const cappedRes = await rpcRoute.POST(
  makePost({ method: 'getTotals' }, `Bearer ${freshKey.token}`),
  ctx,
);
assert.equal(cappedRes.status, 429);
assert.equal(((await cappedRes.json()) as { error: { code: string } }).error.code, 'rpc_queue_full');

// Result retention: 24h after completion records are deleted by housekeeping
setPrototypeRpcStoreForTests(store);
clock += 24 * 60 * 60 * 1_000 + 1;
const afterRetention = (await (
  await callsListRoute.GET(
    new Request(`http://localhost/api/v1/prototypes/${proto.id}/rpc/calls`, {
      headers: { Authorization: `Bearer ${freshKey.token}` },
    }),
    ctx,
  )
).json()) as { calls: unknown[] };
assert.equal(afterRetention.calls.length, 0);

setPrototypeRpcCallTimeoutMsForTests(null);
setPrototypeRpcStoreForTests(null);
console.log('PASS: GET/POST /api/v1/prototypes/[id]/rpc and /calls checks passed');
