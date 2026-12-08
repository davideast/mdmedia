import { describe, expect, it } from 'bun:test';
import {
  ROUTING_DECISION_MODEL,
  ROUTING_MAX_MESSAGE_CHARS,
  ROUTING_POLICY,
  buildRoutingRequest,
  chooseModelFromAnswers,
  DECISIONS_BLOCK_CODES,
  createFetchDecisionsClient,
  readRoutingAnswers,
  routeChatModel,
  routingFallbackModel,
  tierFromReasoningScore,
  type ChatDecisionsClient,
  type DecisionsRequest,
  type DecisionsResponse,
} from '../../studio/src/lib/chat/model-router';
import {
  AUTO_CHAT_MODEL,
  CHAT_MODELS,
  CHAT_MODEL_SELECTIONS,
  formatChatRoutingDetail,
  formatChatRoutingLabel,
  formatChatSelectionLabel,
  isChatModelName,
  isChatModelSelection,
  type ChatRoutingAnswers,
} from '../../studio/src/lib/chat/types';
import { readSettings } from '../../studio/src/lib/settings';

const answers = (score: number, toolsProbability: number, confidence = 0.8): ChatRoutingAnswers => ({
  reasoning: { score, confidence },
  needsTools: {
    probability: toolsProbability,
    confidence: Math.max(toolsProbability, 1 - toolsProbability),
  },
});

const decisionsResponse = (score: number, noul: number, confidence = 0.8): DecisionsResponse => ({
  answers: {
    reasoning: { type: 'score', score, confidence, probabilities: {}, legend: {} },
    needs_tools: { type: 'noul', noul, confidence: Math.max(noul, 1 - noul) },
  },
});

const fixedClient = (response: DecisionsResponse): ChatDecisionsClient => ({
  async create() {
    return response;
  },
});

const INPUT = { text: 'Compare my three narrations', referenceKinds: [], slashCommand: null };

describe('Studio Chat model selection (a real model, or auto)', () => {
  it('keeps auto out of the model catalog that is sent to the model API', () => {
    expect((CHAT_MODELS as readonly string[]).includes(AUTO_CHAT_MODEL)).toBe(false);
    expect(isChatModelName(AUTO_CHAT_MODEL)).toBe(false);
  });

  it('accepts auto and every catalog model as a selection, and nothing else', () => {
    expect(CHAT_MODEL_SELECTIONS).toEqual([AUTO_CHAT_MODEL, ...CHAT_MODELS]);
    expect(isChatModelSelection('auto')).toBe(true);
    for (const model of CHAT_MODELS) expect(isChatModelSelection(model)).toBe(true);
    for (const bad of ['Auto', 'automatic', 'gemini-1.5-pro', '', null, undefined, 7]) {
      expect(isChatModelSelection(bad)).toBe(false);
    }
  });

  it('labels the composer trigger for auto with the chosen effort', () => {
    expect(formatChatSelectionLabel('auto', 'auto')).toBe('Auto model');
    expect(formatChatSelectionLabel('auto', 'high')).toBe('Auto model · High');
    expect(formatChatSelectionLabel('auto', 'minimal')).toBe('Auto model · Minimal');
    expect(formatChatSelectionLabel('gemini-4-neon', 'minimal')).toBe('gemini-4-neon · Low');
  });
});

describe('Routing request', () => {
  it('asks two closed questions of gemini-decision-1 about the latest message only', () => {
    const request = buildRoutingRequest({
      text: '  Summarize this narration  ',
      referenceKinds: ['narration', 'tree-doc', 'narration'],
      slashCommand: 'narrate',
    });
    expect(request.model).toBe(ROUTING_DECISION_MODEL);
    expect(request.model).toBe('gemini-decision-1');
    expect(Object.keys(request.questions)).toEqual(['reasoning', 'needs_tools']);
    expect(request.questions.reasoning).toMatchObject({ type: 'score' });
    expect((request.questions.reasoning as { criteria: string[] }).criteria).toHaveLength(3);
    expect(request.questions.needs_tools).toMatchObject({ type: 'noul' });
    expect(request.input).toContain('Message: Summarize this narration');
    expect(request.input).toContain('Attached studio items: narration, tree-doc');
    expect(request.input).toContain('Slash command: /narrate');
  });

  it('says so when there is no text, no attachment and no slash command', () => {
    const request = buildRoutingRequest({ text: '', referenceKinds: [], slashCommand: null });
    expect(request.input).toContain('Message: (no text)');
    expect(request.input).toContain('Attached studio items: none');
    expect(request.input).toContain('Slash command: none');
  });

  it('truncates very long messages', () => {
    const request = buildRoutingRequest({
      text: 'x'.repeat(ROUTING_MAX_MESSAGE_CHARS + 500),
      referenceKinds: [],
      slashCommand: null,
    });
    expect(request.input).toContain(`Message: ${'x'.repeat(ROUTING_MAX_MESSAGE_CHARS)}\n`);
    expect(request.input).not.toContain('x'.repeat(ROUTING_MAX_MESSAGE_CHARS + 1));
  });
});

describe('Routing for the prototype builder', () => {
  const chat = buildRoutingRequest({ text: 'Add a dark mode toggle', referenceKinds: [], slashCommand: null });
  const prototype = buildRoutingRequest({
    text: 'Add a dark mode toggle',
    referenceKinds: [],
    slashCommand: null,
    surface: 'prototype',
  });

  it('describes the builder and rates the request against a code-building rubric', () => {
    expect(prototype.input).toContain('builds and edits a small web app prototype');
    expect(prototype.input).toContain('Message: Add a dark mode toggle');
    const criteria = (prototype.questions.reasoning as { criteria: string[] }).criteria;
    expect(criteria).toHaveLength(3);
    expect(criteria[0]).toMatch(/^Light: /);
    expect(criteria[1]).toMatch(/^Ordinary: /);
    expect(criteria[2]).toMatch(/^Complex: /);
    expect(criteria).not.toEqual((chat.questions.reasoning as { criteria: string[] }).criteria);
  });

  it('leaves the chat request as it was when no surface is given', () => {
    expect(chat.input).toContain('inside a media studio application');
    expect(chat).toEqual(
      buildRoutingRequest({
        text: 'Add a dark mode toggle',
        referenceKinds: [],
        slashCommand: null,
        surface: 'chat',
      }),
    );
  });

  it('never routes a builder turn below the tool floor, and never to gemini-4-carbon', async () => {
    for (const [score, expected] of [
      [0.05, 'gemini-4-hydrogen'],
      [1.0, 'gemini-4-hydrogen'],
      [1.9, 'gemini-4-neon'],
    ] as const) {
      const outcome = await routeChatModel({
        client: fixedClient(decisionsResponse(score, 0.02)),
        input: { text: 'Change the title', referenceKinds: [], slashCommand: null, surface: 'prototype' },
        defaultModel: 'gemini-3.8-flash',
      });
      expect(outcome.model).toBe(expected);
      expect(outcome.routing.toolsNeeded).toBe(true);
      expect(outcome.routing.fallbackReason).toBeNull();
    }
    // The same light, tool-free answer on the chat surface may use the light model.
    const chatOutcome = await routeChatModel({
      client: fixedClient(decisionsResponse(0.05, 0.02)),
      input: { text: 'Change the title', referenceKinds: [], slashCommand: null },
      defaultModel: 'gemini-3.8-flash',
    });
    expect(chatOutcome.model).toBe('gemini-3.5-flash-lite');
  });
});

describe('Routing policy: answers to model', () => {
  it('maps the three tiers to flash-lite, hydrogen and neon', () => {
    expect(ROUTING_POLICY.models).toEqual({
      light: 'gemini-3.5-flash-lite',
      ordinary: 'gemini-4-hydrogen',
      complex: 'gemini-4-neon',
    });
  });

  it('turns the expected reasoning score into a tier at the policy thresholds', () => {
    const { ordinary, complex } = ROUTING_POLICY.minScore;
    expect(tierFromReasoningScore(0)).toBe('light');
    expect(tierFromReasoningScore(ordinary - 0.01)).toBe('light');
    expect(tierFromReasoningScore(ordinary)).toBe('ordinary');
    expect(tierFromReasoningScore(complex - 0.01)).toBe('ordinary');
    expect(tierFromReasoningScore(complex)).toBe('complex');
    expect(tierFromReasoningScore(2)).toBe('complex');
  });

  it('picks the tier model when no tools are needed', () => {
    const none = { slashCommand: null };
    expect(chooseModelFromAnswers(answers(0.1, 0.05), none)).toEqual({
      model: 'gemini-3.5-flash-lite',
      tier: 'light',
      toolsNeeded: false,
    });
    expect(chooseModelFromAnswers(answers(1.0, 0.05), none)).toEqual({
      model: 'gemini-4-hydrogen',
      tier: 'ordinary',
      toolsNeeded: false,
    });
    expect(chooseModelFromAnswers(answers(1.9, 0.05), none)).toEqual({
      model: 'gemini-4-neon',
      tier: 'complex',
      toolsNeeded: false,
    });
  });

  it('never goes below gemini-4-hydrogen when tools are needed', () => {
    const none = { slashCommand: null };
    expect(chooseModelFromAnswers(answers(0.1, 0.95), none)).toEqual({
      model: 'gemini-4-hydrogen',
      tier: 'ordinary',
      toolsNeeded: true,
    });
    expect(
      chooseModelFromAnswers(answers(0.1, ROUTING_POLICY.toolsFromProbability), none),
    ).toMatchObject({ model: 'gemini-4-hydrogen', toolsNeeded: true });
    expect(
      chooseModelFromAnswers(answers(0.1, ROUTING_POLICY.toolsFromProbability - 0.01), none),
    ).toMatchObject({ model: 'gemini-3.5-flash-lite', toolsNeeded: false });
    // The floor raises light messages only; complex ones stay on neon.
    expect(chooseModelFromAnswers(answers(1.9, 0.95), none)).toMatchObject({
      model: 'gemini-4-neon',
    });
  });

  it('never goes below gemini-4-hydrogen when a slash command is present', () => {
    expect(chooseModelFromAnswers(answers(0.1, 0.02), { slashCommand: 'find' })).toEqual({
      model: 'gemini-4-hydrogen',
      tier: 'ordinary',
      toolsNeeded: true,
    });
  });

  it('falls back when the reasoning rating is low-confidence', () => {
    const unsure = answers(1.0, 0.1, ROUTING_POLICY.minReasoningConfidence - 0.01);
    expect(chooseModelFromAnswers(unsure, { slashCommand: null })).toEqual({
      fallbackReason: 'low_confidence',
    });
    const justSure = answers(1.0, 0.1, ROUTING_POLICY.minReasoningConfidence);
    expect(chooseModelFromAnswers(justSure, { slashCommand: null })).toMatchObject({
      model: 'gemini-4-hydrogen',
    });
  });

  it('never selects gemini-4-carbon, and only ever selects catalog models', () => {
    expect(Object.values(ROUTING_POLICY.models)).not.toContain('gemini-4-carbon');
    for (let score = 0; score <= 2.0001; score += 0.05) {
      for (const tools of [0, 0.39, 0.4, 0.5, 1]) {
        for (const slashCommand of [null, 'analyze']) {
          const choice = chooseModelFromAnswers(answers(Math.min(score, 2), tools), { slashCommand });
          if ('fallbackReason' in choice) throw new Error('unexpected fallback');
          expect(choice.model).not.toBe('gemini-4-carbon');
          expect(isChatModelName(choice.model)).toBe(true);
        }
      }
    }
  });
});

describe('Models Auto never uses', () => {
  it('keeps gemini-4-carbon and gemini-3.8-flash out of the routing table', () => {
    const routed = Object.values(ROUTING_POLICY.models) as string[];
    expect(routed).not.toContain('gemini-4-carbon');
    expect(routed).not.toContain('gemini-3.8-flash');
    expect(routed).toEqual(['gemini-3.5-flash-lite', 'gemini-4-hydrogen', 'gemini-4-neon']);
  });

  it('falls back to the ordinary tier model unless the operator configured one', () => {
    expect(routingFallbackModel(undefined)).toBe('gemini-4-hydrogen');
    expect(routingFallbackModel('')).toBe('gemini-4-hydrogen');
    expect(routingFallbackModel('   ')).toBe('gemini-4-hydrogen');
    expect(routingFallbackModel(' gemini-4-neon ')).toBe('gemini-4-neon');
  });
});

describe('Reading a Decisions response', () => {
  it('reads the score and the yes-probability', () => {
    expect(readRoutingAnswers(decisionsResponse(1.25, 0.9, 0.61))).toEqual({
      reasoning: { score: 1.25, confidence: 0.61 },
      needsTools: { probability: 0.9, confidence: 0.9 },
    });
  });

  it('reports a blocked input', () => {
    expect(readRoutingAnswers({ prompt_feedback: { block_reason: 'safety' } })).toBe('blocked');
  });

  it('rejects missing, mistyped or out-of-range answers', () => {
    expect(readRoutingAnswers({})).toBeNull();
    expect(readRoutingAnswers({ answers: { reasoning: { score: 1, confidence: 0.9 } } })).toBeNull();
    expect(readRoutingAnswers(decisionsResponse(2.5, 0.5))).toBeNull();
    expect(readRoutingAnswers(decisionsResponse(-0.1, 0.5))).toBeNull();
    expect(readRoutingAnswers(decisionsResponse(1, 1.2))).toBeNull();
    expect(
      readRoutingAnswers({
        answers: {
          reasoning: { score: 'high', confidence: 0.9 },
          needs_tools: { noul: 0.5, confidence: 0.5 },
        },
      }),
    ).toBeNull();
  });
});

describe('routeChatModel: one call, and a safe fallback for every failure', () => {
  it('returns the routed model with the answers and no fallback reason', async () => {
    const seen: DecisionsRequest[] = [];
    const outcome = await routeChatModel({
      client: {
        async create(request) {
          seen.push(request);
          return decisionsResponse(1.8, 0.92, 0.84);
        },
      },
      input: INPUT,
      defaultModel: 'gemini-3.8-flash',
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.input).toContain('Message: Compare my three narrations');
    expect(outcome.model).toBe('gemini-4-neon');
    expect(outcome.routing).toMatchObject({
      mode: 'auto',
      tier: 'complex',
      toolsNeeded: true,
      fallbackReason: null,
      answers: {
        reasoning: { score: 1.8, confidence: 0.84 },
        needsTools: { probability: 0.92, confidence: 0.92 },
      },
    });
    expect(outcome.routing.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('uses the default model on timeout and aborts the pending call', async () => {
    let abortedByRouter = false;
    const started = Date.now();
    const outcome = await routeChatModel({
      client: {
        create(_request, { signal }) {
          return new Promise<DecisionsResponse>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              abortedByRouter = true;
              reject(new Error('aborted'));
            });
          });
        },
      },
      input: INPUT,
      defaultModel: 'gemini-3.8-flash',
      timeoutMs: 25,
    });
    expect(Date.now() - started).toBeLessThan(500);
    expect(abortedByRouter).toBe(true);
    expect(outcome.model).toBe('gemini-3.8-flash');
    expect(outcome.routing).toMatchObject({
      mode: 'auto',
      tier: null,
      toolsNeeded: null,
      answers: null,
      fallbackReason: 'timeout',
    });
  });

  it('still times out when the client ignores the abort signal', async () => {
    const outcome = await routeChatModel({
      client: { create: () => new Promise<DecisionsResponse>(() => {}) },
      input: INPUT,
      defaultModel: 'gemini-3.8-flash',
      timeoutMs: 20,
    });
    expect(outcome.model).toBe('gemini-3.8-flash');
    expect(outcome.routing.fallbackReason).toBe('timeout');
  });

  it('uses the default model when the call fails', async () => {
    const outcome = await routeChatModel({
      client: {
        async create() {
          throw new Error('Decisions request failed with HTTP 503');
        },
      },
      input: INPUT,
      defaultModel: 'gemini-3.8-flash',
    });
    expect(outcome.model).toBe('gemini-3.8-flash');
    expect(outcome.routing).toMatchObject({ fallbackReason: 'error', answers: null, tier: null });
  });

  it('uses the default model when the client throws synchronously', async () => {
    const outcome = await routeChatModel({
      client: {
        create() {
          throw new Error('boom');
        },
      },
      input: INPUT,
      defaultModel: 'gemini-3.8-flash',
    });
    expect(outcome.routing.fallbackReason).toBe('error');
  });

  it('uses the default model when the response is unusable', async () => {
    const outcome = await routeChatModel({
      client: fixedClient({ answers: {} }),
      input: INPUT,
      defaultModel: 'gemini-3.8-flash',
    });
    expect(outcome.model).toBe('gemini-3.8-flash');
    expect(outcome.routing.fallbackReason).toBe('error');
  });

  it('uses the default model when the input is blocked', async () => {
    const outcome = await routeChatModel({
      client: fixedClient({ prompt_feedback: { block_reason: 'prohibited_content' } }),
      input: INPUT,
      defaultModel: 'gemini-3.8-flash',
    });
    expect(outcome.model).toBe('gemini-3.8-flash');
    expect(outcome.routing).toMatchObject({ fallbackReason: 'blocked', answers: null });
  });

  it('uses the default model on a low-confidence answer and keeps the answers', async () => {
    const outcome = await routeChatModel({
      client: fixedClient(decisionsResponse(1.9, 0.1, 0.34)),
      input: INPUT,
      defaultModel: 'gemini-3.8-flash',
    });
    expect(outcome.model).toBe('gemini-3.8-flash');
    expect(outcome.routing).toMatchObject({
      fallbackReason: 'low_confidence',
      tier: null,
      answers: { reasoning: { score: 1.9, confidence: 0.34 } },
    });
  });

  it('falls back to whatever default it is given, even outside the catalog', async () => {
    const outcome = await routeChatModel({
      client: fixedClient({}),
      input: INPUT,
      defaultModel: 'operator-configured-model',
    });
    expect(outcome.model).toBe('operator-configured-model');
  });

  it('passes the turn signal through, and falls back once it is aborted', async () => {
    const turn = new AbortController();
    turn.abort();
    let sawAborted: boolean | null = null;
    const outcome = await routeChatModel({
      client: {
        async create(_request, { signal }) {
          sawAborted = signal.aborted;
          throw new Error('aborted');
        },
      },
      input: INPUT,
      defaultModel: 'gemini-3.8-flash',
      signal: turn.signal,
    });
    expect(sawAborted).toBe(true);
    expect(outcome.routing.fallbackReason).toBe('error');
  });
});

describe('Fetch-backed Decisions client', () => {
  it('posts the request to the v1beta decisions endpoint with the API key header', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = createFetchDecisionsClient({
      apiKey: 'test-key',
      fetchImpl: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify(decisionsResponse(0.2, 0.1)), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const request = buildRoutingRequest(INPUT);
    const signal = new AbortController().signal;
    const response = await client.create(request, { signal });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    expect(calls[0]!.init.method).toBe('POST');
    expect(calls[0]!.init.signal).toBe(signal);
    expect((calls[0]!.init.headers as Record<string, string>)['x-goog-api-key']).toBe('test-key');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(request);
    expect(readRoutingAnswers(response)).toMatchObject({ reasoning: { score: 0.2 } });
  });

  it('reports an input blocked by safety filters, which arrives as HTTP 400, as blocked', async () => {
    for (const code of DECISIONS_BLOCK_CODES) {
      const client = createFetchDecisionsClient({
        apiKey: 'test-key',
        fetchImpl: (async () =>
          new Response(JSON.stringify({ error: { code, message: 'Request blocked.' } }), {
            status: 400,
          })) as unknown as typeof fetch,
      });
      const response = await client.create(buildRoutingRequest(INPUT), {
        signal: new AbortController().signal,
      });
      expect(readRoutingAnswers(response)).toBe('blocked');

      const outcome = await routeChatModel({ client, input: INPUT, defaultModel: 'gemini-3.8-flash' });
      expect(outcome.model).toBe('gemini-3.8-flash');
      expect(outcome.routing).toMatchObject({ fallbackReason: 'blocked', answers: null });
    }
  });

  it('treats any other HTTP 400 as an error, not a block', async () => {
    for (const body of ['{"error":{"code":"invalid_request","message":"bad key"}}', 'not json', '{}']) {
      const client = createFetchDecisionsClient({
        apiKey: 'test-key',
        fetchImpl: (async () => new Response(body, { status: 400 })) as unknown as typeof fetch,
      });
      await expect(
        client.create(buildRoutingRequest(INPUT), { signal: new AbortController().signal }),
      ).rejects.toThrow('HTTP 400');
      const outcome = await routeChatModel({ client, input: INPUT, defaultModel: 'gemini-3.8-flash' });
      expect(outcome.routing).toMatchObject({ fallbackReason: 'error' });
    }
  });

  it('rejects on a non-2xx response', async () => {
    const client = createFetchDecisionsClient({
      apiKey: 'test-key',
      fetchImpl: (async () => new Response('{}', { status: 429 })) as unknown as typeof fetch,
    });
    await expect(
      client.create(buildRoutingRequest(INPUT), { signal: new AbortController().signal }),
    ).rejects.toThrow('HTTP 429');
  });
});

describe('Settings round trip for the chat model selection', () => {
  it('defaults to the default model, not to auto', () => {
    const empty = readSettings(undefined);
    expect(empty.chatModelSelection).toBe('gemini-3.8-flash');
    expect(empty.chatModel).toBe('gemini-3.8-flash');
  });

  it('keeps auto alongside the last real model, which Prototypes still read', () => {
    const saved = readSettings({ chatModelSelection: 'auto', chatModel: 'gemini-4-argon' });
    expect(saved.chatModelSelection).toBe('auto');
    expect(saved.chatModel).toBe('gemini-4-argon');
    expect(isChatModelName(saved.chatModel)).toBe(true);
  });

  it('gives profiles saved before auto existed their existing model as the selection', () => {
    const legacy = readSettings({ chatModel: 'gemini-4-neon' });
    expect(legacy.chatModelSelection).toBe('gemini-4-neon');
  });

  it('replaces an unknown selection with the saved model', () => {
    const bad = readSettings({ chatModelSelection: 'turbo', chatModel: 'gemini-4-hydrogen' });
    expect(bad.chatModelSelection).toBe('gemini-4-hydrogen');
    expect(readSettings({ chatModelSelection: 'turbo' }).chatModelSelection).toBe('gemini-3.8-flash');
  });

  it('survives being stored as JSON and read back', () => {
    for (const selection of CHAT_MODEL_SELECTIONS) {
      const first = readSettings({ chatModelSelection: selection, chatModel: 'gemini-4-neon' });
      const second = readSettings(JSON.parse(JSON.stringify(first)));
      expect(second.chatModelSelection).toBe(selection);
      expect(second.chatModel).toBe('gemini-4-neon');
    }
  });
});

describe('Labelling an auto-routed reply', () => {
  const routed = {
    mode: 'auto' as const,
    tier: 'complex' as const,
    toolsNeeded: true,
    answers: answers(1.8, 0.9),
    fallbackReason: null,
    latencyMs: 210,
  };

  it('shows the model for auto-routed replies only', () => {
    expect(formatChatRoutingLabel({ model: 'gemini-4-neon', routing: routed })).toBe(
      'Auto · gemini-4-neon',
    );
    expect(formatChatRoutingLabel({ model: 'gemini-4-neon' })).toBeNull();
    expect(formatChatRoutingLabel({ model: 'gemini-4-neon', routing: null })).toBeNull();
  });

  it('explains the rating, or the reason the default model was used', () => {
    expect(formatChatRoutingDetail(routed)).toBe('Rated complex reasoning; needs Studio tools.');
    expect(formatChatRoutingDetail({ ...routed, tier: 'light', toolsNeeded: false })).toBe(
      'Rated light reasoning; no Studio tools needed.',
    );
    const fellBack = { ...routed, tier: null, toolsNeeded: null, answers: null };
    expect(formatChatRoutingDetail({ ...fellBack, fallbackReason: 'timeout' })).toBe(
      'Used the default model because routing took too long.',
    );
    expect(formatChatRoutingDetail({ ...fellBack, fallbackReason: 'error' })).toBe(
      'Used the default model because routing was unavailable.',
    );
    expect(formatChatRoutingDetail({ ...fellBack, fallbackReason: 'blocked' })).toBe(
      'Used the default model because routing declined this message.',
    );
    expect(formatChatRoutingDetail({ ...fellBack, fallbackReason: 'low_confidence' })).toBe(
      'Used the default model because routing was unsure.',
    );
  });
});
