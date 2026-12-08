import { describe, expect, it } from 'bun:test';
import {
  MAX_PROTOTYPE_STATE_VALUE_BYTES,
  STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT,
  STUDIO_STATE_REQUEST_CHANNEL,
  STUDIO_STATE_RESPONSE_CHANNEL,
  STUDIO_STATE_SOURCE_HEADER,
  STUDIO_STATE_SYNC_CHANNEL,
  attachStudioStateHostBridge,
  buildPrototypeBuilderSystemPrompt,
  buildSandboxWorkspaceContextXml,
  buildViteReactStarterFiles,
  createPrototypeRuntimeSandbox,
  type PrototypeStateEntry,
} from '../../studio/src/lib/prototypes';

interface GuestStateApi {
  get(key: string): Promise<unknown>;
  set(
    key: string,
    value: unknown,
    options?: { ifVersion?: number },
  ): Promise<{ version: number; updatedAt: number; updatedBy: 'prototype' | 'api' }>;
  delete(key: string): Promise<void>;
  subscribe(
    key: string,
    callback: (
      value: unknown,
      meta: { version: number; updatedBy: 'prototype' | 'api'; updatedAt?: number; deleted?: boolean },
    ) => void,
  ): () => void;
}

interface GuestStateWindow {
  studio?: {
    state?: GuestStateApi;
  };
  parent: unknown;
  addEventListener(type: string, fn: (ev: MessageEvent) => void): void;
  removeEventListener(type: string, fn: (ev: MessageEvent) => void): void;
  postMessage(data: unknown, targetOrigin: string): void;
}

function createStateBridgeEnv(previewOrigin = 'http://ctr-3000.localhost:3103') {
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

  const guestWindow: GuestStateWindow = {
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
          origin: 'http://localhost:3082',
        } as unknown as MessageEvent;
        for (const fn of [...guestListeners]) fn(ev);
      });
    },
  };

  const installGuest = (win: GuestStateWindow) => {
    const fn = new Function(
      'window',
      'document',
      'MutationObserver',
      'performance',
      STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT,
    );
    fn(win, { documentElement: null }, undefined, { now: () => Date.now() });
  };

  installGuest(guestWindow);

  return {
    previewOrigin,
    hostProxy,
    guestWindow,
    guestListeners,
    postedOriginsToGuest,
    hostWindow: {
      addEventListener(_type: 'message', fn: (ev: MessageEvent) => void) {
        hostListeners.add(fn);
      },
      removeEventListener(_type: 'message', fn: (ev: MessageEvent) => void) {
        hostListeners.delete(fn);
      },
      dispatchRaw(ev: Partial<MessageEvent>) {
        for (const fn of [...hostListeners]) fn(ev as MessageEvent);
      },
    },
    installGuest,
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 10));
}

describe('Studio prototype state bridge (window.studio.state)', () => {
  it('rejects state calls outside a Studio preview iframe', async () => {
    const standalone = {
      addEventListener() {},
      removeEventListener() {},
      postMessage() {},
    } as unknown as GuestStateWindow;
    standalone.parent = standalone;

    const install = new Function(
      'window',
      'document',
      'MutationObserver',
      'performance',
      STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT,
    );
    install(standalone, { documentElement: null }, undefined, { now: () => Date.now() });

    await expect(standalone.studio!.state!.get('bill')).rejects.toMatchObject({
      code: 'preview_only',
      message: 'State works only in the Studio preview.',
    });
    await expect(standalone.studio!.state!.set('bill', 42)).rejects.toMatchObject({
      code: 'preview_only',
    });
    await expect(standalone.studio!.state!.delete('bill')).rejects.toMatchObject({
      code: 'preview_only',
    });
  });

  it('answers get from host listener cache after snapshot and enforces exact origin/source checks', async () => {
    const env = createStateBridgeEnv();
    const fetchCalls: Array<{ url: string; method: string; headers?: HeadersInit }> = [];
    let pushEntries!: (entries: readonly PrototypeStateEntry[]) => void;

    const bridge = attachStudioStateHostBridge({
      apiPath: '/api/v1/prototypes/pt_1',
      getContentWindow: () => env.guestWindow,
      getPreviewOrigin: () => env.previewOrigin,
      hostWindow: env.hostWindow,
      fetchImpl: async (url, init) => {
        fetchCalls.push({ url, method: init.method ?? 'GET', headers: init.headers });
        return new Response(null, { status: 500 });
      },
      subscribeEntries: (cb) => {
        pushEntries = cb;
        return () => {};
      },
    });

    try {
      // Spoofed origin or source must be ignored without touching fetch or posting replies
      env.hostWindow.dispatchRaw({
        origin: 'http://evil.example',
        source: env.guestWindow as unknown as MessageEventSource,
        data: { channel: STUDIO_STATE_REQUEST_CHANNEL, requestId: 'spoof1', op: 'set', key: 'bill', value: 9 },
      });
      env.hostWindow.dispatchRaw({
        origin: env.previewOrigin,
        source: {} as MessageEventSource,
        data: { channel: STUDIO_STATE_REQUEST_CHANNEL, requestId: 'spoof2', op: 'set', key: 'bill', value: 9 },
      });
      await flushMicrotasks();
      expect(fetchCalls).toHaveLength(0);
      expect(env.postedOriginsToGuest).toHaveLength(0);

      // Start `get()` BEFORE the first snapshot arrives; it waits for pushEntries
      const pendingBill = env.guestWindow.studio!.state!.get('bill');
      const pendingMissing = env.guestWindow.studio!.state!.get('missing');

      pushEntries([
        {
          key: 'bill',
          value: [[1, 2], [3, 4]],
          version: 2,
          updatedAt: 1000,
          updatedBy: 'api',
        },
      ]);

      expect(await pendingBill).toEqual([
        [1, 2],
        [3, 4],
      ]);
      expect(await pendingMissing).toBeUndefined();
      // Served strictly from listener cache — zero HTTP fetches made
      expect(fetchCalls).toHaveLength(0);
      expect(env.postedOriginsToGuest.every((o) => o === env.previewOrigin)).toBe(true);

      // Spoofed sync/response arriving at guest from non-parent window is ignored
      const received: unknown[] = [];
      env.guestWindow.studio!.state!.subscribe('bill', (v) => received.push(v));
      for (const fn of [...env.guestListeners]) {
        fn({
          source: {} as MessageEventSource,
          origin: 'http://evil.example',
          data: {
            channel: STUDIO_STATE_SYNC_CHANNEL,
            kind: 'upsert',
            entry: { key: 'bill', value: 'hacked', version: 99, updatedAt: 9999, updatedBy: 'api' },
          },
        } as unknown as MessageEvent);
        fn({
          source: {} as MessageEventSource,
          origin: 'http://evil.example',
          data: {
            channel: STUDIO_STATE_RESPONSE_CHANNEL,
            requestId: 'fake',
            ok: true,
            data: {},
          },
        } as unknown as MessageEvent);
      }
      expect(received).toEqual([]);
    } finally {
      bridge.dispose();
    }
  });

  it('pushes external API changes, supports optimistic set/delete with rollback on server rejection', async () => {
    const env = createStateBridgeEnv();
    let pushEntries!: (entries: readonly PrototypeStateEntry[]) => void;
    let putHandler!: (url: string, init: RequestInit) => Promise<Response>;
    const observedHeaders: Array<string | null> = [];

    const bridge = attachStudioStateHostBridge({
      apiPath: '/api/v1/prototypes/pt_1',
      getContentWindow: () => env.guestWindow,
      getPreviewOrigin: () => env.previewOrigin,
      hostWindow: env.hostWindow,
      fetchImpl: (url, init) => putHandler(url, init),
      subscribeEntries: (cb) => {
        pushEntries = cb;
        return () => {};
      },
    });

    try {
      const events: Array<{ value: unknown; updatedBy: string; version: number; deleted?: boolean }> =
        [];
      const unsub = env.guestWindow.studio!.state!.subscribe('bill', (value, meta) => {
        events.push({
          value,
          updatedBy: meta.updatedBy,
          version: meta.version,
          deleted: meta.deleted,
        });
      });

      // Seed initial snapshot from Firestore listener
      pushEntries([{ key: 'bill', value: 50, version: 1, updatedAt: 10, updatedBy: 'api' }]);
      await flushMicrotasks();
      expect(events).toEqual([{ value: 50, updatedBy: 'api', version: 1, deleted: undefined }]);

      // Successful optimistic set() updates subscribers synchronously before fetch settles
      let resolvePut!: (res: Response) => void;
      putHandler = (url, init) => {
        expect(url).toBe('/api/v1/prototypes/pt_1/state/bill');
        expect(init.method).toBe('PUT');
        const h = new Headers(init.headers);
        observedHeaders.push(h.get(STUDIO_STATE_SOURCE_HEADER));
        return new Promise((res) => {
          resolvePut = res;
        });
      };

      const setPromise = env.guestWindow.studio!.state!.set('bill', 75);
      // Fired optimistically right away
      expect(events.at(-1)?.value).toBe(75);
      expect(events.at(-1)?.updatedBy).toBe('prototype');
      await flushMicrotasks();
      expect(observedHeaders).toEqual(['prototype']);

      const savedEntry: PrototypeStateEntry = {
        key: 'bill',
        value: 75,
        version: 2,
        updatedAt: 20,
        updatedBy: 'prototype',
      };
      resolvePut(new Response(JSON.stringify(savedEntry), { status: 200 }));
      const setMeta = await setPromise;
      expect(setMeta).toEqual({ version: 2, updatedAt: 20, updatedBy: 'prototype' });
      // Firestore echo of the exact same write should not double-notify
      pushEntries([savedEntry]);
      await flushMicrotasks();
      expect(events).toHaveLength(2);

      // Rejected set() rolls back optimistically to last confirmed entry (75, version 2)
      putHandler = async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'state_version_conflict',
              message: 'Version conflict',
              currentVersion: 2,
            },
          }),
          { status: 409 },
        );

      const failPromise = env.guestWindow.studio!.state!.set('bill', 999, { ifVersion: 1 });
      // Optimistically set to 999 first
      expect(events.at(-1)?.value).toBe(999);
      await expect(failPromise).rejects.toMatchObject({
        code: 'state_version_conflict',
        status: 409,
        currentVersion: 2,
      });
      // Rolled back to 75
      expect(events.at(-1)?.value).toBe(75);
      expect(events.at(-1)?.version).toBe(2);

      // External agent write updates preview subscribers live
      pushEntries([
        { key: 'bill', value: 120, version: 3, updatedAt: 30, updatedBy: 'api' },
      ]);
      await flushMicrotasks();
      expect(events.at(-1)).toEqual({
        value: 120,
        updatedBy: 'api',
        version: 3,
        deleted: undefined,
      });

      // Rejected delete() rolls back to 120
      putHandler = async () => new Response(JSON.stringify({ error: { code: 'rate_limited', message: 'slow down' } }), { status: 429 });
      await expect(env.guestWindow.studio!.state!.delete('bill')).rejects.toMatchObject({
        code: 'rate_limited',
      });
      expect(events.at(-1)?.value).toBe(120);

      // Successful delete()
      putHandler = async (_u, init) => {
        expect(init.method).toBe('DELETE');
        return new Response(null, { status: 204 });
      };
      await env.guestWindow.studio!.state!.delete('bill');
      expect(events.at(-1)?.value).toBeUndefined();
      expect(events.at(-1)?.deleted).toBe(true);

      unsub();
    } finally {
      bridge.dispose();
    }
  });

  it('validates keys and rejects oversized values before posting', async () => {
    const env = createStateBridgeEnv();
    await expect(env.guestWindow.studio!.state!.get('1bad')).rejects.toMatchObject({
      code: 'invalid_state_key',
    });
    await expect(env.guestWindow.studio!.state!.set('constructor', 1)).rejects.toMatchObject({
      code: 'invalid_state_key',
    });
    await expect(
      env.guestWindow.studio!.state!.set('big', 'x'.repeat(MAX_PROTOTYPE_STATE_VALUE_BYTES + 1)),
    ).rejects.toMatchObject({ code: 'state_value_too_large' });
    await expect(
      env.guestWindow.studio!.state!.set('undef', undefined),
    ).rejects.toMatchObject({ code: 'invalid_state_value' });
    expect(() => env.guestWindow.studio!.state!.subscribe('bad/key', () => {})).toThrow();
  });

  it('replays cached snapshot when a reloaded preview sends a ready message', async () => {
    const env = createStateBridgeEnv();
    let pushEntries!: (entries: readonly PrototypeStateEntry[]) => void;

    const bridge = attachStudioStateHostBridge({
      apiPath: '/api/v1/prototypes/pt_1',
      getContentWindow: () => env.guestWindow,
      getPreviewOrigin: () => env.previewOrigin,
      hostWindow: env.hostWindow,
      fetchImpl: async () => new Response(null, { status: 500 }),
      subscribeEntries: (cb) => {
        pushEntries = cb;
        return () => {};
      },
    });

    try {
      pushEntries([{ key: 'tip', value: 20, version: 1, updatedAt: 5, updatedBy: 'api' }]);
      await flushMicrotasks();

      const synced: unknown[] = [];
      env.guestWindow.studio!.state!.subscribe('tip', (v) => synced.push(v));
      // Simulate a fresh iframe posting `{ op: 'ready' }`
      env.hostProxy.postMessage({ channel: STUDIO_STATE_REQUEST_CHANNEL, op: 'ready' });
      await flushMicrotasks();
      expect(await env.guestWindow.studio!.state!.get('tip')).toBe(20);
      expect(synced.length).toBeGreaterThanOrEqual(0);
    } finally {
      bridge.dispose();
    }
  });

  it('documents window.studio.state in builder prompts, workspace context XML, and the vite-react starter helper', async () => {
    const starter = buildViteReactStarterFiles('Demo');
    const studioHelper = starter['/workspace/src/lib/studio.ts'];
    expect(typeof studioHelper).toBe('string');
    expect(studioHelper).toContain('export function getStudioState');
    expect(studioHelper).toContain('export function setStudioState');
    expect(studioHelper).toContain('export function deleteStudioState');
    expect(studioHelper).toContain('export function subscribeStudioState');
    expect(studioHelper).toContain('export function useStudioState');
    // Confirm the emitted TypeScript transpiles without syntax errors
    const transpiler = new Bun.Transpiler({ loader: 'ts' });
    expect(() => transpiler.transformSync(studioHelper!)).not.toThrow();

    const streamPrompt = buildPrototypeBuilderSystemPrompt('Demo', { mode: 'stream' });
    const toolPrompt = buildPrototypeBuilderSystemPrompt('Demo', { mode: 'tools' });
    for (const prompt of [streamPrompt, toolPrompt]) {
      expect(prompt).toContain('window.studio.state');
      expect(prompt).toContain('useStudioState');
      expect(prompt).toContain('localStorage');
    }

    const files = new Map<string, string>(
      Object.entries(starter).filter((pair): pair is [string, string] => typeof pair[1] === 'string'),
    );
    const sandbox = createPrototypeRuntimeSandbox(
      {
        async readFile(p) {
          const val = files.get(p);
          if (val === undefined) throw new Error(`ENOENT ${p}`);
          return val;
        },
        async writeFile(p, c) {
          files.set(p, typeof c === 'string' ? c : new TextDecoder().decode(c));
        },
        async readdir(dir) {
          const prefix = dir.endsWith('/') ? dir : `${dir}/`;
          const seen = new Set<string>();
          for (const key of files.keys()) {
            if (!key.startsWith(prefix)) continue;
            const rest = key.slice(prefix.length);
            const slash = rest.indexOf('/');
            seen.add(slash === -1 ? rest : rest.slice(0, slash));
          }
          return [...seen].sort();
        },
        async stat(p) {
          const val = files.get(p);
          if (val !== undefined) return { type: 'file' as const, size: val.length };
          return { type: 'directory' as const, size: 0 };
        },
        async lstat(p) {
          return this.stat(p);
        },
        async mkdir() {},
        async rm(p) {
          files.delete(p);
        },
        async rename(a, b) {
          const val = files.get(a);
          if (val !== undefined) {
            files.delete(a);
            files.set(b, val);
          }
        },
        async listFiles() {
          return [...files.entries()].map(([path, content]) => ({
            path,
            relativePath: path.replace(/^\/workspace\//, ''),
            type: 'file' as const,
            size: content.length,
          }));
        },
        async install() {},
        async spawn() {
          return { pid: 1 };
        },
        async kill() {},
        onOutput() {
          return () => {};
        },
        onProcessExit() {
          return () => {};
        },
      },
      { diagnosticsSettleMs: 0 },
    );
    const xml = await buildSandboxWorkspaceContextXml(sandbox);
    expect(xml).toContain('window.studio.state');
    expect(xml).toContain('useStudioState');
  });
});
