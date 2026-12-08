import { describe, expect, it } from 'bun:test';
import {
  MAX_PROTOTYPE_RPC_METHODS,
  MAX_PROTOTYPE_RPC_PARAMS_BYTES,
  MAX_PROTOTYPE_RPC_RESULT_BYTES,
  STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT,
  STUDIO_RPC_REQUEST_CHANNEL,
  STUDIO_RPC_RESPONSE_CHANNEL,
  StudioRpcBridgeError,
  buildPrototypeBuilderSystemPrompt,
  buildViteReactStarterFiles,
  createStudioRpcHostBridge,
  validateRpcParams,
  validateRpcResult,
  type PrototypeRpcMethodDescriptor,
} from '../../studio/src/lib/prototypes';

interface GuestRpcWindow {
  studio?: {
    ai?: { generate(opts: unknown): Promise<{ text: string; model: string }> };
    rpc?: {
      register(
        name: string,
        meta: { description: string; params?: Record<string, unknown> },
        handler: (params: Record<string, unknown>) => unknown,
      ): () => void;
      unregister(name: string): boolean;
    };
  };
  parent: unknown;
  addEventListener(type: string, fn: (ev: MessageEvent) => void): void;
  removeEventListener(type: string, fn: (ev: MessageEvent) => void): void;
  postMessage(data: unknown, targetOrigin: string): void;
}

function createRpcBridgeEnv(previewOrigin = 'http://ctr-3000.localhost:3103') {
  const hostListeners = new Set<(ev: MessageEvent) => void>();
  const guestListeners = new Set<(ev: MessageEvent) => void>();
  const postedOriginsToGuest: string[] = [];

  const hostProxy = {
    postMessage(data: unknown) {
      queueMicrotask(() => {
        const ev = {
          data,
          source: guestWindow,
          origin: previewOrigin,
        } as unknown as MessageEvent;
        for (const fn of [...hostListeners]) fn(ev);
      });
    },
  };

  const guestWindow: GuestRpcWindow = {
    parent: hostProxy,
    addEventListener(type, fn) {
      if (type === 'message') guestListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'message') guestListeners.delete(fn);
    },
    postMessage(data, targetOrigin) {
      postedOriginsToGuest.push(targetOrigin);
      queueMicrotask(() => {
        const ev = {
          data,
          source: hostProxy,
          origin: 'http://localhost:3083',
        } as unknown as MessageEvent;
        for (const fn of [...guestListeners]) fn(ev);
      });
    },
  };

  const install = new Function(
    'window',
    'document',
    'MutationObserver',
    'performance',
    STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT,
  );
  install(guestWindow, { documentElement: null }, undefined, { now: () => Date.now() });

  return {
    previewOrigin,
    hostProxy,
    guestWindow,
    postedOriginsToGuest,
    hostWindow: {
      addEventListener(_type: 'message', fn: (ev: MessageEvent) => void) {
        hostListeners.add(fn);
      },
      removeEventListener(_type: 'message', fn: (ev: MessageEvent) => void) {
        hostListeners.delete(fn);
      },
    },
    dispatchToHost(ev: { source: unknown; origin: string; data: unknown }) {
      for (const fn of [...hostListeners]) fn(ev as unknown as MessageEvent);
    },
    dispatchToGuest(ev: { source: unknown; origin: string; data: unknown }) {
      for (const fn of [...guestListeners]) fn(ev as unknown as MessageEvent);
    },
  };
}

describe('Studio prototype RPC bridge (window.studio.rpc & host bridge)', () => {
  it('installs window.studio.rpc alongside window.studio.ai, supports register/unregister/rpc.list and change notifications', async () => {
    const env = createRpcBridgeEnv();
    expect(typeof env.guestWindow.studio?.ai?.generate).toBe('function');
    expect(typeof env.guestWindow.studio?.rpc?.register).toBe('function');
    expect(typeof env.guestWindow.studio?.rpc?.unregister).toBe('function');

    const observedChanges: PrototypeRpcMethodDescriptor[][] = [];
    const bridge = createStudioRpcHostBridge({
      getContentWindow: () => env.guestWindow,
      getPreviewOrigin: () => env.previewOrigin,
      hostWindow: env.hostWindow,
      onMethodsChanged: (methods) => observedChanges.push(methods),
    });

    try {
      // Empty initially
      expect(await bridge.listMethods()).toEqual([]);

      let bill = 84.5;
      const disposeSetBill = env.guestWindow.studio!.rpc!.register(
        'setBill',
        {
          description: 'Set the bill subtotal in dollars',
          params: {
            type: 'object',
            properties: {
              amount: { type: 'number', description: 'Bill amount in USD' },
            },
            required: ['amount'],
          },
        },
        (params) => {
          bill = Number(params.amount);
          return { bill };
        },
      );

      env.guestWindow.studio!.rpc!.register(
        'getTotals',
        { description: 'Return the current bill total' },
        async () => ({ bill, rounded: Math.round(bill) }),
      );

      await new Promise((r) => setTimeout(r, 10));
      expect(observedChanges.length).toBeGreaterThanOrEqual(2);
      expect(bridge.getLastKnownMethods().map((m) => m.name)).toEqual(['setBill', 'getTotals']);

      const listed = await bridge.listMethods();
      expect(listed).toEqual([
        {
          name: 'setBill',
          description: 'Set the bill subtotal in dollars',
          params: {
            type: 'object',
            properties: {
              amount: { type: 'number', description: 'Bill amount in USD' },
            },
            required: ['amount'],
          },
        },
        {
          name: 'getTotals',
          description: 'Return the current bill total',
          params: {
            type: 'object',
            properties: {},
            required: [],
          },
        },
      ]);

      // Invoke sync & async handlers
      expect(await bridge.call('setBill', { amount: 120.25 })).toEqual({ bill: 120.25 });
      expect(await bridge.call('getTotals')).toEqual({ bill: 120.25, rounded: 120 });

      // All outgoing host postMessages targeted the exact preview origin (never '*')
      expect(env.postedOriginsToGuest.length).toBeGreaterThan(0);
      expect(env.postedOriginsToGuest.every((o) => o === env.previewOrigin)).toBe(true);

      // Replacing setBill makes the stale disposer a no-op (React StrictMode safe)
      env.guestWindow.studio!.rpc!.register(
        'setBill',
        { description: 'Updated setBill' },
        () => ({ replaced: true }),
      );
      disposeSetBill();
      expect(await bridge.call('setBill')).toEqual({ replaced: true });

      // unregister removes the method
      expect(env.guestWindow.studio!.rpc!.unregister('setBill')).toBe(true);
      expect(env.guestWindow.studio!.rpc!.unregister('setBill')).toBe(false);
      expect((await bridge.listMethods()).map((m) => m.name)).toEqual(['getTotals']);
    } finally {
      bridge.dispose();
    }
  });

  it('protects built-in rpc.list from overwrite/unregister and enforces registration limits', () => {
    const env = createRpcBridgeEnv();
    const rpc = env.guestWindow.studio!.rpc!;

    expect(() => rpc.register('rpc.list', { description: 'hijack' }, () => ({}))).toThrow();
    expect(() => rpc.register('rpc.other', { description: 'reserved' }, () => ({}))).toThrow();
    expect(() => rpc.register('123bad', { description: 'bad name' }, () => ({}))).toThrow();
    expect(() => rpc.register('okName', { description: '' }, () => ({}))).toThrow();
    expect(() =>
      rpc.register('okName', { description: 'missing handler' }, 'nope' as unknown as () => unknown),
    ).toThrow();
    expect(rpc.unregister('rpc.list')).toBe(false);

    // Register MAX_PROTOTYPE_RPC_METHODS, next unique one throws
    for (let i = 0; i < MAX_PROTOTYPE_RPC_METHODS; i += 1) {
      rpc.register(`m${i}`, { description: `method ${i}` }, () => i);
    }
    expect(() => rpc.register('overflow', { description: 'too many' }, () => null)).toThrow();
    // Updating an existing name while at cap is allowed
    rpc.register('m0', { description: 'updated' }, () => 99);
  });

  it('validates params against required keys, primitive types, enums, prototype pollution, and 64 KB limit', async () => {
    const env = createRpcBridgeEnv();
    let called = 0;
    env.guestWindow.studio!.rpc!.register(
      'configure',
      {
        description: 'Configure parameters',
        params: {
          type: 'object',
          properties: {
            count: { type: 'integer' },
            ratio: { type: 'number' },
            label: { type: 'string' },
            active: { type: 'boolean' },
            mode: { type: 'string', enum: ['fast', 'accurate'] },
          },
          required: ['count', 'label'],
          additionalProperties: false,
        },
      },
      (params) => {
        called += 1;
        return params;
      },
    );

    const bridge = createStudioRpcHostBridge({
      getContentWindow: () => env.guestWindow,
      getPreviewOrigin: () => env.previewOrigin,
      hostWindow: env.hostWindow,
    });

    try {
      // Missing required key
      await expect(bridge.call('configure', { count: 2 })).rejects.toMatchObject({
        code: 'invalid_rpc_params',
      });
      // Non-integer for integer schema
      await expect(bridge.call('configure', { count: 1.5, label: 'ok' })).rejects.toMatchObject({
        code: 'invalid_rpc_params',
      });
      // Wrong primitive type
      await expect(bridge.call('configure', { count: 2, label: 99 })).rejects.toMatchObject({
        code: 'invalid_rpc_params',
      });
      // Invalid enum
      await expect(
        bridge.call('configure', { count: 2, label: 'ok', mode: 'turbo' }),
      ).rejects.toMatchObject({ code: 'invalid_rpc_params' });
      // Unexpected extra key when additionalProperties: false
      await expect(
        bridge.call('configure', { count: 2, label: 'ok', extra: true }),
      ).rejects.toMatchObject({ code: 'invalid_rpc_params' });
      // Prototype-pollution key parsed from JSON
      const polluted = JSON.parse('{"__proto__":{"x":1},"count":1,"label":"ok"}') as Record<
        string,
        unknown
      >;
      expect(() => validateRpcParams(undefined, polluted)).toThrow();
      await expect(bridge.call('configure', polluted)).rejects.toMatchObject({
        code: 'invalid_rpc_params',
      });
      // Oversized params (> 64 KB)
      const huge = 'a'.repeat(MAX_PROTOTYPE_RPC_PARAMS_BYTES + 100);
      await expect(
        bridge.call('configure', { count: 1, label: huge }),
      ).rejects.toMatchObject({ code: 'rpc_params_too_large' });

      expect(called).toBe(0);

      // Valid call passes through
      expect(
        await bridge.call('configure', {
          count: 3,
          label: 'split',
          ratio: 0.25,
          active: true,
          mode: 'fast',
        }),
      ).toEqual({
        count: 3,
        label: 'split',
        ratio: 0.25,
        active: true,
        mode: 'fast',
      });
      expect(called).toBe(1);
    } finally {
      bridge.dispose();
    }
  });

  it('maps unknown methods, handler throws, bad JSON results, and >256 KB results safely', async () => {
    const env = createRpcBridgeEnv();
    const rpc = env.guestWindow.studio!.rpc!;
    rpc.register('throwSync', { description: 'throws' }, () => {
      throw new Error('bill must be positive');
    });
    rpc.register('throwAsync', { description: 'rejects' }, async () => {
      throw new Error('async boom');
    });
    rpc.register('returnsUndefined', { description: 'void' }, () => undefined);
    rpc.register('returnsBig', { description: 'oversized' }, () => ({
      data: 'z'.repeat(MAX_PROTOTYPE_RPC_RESULT_BYTES + 100),
    }));
    rpc.register('returnsCircular', { description: 'circular' }, () => {
      const x: Record<string, unknown> = {};
      x.self = x;
      return x;
    });
    rpc.register('returnsClass', { description: 'class instance' }, () => new Date());

    const bridge = createStudioRpcHostBridge({
      getContentWindow: () => env.guestWindow,
      getPreviewOrigin: () => env.previewOrigin,
      hostWindow: env.hostWindow,
    });

    try {
      await expect(bridge.call('noSuchMethod', {})).rejects.toMatchObject({
        code: 'rpc_method_not_found',
      });
      await expect(bridge.call('throwSync')).rejects.toMatchObject({
        code: 'rpc_handler_error',
        message: 'bill must be positive',
      });
      await expect(bridge.call('throwAsync')).rejects.toMatchObject({
        code: 'rpc_handler_error',
        message: 'async boom',
      });
      expect(await bridge.call('returnsUndefined')).toBeNull();
      await expect(bridge.call('returnsBig')).rejects.toMatchObject({
        code: 'rpc_result_too_large',
      });
      await expect(bridge.call('returnsCircular')).rejects.toMatchObject({
        code: 'rpc_invalid_result',
      });
      await expect(bridge.call('returnsClass')).rejects.toMatchObject({
        code: 'rpc_invalid_result',
      });
      expect(() => validateRpcResult(Number.NaN)).toThrow();
    } finally {
      bridge.dispose();
    }
  });

  it('enforces strict source/origin checks on both guest and host and handles timeouts and dispose', async () => {
    const env = createRpcBridgeEnv('http://good-3000.localhost:3103');
    let invokedByGuest = 0;
    env.guestWindow.studio!.rpc!.register('ping', { description: 'ping' }, () => {
      invokedByGuest += 1;
      return { pong: true };
    });
    env.guestWindow.studio!.rpc!.register(
      'hang',
      { description: 'never resolves' },
      () => new Promise(() => {}),
    );

    // Guest ignores spoofed requests not from window.parent
    env.dispatchToGuest({
      source: { postMessage() {} },
      origin: 'http://evil.example',
      data: {
        channel: STUDIO_RPC_REQUEST_CHANNEL,
        requestId: 'spoof_1',
        method: 'ping',
        params: {},
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(invokedByGuest).toBe(0);

    let capturedReqId = '';
    const originalPost = env.guestWindow.postMessage;
    env.guestWindow.postMessage = (data, targetOrigin) => {
      const rec = data as { requestId?: string };
      if (rec?.requestId) capturedReqId = rec.requestId;
      // Only record and leave hanging when method is `hang`
      if ((data as { method?: string }).method === 'customWait') {
        env.postedOriginsToGuest.push(targetOrigin);
        return;
      }
      originalPost(data, targetOrigin);
    };

    const bridge = createStudioRpcHostBridge({
      getContentWindow: () => env.guestWindow,
      getPreviewOrigin: () => env.previewOrigin,
      hostWindow: env.hostWindow,
      defaultTimeoutMs: 60,
    });

    // Host ignores spoofed responses with wrong source or wrong origin
    const waitCall = bridge.call('customWait');
    expect(capturedReqId).toBeTruthy();

    env.dispatchToHost({
      source: { postMessage() {} },
      origin: env.previewOrigin,
      data: {
        channel: STUDIO_RPC_RESPONSE_CHANNEL,
        requestId: capturedReqId,
        ok: true,
        result: { spoofed: 'wrong-source' },
      },
    });
    env.dispatchToHost({
      source: env.guestWindow,
      origin: 'http://evil-3000.localhost:3103',
      data: {
        channel: STUDIO_RPC_RESPONSE_CHANNEL,
        requestId: capturedReqId,
        ok: true,
        result: { spoofed: 'wrong-origin' },
      },
    });
    env.dispatchToHost({
      source: env.guestWindow,
      origin: env.previewOrigin,
      data: {
        channel: STUDIO_RPC_RESPONSE_CHANNEL,
        requestId: capturedReqId,
        ok: true,
        result: { ok: 'trusted' },
      },
    });
    expect(await waitCall).toEqual({ ok: 'trusted' });

    // Timeout
    await expect(bridge.call('hang', {}, { timeoutMs: 25 })).rejects.toMatchObject({
      code: 'rpc_timeout',
    });

    // AbortSignal
    const ac = new AbortController();
    const abortedCall = bridge.call('hang', {}, { signal: ac.signal, timeoutMs: 5_000 });
    ac.abort();
    await expect(abortedCall).rejects.toMatchObject({ code: 'rpc_aborted' });

    // Dispose rejects pending call
    const disposedCall = bridge.call('hang', {}, { timeoutMs: 5_000 });
    bridge.dispose();
    await expect(disposedCall).rejects.toBeInstanceOf(StudioRpcBridgeError);
    await expect(bridge.call('ping')).rejects.toMatchObject({ code: 'rpc_bridge_disposed' });
  });
});

describe('Prototype builder RPC knowledge & starter helper', () => {
  it('documents window.studio.rpc registration, descriptions, params, cleanup, and rpc.list in both prompt modes', () => {
    for (const artifactStream of [false, true]) {
      const prompt = buildPrototypeBuilderSystemPrompt('Tip Splitter', { artifactStream });
      expect(prompt).toContain('window.studio.rpc.register');
      expect(prompt).toContain('window.studio.rpc.unregister');
      expect(prompt).toContain('description');
      expect(prompt).toContain('params');
      expect(prompt).toContain('rpc.list');
      expect(prompt).toContain('256 KB');
      expect(prompt).toContain('64 KB');
    }
  });

  it('includes typed RPC wrapper exports in the vite-react starter src/lib/studio.ts', () => {
    const starter = buildViteReactStarterFiles('Tip Splitter');
    const helper = starter['/workspace/src/lib/studio.ts'];
    expect(helper).toBeDefined();
    expect(helper).toContain('export function registerRpcMethod');
    expect(helper).toContain('export function unregisterRpcMethod');
    expect(helper).toContain('window.studio?.rpc');
  });
});
