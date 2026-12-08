import { mock } from 'bun:test';
import assert from 'node:assert/strict';

type Data = Record<string, unknown>;

const documents = new Map<string, Data>();
const storageBlobs = new Map<string, Buffer>();
let sequence = 0;
let transactionTail = Promise.resolve();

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

interface Transaction {
  get(ref: Ref): ReturnType<Ref['get']>;
  set(ref: Ref, data: Data): void;
  update(ref: Ref, patch: Data): void;
  delete(ref: Ref): void;
}

class Query {
  constructor(
    readonly collection: string,
    readonly filters: Array<[string, string, unknown]> = [],
    readonly orders: Array<[string, string]> = [],
    readonly cap = Infinity,
  ) {}
  doc(id = `auto${++sequence}`) {
    return new Ref(`${this.collection}/${id}`);
  }
  where(field: string, op: string, value: unknown) {
    return new Query(this.collection, [...this.filters, [field, op, value]], this.orders, this.cap);
  }
  orderBy(field: string, direction = 'asc') {
    return new Query(this.collection, this.filters, [...this.orders, [field, direction]], this.cap);
  }
  limit(cap: number) {
    return new Query(this.collection, this.filters, this.orders, cap);
  }
  async get() {
    const depth = this.collection.split('/').length + 1;
    let entries = [...documents.entries()].filter(
      ([path]) => path.startsWith(`${this.collection}/`) && path.split('/').length === depth,
    );
    entries = entries.filter(([, data]) =>
      this.filters.every(([field, op, expected]) => op === '==' && data[field] === expected),
    );
    for (const [field, direction] of [...this.orders].reverse()) {
      entries.sort((a, b) => {
        const x = a[1][field] as string | number;
        const y = b[1][field] as string | number;
        return (x < y ? -1 : x > y ? 1 : 0) * (direction === 'desc' ? -1 : 1);
      });
    }
    return {
      empty: entries.length === 0,
      docs: entries.slice(0, this.cap).map(([path]) => {
        const ref = new Ref(path);
        return { id: ref.id, ref, data: () => structuredClone(documents.get(path)) };
      }),
    };
  }
}

const db = {
  collection: (name: string) => new Query(name),
  async runTransaction<T>(run: (tx: Transaction) => Promise<T>): Promise<T> {
    const previous = transactionTail;
    let release!: () => void;
    transactionTail = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    const writes: Array<() => Promise<void>> = [];
    let writing = false;
    const write = (step: () => Promise<void>) => {
      writing = true;
      writes.push(step);
    };
    try {
      const result = await run({
        get: (ref: Ref) => {
          assert(!writing, 'Read after write in transaction');
          return ref.get();
        },
        set: (ref: Ref, data: Data) => write(() => ref.set(data)),
        update: (ref: Ref, patch: Data) => write(() => ref.update(patch)),
        delete: (ref: Ref) => write(() => ref.delete()),
      });
      for (const step of writes) await step();
      return result;
    } finally {
      release();
    }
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
        const existing = storageBlobs.get(path);
        if (!existing) throw new Error(`Missing storage blob ${path}`);
        return [Buffer.from(existing)];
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
    header === 'Bearer owner'
      ? { uid: 'owner', email: 'owner@example.test' }
      : header === 'Bearer other'
        ? { uid: 'other', email: 'other@example.test' }
        : null,
}));

const { generateApiKey } = await import('../../../studio/src/lib/api-key-token');
const keys = {
  read: generateApiKey(),
  write: generateApiKey(),
  unrelated: generateApiKey(),
};
documents.set(`apiKeys/${keys.read.keyId}`, {
  ownerUid: 'owner',
  ownerEmail: 'owner@example.test',
  hash: keys.read.hash,
  scopes: ['prototypes:read'],
  revokedAt: null,
  lastUsedAt: Date.now(),
});
documents.set(`apiKeys/${keys.write.keyId}`, {
  ownerUid: 'owner',
  ownerEmail: 'owner@example.test',
  hash: keys.write.hash,
  scopes: ['prototypes:read', 'prototypes:write'],
  revokedAt: null,
  lastUsedAt: Date.now(),
});
documents.set(`apiKeys/${keys.unrelated.keyId}`, {
  ownerUid: 'owner',
  ownerEmail: 'owner@example.test',
  hash: keys.unrelated.hash,
  scopes: ['storyboards:read'],
  revokedAt: null,
  lastUsedAt: Date.now(),
});

const listRoute = await import('../../../studio/src/app/api/v1/prototypes/route');
const itemRoute = await import('../../../studio/src/app/api/v1/prototypes/[id]/route');
const turnsRoute = await import('../../../studio/src/app/api/v1/prototypes/[id]/turns/route');
const journalRoute = await import(
  '../../../studio/src/app/api/v1/prototypes/[id]/practice-journal/route'
);
const { resetPrototypeToStarter } = await import('../../../studio/src/lib/prototype-server');

const jsonReq = (method: string, token: string, body?: unknown) =>
  new Request('http://studio.test/api/v1/prototypes', {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const params = (id: string) => ({ params: Promise.resolve({ id }) });

const createRes = await listRoute.POST(
  jsonReq('POST', keys.write.token, { title: 'Runner Trial', template: 'vite-react' }),
);
assert.equal(createRes.status, 201);
const created = await createRes.json();
const protoId: string = created.id;

// 1. Auth & scope checks on /practice-journal
assert.equal((await journalRoute.GET(jsonReq('GET', ''), params(protoId))).status, 401);
assert.equal(
  (await journalRoute.GET(jsonReq('GET', keys.unrelated.token), params(protoId))).status,
  403,
);
assert.equal(
  (await journalRoute.PUT(jsonReq('PUT', keys.read.token, {}), params(protoId))).status,
  403,
);
assert.equal(
  (await journalRoute.DELETE(jsonReq('DELETE', keys.read.token), params(protoId))).status,
  403,
);
assert.equal(
  (await journalRoute.GET(jsonReq('GET', 'other'), params(protoId))).status,
  404,
);

// 2. Initial GET returns clean empty journal
const initialGetRes = await journalRoute.GET(jsonReq('GET', keys.read.token), params(protoId));
assert.equal(initialGetRes.status, 200);
const initialPayload = await initialGetRes.json();
assert.equal(initialPayload.journal.prototypeId, protoId);
assert.equal(initialPayload.journal.best, null);
assert.deepEqual(initialPayload.journal.attempts, []);
assert.deepEqual(initialPayload.journal.lessons, []);

// 3. PUT incremental episode result updates ground-truth best, attempts, and lessons
const putEp1Res = await journalRoute.PUT(
  jsonReq('PUT', keys.write.token, {
    rulesBrief: 'Probe: runner; tune gapJumpLeadPx and walkerJumpDistPx.',
    goal: {
      metric: 'survivedSec',
      target: 30,
      seed: 713,
      maxIterations: 40,
      maxDurationMs: 600_000,
      plateauLimit: 8,
    },
    lessons: [{ rule: 'Enable walkerJumpDistPx >= 60 to clear Span 1 foe.' }],
    result: {
      ok: true,
      probe: 'runner',
      seed: 713,
      appliedPolicy: { gapJumpLeadPx: 8, walkerJumpDistPx: 0 },
      targetMet: false,
      bestSurvivedSec: 1.165,
      bestSpansCleared: 1,
      episodes: [
        {
          episodeIndex: 0,
          seed: 713,
          survivedSec: 1.165,
          wallDurationMs: 1170,
          frames: 70,
          spansCleared: 1,
          bestSpans: 1,
          outcome: 'defeat',
          defeatCause: 'foe',
          deathContext: {
            diagnosticSummary: 'Collided with walker at relX=17.9px.',
            nearestFoe: { kind: 'walker', relX: 17.9 },
          },
          recentDecisions: [],
        },
      ],
    },
  }),
  params(protoId),
);
assert.equal(putEp1Res.status, 200);
const afterEp1 = (await putEp1Res.json()).journal;
assert.equal(afterEp1.attempts.length, 1);
assert.equal(afterEp1.best.survivedSec, 1.165);
assert.equal(afterEp1.lessons.length, 1);
assert.ok(DocumentsHasJournal());

function DocumentsHasJournal(): boolean {
  return documents.has(`prototypes/${protoId}/practice/journal`);
}

// 4. Reject executable code fields in policy payload
const badPolicyRes = await journalRoute.PUT(
  jsonReq('PUT', keys.write.token, {
    result: {
      ok: true,
      probe: 'runner',
      seed: 713,
      appliedPolicy: { code: 'alert(1)' },
      targetMet: false,
      bestSurvivedSec: 0,
      bestSpansCleared: 0,
      episodes: [],
    },
  }),
  params(protoId),
);
assert.equal(badPolicyRes.status, 400);

// 5. Verify savePrototypeTurn accepts executionMode === 'practice' and turnTrace.practiceOutcome
const savePracticeTurnRes = await turnsRoute.POST(
  jsonReq('POST', keys.write.token, {
    id: 'turn_prac_1',
    userPrompt: 'Play the game until you survive for 30 seconds',
    assistantText: 'Reached 35.0s on seed 713.',
    status: 'completed',
    executionMode: 'practice',
    model: 'gemini-3.8-flash',
    effort: 'low',
    turnTrace: {
      strategyId: 'practice',
      totalDurationMs: 42_000,
      repairAttempts: 0,
      verificationPassed: true,
      practiceOutcome: {
        goal: {
          metric: 'survivedSec',
          target: 30,
          seed: 713,
          maxIterations: 40,
          maxDurationMs: 600_000,
          plateauLimit: 8,
        },
        goalMet: true,
        stopReason: 'goal_met',
        iterations: 4,
        episodesRun: 4,
        bestSurvivedSec: 35.015,
        bestSpansCleared: 39,
        bestPolicy: { gapJumpLeadPx: 18, walkerJumpDistPx: 76, springMode: 'dive_pad' },
      },
      steps: [],
    },
  }),
  params(protoId),
);
assert.equal(savePracticeTurnRes.status, 200);
const savedTurnBody = await savePracticeTurnRes.json();
assert.equal(savedTurnBody.turn.executionMode, 'practice');
assert.equal(savedTurnBody.turn.turnTrace.practiceOutcome.goalMet, true);
assert.equal(savedTurnBody.turn.turnTrace.practiceOutcome.stopReason, 'goal_met');
assert.equal(savedTurnBody.turn.turnTrace.practiceOutcome.bestSurvivedSec, 35.015);

// 6. DELETE clears the practice journal
const delRes = await journalRoute.DELETE(jsonReq('DELETE', keys.write.token), params(protoId));
assert.equal(delRes.status, 200);
assert.equal(DocumentsHasJournal(), false);

// 7. Re-populate and verify resetPrototypeToStarter & deletePrototype also remove the journal
await journalRoute.PUT(
  jsonReq('PUT', keys.write.token, {
    journal: {
      version: 1,
      prototypeId: protoId,
      probe: 'runner',
      rulesBrief: 'Brief',
      best: null,
      attempts: [],
      lessons: [{ id: 'l1', attemptIndex: 1, rule: 'Rule 1', evidence: 'ev' }],
    },
  }),
  params(protoId),
);
assert.equal(DocumentsHasJournal(), true);
await resetPrototypeToStarter('owner', protoId);
assert.equal(DocumentsHasJournal(), false);

await journalRoute.PUT(
  jsonReq('PUT', keys.write.token, {
    journal: {
      version: 1,
      prototypeId: protoId,
      probe: 'runner',
      rulesBrief: 'Brief 2',
      best: null,
      attempts: [],
      lessons: [],
    },
  }),
  params(protoId),
);
assert.equal(DocumentsHasJournal(), true);
const deleteProtoRes = await itemRoute.DELETE(jsonReq('DELETE', 'owner'), params(protoId));
assert.equal(deleteProtoRes.status, 204);
assert.equal(DocumentsHasJournal(), false);

console.log('PASS: prototype-practice-journal-route-fixture');
