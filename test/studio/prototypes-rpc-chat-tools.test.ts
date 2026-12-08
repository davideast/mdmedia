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
import { createInMemoryPrototypeStateStore } from '../../studio/src/lib/prototypes/prototype-state-store-server';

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

describe('Studio Chat tools for prototype RPC & state', () => {
  afterEach(() => {
    setPrototypeRpcToolsDepsForTests(null);
  });

  it('registers all four tools gated by prototypes:call', async () => {
    for (const name of [
      'list_prototype_rpc_methods',
      'call_prototype_rpc_method',
      'read_prototype_state',
      'write_prototype_state',
    ]) {
      expect(getChatTool(name)).not.toBeNull();
    }

    const disallowedNames = getAllowedToolsForCaller(keyWithoutCall).map((t) => t.name);
    expect(disallowedNames).not.toContain('list_prototype_rpc_methods');
    expect(disallowedNames).not.toContain('call_prototype_rpc_method');
    expect(disallowedNames).not.toContain('read_prototype_state');
    expect(disallowedNames).not.toContain('write_prototype_state');

    const allowedNames = getAllowedToolsForCaller(keyWithCall).map((t) => t.name);
    expect(allowedNames).toContain('list_prototype_rpc_methods');
    expect(allowedNames).toContain('call_prototype_rpc_method');
    expect(allowedNames).toContain('read_prototype_state');
    expect(allowedNames).toContain('write_prototype_state');

    const rejectedRpc = await executeChatToolCall(
      'call_prototype_rpc_method',
      { prototypeId: 'pt_1', method: 'getTotals' },
      makeCtx(keyWithoutCall, 'pt_1'),
    );
    expect(rejectedRpc.isError).toBe(true);
    expect(rejectedRpc.modelSummary.error).toBe('insufficient_scope');

    const rejectedState = await executeChatToolCall(
      'write_prototype_state',
      { prototypeId: 'pt_1', key: 'bill', value: 50 },
      makeCtx(keyWithoutCall, 'pt_1'),
    );
    expect(rejectedState.isError).toBe(true);
    expect(rejectedState.modelSummary.error).toBe('insufficient_scope');
  });

  it('lists saved manifest offline, queues offline calls, runs inline while online, and reads/writes state', async () => {
    const store = createInMemoryPrototypeRpcStore();
    const stateStore = createInMemoryPrototypeStateStore();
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
      prototype: { revision: 10, updatedAt: 2, fileCount: 9, snapshotBytes: 1024 },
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
      getStateStore: () => stateStore,
      consumeStateWriteRateLimit: () => 0,
      getTimeoutMs: () => timeoutMs,
    });

    // Offline before ever opened: list returns online: false and empty methods; call returns rpc_methods_unknown
    const emptyOfflineList = await executeChatToolCall(
      'list_prototype_rpc_methods',
      {},
      makeCtx(ownerUser, 'pt_tip'),
    );
    expect(emptyOfflineList.isError).toBeFalsy();
    expect(emptyOfflineList.modelSummary.online).toBe(false);
    expect(emptyOfflineList.modelSummary.methods).toEqual([]);

    const unknownBeforeProbe = await executeChatToolCall(
      'call_prototype_rpc_method',
      { method: 'setBill', params: { amount: 100 } },
      makeCtx(ownerUser, 'pt_tip'),
    );
    expect(unknownBeforeProbe.isError).toBe(true);
    expect(unknownBeforeProbe.modelSummary.error).toBe('rpc_methods_unknown');

    // Tab opens & probes methods -> disconnect -> manifest persists offline
    const methods = [
      {
        name: 'setBill',
        description: 'Set bill amount',
        params: {
          type: 'object' as const,
          properties: { amount: { type: 'number' as const } },
          required: ['amount'],
          additionalProperties: false,
        },
      },
      {
        name: 'slow',
        description: 'Stalls past inline wait window',
        params: { type: 'object' as const, properties: {}, required: [] },
      },
    ];
    await store.upsertSession('alice', 'pt_tip', 'tab_1', methods, { probed: true });
    await store.removeSession('alice', 'pt_tip', 'tab_1');

    // Offline list using exact title resolves saved manifest
    const offlineSaved = await executeChatToolCall(
      'list_prototype_rpc_methods',
      { prototypeId: 'Split The Bill' },
      makeCtx(ownerUser),
    );
    expect(offlineSaved.isError).toBeFalsy();
    expect(offlineSaved.modelSummary.online).toBe(false);
    expect((offlineSaved.modelSummary.methods as Array<{ name: string }>).map((m) => m.name)).toEqual([
      'setBill',
      'slow',
    ]);

    // Offline call queues immediately and returns callId + status: 'queued'
    const queuedOffline = await executeChatToolCall(
      'call_prototype_rpc_method',
      { method: 'setBill', params: { amount: 42 }, ttlSeconds: 60 },
      makeCtx(keyWithCall, 'pt_tip'),
    );
    expect(queuedOffline.isError).toBeFalsy();
    expect(queuedOffline.modelSummary.status).toBe('queued');
    expect(typeof queuedOffline.modelSummary.callId).toBe('string');
    const queuedList = await executeChatToolCall(
      'list_prototype_rpc_methods',
      {},
      makeCtx(ownerUser, 'pt_tip'),
    );
    expect(queuedList.modelSummary.queuedCalls).toBe(1);

    // Bring session back online
    await store.upsertSession('alice', 'pt_tip', 'tab_1', methods, { probed: true });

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

    // Responder answering online calls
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
      expect(okCall.modelSummary.status).toBe('completed');
      expect(okCall.modelSummary.result).toEqual({ bill: 100, total: 120 });
      expect(typeof okCall.modelSummary.callId).toBe('string');
      // Call record is retained after completion
      expect(
        (await store.getCall('alice', 'pt_tip', String(okCall.modelSummary.callId)))?.status,
      ).toBe('completed');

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

      // Slow call while online returns running with callId (call kept)
      timeoutMs = 25;
      const slowCall = await executeChatToolCall(
        'call_prototype_rpc_method',
        { method: 'slow', params: {} },
        makeCtx(ownerUser, 'pt_tip'),
      );
      expect(slowCall.isError).toBeFalsy();
      expect(slowCall.modelSummary.status).toBe('running');
      expect(typeof slowCall.modelSummary.callId).toBe('string');
    } finally {
      unsub();
    }

    // Persistent state read/write/delete tools (works offline or online)
    const emptyState = await executeChatToolCall(
      'read_prototype_state',
      {},
      makeCtx(keyWithCall, 'pt_tip'),
    );
    expect(emptyState.isError).toBeFalsy();
    expect(emptyState.modelSummary.entries).toEqual([]);

    const missingKey = await executeChatToolCall(
      'read_prototype_state',
      { key: 'bill' },
      makeCtx(keyWithCall, 'pt_tip'),
    );
    expect(missingKey.isError).toBe(true);
    expect(missingKey.modelSummary.error).toBe('state_key_not_found');

    const wrote = await executeChatToolCall(
      'write_prototype_state',
      { key: 'bill', value: 88.5, ifVersion: 0 },
      makeCtx(keyWithCall, 'pt_tip'),
    );
    expect(wrote.isError).toBeFalsy();
    expect(wrote.modelSummary.entry).toMatchObject({
      key: 'bill',
      value: 88.5,
      version: 1,
      updatedBy: 'api',
    });

    const conflict = await executeChatToolCall(
      'write_prototype_state',
      { key: 'bill', value: 99, ifVersion: 0 },
      makeCtx(keyWithCall, 'pt_tip'),
    );
    expect(conflict.isError).toBe(true);
    expect(conflict.modelSummary.error).toBe('state_version_conflict');
    expect(conflict.modelSummary.currentVersion).toBe(1);

    const readOne = await executeChatToolCall(
      'read_prototype_state',
      { key: 'bill' },
      makeCtx(ownerUser, 'pt_tip'),
    );
    expect(readOne.modelSummary.entry).toMatchObject({ key: 'bill', value: 88.5, version: 1 });

    const delRes = await executeChatToolCall(
      'write_prototype_state',
      { key: 'bill', delete: true },
      makeCtx(keyWithCall, 'pt_tip'),
    );
    expect(delRes.isError).toBeFalsy();
    expect(delRes.modelSummary.deleted).toBe(true);
    expect(
      (await executeChatToolCall('read_prototype_state', {}, makeCtx(keyWithCall, 'pt_tip')))
        .modelSummary.entries,
    ).toEqual([]);
  });
});
