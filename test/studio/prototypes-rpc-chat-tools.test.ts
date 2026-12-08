import { afterEach, describe, expect, it } from 'bun:test';
import type { Caller } from '../../studio/src/lib/api-auth';
import {
  executeChatToolCall,
  getAllowedToolsForCaller,
  getChatTool,
  setPrototypeRpcToolsDepsForTests,
  type ChatToolContext,
} from '../../studio/src/lib/chat/tools';
import { PrototypeError } from '../../studio/src/lib/prototype-server';
import { createInMemoryPrototypeRpcStore } from '../../studio/src/lib/prototypes/prototype-rpc-store-server';

const ownerUser: Caller = { kind: 'user', uid: 'alice', email: 'alice@example.test' };
const keyWithoutCall: Caller = {
  kind: 'apiKey',
  uid: 'alice',
  keyId: 'k_nocall',
  scopes: ['prototypes:read', 'prototypes:write', 'chat:use'],
};
const keyWithCall: Caller = {
  kind: 'apiKey',
  uid: 'alice',
  keyId: 'k_call',
  scopes: ['prototypes:call', 'chat:use'],
};

function makeCtx(caller: Caller, prototypeId?: string): ChatToolContext {
  return {
    caller,
    origin: 'http://localhost:3082',
    threadId: 'th_1',
    messageId: 'msg_1',
    callId: 'c_1',
    viewContext: prototypeId
      ? {
          surface: 'prototype',
          route: `/prototypes/${prototypeId}`,
          prototypeId,
          title: 'Split The Bill',
        }
      : null,
    confirmedByUser: false,
    signal: new AbortController().signal,
  };
}

describe('Studio Chat tools for prototype RPC (stretch)', () => {
  afterEach(() => {
    setPrototypeRpcToolsDepsForTests(null);
  });

  it('registers list_prototype_rpc_methods and call_prototype_rpc_method gated by prototypes:call', async () => {
    expect(getChatTool('list_prototype_rpc_methods')).not.toBeNull();
    expect(getChatTool('call_prototype_rpc_method')).not.toBeNull();

    const disallowedNames = getAllowedToolsForCaller(keyWithoutCall).map((t) => t.name);
    expect(disallowedNames).not.toContain('list_prototype_rpc_methods');
    expect(disallowedNames).not.toContain('call_prototype_rpc_method');

    const allowedNames = getAllowedToolsForCaller(keyWithCall).map((t) => t.name);
    expect(allowedNames).toContain('list_prototype_rpc_methods');
    expect(allowedNames).toContain('call_prototype_rpc_method');

    const rejected = await executeChatToolCall(
      'call_prototype_rpc_method',
      { prototypeId: 'pt_1', method: 'getTotals' },
      makeCtx(keyWithoutCall, 'pt_1'),
    );
    expect(rejected.isError).toBe(true);
    expect(rejected.modelSummary.error).toBe('insufficient_scope');
  });

  it('lists and calls methods on an open prototype with offline, error, and timeout handling', async () => {
    const store = createInMemoryPrototypeRpcStore();
    let timeoutMs = 500;
    const protoResource = {
      id: 'pt_tip',
      title: 'Split The Bill',
      template: 'vite-react' as const,
      entryPort: 3000,
      createdAt: 1,
      updatedAt: 2,
      lastPrompt: null,
      lastInteractionId: null,
      prototype: { revision: 9, updatedAt: 2, fileCount: 9, snapshotBytes: 1024 },
    };

    setPrototypeRpcToolsDepsForTests({
      getPrototype: async (uid, id) => {
        if (uid === 'alice' && id === 'pt_tip') return protoResource;
        throw new PrototypeError(404, 'prototype_not_found', 'No prototype of yours with that id.');
      },
      listPrototypes: async (uid) => ({
        prototypes:
          uid === 'alice'
            ? [
                {
                  id: 'pt_tip',
                  title: 'Split The Bill',
                  template: 'vite-react',
                  fileCount: 9,
                  updatedAt: 2,
                  lastPrompt: null,
                },
              ]
            : [],
      }),
      getStore: () => store,
      getTimeoutMs: () => timeoutMs,
    });

    // Offline prototype
    const offlineList = await executeChatToolCall(
      'list_prototype_rpc_methods',
      {},
      makeCtx(ownerUser, 'pt_tip'),
    );
    expect(offlineList.isError).toBe(true);
    expect(offlineList.modelSummary.error).toBe('prototype_offline');

    // Bring session online
    await store.upsertSession('alice', 'pt_tip', 'tab_1', [
      {
        name: 'setBill',
        description: 'Set bill amount',
        params: {
          type: 'object',
          properties: { amount: { type: 'number' } },
          required: ['amount'],
          additionalProperties: false,
        },
      },
      {
        name: 'slow',
        description: 'Stalls until timeout',
        params: { type: 'object', properties: {}, required: [] },
      },
    ]);

    // List using exact prototype title when viewContext is null
    const liveList = await executeChatToolCall(
      'list_prototype_rpc_methods',
      { prototypeId: 'Split The Bill' },
      makeCtx(ownerUser),
    );
    expect(liveList.isError).toBeFalsy();
    expect(liveList.modelSummary.online).toBe(true);
    expect((liveList.modelSummary.methods as Array<{ name: string }>).map((m) => m.name)).toEqual([
      'setBill',
      'slow',
    ]);

    // Unknown method
    const missingMethod = await executeChatToolCall(
      'call_prototype_rpc_method',
      { method: 'nope' },
      makeCtx(ownerUser, 'pt_tip'),
    );
    expect(missingMethod.isError).toBe(true);
    expect(missingMethod.modelSummary.error).toBe('rpc_method_not_found');

    // Invalid params
    const badParams = await executeChatToolCall(
      'call_prototype_rpc_method',
      { method: 'setBill', params: { amount: 'wrong' } },
      makeCtx(ownerUser, 'pt_tip'),
    );
    expect(badParams.isError).toBe(true);
    expect(badParams.modelSummary.error).toBe('invalid_rpc_params');

    // Successful call via responder
    const unsub = store.onPrototypeCall('pt_tip', (call) => {
      if (call.status !== 'pending' || call.method === 'slow') return;
      queueMicrotask(async () => {
        const claimed = await store.claimCall('alice', 'pt_tip', call.id, 'tab_1');
        if (!claimed.claimed) return;
        if (Number(call.params.amount) < 0) {
          await store.completeCall('alice', 'pt_tip', call.id, {
            ok: false,
            tabId: 'tab_1',
            errorCode: 'rpc_handler_error',
            errorMessage: 'Amount must be non-negative.',
          });
        } else {
          await store.completeCall('alice', 'pt_tip', call.id, {
            ok: true,
            tabId: 'tab_1',
            result: { bill: call.params.amount, total: Number(call.params.amount) * 1.2 },
          });
        }
      });
    });

    try {
      const okCall = await executeChatToolCall(
        'call_prototype_rpc_method',
        { method: 'setBill', params: { amount: 100 } },
        makeCtx(keyWithCall, 'pt_tip'),
      );
      expect(okCall.isError).toBeFalsy();
      expect(okCall.modelSummary.result).toEqual({ bill: 100, total: 120 });
      expect(store.callCount('pt_tip')).toBe(0);

      // Handler error
      const errCall = await executeChatToolCall(
        'call_prototype_rpc_method',
        { method: 'setBill', params: { amount: -10 } },
        makeCtx(ownerUser, 'pt_tip'),
      );
      expect(errCall.isError).toBe(true);
      expect(errCall.modelSummary).toMatchObject({
        error: 'rpc_handler_error',
        message: 'Amount must be non-negative.',
      });
      expect(store.callCount('pt_tip')).toBe(0);

      // Timeout
      timeoutMs = 25;
      const slowCall = await executeChatToolCall(
        'call_prototype_rpc_method',
        { method: 'slow', params: {} },
        makeCtx(ownerUser, 'pt_tip'),
      );
      expect(slowCall.isError).toBe(true);
      expect(slowCall.modelSummary.error).toBe('rpc_timeout');
      expect(store.callCount('pt_tip')).toBe(0);
    } finally {
      unsub();
    }
  });
});
