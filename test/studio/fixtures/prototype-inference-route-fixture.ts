import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import type { GenerateContentParameters, GenerateContentResponse } from '@google/genai';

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
  async runTransaction<T>(run: (tx: { get: (r: Ref) => ReturnType<Ref['get']> }) => Promise<T>) {
    return run({ get: (r) => r.get() });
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

const { generateApiKey } = await import('../../../studio/src/lib/api-key-token');
const readOnlyKey = generateApiKey();
documents.set(`apiKeys/${readOnlyKey.keyId}`, {
  ownerUid: 'owner',
  ownerEmail: 'owner@example.test',
  hash: readOnlyKey.hash,
  scopes: ['prototypes:read'],
  revokedAt: null,
  lastUsedAt: Date.now(),
});

const writeKey = generateApiKey();
documents.set(`apiKeys/${writeKey.keyId}`, {
  ownerUid: 'owner',
  ownerEmail: 'owner@example.test',
  hash: writeKey.hash,
  scopes: ['prototypes:write'],
  revokedAt: null,
  lastUsedAt: Date.now(),
});

const { createPrototype } = await import('../../../studio/src/lib/prototype-server');
const {
  createInMemoryPrototypeInferenceRateLimiter,
  setPrototypeContentStreamClientForTests,
  setPrototypeInferenceRateLimiterForTests,
  setPrototypeInferenceTimeoutMsForTests,
} = await import('../../../studio/src/lib/prototypes/prototype-model-server');
const route = await import('../../../studio/src/app/api/v1/prototypes/[id]/inference/route');

const protoA = await createPrototype('owner', { title: 'Inference App A' });
const protoB = await createPrototype('owner', { title: 'Inference App B' });
const ctxA = { params: Promise.resolve({ id: protoA.id }) };
const ctxB = { params: Promise.resolve({ id: protoB.id }) };

const makeReq = (id: string, body: unknown, auth?: string, signal?: AbortSignal) =>
  new Request(`http://localhost/api/v1/prototypes/${id}/inference`, {
    method: 'POST',
    headers: {
      ...(auth ? { Authorization: auth } : {}),
      'Content-Type': 'application/json',
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });

const recordedCalls: GenerateContentParameters[] = [];
setPrototypeContentStreamClientForTests({
  async generateContentStream(params) {
    const { abortSignal: _s, ...restConfig } = params.config ?? {};
    recordedCalls.push(structuredClone({ ...params, config: restConfig }));
    const wantJson = params.config?.responseMimeType === 'application/json';
    return (async function* (): AsyncGenerator<GenerateContentResponse> {
      yield {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                { thought: true, text: 'Secret chain of thought should never be returned.' },
                { text: wantJson ? '{"suggestion":"Split evenly"}' : 'Split evenly!' },
              ],
            },
          },
        ],
      } as unknown as GenerateContentResponse;
    })();
  },
});

let clock = 1_000_000;
setPrototypeInferenceRateLimiterForTests(
  createInMemoryPrototypeInferenceRateLimiter({ now: () => clock }),
);

// 1. Unauthenticated -> 401
const unauth = await route.POST(makeReq(protoA.id, { prompt: 'hi' }), ctxA);
assert.equal(unauth.status, 401);

// 2. API key without prototypes:write -> 403
const readOnly = await route.POST(
  makeReq(protoA.id, { prompt: 'hi' }, `Bearer ${readOnlyKey.token}`),
  ctxA,
);
assert.equal(readOnly.status, 403);

// 3. Non-owner -> 404
const nonOwner = await route.POST(makeReq(protoA.id, { prompt: 'hi' }, 'Bearer other'), ctxA);
assert.equal(nonOwner.status, 404);

// 4. Malformed URL encoding in id -> 404
const badId = await route.POST(makeReq('%ZZ', { prompt: 'hi' }, 'Bearer owner'), {
  params: Promise.resolve({ id: '%ZZ' }),
});
assert.equal(badId.status, 404);

// 5. Invalid JSON body -> 400
const badJson = await route.POST(makeReq(protoA.id, '{not json', 'Bearer owner'), ctxA);
assert.equal(badJson.status, 400);

// 6. Disallowed models rejected (never gemini-4-carbon or gemini-3.8-flash)
for (const rejected of ['gemini-4-carbon', 'gemini-3.8-flash', 'gemini-4-argon', 'gpt-4o']) {
  const res = await route.POST(
    makeReq(protoA.id, { prompt: 'hi', model: rejected }, 'Bearer owner'),
    ctxA,
  );
  assert.equal(res.status, 400, `Expected 400 for model ${rejected}`);
  const data = (await res.json()) as { error: { code: string } };
  assert.equal(data.error.code, 'unsupported_model');
}

// 7. Combined prompt + system length > 16,000 -> 400 prompt_too_long
const tooLong = await route.POST(
  makeReq(
    protoA.id,
    { prompt: 'a'.repeat(12_000), system: 'b'.repeat(4_001) },
    'Bearer owner',
  ),
  ctxA,
);
assert.equal(tooLong.status, 400);
assert.equal(((await tooLong.json()) as { error: { code: string } }).error.code, 'prompt_too_long');

// 8. Valid call with default model -> 200 { text, model: 'gemini-4-hydrogen' }
const okRes = await route.POST(
  makeReq(protoA.id, { prompt: 'How should we split $60?' }, 'Bearer owner'),
  ctxA,
);
assert.equal(okRes.status, 200);
assert.equal(okRes.headers.get('cache-control'), 'no-store');
assert.deepEqual(await okRes.json(), {
  text: 'Split evenly!',
  model: 'gemini-4-hydrogen',
});
assert.equal(recordedCalls.length, 1);
assert.equal(recordedCalls[0]!.model, 'gemini-4-hydrogen');
assert.equal(recordedCalls[0]!.config?.tools, undefined);

// 9. Valid json: true call with gemini-3.5-flash-lite and system instruction
const jsonRes = await route.POST(
  makeReq(
    protoA.id,
    {
      prompt: 'Suggest split',
      system: 'Be concise.',
      json: true,
      model: 'gemini-3.5-flash-lite',
    },
    'Bearer owner',
  ),
  ctxA,
);
assert.equal(jsonRes.status, 200);
assert.deepEqual(await jsonRes.json(), {
  text: '{"suggestion":"Split evenly"}',
  model: 'gemini-3.5-flash-lite',
});
assert.equal(recordedCalls[1]!.config?.responseMimeType, 'application/json');

// 10. Valid call with API key having prototypes:write scope and gemini-4-neon
const neonRes = await route.POST(
  makeReq(
    protoA.id,
    { prompt: 'Hello neon', model: 'gemini-4-neon' },
    `Bearer ${writeKey.token}`,
  ),
  ctxA,
);
assert.equal(neonRes.status, 200);
assert.deepEqual(await neonRes.json(), {
  text: 'Split evenly!',
  model: 'gemini-4-neon',
});

// 11. Rate limit: 3 calls used above for protoA, consume remaining 27 -> 31st returns 429
for (let i = 0; i < 27; i += 1) {
  const res = await route.POST(makeReq(protoA.id, { prompt: `hit ${i}` }, 'Bearer owner'), ctxA);
  assert.equal(res.status, 200, `Expected hit ${i + 4} to pass`);
}
const limitedRes = await route.POST(makeReq(protoA.id, { prompt: 'overflow' }, 'Bearer owner'), ctxA);
assert.equal(limitedRes.status, 429);
assert.equal(((await limitedRes.json()) as { error: { code: string } }).error.code, 'rate_limited');
assert.ok(Number(limitedRes.headers.get('retry-after')) >= 1);

// Independent bucket for protoB still succeeds
const protoBOk = await route.POST(makeReq(protoB.id, { prompt: 'separate proto' }, 'Bearer owner'), ctxB);
assert.equal(protoBOk.status, 200);

// Advance clock past 60s window -> protoA allowed again
clock += 60_001;
const afterWindow = await route.POST(makeReq(protoA.id, { prompt: 'after reset' }, 'Bearer owner'), ctxA);
assert.equal(afterWindow.status, 200);

// 12. Timeout -> 504 inference_timeout
setPrototypeInferenceTimeoutMsForTests(25);
setPrototypeContentStreamClientForTests({
  async generateContentStream() {
    await new Promise(() => {});
    return (async function* () {})();
  },
});
const timeoutRes = await route.POST(makeReq(protoB.id, { prompt: 'hang' }, 'Bearer owner'), ctxB);
assert.equal(timeoutRes.status, 504);
assert.equal(((await timeoutRes.json()) as { error: { code: string } }).error.code, 'inference_timeout');

// 13. Caller AbortSignal -> 499 inference_aborted
setPrototypeInferenceTimeoutMsForTests(5_000);
const ac = new AbortController();
ac.abort();
const abortRes = await route.POST(
  makeReq(protoB.id, { prompt: 'canceled' }, 'Bearer owner', ac.signal),
  ctxB,
);
assert.equal(abortRes.status, 499);
assert.equal(((await abortRes.json()) as { error: { code: string } }).error.code, 'inference_aborted');

setPrototypeInferenceTimeoutMsForTests(null);
setPrototypeInferenceRateLimiterForTests(null);
setPrototypeContentStreamClientForTests(null);
console.log('PASS: POST /api/v1/prototypes/[id]/inference route checks passed');
