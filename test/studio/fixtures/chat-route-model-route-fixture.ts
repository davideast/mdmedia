import { mock } from 'bun:test';
import assert from 'node:assert/strict';

mock.module('../../../studio/src/lib/firebase-admin', () => ({
  adminDb: () => {
    throw new Error('The database is not used by this fixture.');
  },
  adminBucket: () => {
    throw new Error('Storage is not used by this fixture.');
  },
  isAllowlisted: async () => true,
  verifyUser: async (header: string) =>
    header === 'Bearer owner' ? { uid: 'owner', email: 'owner@example.test' } : null,
}));

const { setChatTurnClientsForTests } = await import('../../../studio/src/lib/chat/chat-agent-server');
const route = await import('../../../studio/src/app/api/v1/chat/route-model/route');

delete process.env.STUDIO_CHAT_MODEL;

let requests: Array<{ input: string }> = [];
let rating = 0;
let fail = false;

setChatTurnClientsForTests({
  decisionsClient: {
    async create(request) {
      requests.push({ input: request.input });
      if (fail) throw new Error('unavailable');
      return {
        answers: {
          reasoning: { type: 'score', score: rating, confidence: 0.9, probabilities: {}, legend: {} },
          needs_tools: { type: 'noul', noul: 0.02, confidence: 0.98 },
        },
      };
    },
  },
});

async function post(body: unknown, token = 'owner') {
  requests = [];
  return route.POST(
    new Request('http://studio.test/api/v1/chat/route-model', {
      method: 'POST',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
  );
}

// 1. Signed-in callers only.
assert.equal((await post({ text: 'Hello' }, '')).status, 401);

// 2. Bad input is refused before any routing call.
for (const [body, code] of [
  [{ text: 7 }, 'invalid_text'],
  [{ text: 'x'.repeat(32_001) }, 'message_too_long'],
  [{ text: 'Hi', surface: 'tui' }, 'invalid_surface'],
  [{ text: 'Hi', referenceKinds: ['video', 'spreadsheet'] }, 'invalid_reference_kinds'],
  [{ text: 'Hi', referenceKinds: 'video' }, 'invalid_reference_kinds'],
  [{ text: 'Hi', slashCommand: 'teleport' }, 'invalid_slash_command'],
] as const) {
  const response = await post(body);
  assert.equal(response.status, 400, JSON.stringify(body));
  assert.equal((await response.json()).error.code, code);
  assert.equal(requests.length, 0);
}

// 3. A light chat message may use the light model.
rating = 0;
{
  const response = await post({ text: 'Thanks!' });
  assert.equal(response.status, 200);
  const outcome = await response.json();
  assert.equal(outcome.model, 'gemini-3.5-flash-lite');
  assert.equal(outcome.routing.mode, 'auto');
  assert.equal(requests.length, 1);
  assert.match(requests[0]!.input, /inside a media studio application/);
}

// 4. The prototype surface uses its own wording and never goes below the tool floor.
{
  const response = await post({
    surface: 'prototype',
    text: 'Change the title',
    referenceKinds: ['video'],
    slashCommand: 'image',
  });
  const outcome = await response.json();
  assert.equal(outcome.model, 'gemini-4-hydrogen');
  assert.equal(outcome.routing.toolsNeeded, true);
  assert.match(requests[0]!.input, /builds and edits a small web app prototype/);
  assert.match(requests[0]!.input, /Attached studio items: video/);
  assert.match(requests[0]!.input, /Slash command: \/image/);
}

// 5. A complex build goes to the complex model.
rating = 1.9;
{
  const outcome = await (await post({ surface: 'prototype', text: 'Build a kanban board' })).json();
  assert.equal(outcome.model, 'gemini-4-neon');
  assert.equal(outcome.routing.tier, 'complex');
}

// 6. A routing failure still answers 200 with the default model and the reason.
fail = true;
{
  const response = await post({ surface: 'prototype', text: 'Build a kanban board' });
  assert.equal(response.status, 200);
  const outcome = await response.json();
  assert.equal(outcome.model, 'gemini-4-hydrogen');
  assert.equal(outcome.routing.fallbackReason, 'error');
}

setChatTurnClientsForTests(null);
console.log('PASS: chat-route-model-route-fixture');
