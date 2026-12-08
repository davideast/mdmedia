import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import type { Interactions } from '@google/genai';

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

// Seed userSettings for 'owner'
documents.set('users/owner', {
  settings: {
    chatModel: 'gemini-4-argon',
    chatEffort: 'high',
  },
});

const { createPrototype } = await import('../../../studio/src/lib/prototype-server');
const {
  parsePrototypeModelSseFrames,
  setPrototypeInteractionsClientForTests,
} = await import('../../../studio/src/lib/prototypes/prototype-model-server');
const modelRoute = await import('../../../studio/src/app/api/v1/prototypes/[id]/model/route');

const created = await createPrototype('owner', { title: 'Route Test App' });
const ctx = { params: Promise.resolve({ id: created.id }) };

// 1. Unauthenticated -> 401
const unauthRes = await modelRoute.POST(
  new Request(`http://localhost/api/v1/prototypes/${created.id}/model`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', text: 'hi' }] }),
  }),
  ctx,
);
assert.equal(unauthRes.status, 401);

// 2. Insufficient API key scope (prototypes:read only) -> 403
const forbiddenRes = await modelRoute.POST(
  new Request(`http://localhost/api/v1/prototypes/${created.id}/model`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${readOnlyKey.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ messages: [{ role: 'user', text: 'hi' }] }),
  }),
  ctx,
);
assert.equal(forbiddenRes.status, 403);

// 3. Non-owner -> 404
const otherUserRes = await modelRoute.POST(
  new Request(`http://localhost/api/v1/prototypes/${created.id}/model`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer other',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ messages: [{ role: 'user', text: 'hi' }] }),
  }),
  ctx,
);
assert.equal(otherUserRes.status, 404);

// 4. Owner omitting explicit model/effort inherits userSettings (gemini-4-argon + high)
const capturedParams: Interactions.CreateModelInteractionParamsStreaming[] = [];
setPrototypeInteractionsClientForTests({
  async create(params) {
    capturedParams.push(structuredClone(params));
    return (async function* (): AsyncGenerator<Interactions.InteractionSSEEvent> {
      yield {
        event_type: 'interaction.completed',
        interaction: {
          id: 'int_settings_fallback_1',
          status: 'completed',
          usage: { total_input_tokens: 42, total_output_tokens: 11 },
          steps: [
            {
              type: 'model_output',
              content: [{ type: 'text', text: 'Inherited settings cleanly.' }],
            },
          ],
        },
      };
    })();
  },
});

const ownerRes = await modelRoute.POST(
  new Request(`http://localhost/api/v1/prototypes/${created.id}/model`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer owner',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messages: [
        { role: 'system', text: 'System prompt' },
        { role: 'user', text: 'Build starter' },
      ],
      tools: [],
      toolUseEnabled: false,
    }),
  }),
  ctx,
);
assert.equal(ownerRes.status, 200);
const sseBody = await ownerRes.text();
const frames = parsePrototypeModelSseFrames(sseBody);
assert.equal(capturedParams.length, 1);
assert.equal(capturedParams[0]!.model, 'gemini-4-argon');
assert.equal(capturedParams[0]!.generation_config?.thinking_level, 'high');
assert(frames.some((f) => f.event.kind === 'text' && f.event.text === 'Inherited settings cleanly.'));
assert(frames.some((f) => f.interactionId === 'int_settings_fallback_1'));

// 5. AbortSignal cancellation terminates stream cleanly without error frames
const abortController = new AbortController();
setPrototypeInteractionsClientForTests({
  async create(_params, opts) {
    return (async function* (): AsyncGenerator<Interactions.InteractionSSEEvent> {
      yield {
        event_type: 'interaction.created',
        interaction: { id: 'int_abort_1', status: 'in_progress' },
      };
      abortController.abort();
      if (opts?.signal?.aborted) {
        const abortErr = new Error('The operation was aborted.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
    })();
  },
});

const abortRes = await modelRoute.POST(
  new Request(`http://localhost/api/v1/prototypes/${created.id}/model`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer owner',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messages: [{ role: 'user', text: 'Cancel me' }],
      tools: [],
      toolUseEnabled: false,
    }),
    signal: abortController.signal,
  }),
  ctx,
);
assert.equal(abortRes.status, 200);
const abortedFrames = parsePrototypeModelSseFrames(await abortRes.text());
assert.equal(
  abortedFrames.some((f) => f.event.kind === 'error'),
  false,
);

setPrototypeInteractionsClientForTests(null);
console.log('PASS: POST /api/v1/prototypes/[id]/model auth, owner isolation, userSettings fallback, and abort');
