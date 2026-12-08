import { mock } from 'bun:test';
import assert from 'node:assert/strict';

type Data = Record<string, unknown>;

/** Saved profile documents, keyed by `users/<uid>`. */
const documents = new Map<string, Data>();

mock.module('../../../studio/src/lib/firebase-admin', () => ({
  adminDb: () => ({
    collection: (name: string) => ({
      doc: (id: string) => ({
        async get() {
          const data = documents.get(`${name}/${id}`);
          return { exists: !!data, data: () => (data ? structuredClone(data) : undefined) };
        },
      }),
    }),
  }),
  adminBucket: () => {
    throw new Error('Storage is not used by this fixture.');
  },
  isAllowlisted: async () => true,
  verifyUser: async (header: string) =>
    header === 'Bearer owner' ? { uid: 'owner', email: 'owner@example.test' } : null,
}));

const { setChatTurnClientsForTests } = await import('../../../studio/src/lib/chat/chat-agent-server');
const { createInMemoryChatStore, setChatStoreForTests } = await import(
  '../../../studio/src/lib/chat/chat-store-server'
);
const { CHAT_MODELS } = await import('../../../studio/src/lib/chat/types');
const route = await import('../../../studio/src/app/api/v1/chat/threads/[id]/messages/route');

delete process.env.STUDIO_CHAT_MODEL;

const store = createInMemoryChatStore();
setChatStoreForTests(store);

/** Model requests and routing requests seen since the last `reset()`. */
let modelRequests: Array<Record<string, unknown>> = [];
let routingRequests = 0;
/** The rating the routing fake returns: 0 light, 1 ordinary, 2 complex. */
let rating = 2;

setChatTurnClientsForTests({
  interactionsClient: {
    async create(params: unknown) {
      modelRequests.push(structuredClone(params) as Record<string, unknown>);
      const id = `int_${modelRequests.length}`;
      return (async function* () {
        yield { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'Done.' } };
        yield { event_type: 'interaction.completed', interaction: { id, status: 'completed', steps: [] } };
      })();
    },
  } as never,
  decisionsClient: {
    async create() {
      routingRequests += 1;
      return {
        answers: {
          reasoning: { type: 'score', score: rating, confidence: 0.9, probabilities: {}, legend: {} },
          needs_tools: { type: 'noul', noul: 0.05, confidence: 0.95 },
        },
      };
    },
  },
});

function reset(nextRating = 2): void {
  modelRequests = [];
  routingRequests = 0;
  rating = nextRating;
}

let threadSequence = 0;

async function post(body: Data, token = 'owner') {
  const threadId = `thread_${++threadSequence}`;
  const response = await route.POST(
    new Request(`http://studio.test/api/v1/chat/threads/${threadId}/messages`, {
      method: 'POST',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: threadId }) },
  );
  return { response, threadId };
}

/** Reads the whole event stream and returns its parsed `data:` frames. */
async function readEvents(response: Response): Promise<Array<Record<string, any>>> {
  const raw = await response.text();
  return raw
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => JSON.parse(line.slice(5).trim()));
}

async function completedTurn(body: Data) {
  const { response, threadId } = await post(body);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Content-Type') ?? '', /text\/event-stream/);
  const events = await readEvents(response);
  const done = events.find((event) => event.type === 'turn.done');
  assert(done, `Expected turn.done, saw ${events.map((event) => event.type).join(', ')}`);
  const stored = (await store.listMessages('owner', threadId)).find((m) => m.role === 'assistant');
  assert(stored, 'Expected a stored assistant message');
  return { message: done.assistantMessage as Record<string, any>, stored };
}

// 1. Authentication still comes first.
assert.equal((await post({ text: 'Hello', model: 'auto' }, '')).response.status, 401);

// 2. Unknown selections are rejected before any thread or model work.
for (const model of ['gemini-9', 'Auto', 'AUTO', '', 7, true, { id: 'auto' }]) {
  reset();
  const { response, threadId } = await post({ text: 'Hello', model });
  assert.equal(response.status, 400, `model ${JSON.stringify(model)} should be rejected`);
  const payload = await response.json();
  assert.equal(payload.error.code, 'invalid_chat_model');
  assert.match(payload.error.message, /\bauto\b/);
  for (const known of CHAT_MODELS) assert(payload.error.message.includes(known));
  assert.equal(await store.getThread('owner', threadId), null);
  assert.equal(modelRequests.length, 0);
  assert.equal(routingRequests, 0);
}

// 3. `auto` is accepted, routed once, and the routed model reaches the model client.
reset(2);
{
  const { message, stored } = await completedTurn({ text: 'Compare both cuts and plan a recut.', model: 'auto' });
  assert.equal(routingRequests, 1);
  assert.equal(modelRequests.length, 1);
  assert.equal(modelRequests[0]!.model, 'gemini-4-neon');
  assert.equal(message.model, 'gemini-4-neon');
  assert.equal(message.routing.mode, 'auto');
  assert.equal(message.routing.tier, 'complex');
  assert.equal(message.routing.fallbackReason, null);
  assert.equal(stored.model, 'gemini-4-neon');
  assert.equal(stored.routing?.mode, 'auto');
}

// 4. Every catalog model is still accepted by name and is never routed.
for (const model of CHAT_MODELS) {
  reset();
  const { message } = await completedTurn({ text: 'Hello', model });
  assert.equal(routingRequests, 0);
  assert.equal(modelRequests[0]!.model, model);
  assert.equal(message.model, model);
  assert.equal(message.routing ?? null, null);
}

// 5. With no model in the request, a saved Auto selection is used.
documents.set('users/owner', {
  settings: { chatModel: 'gemini-4-carbon', chatModelSelection: 'auto', chatEffort: 'low' },
});
reset(0);
{
  const { message } = await completedTurn({ text: 'Thanks!' });
  assert.equal(routingRequests, 1);
  assert.equal(modelRequests[0]!.model, 'gemini-3.5-flash-lite');
  assert.equal(message.model, 'gemini-3.5-flash-lite');
  assert.equal(message.routing.tier, 'light');
}

// 6. A saved hand-picked model is used as is, without routing.
documents.set('users/owner', {
  settings: { chatModel: 'gemini-4-carbon', chatModelSelection: 'gemini-4-carbon' },
});
reset();
{
  const { message } = await completedTurn({ text: 'Thanks!' });
  assert.equal(routingRequests, 0);
  assert.equal(modelRequests[0]!.model, 'gemini-4-carbon');
  assert.equal(message.routing ?? null, null);
}

// 7. Profiles saved before the selection existed keep their model.
documents.set('users/owner', { settings: { chatModel: 'gemini-4-hydrogen' } });
reset();
{
  const { message } = await completedTurn({ text: 'Thanks!' });
  assert.equal(routingRequests, 0);
  assert.equal(message.model, 'gemini-4-hydrogen');
}

// 8. An explicit model in the request wins over a saved Auto selection.
documents.set('users/owner', { settings: { chatModelSelection: 'auto' } });
reset();
{
  const { message } = await completedTurn({ text: 'Thanks!', model: 'gemini-3.8-flash' });
  assert.equal(routingRequests, 0);
  assert.equal(message.model, 'gemini-3.8-flash');
}

setChatTurnClientsForTests(null);
setChatStoreForTests(null);
console.log('PASS: chat-messages-route-fixture');
