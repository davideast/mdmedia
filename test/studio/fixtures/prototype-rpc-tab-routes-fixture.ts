import { mock } from 'bun:test';
import assert from 'node:assert/strict';

type Data = Record<string, unknown>;

const documents = new Map<string, Data>();
const storageBlobs = new Map<string, Buffer>();
let txQueue: Promise<unknown> = Promise.resolve();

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

// Serialized transaction mock mirrors Firestore's optimistic-concurrency lock.
const db = {
  collection: (name: string) => new Query(name),
  runTransaction<T>(
    run: (tx: {
      get: (r: Ref) => ReturnType<Ref['get']>;
      set: (r: Ref, data: Data) => void;
      delete: (r: Ref) => void;
    }) => Promise<T>,
  ): Promise<T> {
    const next = txQueue.then(() => {
      const stagedSets: Array<[string, Data]> = [];
      const stagedDeletes: string[] = [];
      return run({
        get: (r) => r.get(),
        set: (r, data) => {
          stagedSets.push([r.path, structuredClone(data)]);
        },
        delete: (r) => {
          stagedDeletes.push(r.path);
        },
      }).then((result) => {
        for (const [p, d] of stagedSets) documents.set(p, d);
        for (const p of stagedDeletes) documents.delete(p);
        return result;
      });
    });
    txQueue = next.catch(() => {});
    return next;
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

const { createApiKey } = await import('../../../studio/src/lib/api-keys');
const { createPrototype } = await import('../../../studio/src/lib/prototype-server');
const {
  FirestorePrototypeRpcStore,
  createInMemoryPrototypeRpcStore,
  setPrototypeRpcCallTimeoutMsForTests,
  setPrototypeRpcStoreForTests,
} = await import('../../../studio/src/lib/prototypes/prototype-rpc-store-server');
const { MAX_PROTOTYPE_RPC_RESULT_BYTES } = await import('../../../studio/src/lib/prototypes/rpc');

const rpcRoute = await import('../../../studio/src/app/api/v1/prototypes/[id]/rpc/route');
const sessionRoute = await import(
  '../../../studio/src/app/api/v1/prototypes/[id]/rpc/session/route'
);
const claimRoute = await import(
  '../../../studio/src/app/api/v1/prototypes/[id]/rpc/calls/[callId]/claim/route'
);
const resultRoute = await import(
  '../../../studio/src/app/api/v1/prototypes/[id]/rpc/calls/[callId]/result/route'
);

const fullKey = await createApiKey('owner', 'owner@example.test', 'CLI client');
const proto = await createPrototype('owner', { title: 'RPC Tab Route App' });
const protoCtx = { params: Promise.resolve({ id: proto.id }) };
const callCtx = (callId: string) => ({ params: Promise.resolve({ id: proto.id, callId }) });

const postReq = (path: string, body: unknown, auth?: string) =>
  new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: {
      ...(auth ? { Authorization: auth } : {}),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

const getReq = (path: string, auth?: string) =>
  new Request(`http://localhost${path}`, {
    method: 'GET',
    headers: auth ? { Authorization: auth } : {},
  });

let clock = 2_000_000;
const store = createInMemoryPrototypeRpcStore({ now: () => clock });
setPrototypeRpcStoreForTests(store);
setPrototypeRpcCallTimeoutMsForTests(2_000);

// 1. Auth & session-only enforcement: API keys must be rejected (403 session_required) on all 3 tab routes
assert.equal(
  (await sessionRoute.POST(postReq(`/api/v1/prototypes/${proto.id}/rpc/session`, { tabId: 'tab_a', methods: [] }), protoCtx)).status,
  401,
);
const keySessionRes = await sessionRoute.POST(
  postReq(`/api/v1/prototypes/${proto.id}/rpc/session`, { tabId: 'tab_a', methods: [] }, `Bearer ${fullKey.token}`),
  protoCtx,
);
assert.equal(keySessionRes.status, 403);
assert.equal(((await keySessionRes.json()) as { error: { code: string } }).error.code, 'session_required');

const keyClaimRes = await claimRoute.POST(
  postReq(`/api/v1/prototypes/${proto.id}/rpc/calls/call_1/claim`, { tabId: 'tab_a' }, `Bearer ${fullKey.token}`),
  callCtx('call_1'),
);
assert.equal(keyClaimRes.status, 403);
assert.equal(((await keyClaimRes.json()) as { error: { code: string } }).error.code, 'session_required');

const keyResultRes = await resultRoute.POST(
  postReq(`/api/v1/prototypes/${proto.id}/rpc/calls/call_1/result`, { tabId: 'tab_a', ok: true, result: 1 }, `Bearer ${fullKey.token}`),
  callCtx('call_1'),
);
assert.equal(keyResultRes.status, 403);
assert.equal(((await keyResultRes.json()) as { error: { code: string } }).error.code, 'session_required');

// Non-owner session gets 404 on all 3 tab routes
assert.equal(
  (await sessionRoute.POST(postReq(`/api/v1/prototypes/${proto.id}/rpc/session`, { tabId: 'tab_a', methods: [] }, 'Bearer other'), protoCtx)).status,
  404,
);
assert.equal(
  (await claimRoute.POST(postReq(`/api/v1/prototypes/${proto.id}/rpc/calls/call_1/claim`, { tabId: 'tab_a' }, 'Bearer other'), callCtx('call_1'))).status,
  404,
);
assert.equal(
  (await resultRoute.POST(postReq(`/api/v1/prototypes/${proto.id}/rpc/calls/call_1/result`, { tabId: 'tab_a', ok: true, result: 1 }, 'Bearer other'), callCtx('call_1'))).status,
  404,
);

// 2. Session validation (reserved rpc.list, duplicate methods, bad tabId)
const badTab = await sessionRoute.POST(
  postReq(`/api/v1/prototypes/${proto.id}/rpc/session`, { tabId: '../bad', methods: [] }, 'Bearer owner'),
  protoCtx,
);
assert.equal(badTab.status, 400);

const reservedMethod = await sessionRoute.POST(
  postReq(
    `/api/v1/prototypes/${proto.id}/rpc/session`,
    { tabId: 'tab_a', methods: [{ name: 'rpc.list', description: 'dup' }] },
    'Bearer owner',
  ),
  protoCtx,
);
assert.equal(reservedMethod.status, 400);

const dupMethod = await sessionRoute.POST(
  postReq(
    `/api/v1/prototypes/${proto.id}/rpc/session`,
    {
      tabId: 'tab_a',
      methods: [
        { name: 'setBill', description: 'a' },
        { name: 'setBill', description: 'b' },
      ],
    },
    'Bearer owner',
  ),
  protoCtx,
);
assert.equal(dupMethod.status, 400);

// 3. Valid heartbeats from two tabs (tab_a & tab_b)
const sampleMethods = [
  {
    name: 'setBill',
    description: 'Set bill amount',
    params: {
      type: 'object',
      properties: { amount: { type: 'number' } },
      required: ['amount'],
    },
  },
  { name: 'getTotals', description: 'Read totals' },
];
const hbA = await sessionRoute.POST(
  postReq(
    `/api/v1/prototypes/${proto.id}/rpc/session`,
    { tabId: 'tab_a', methods: sampleMethods },
    'Bearer owner',
  ),
  protoCtx,
);
assert.equal(hbA.status, 200);
const hbB = await sessionRoute.POST(
  postReq(
    `/api/v1/prototypes/${proto.id}/rpc/session`,
    { tabId: 'tab_b', methods: sampleMethods },
    'Bearer owner',
  ),
  protoCtx,
);
assert.equal(hbB.status, 200);

// 4. Two concurrent claims racing for the same pending call over the claim route
const directCall = await store.createCall('owner', proto.id, 'setBill', { amount: 55 }, 20_000);
const [raceA, raceB] = await Promise.all([
  claimRoute.POST(
    postReq(`/api/v1/prototypes/${proto.id}/rpc/calls/${directCall.id}/claim`, { tabId: 'tab_a' }, 'Bearer owner'),
    callCtx(directCall.id),
  ),
  claimRoute.POST(
    postReq(`/api/v1/prototypes/${proto.id}/rpc/calls/${directCall.id}/claim`, { tabId: 'tab_b' }, 'Bearer owner'),
    callCtx(directCall.id),
  ),
]);
const statuses = [raceA.status, raceB.status].sort();
assert.deepEqual(statuses, [200, 409], 'Exactly one racing claim must win with 200 and the loser get 409');
const winnerTab = raceA.status === 200 ? 'tab_a' : 'tab_b';
const loserTab = winnerTab === 'tab_a' ? 'tab_b' : 'tab_a';
const loserBody = (await (raceA.status === 409 ? raceA : raceB).json()) as {
  error: { code: string };
};
assert.equal(loserBody.error.code, 'rpc_call_already_claimed');

// Losing tab cannot submit result
const hijackResult = await resultRoute.POST(
  postReq(
    `/api/v1/prototypes/${proto.id}/rpc/calls/${directCall.id}/result`,
    { tabId: loserTab, ok: true, result: { stolen: true } },
    'Bearer owner',
  ),
  callCtx(directCall.id),
);
assert.equal(hijackResult.status, 409);
assert.equal(
  ((await hijackResult.json()) as { error: { code: string } }).error.code,
  'rpc_call_not_claimed',
);

// Winning tab submits result
const winResult = await resultRoute.POST(
  postReq(
    `/api/v1/prototypes/${proto.id}/rpc/calls/${directCall.id}/result`,
    { tabId: winnerTab, ok: true, result: { bill: 55 } },
    'Bearer owner',
  ),
  callCtx(directCall.id),
);
assert.equal(winResult.status, 200);

// Double-result rejected with 409 rpc_call_already_completed
const dupResult = await resultRoute.POST(
  postReq(
    `/api/v1/prototypes/${proto.id}/rpc/calls/${directCall.id}/result`,
    { tabId: winnerTab, ok: true, result: { bill: 99 } },
    'Bearer owner',
  ),
  callCtx(directCall.id),
);
assert.equal(dupResult.status, 409);
assert.equal(
  ((await dupResult.json()) as { error: { code: string } }).error.code,
  'rpc_call_already_completed',
);
await store.deleteCall('owner', proto.id, directCall.id);

// Missing call -> 404
assert.equal(
  (await claimRoute.POST(
    postReq(`/api/v1/prototypes/${proto.id}/rpc/calls/call_missing/claim`, { tabId: 'tab_a' }, 'Bearer owner'),
    callCtx('call_missing'),
  )).status,
  404,
);

// Expired call -> 410 rpc_call_expired
const expCall = await store.createCall('owner', proto.id, 'getTotals', {}, 50);
clock += 100;
const expClaim = await claimRoute.POST(
  postReq(`/api/v1/prototypes/${proto.id}/rpc/calls/${expCall.id}/claim`, { tabId: 'tab_a' }, 'Bearer owner'),
  callCtx(expCall.id),
);
assert.equal(expClaim.status, 410);
assert.equal(((await expClaim.json()) as { error: { code: string } }).error.code, 'rpc_call_expired');
await store.deleteCall('owner', proto.id, expCall.id);

// 5. End-to-end two-tab racing handler across ALL HTTP routes: executes exactly once!
let handlerExecutions = 0;
const unsub = store.onPrototypeCall(proto.id, (call) => {
  if (call.status !== 'pending') return;
  for (const tabId of ['tab_a', 'tab_b']) {
    queueMicrotask(async () => {
      const claimRes = await claimRoute.POST(
        postReq(`/api/v1/prototypes/${proto.id}/rpc/calls/${call.id}/claim`, { tabId }, 'Bearer owner'),
        callCtx(call.id),
      );
      if (claimRes.status !== 200) return;
      handlerExecutions += 1;
      if (call.method === 'setBill') {
        await resultRoute.POST(
          postReq(
            `/api/v1/prototypes/${proto.id}/rpc/calls/${call.id}/result`,
            { tabId, ok: true, result: { bill: call.params.amount, by: tabId } },
            'Bearer owner',
          ),
          callCtx(call.id),
        );
      } else {
        // Test oversized result rejection on /result waking caller cleanly
        const huge = await resultRoute.POST(
          postReq(
            `/api/v1/prototypes/${proto.id}/rpc/calls/${call.id}/result`,
            {
              tabId,
              ok: true,
              result: { blob: 'x'.repeat(MAX_PROTOTYPE_RPC_RESULT_BYTES + 64) },
            },
            'Bearer owner',
          ),
          callCtx(call.id),
        );
        assert.equal(huge.status, 413);
      }
    });
  }
});

const e2eCallRes = await rpcRoute.POST(
  postReq(`/api/v1/prototypes/${proto.id}/rpc`, { method: 'setBill', params: { amount: 42 } }, `Bearer ${fullKey.token}`),
  protoCtx,
);
assert.equal(e2eCallRes.status, 200);
const e2eBody = (await e2eCallRes.json()) as { result: { bill: number } };
assert.equal(e2eBody.result.bill, 42);
assert.equal(handlerExecutions, 1, 'With two open tabs racing, the handler must execute exactly once');

// Oversized result rejected with 413 to tab AND wakes caller with 422 rpc_result_too_large immediately
const bigCallRes = await rpcRoute.POST(
  postReq(`/api/v1/prototypes/${proto.id}/rpc`, { method: 'getTotals', params: {} }, `Bearer ${fullKey.token}`),
  protoCtx,
);
assert.equal(bigCallRes.status, 422);
assert.equal(
  ((await bigCallRes.json()) as { error: { code: string } }).error.code,
  'rpc_result_too_large',
);
unsub();

// Verify probed heartbeat saves manifest in Firestore & avoids wiping on un-probed heartbeats
await sessionRoute.POST(
  postReq(
    `/api/v1/prototypes/${proto.id}/rpc/session`,
    {
      tabId: 'tab_a',
      probed: true,
      methods: [
        { name: 'setBill', description: 'Set bill', params: { type: 'object', properties: {}, required: [] } },
      ],
    },
    'Bearer owner',
  ),
  protoCtx,
);
await sessionRoute.POST(
  postReq(
    `/api/v1/prototypes/${proto.id}/rpc/session`,
    { tabId: 'tab_b', methods: [], probed: false },
    'Bearer owner',
  ),
  protoCtx,
);
const badProbed = await sessionRoute.POST(
  postReq(
    `/api/v1/prototypes/${proto.id}/rpc/session`,
    { tabId: 'tab_b', methods: [], probed: 'yes' },
    'Bearer owner',
  ),
  protoCtx,
);
assert.equal(badProbed.status, 400);

// 6. Disconnect tab_a -> tab_b keeps prototype online; disconnect tab_b -> offline immediately
await sessionRoute.POST(
  postReq(`/api/v1/prototypes/${proto.id}/rpc/session`, { tabId: 'tab_a', disconnect: true }, 'Bearer owner'),
  protoCtx,
);
const oneLeft = await rpcRoute.GET(getReq(`/api/v1/prototypes/${proto.id}/rpc`, `Bearer ${fullKey.token}`), protoCtx);
assert.equal(oneLeft.status, 200);
assert.equal(((await oneLeft.json()) as { online: boolean }).online, true);
await sessionRoute.POST(
  postReq(`/api/v1/prototypes/${proto.id}/rpc/session`, { tabId: 'tab_b', disconnect: true }, 'Bearer owner'),
  protoCtx,
);
const nowOffline = await rpcRoute.GET(
  getReq(`/api/v1/prototypes/${proto.id}/rpc`, `Bearer ${fullKey.token}`),
  protoCtx,
);
assert.equal(nowOffline.status, 200);
const offlinePayload = (await nowOffline.json()) as {
  online: boolean;
  activeTabs: number;
  methods: Array<{ name: string }>;
};
assert.equal(offlinePayload.online, false);
assert.equal(offlinePayload.activeTabs, 0);
assert.deepEqual(offlinePayload.methods.map((m) => m.name), ['setBill']);

// 7. Also exercise FirestorePrototypeRpcStore's transactional claim race + manifest directly
const fsStore = new FirestorePrototypeRpcStore();
await fsStore.upsertSession('owner', proto.id, 'fs_tab_1', [
  { name: 'getTotals', description: 'Totals', params: { type: 'object', properties: {}, required: [] } },
], { probed: true });
const fsManifest = await fsStore.getMethodManifest('owner', proto.id);
assert.deepEqual(fsManifest?.methods.map((m) => m.name), ['getTotals']);
await fsStore.upsertSession('owner', proto.id, 'fs_tab_1', [], { probed: false });
const fsManifestStill = await fsStore.getMethodManifest('owner', proto.id);
assert.deepEqual(fsManifestStill?.methods.map((m) => m.name), ['getTotals']);
const fsCall = await fsStore.createCall('owner', proto.id, 'getTotals', {}, 20_000);
const [fsClaim1, fsClaim2] = await Promise.all([
  fsStore.claimCall('owner', proto.id, fsCall.id, 'fs_tab_1'),
  fsStore.claimCall('owner', proto.id, fsCall.id, 'fs_tab_2'),
]);
assert.equal([fsClaim1, fsClaim2].filter((c) => c.claimed).length, 1);
const fsWinner = fsClaim1.claimed ? 'fs_tab_1' : 'fs_tab_2';
await fsStore.completeCall('owner', proto.id, fsCall.id, {
  ok: true,
  tabId: fsWinner,
  result: { total: 10, matrix: [[1, 2], [3, 4]] },
});
const fsWait = await fsStore.waitForCallOutcome('owner', proto.id, fsCall.id, 100);
assert.equal(fsWait?.status, 'completed');
assert.deepEqual(fsWait?.result, { total: 10, matrix: [[1, 2], [3, 4]] });
await fsStore.deleteCall('owner', proto.id, fsCall.id);
assert.equal(await fsStore.getCall('owner', proto.id, fsCall.id), null);

// Verify Firestore claim lease transitions stale claimed call to error (rpc_tab_lost)
let fsClock = 500_000;
const fsLeaseStore = new FirestorePrototypeRpcStore({
  claimLeaseMs: 60_000,
  now: () => fsClock,
});
const lostCall = await fsLeaseStore.createCall('owner', proto.id, 'getTotals', {}, 300_000);
const lostClaim = await fsLeaseStore.claimCall('owner', proto.id, lostCall.id, 'fs_dead');
assert.equal(lostClaim.claimed, true);
fsClock += 60_001;
const inspected = await fsLeaseStore.getCall('owner', proto.id, lostCall.id);
assert.equal(inspected?.status, 'error');
assert.equal(inspected?.errorCode, 'rpc_tab_lost');
await fsLeaseStore.removeCall('owner', proto.id, lostCall.id);
assert.equal(await fsLeaseStore.getCall('owner', proto.id, lostCall.id), null);

setPrototypeRpcCallTimeoutMsForTests(null);
setPrototypeRpcStoreForTests(null);
console.log('PASS: session, claim (concurrent race), and result routes passed');
