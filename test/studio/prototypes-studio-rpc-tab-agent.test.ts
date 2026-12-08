import { describe, expect, it } from 'bun:test';
import {
  StudioRpcBridgeError,
  createPrototypeRpcTabAgent,
  type ObservedRpcCallDoc,
  type PrototypeRpcMethodDescriptor,
} from '../../studio/src/lib/prototypes';
import { createInMemoryPrototypeRpcStore } from '../../studio/src/lib/prototypes/prototype-rpc-store-server';

const SAMPLE_METHODS: PrototypeRpcMethodDescriptor[] = [
  {
    name: 'setBill',
    description: 'Set the bill amount',
    params: {
      type: 'object',
      properties: { amount: { type: 'number' } },
      required: ['amount'],
    },
  },
  {
    name: 'getTotals',
    description: 'Return bill totals',
    params: { type: 'object', properties: {}, required: [] },
  },
];

describe('Prototype RPC tab agent (heartbeat, listener, claim, execute, result, cleanup)', () => {
  it('sends initial heartbeat, coalesces method-change notifications, claims pending calls, and sends keepalive disconnect on dispose', async () => {
    const requests: Array<{
      url: string;
      body: Record<string, unknown>;
      auth: string | undefined;
      keepalive: boolean | undefined;
    }> = [];
    let emitCalls: ((calls: readonly ObservedRpcCallDoc[]) => void) | null = null;
    let unsubscribed = false;
    let execCount = 0;

    const agent = createPrototypeRpcTabAgent({
      apiPath: '/api/v1/prototypes/pt_demo',
      tabId: 'tab_one',
      heartbeatIntervalMs: 60_000,
      methodChangeDebounceMs: 15,
      getIdToken: async () => 'tok_123',
      bridge: {
        async listMethods() {
          return [SAMPLE_METHODS[0]!];
        },
        getLastKnownMethods() {
          return SAMPLE_METHODS;
        },
        async call(method, params) {
          execCount += 1;
          if (method === 'failMe') {
            throw new StudioRpcBridgeError('rpc_handler_error', 'cannot divide by zero');
          }
          return { method, amount: params.amount };
        },
      },
      subscribeCalls(onCalls) {
        emitCalls = onCalls;
        return () => {
          unsubscribed = true;
        };
      },
      fetchImpl: async (url, init) => {
        const headers = (init.headers ?? {}) as Record<string, string>;
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        requests.push({
          url,
          body,
          auth: headers.Authorization,
          keepalive: init.keepalive,
        });
        if (url.endsWith('/claim')) {
          const isLost = url.includes('/call_lost/');
          if (isLost) {
            return new Response(
              JSON.stringify({ error: { code: 'rpc_call_already_claimed', message: 'Taken' } }),
              { status: 409 },
            );
          }
          const isFail = url.includes('/call_err/');
          return new Response(
            JSON.stringify({
              claimed: true,
              call: {
                method: isFail ? 'failMe' : 'setBill',
                params: isFail ? {} : { amount: 75 },
                expiresAt: Date.now() + 20_000,
              },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(requests.length).toBe(1);
    expect(requests[0]).toMatchObject({
      url: '/api/v1/prototypes/pt_demo/rpc/session',
      auth: 'Bearer tok_123',
      body: { tabId: 'tab_one', methods: [SAMPLE_METHODS[0]] },
    });

    // Coalesce rapid method change notifications into one heartbeat
    agent.notifyMethodsChanged([SAMPLE_METHODS[0]!]);
    agent.notifyMethodsChanged(SAMPLE_METHODS);
    await new Promise((r) => setTimeout(r, 40));
    const sessionCalls = requests.filter((r) => r.url.endsWith('/rpc/session'));
    expect(sessionCalls).toHaveLength(2);
    expect(sessionCalls[1]!.body.methods).toEqual(SAMPLE_METHODS);

    // Emit snapshot containing: a pending call, already-claimed/completed/expired calls
    const future = Date.now() + 20_000;
    const past = Date.now() - 1_000;
    const pendingCall: ObservedRpcCallDoc = {
      id: 'call_ok',
      method: 'setBill',
      params: { amount: 75 },
      status: 'pending',
      expiresAt: future,
    };
    emitCalls!([
      pendingCall,
      { id: 'call_expired', method: 'setBill', params: {}, status: 'pending', expiresAt: past },
      { id: 'call_claimed', method: 'setBill', params: {}, status: 'claimed', expiresAt: future },
      { id: 'call_done', method: 'setBill', params: {}, status: 'completed', expiresAt: future },
    ]);
    // Duplicate snapshot emission must NOT double-claim `call_ok`
    emitCalls!([pendingCall]);
    await new Promise((r) => setTimeout(r, 25));

    expect(execCount).toBe(1);
    const resultPost = requests.find((r) => r.url.includes('/call_ok/result'));
    expect(resultPost?.body).toEqual({
      tabId: 'tab_one',
      ok: true,
      result: { method: 'setBill', amount: 75 },
    });
    expect(requests.filter((r) => r.url.includes('/call_ok/claim'))).toHaveLength(1);
    expect(requests.some((r) => r.url.includes('call_expired'))).toBe(false);
    expect(requests.some((r) => r.url.includes('call_claimed'))).toBe(false);

    // Lost claim (409) must NOT execute the handler or post result
    emitCalls!([
      { id: 'call_lost', method: 'setBill', params: {}, status: 'pending', expiresAt: future },
    ]);
    await new Promise((r) => setTimeout(r, 20));
    expect(execCount).toBe(1);
    expect(requests.some((r) => r.url.includes('/call_lost/result'))).toBe(false);

    // Handler throwing maps cleanly to { ok: false, error: { code, message } }
    agent.notifyMethodsChanged([
      ...SAMPLE_METHODS,
      { name: 'failMe', description: 'Throws error', params: { type: 'object', properties: {}, required: [] } },
    ]);
    emitCalls!([
      { id: 'call_err', method: 'failMe', params: {}, status: 'pending', expiresAt: future },
    ]);
    await new Promise((r) => setTimeout(r, 35));
    expect(execCount).toBe(2);
    const errPost = requests.find((r) => r.url.includes('/call_err/result'));
    expect(errPost?.body).toEqual({
      tabId: 'tab_one',
      ok: false,
      error: { code: 'rpc_handler_error', message: 'cannot divide by zero' },
    });

    // Teardown fires keepalive disconnect once and unsubscribes listener
    agent.sendDisconnectKeepalive();
    agent.dispose();
    expect(unsubscribed).toBe(true);
    const disconnects = requests.filter((r) => r.body.disconnect === true);
    expect(disconnects).toHaveLength(1);
    expect(disconnects[0]).toMatchObject({
      url: '/api/v1/prototypes/pt_demo/rpc/session',
      keepalive: true,
      auth: 'Bearer tok_123',
      body: { tabId: 'tab_one', disconnect: true },
    });
  });

  it('guarantees only one tab executes a call when two open tab agents race against one store', async () => {
    const store = createInMemoryPrototypeRpcStore();
    const subscribers = new Set<(calls: readonly ObservedRpcCallDoc[]) => void>();
    const broadcast = async () => {
      const list = await store.listCalls('alice', 'pt_race');
      const docs: ObservedRpcCallDoc[] = list.map((c) => ({
        id: c.id,
        method: c.method,
        params: c.params,
        status: c.status,
        expiresAt: c.expiresAt,
      }));
      for (const fn of [...subscribers]) fn(docs);
    };

    const makeFetchForStore = async (url: string, init: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
      if (url.endsWith('/rpc/session')) {
        if (body.disconnect) {
          await store.removeSession('alice', 'pt_race', String(body.tabId));
          return new Response(JSON.stringify({ disconnected: true }), { status: 200 });
        }
        await store.upsertSession(
          'alice',
          'pt_race',
          String(body.tabId),
          (body.methods as PrototypeRpcMethodDescriptor[]) ?? [],
        );
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      const claimMatch = /\/calls\/([^/]+)\/claim$/.exec(url);
      if (claimMatch) {
        const res = await store.claimCall('alice', 'pt_race', claimMatch[1]!, String(body.tabId));
        if (!res.claimed) {
          return new Response(JSON.stringify({ error: { code: 'rpc_call_already_claimed' } }), {
            status: 409,
          });
        }
        return new Response(JSON.stringify({ claimed: true, call: res.call }), { status: 200 });
      }
      const resultMatch = /\/calls\/([^/]+)\/result$/.exec(url);
      if (resultMatch) {
        await store.completeCall('alice', 'pt_race', resultMatch[1]!, {
          ok: true,
          tabId: String(body.tabId),
          result: body.result,
        });
        return new Response(JSON.stringify({ status: 'completed' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    let tabAExecs = 0;
    let tabBExecs = 0;

    const agentA = createPrototypeRpcTabAgent({
      apiPath: '/api/v1/prototypes/pt_race',
      tabId: 'tab_a',
      heartbeatIntervalMs: 60_000,
      getIdToken: async () => 'tok_a',
      bridge: {
        listMethods: async () => SAMPLE_METHODS,
        getLastKnownMethods: () => SAMPLE_METHODS,
        call: async (_m, params) => {
          tabAExecs += 1;
          return { by: 'tab_a', amount: params.amount };
        },
      },
      subscribeCalls: (cb) => {
        subscribers.add(cb);
        return () => subscribers.delete(cb);
      },
      fetchImpl: makeFetchForStore,
    });

    const agentB = createPrototypeRpcTabAgent({
      apiPath: '/api/v1/prototypes/pt_race',
      tabId: 'tab_b',
      heartbeatIntervalMs: 60_000,
      getIdToken: async () => 'tok_b',
      bridge: {
        listMethods: async () => SAMPLE_METHODS,
        getLastKnownMethods: () => SAMPLE_METHODS,
        call: async (_m, params) => {
          tabBExecs += 1;
          return { by: 'tab_b', amount: params.amount };
        },
      },
      subscribeCalls: (cb) => {
        subscribers.add(cb);
        return () => subscribers.delete(cb);
      },
      fetchImpl: makeFetchForStore,
    });

    try {
      await new Promise((r) => setTimeout(r, 20));
      const active = await store.getActiveSession('alice', 'pt_race');
      expect(active?.activeTabs).toBe(2);

      const call = await store.createCall('alice', 'pt_race', 'setBill', { amount: 99 });
      await broadcast();

      const outcome = await store.waitForCallOutcome('alice', 'pt_race', call.id, 1_000);
      expect(outcome?.status).toBe('completed');
      expect(tabAExecs + tabBExecs).toBe(1);
      expect((outcome?.result as { amount: number }).amount).toBe(99);
    } finally {
      agentA.dispose();
      agentB.dispose();
    }

    await new Promise((r) => setTimeout(r, 20));
    expect(await store.getActiveSession('alice', 'pt_race')).toBeNull();
  });

  it('drains backlog calls one at a time oldest-first and waits for preview readiness', async () => {
    const started: string[] = [];
    const finished: string[] = [];
    const postedResults: Array<{ id: string; body: Record<string, unknown> }> = [];
    const sessionPosts: Array<Record<string, unknown>> = [];
    let previewAlive = false;
    let liveMethods: PrototypeRpcMethodDescriptor[] = [];
    let emitCalls: ((calls: readonly ObservedRpcCallDoc[]) => void) | null = null;
    let activeCount = 0;
    let maxConcurrent = 0;
    let observedTimeoutMs: number | undefined;
    let bill = 0;

    const agent = createPrototypeRpcTabAgent({
      apiPath: '/api/v1/prototypes/pt_fifo',
      tabId: 'tab_fifo',
      heartbeatIntervalMs: 60_000,
      methodChangeDebounceMs: 5,
      missingMethodGraceMs: 60,
      getIdToken: async () => 'tok_fifo',
      bridge: {
        async listMethods() {
          if (!previewAlive) throw new Error('iframe booting');
          return liveMethods;
        },
        getLastKnownMethods() {
          return liveMethods;
        },
        async call(method, params, opts) {
          observedTimeoutMs = opts?.timeoutMs;
          activeCount += 1;
          maxConcurrent = Math.max(maxConcurrent, activeCount);
          started.push(method);
          await new Promise((r) => setTimeout(r, method === 'setBill' ? 25 : 5));
          activeCount -= 1;
          finished.push(method);
          if (method === 'setBill') {
            bill = Number(params.amount);
            return { bill };
          }
          if (method === 'getTotals') {
            return { bill };
          }
          throw new StudioRpcBridgeError('rpc_method_not_found', 'missing');
        },
      },
      subscribeCalls(cb) {
        emitCalls = cb;
        return () => {};
      },
      fetchImpl: async (url, init) => {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        if (url.endsWith('/rpc/session')) {
          sessionPosts.push(body);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        const claimMatch = /\/calls\/([^/]+)\/claim$/.exec(url);
        if (claimMatch) {
          const callId = claimMatch[1]!;
          const method =
            callId === 'c_1' ? 'setBill' : callId === 'c_2' ? 'getTotals' : 'ghostMethod';
          const params = callId === 'c_1' ? { amount: 150 } : {};
          return new Response(
            JSON.stringify({
              claimed: true,
              call: {
                id: callId,
                method,
                params,
                leaseExpiresAt: Date.now() + 60_000,
                expiresAt: Date.now() + 3_600_000,
              },
            }),
            { status: 200 },
          );
        }
        const resMatch = /\/calls\/([^/]+)\/result$/.exec(url);
        if (resMatch) {
          postedResults.push({ id: resMatch[1]!, body });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    try {
      await new Promise((r) => setTimeout(r, 15));
      // Boot heartbeat before preview answered sends probed: false
      expect(sessionPosts[0]?.probed).toBe(false);

      // Deliver backlog out of order (`c_2` created later appears first in snapshot array)
      const nowMs = Date.now();
      emitCalls!([
        { id: 'c_2', method: 'getTotals', params: {}, status: 'pending', createdAt: 200, expiresAt: nowMs + 60_000 },
        { id: 'c_1', method: 'setBill', params: { amount: 150 }, status: 'pending', createdAt: 100, expiresAt: nowMs + 60_000 },
      ]);
      await new Promise((r) => setTimeout(r, 25));
      // Nothing claimed while preview has not answered rpc.list
      expect(started).toEqual([]);

      // Preview now answers rpc.list -> [] (still mounting app) -> probed: false on first empty probe
      previewAlive = true;
      await agent.sendHeartbeat();
      expect(sessionPosts.at(-1)?.probed).toBe(false);
      expect(started).toEqual([]);

      // App mounts and registers setBill + getTotals via notifyMethodsChanged
      liveMethods = SAMPLE_METHODS;
      agent.notifyMethodsChanged(SAMPLE_METHODS);
      await new Promise((r) => setTimeout(r, 90));

      // Strict sequential FIFO order (`setBill` completed before `getTotals` started!)
      expect(maxConcurrent).toBe(1);
      expect(started).toEqual(['setBill', 'getTotals']);
      expect(finished).toEqual(['setBill', 'getTotals']);
      expect(postedResults.find((r) => r.id === 'c_1')?.body.result).toEqual({ bill: 150 });
      expect(postedResults.find((r) => r.id === 'c_2')?.body.result).toEqual({ bill: 150 });
      expect(observedTimeoutMs).toBeGreaterThan(50_000);
      expect(sessionPosts.at(-1)?.probed).toBe(true);

      // Missing method waits for grace window, then fails cleanly with rpc_method_not_found
      emitCalls!([
        { id: 'c_ghost', method: 'ghostMethod', params: {}, status: 'pending', createdAt: 300, expiresAt: nowMs + 60_000 },
      ]);
      await new Promise((r) => setTimeout(r, 120));
      const ghostRes = postedResults.find((r) => r.id === 'c_ghost');
      expect(ghostRes?.body).toMatchObject({
        ok: false,
        error: { code: 'rpc_method_not_found' },
      });
    } finally {
      agent.dispose();
    }
  });
});
