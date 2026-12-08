import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { Interactions } from '@google/genai';
import type { Caller } from '../../studio/src/lib/api-auth';
import {
  runChatTurn,
  type ChatDecisionsClient,
  type ChatInteractionsClient,
} from '../../studio/src/lib/chat/chat-agent-server';
import {
  createInMemoryChatStore,
  setChatStoreForTests,
  type ChatStorePort,
} from '../../studio/src/lib/chat/chat-store-server';
import type {
  DecisionsRequest,
  DecisionsResponse,
} from '../../studio/src/lib/chat/model-router';
import type { ActiveViewContext, ChatEntityReference } from '../../studio/src/lib/chat/types';
import { InMemoryTreeStore } from '../../studio/src/lib/tree-fakes';
import { setServerTreeStoreForTests } from '../../studio/src/lib/trees-server';

const ALICE: Caller = { kind: 'user', uid: 'user_alice', email: 'alice@example.com' };
const ORIGIN = 'https://studio.example.com';

const decisionsResponse = (score: number, noul: number, confidence = 0.8): DecisionsResponse => ({
  answers: {
    reasoning: { type: 'score', score, confidence, probabilities: {}, legend: {} },
    needs_tools: { type: 'noul', noul, confidence: Math.max(noul, 1 - noul) },
  },
});

/** A Decisions fake that records every request and answers from a queue (last answer repeats). */
function recordingDecisionsClient(...responses: DecisionsResponse[]) {
  const requests: DecisionsRequest[] = [];
  const client: ChatDecisionsClient = {
    async create(request) {
      requests.push(structuredClone(request));
      return responses[Math.min(requests.length - 1, responses.length - 1)]!;
    },
  };
  return { client, requests };
}

/** A model fake that records every request and replies with one line of text. */
function recordingModelClient(idPrefix = 'int') {
  const requests: Array<Record<string, unknown>> = [];
  const client: ChatInteractionsClient = {
    async create(params) {
      requests.push(structuredClone(params) as Record<string, unknown>);
      const id = `${idPrefix}_${requests.length}`;
      return (async function* (): AsyncGenerator<Interactions.InteractionSSEEvent> {
        yield { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'Done.' } };
        yield { event_type: 'interaction.completed', interaction: { id, status: 'completed', steps: [] } };
      })();
    },
  };
  return { client, requests };
}

describe('Studio Chat turns with the Auto model selection', () => {
  let chatStore: ChatStorePort;
  let treeStore: InMemoryTreeStore;
  let treeId: string;
  let savedConfiguredModel: string | undefined;

  beforeEach(async () => {
    savedConfiguredModel = process.env.STUDIO_CHAT_MODEL;
    delete process.env.STUDIO_CHAT_MODEL;

    chatStore = createInMemoryChatStore();
    setChatStoreForTests(chatStore);
    treeStore = new InMemoryTreeStore('user_alice');
    setServerTreeStoreForTests(treeStore);
    const tree = await treeStore.createTree('user_alice', {
      title: 'Architecture Docs',
      ops: [
        {
          op: 'put_doc',
          path: 'rfcs/chat-spec.md',
          title: 'Chat Spec',
          markdown: '# Chat Spec\n\n## Goals\nKeep the right column calm.',
        },
      ],
    });
    treeId = tree.id;
  });

  afterEach(() => {
    if (savedConfiguredModel === undefined) delete process.env.STUDIO_CHAT_MODEL;
    else process.env.STUDIO_CHAT_MODEL = savedConfiguredModel;
    setChatStoreForTests(null);
    setServerTreeStoreForTests(null);
  });

  it('routes once, sends the routed model to the model client on every tool step, and stores it', async () => {
    const decisions = recordingDecisionsClient(decisionsResponse(1.8, 0.93, 0.82));
    const modelRequests: Array<Record<string, unknown>> = [];
    const modelClient: ChatInteractionsClient = {
      async create(params) {
        modelRequests.push(structuredClone(params) as Record<string, unknown>);
        if (modelRequests.length === 1) {
          return (async function* (): AsyncGenerator<Interactions.InteractionSSEEvent> {
            yield {
              event_type: 'interaction.completed',
              interaction: {
                id: 'int_auto_0',
                status: 'requires_action',
                steps: [{ type: 'function_call', id: 'call_read_1', name: 'read_tree_document', arguments: {} }],
              },
            };
          })();
        }
        return (async function* (): AsyncGenerator<Interactions.InteractionSSEEvent> {
          yield { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'It is about calm.' } };
          yield { event_type: 'interaction.completed', interaction: { id: 'int_auto_1', status: 'completed', steps: [] } };
        })();
      },
    };
    const viewContext: ActiveViewContext = {
      surface: 'tree-doc',
      route: `/trees/${treeId}/rfcs/chat-spec.md`,
      treeId,
      treeTitle: 'Architecture Docs',
      docPath: 'rfcs/chat-spec.md',
      docTitle: 'Chat Spec',
    };

    const turn = await runChatTurn({
      caller: ALICE,
      threadId: 'thr_auto_steps',
      text: 'Critique the goals in this spec and propose a restructure',
      viewContext,
      model: 'auto',
      effort: 'high',
      origin: ORIGIN,
      signal: new AbortController().signal,
      store: chatStore,
      interactionsClient: modelClient,
      decisionsClient: decisions.client,
    });

    expect(decisions.requests).toHaveLength(1);
    expect(modelRequests).toHaveLength(2);
    expect(modelRequests.map((request) => request.model)).toEqual(['gemini-4-neon', 'gemini-4-neon']);
    expect(modelRequests.some((request) => request.model === 'auto')).toBe(false);

    expect(turn.assistantMessage?.model).toBe('gemini-4-neon');
    expect(turn.assistantMessage?.effort).toBe('high');
    expect(turn.assistantMessage?.routing).toMatchObject({
      mode: 'auto',
      tier: 'complex',
      toolsNeeded: true,
      fallbackReason: null,
      answers: {
        reasoning: { score: 1.8, confidence: 0.82 },
        needsTools: { probability: 0.93, confidence: 0.93 },
      },
    });

    const stored = (await chatStore.listMessages(ALICE.uid, 'thr_auto_steps'))[1]!;
    expect(stored.model).toBe('gemini-4-neon');
    expect(stored.routing?.tier).toBe('complex');
    expect(turn.events.at(-1)).toMatchObject({
      type: 'turn.done',
      assistantMessage: { model: 'gemini-4-neon', routing: { mode: 'auto' } },
    });
  });

  it('shows routing only the latest message, its attachment kinds and its slash command', async () => {
    await chatStore.createThread(ALICE.uid, { id: 'thr_auto_private', title: 'Earlier' });
    await chatStore.appendMessage(ALICE.uid, 'thr_auto_private', {
      id: 'msg_prev_u',
      ownerUid: ALICE.uid,
      role: 'user',
      text: 'Remember the codeword APRICOT.',
      createdAt: 1_700_000_000_000,
    });
    await chatStore.appendMessage(
      ALICE.uid,
      'thr_auto_private',
      {
        id: 'msg_prev_a',
        ownerUid: ALICE.uid,
        role: 'assistant',
        text: 'Noted: APRICOT.',
        interactionId: 'int_prev',
        createdAt: 1_700_000_001_000,
      },
      { lastInteractionId: 'int_prev' },
    );

    const decisions = recordingDecisionsClient(decisionsResponse(0.2, 0.9));
    const model = recordingModelClient();
    const references: ChatEntityReference[] = [
      { uri: 'mdmedia://narration/nar_1', kind: 'narration', id: 'nar_1', title: 'Harbor Notes', href: '/narration/nar_1' },
      { uri: 'mdmedia://video/vid_1', kind: 'video', id: 'vid_1', title: 'Harbor Cut', href: '/video/vid_1' },
    ];

    await runChatTurn({
      caller: ALICE,
      threadId: 'thr_auto_private',
      text: '/find the clip that matches this narration',
      references,
      model: 'auto',
      origin: ORIGIN,
      signal: new AbortController().signal,
      store: chatStore,
      interactionsClient: model.client,
      decisionsClient: decisions.client,
    });

    expect(decisions.requests).toHaveLength(1);
    const routedInput = decisions.requests[0]!.input;
    expect(routedInput).toContain('Message: the clip that matches this narration');
    expect(routedInput).toContain('Attached studio items: narration, video');
    expect(routedInput).toContain('Slash command: /find');
    expect(routedInput).not.toContain('APRICOT');
    expect(routedInput).not.toContain('Harbor Notes');
    // A light rating with a slash command still gets at least gemini-4-hydrogen.
    expect(model.requests[0]!.model).toBe('gemini-4-hydrogen');
    // The stored interaction id is still sent, exactly as with a hand-picked model.
    expect(model.requests[0]!.previous_interaction_id).toBe('int_prev');
  });

  it("leaves the user's effort alone and clamps it for the model that was chosen", async () => {
    const toNeon = recordingDecisionsClient(decisionsResponse(1.9, 0.1));
    const neonModel = recordingModelClient('int_neon');
    const neonTurn = await runChatTurn({
      caller: ALICE,
      threadId: 'thr_auto_effort_neon',
      text: 'Plan a three-act restructure of the series',
      model: 'auto',
      effort: 'minimal',
      origin: ORIGIN,
      signal: new AbortController().signal,
      store: chatStore,
      interactionsClient: neonModel.client,
      decisionsClient: toNeon.client,
    });
    expect(neonModel.requests[0]!.model).toBe('gemini-4-neon');
    expect((neonModel.requests[0]!.generation_config as Record<string, unknown>).thinking_level).toBe('low');
    expect(neonTurn.assistantMessage?.effort).toBe('minimal');

    const toLite = recordingDecisionsClient(decisionsResponse(0.1, 0.05));
    const liteModel = recordingModelClient('int_lite');
    await runChatTurn({
      caller: ALICE,
      threadId: 'thr_auto_effort_lite',
      text: 'thanks!',
      model: 'auto',
      effort: 'minimal',
      origin: ORIGIN,
      signal: new AbortController().signal,
      store: chatStore,
      interactionsClient: liteModel.client,
      decisionsClient: toLite.client,
    });
    expect(liteModel.requests[0]!.model).toBe('gemini-3.5-flash-lite');
    expect((liteModel.requests[0]!.generation_config as Record<string, unknown>).thinking_level).toBe('minimal');
  });

  it('routes again for each user message and keeps passing the stored interaction id across model changes', async () => {
    const decisions = recordingDecisionsClient(decisionsResponse(0.1, 0.05), decisionsResponse(1.9, 0.1));
    const model = recordingModelClient('int_switch');
    const base = {
      caller: ALICE,
      threadId: 'thr_auto_switch',
      model: 'auto',
      origin: ORIGIN,
      store: chatStore,
      interactionsClient: model.client,
      decisionsClient: decisions.client,
    };
    await runChatTurn({ ...base, text: 'hi', signal: new AbortController().signal });
    await runChatTurn({
      ...base,
      text: 'Now compare every draft and write a detailed critique',
      signal: new AbortController().signal,
    });

    expect(decisions.requests).toHaveLength(2);
    expect(model.requests.map((request) => request.model)).toEqual([
      'gemini-3.5-flash-lite',
      'gemini-4-neon',
    ]);
    expect(model.requests[0]!.previous_interaction_id).toBeUndefined();
    expect(model.requests[1]!.previous_interaction_id).toBe('int_switch_1');
  });

  it('completes the turn on the configured default model when routing fails', async () => {
    const model = recordingModelClient();
    const turn = await runChatTurn({
      caller: ALICE,
      threadId: 'thr_auto_error',
      text: 'Summarize my latest narration',
      model: 'auto',
      origin: ORIGIN,
      signal: new AbortController().signal,
      store: chatStore,
      interactionsClient: model.client,
      decisionsClient: {
        async create() {
          throw new Error('Decisions request failed with HTTP 503');
        },
      },
    });

    expect(turn.events.some((event) => event.type === 'turn.error')).toBe(false);
    expect(turn.events.at(-1)?.type).toBe('turn.done');
    expect(model.requests[0]!.model).toBe('gemini-4-hydrogen');
    expect(turn.assistantMessage?.model).toBe('gemini-4-hydrogen');
    expect(turn.assistantMessage?.routing).toMatchObject({
      mode: 'auto',
      tier: null,
      answers: null,
      fallbackReason: 'error',
    });
  });

  it('uses the operator-configured default model as the fallback', async () => {
    process.env.STUDIO_CHAT_MODEL = 'gemini-4-hydrogen';
    const model = recordingModelClient();
    const turn = await runChatTurn({
      caller: ALICE,
      threadId: 'thr_auto_configured',
      text: 'Summarize my latest narration',
      model: 'auto',
      origin: ORIGIN,
      signal: new AbortController().signal,
      store: chatStore,
      interactionsClient: model.client,
      decisionsClient: { create: async () => ({ prompt_feedback: { block_reason: 'safety' } }) },
    });
    expect(model.requests[0]!.model).toBe('gemini-4-hydrogen');
    expect(turn.assistantMessage?.routing?.fallbackReason).toBe('blocked');
  });

  it('does not wait past the routing timeout when the router hangs', async () => {
    const model = recordingModelClient();
    const started = Date.now();
    const turn = await runChatTurn({
      caller: ALICE,
      threadId: 'thr_auto_timeout',
      text: 'Summarize my latest narration',
      model: 'auto',
      origin: ORIGIN,
      signal: new AbortController().signal,
      store: chatStore,
      interactionsClient: model.client,
      decisionsClient: { create: () => new Promise<DecisionsResponse>(() => {}) },
    });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThanOrEqual(700);
    expect(elapsed).toBeLessThan(2_000);
    expect(model.requests[0]!.model).toBe('gemini-4-hydrogen');
    expect(turn.assistantMessage?.routing?.fallbackReason).toBe('timeout');
    expect(turn.events.at(-1)?.type).toBe('turn.done');
  });

  it('never calls the router for a hand-picked model and stores no routing record', async () => {
    let routerCalls = 0;
    const model = recordingModelClient();
    const turn = await runChatTurn({
      caller: ALICE,
      threadId: 'thr_manual',
      text: 'Summarize my latest narration',
      model: 'gemini-4-carbon',
      origin: ORIGIN,
      signal: new AbortController().signal,
      store: chatStore,
      interactionsClient: model.client,
      decisionsClient: {
        async create() {
          routerCalls += 1;
          return decisionsResponse(0.1, 0.05);
        },
      },
    });

    expect(routerCalls).toBe(0);
    expect(model.requests[0]!.model).toBe('gemini-4-carbon');
    expect(turn.assistantMessage?.model).toBe('gemini-4-carbon');
    expect(turn.assistantMessage?.routing).toBeUndefined();
    const stored = (await chatStore.listMessages(ALICE.uid, 'thr_manual'))[1]!;
    expect('routing' in stored).toBe(false);
  });
});
