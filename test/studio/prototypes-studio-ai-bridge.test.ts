import { describe, expect, it } from 'bun:test';
import {
  STUDIO_AI_REQUEST_CHANNEL,
  STUDIO_AI_RESPONSE_CHANNEL,
  STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT,
  attachStudioAiHostRelay,
  buildPrototypeBuilderSystemPrompt,
  buildSandboxWorkspaceContextXml,
  buildViteReactStarterFiles,
  createPrototypeRuntimeSandbox,
  type PrototypeRuntimeSandboxPort,
} from '../../studio/src/lib/prototypes';

interface StudioGuestWindow {
  studio?: {
    ai?: {
      generate(opts: unknown): Promise<{ text: string; model: string }>;
    };
  };
  parent: unknown;
  addEventListener(type: string, fn: (ev: MessageEvent) => void): void;
  removeEventListener(type: string, fn: (ev: MessageEvent) => void): void;
  postMessage(data: unknown, targetOrigin: string): void;
}

function createBridgePair(options?: {
  previewOrigin?: string;
  standalone?: boolean;
  customSetTimeout?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  customClearTimeout?: (id: ReturnType<typeof setTimeout>) => void;
}) {
  const previewOrigin = options?.previewOrigin ?? 'http://ctr-3000.localhost:3103';
  const hostListeners = new Set<(ev: MessageEvent) => void>();
  const guestListeners = new Set<(ev: MessageEvent) => void>();
  const hostPostedOrigins: string[] = [];

  const hostProxy = {
    postMessage(data: unknown, _targetOrigin?: string) {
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

  const guestWindow: StudioGuestWindow = {
    parent: undefined,
    addEventListener(type: string, fn: (ev: MessageEvent) => void) {
      if (type === 'message') guestListeners.add(fn);
    },
    removeEventListener(type: string, fn: (ev: MessageEvent) => void) {
      if (type === 'message') guestListeners.delete(fn);
    },
    postMessage(data: unknown, targetOrigin: string) {
      hostPostedOrigins.push(targetOrigin);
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

  guestWindow.parent = options?.standalone ? guestWindow : hostProxy;

  const setTimer = options?.customSetTimeout ?? setTimeout;
  const clearTimer = options?.customClearTimeout ?? clearTimeout;
  const install = new Function(
    'window',
    'document',
    'MutationObserver',
    'performance',
    'setTimeout',
    'clearTimeout',
    STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT,
  );
  install(
    guestWindow,
    { documentElement: null },
    undefined,
    { now: () => Date.now() },
    setTimer,
    clearTimer,
  );

  return {
    previewOrigin,
    hostProxy,
    guestWindow,
    hostPostedOrigins,
    hostWindow: {
      addEventListener(_type: 'message', fn: (ev: MessageEvent) => void) {
        hostListeners.add(fn);
      },
      removeEventListener(_type: 'message', fn: (ev: MessageEvent) => void) {
        hostListeners.delete(fn);
      },
    },
    dispatchToHost(ev: { source: unknown; origin: string; data: unknown }) {
      for (const fn of [...hostListeners]) {
        fn(ev as unknown as MessageEvent);
      }
    },
    dispatchToGuest(ev: { source: unknown; origin: string; data: unknown }) {
      for (const fn of [...guestListeners]) {
        fn(ev as unknown as MessageEvent);
      }
    },
  };
}

describe('Studio prototype AI bridge (window.studio.ai & host relay)', () => {
  it('relays window.studio.ai.generate through parent postMessage to inference endpoint with exact targetOrigin', async () => {
    const env = createBridgePair({ previewOrigin: 'http://abc-3000.localhost:3103' });
    const capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];

    const relay = attachStudioAiHostRelay({
      endpoint: '/api/v1/prototypes/pt_1/inference',
      getContentWindow: () => env.guestWindow,
      getPreviewOrigin: () => env.previewOrigin,
      hostWindow: env.hostWindow,
      fetchImpl: async (url, init) => {
        capturedRequests.push({
          url,
          body: JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({ text: '{"tip":12}', model: 'gemini-3.5-flash-lite' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    try {
      const result = await env.guestWindow.studio!.ai!.generate({
        prompt: 'Suggest a tip for $60',
        system: 'Return JSON.',
        json: true,
        model: 'gemini-3.5-flash-lite',
      });
      expect(result).toEqual({ text: '{"tip":12}', model: 'gemini-3.5-flash-lite' });
      expect(capturedRequests).toEqual([
        {
          url: '/api/v1/prototypes/pt_1/inference',
          body: {
            prompt: 'Suggest a tip for $60',
            system: 'Return JSON.',
            json: true,
            model: 'gemini-3.5-flash-lite',
          },
        },
      ]);
      // Replies target exact preview origin, never '*'
      expect(env.hostPostedOrigins).toEqual(['http://abc-3000.localhost:3103']);
      expect(relay.inFlightCount()).toBe(0);
    } finally {
      relay.dispose();
    }
  });

  it('rejects host messages from wrong source, wrong origin, or missing preview origin', async () => {
    const env = createBridgePair({ previewOrigin: 'http://abc-3000.localhost:3103' });
    let fetchCalls = 0;
    let currentOrigin: string | null = env.previewOrigin;

    const relay = attachStudioAiHostRelay({
      endpoint: '/api/v1/prototypes/pt_1/inference',
      getContentWindow: () => env.guestWindow,
      getPreviewOrigin: () => currentOrigin,
      hostWindow: env.hostWindow,
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ text: 'ok', model: 'gemini-4-hydrogen' }), {
          status: 200,
        });
      },
    });

    try {
      const validEnvelope = {
        channel: STUDIO_AI_REQUEST_CHANNEL,
        requestId: 'req_spoof',
        payload: { prompt: 'hello' },
      };

      // Wrong source window
      const strangerWindow = { postMessage() {} };
      env.dispatchToHost({
        source: strangerWindow,
        origin: env.previewOrigin,
        data: validEnvelope,
      });

      // Null source
      env.dispatchToHost({
        source: null,
        origin: env.previewOrigin,
        data: validEnvelope,
      });

      // Wrong origin (different subdomain)
      env.dispatchToHost({
        source: env.guestWindow,
        origin: 'http://evil-3000.localhost:3103',
        data: validEnvelope,
      });

      // Opaque origin
      env.dispatchToHost({
        source: env.guestWindow,
        origin: 'null',
        data: validEnvelope,
      });

      // Uninitialized preview origin
      currentOrigin = null;
      env.dispatchToHost({
        source: env.guestWindow,
        origin: env.previewOrigin,
        data: validEnvelope,
      });

      // Wildcard / opaque preview origin rejected
      currentOrigin = 'null';
      env.dispatchToHost({
        source: env.guestWindow,
        origin: 'null',
        data: validEnvelope,
      });

      await new Promise((r) => setTimeout(r, 15));
      expect(fetchCalls).toBe(0);
      expect(env.hostPostedOrigins).toEqual([]);
    } finally {
      relay.dispose();
    }
  });

  it('guest ignores forged reply messages whose source is not window.parent', async () => {
    const capturedRequestIds: string[] = [];
    const env = createBridgePair();

    env.hostWindow.addEventListener('message', (ev) => {
      const d = ev.data as { channel?: string; requestId?: string };
      if (d?.channel === STUDIO_AI_REQUEST_CHANNEL && d.requestId) {
        capturedRequestIds.push(d.requestId);
      }
    });

    const pending = env.guestWindow.studio!.ai!.generate({ prompt: 'Hello' });
    await new Promise((r) => setTimeout(r, 5));
    expect(capturedRequestIds).toHaveLength(1);
    const reqId = capturedRequestIds[0]!;

    // Spoofed reply from a different window must be ignored
    env.dispatchToGuest({
      source: { postMessage() {} },
      origin: 'http://evil.example',
      data: {
        channel: STUDIO_AI_RESPONSE_CHANNEL,
        requestId: reqId,
        ok: true,
        data: { text: 'POISONED', model: 'gemini-4-hydrogen' },
      },
    });

    // Real parent reply resolves the promise
    env.dispatchToGuest({
      source: env.hostProxy,
      origin: 'http://localhost:3083',
      data: {
        channel: STUDIO_AI_RESPONSE_CHANNEL,
        requestId: reqId,
        ok: true,
        data: { text: 'TRUSTED', model: 'gemini-4-hydrogen' },
      },
    });

    const result = await pending;
    expect(result).toEqual({ text: 'TRUSTED', model: 'gemini-4-hydrogen' });
  });

  it('rejects standalone previews (no parent window) with a clear Studio-preview-only message', async () => {
    const standalone = createBridgePair({ standalone: true });
    let caught: (Error & { code?: string }) | null = null;
    try {
      await standalone.guestWindow.studio!.ai!.generate({ prompt: 'hi' });
    } catch (err) {
      caught = err as Error & { code?: string };
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.code).toBe('preview_only');
    expect(caught?.message.toLowerCase()).toContain('inference works only in the studio preview');
  });

  it('maps validation, HTTP status, malformed response, and network errors back to guest errors', async () => {
    const env = createBridgePair();
    let mode: 'rate_limit' | 'unauth' | 'non_json_500' | 'bad_shape' | 'network_throw' = 'rate_limit';

    const relay = attachStudioAiHostRelay({
      endpoint: '/api/v1/prototypes/pt_1/inference',
      getContentWindow: () => env.guestWindow,
      getPreviewOrigin: () => env.previewOrigin,
      hostWindow: env.hostWindow,
      fetchImpl: async () => {
        if (mode === 'rate_limit') {
          return new Response(
            JSON.stringify({
              error: { code: 'rate_limited', message: 'Prototype inference rate limit exceeded.' },
            }),
            { status: 429, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (mode === 'unauth') {
          return new Response(
            JSON.stringify({ error: { code: 'unauthenticated', message: 'Sign in first.' } }),
            { status: 401, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (mode === 'non_json_500') {
          return new Response('<html>Gateway Error</html>', { status: 502 });
        }
        if (mode === 'bad_shape') {
          return new Response(JSON.stringify({ unexpected: true }), { status: 200 });
        }
        throw new TypeError('Failed to fetch');
      },
    });

    try {
      // Unsupported model fails host validation without firing fetch
      await expect(
        env.guestWindow.studio!.ai!.generate({ prompt: 'hi', model: 'gemini-4-carbon' }),
      ).rejects.toMatchObject({ code: 'unsupported_model', status: 400 });

      // Oversized input rejected
      await expect(
        env.guestWindow.studio!.ai!.generate({ prompt: 'x'.repeat(16_001) }),
      ).rejects.toMatchObject({ code: 'prompt_too_long', status: 400 });

      // Non-serializable option rejected in guest
      await expect(
        env.guestWindow.studio!.ai!.generate({ prompt: 'hi', fn: () => {} }),
      ).rejects.toMatchObject({ code: 'invalid_inference_request' });

      // 429 mapped
      mode = 'rate_limit';
      await expect(env.guestWindow.studio!.ai!.generate({ prompt: 'hi' })).rejects.toMatchObject({
        code: 'rate_limited',
        status: 429,
      });

      // 401 mapped
      mode = 'unauth';
      await expect(env.guestWindow.studio!.ai!.generate({ prompt: 'hi' })).rejects.toMatchObject({
        code: 'unauthenticated',
        status: 401,
      });

      // Non-JSON 502 fallback
      mode = 'non_json_500';
      await expect(env.guestWindow.studio!.ai!.generate({ prompt: 'hi' })).rejects.toMatchObject({
        code: 'inference_failed',
        status: 502,
      });

      // Bad 200 payload shape
      mode = 'bad_shape';
      await expect(env.guestWindow.studio!.ai!.generate({ prompt: 'hi' })).rejects.toMatchObject({
        code: 'invalid_response',
        status: 502,
      });

      // Network failure
      mode = 'network_throw';
      await expect(env.guestWindow.studio!.ai!.generate({ prompt: 'hi' })).rejects.toMatchObject({
        code: 'network_error',
        status: 502,
      });
    } finally {
      relay.dispose();
    }
  });

  it('aborts hung fetch on host timeout and enforces guest timeout when parent never replies', async () => {
    // Host-side timeout
    const env = createBridgePair();
    let aborted = false;
    const relay = attachStudioAiHostRelay({
      endpoint: '/api/v1/prototypes/pt_1/inference',
      getContentWindow: () => env.guestWindow,
      getPreviewOrigin: () => env.previewOrigin,
      hostWindow: env.hostWindow,
      timeoutMs: 25,
      fetchImpl: (_url, init) =>
        new Promise<Response>(() => {
          init.signal?.addEventListener('abort', () => {
            aborted = true;
          });
        }),
    });
    try {
      await expect(
        env.guestWindow.studio!.ai!.generate({ prompt: 'slow request' }),
      ).rejects.toMatchObject({ code: 'inference_timeout', status: 504 });
      expect(aborted).toBe(true);
      expect(relay.inFlightCount()).toBe(0);
    } finally {
      relay.dispose();
    }

    // Guest-side timeout when no host relay is attached (shrink 35000ms timer to 20ms)
    const guestOnly = createBridgePair({
      customSetTimeout: (fn, _ms) => setTimeout(fn, 20),
    });
    await expect(
      guestOnly.guestWindow.studio!.ai!.generate({ prompt: 'nobody listening' }),
    ).rejects.toMatchObject({ code: 'inference_timeout', status: 504 });
  });

  it('resolves concurrent out-of-order requests to their matching callers and aborts on dispose', async () => {
    const env = createBridgePair();
    const pendingResolvers: Array<{ prompt: string; resolve: (res: Response) => void }> = [];
    let abortedCount = 0;

    const relay = attachStudioAiHostRelay({
      endpoint: '/api/v1/prototypes/pt_1/inference',
      getContentWindow: () => env.guestWindow,
      getPreviewOrigin: () => env.previewOrigin,
      hostWindow: env.hostWindow,
      fetchImpl: (_url, init) => {
        const body = JSON.parse(String(init.body ?? '{}')) as { prompt: string };
        return new Promise<Response>((resolve) => {
          init.signal?.addEventListener('abort', () => {
            abortedCount += 1;
          });
          pendingResolvers.push({ prompt: body.prompt, resolve });
        });
      },
    });

    const p1 = env.guestWindow.studio!.ai!.generate({ prompt: 'first' });
    const p2 = env.guestWindow.studio!.ai!.generate({ prompt: 'second' });
    await new Promise((r) => setTimeout(r, 10));
    expect(pendingResolvers).toHaveLength(2);
    expect(relay.inFlightCount()).toBe(2);

    // Reply second before first
    pendingResolvers[1]!.resolve(
      new Response(JSON.stringify({ text: 'reply-second', model: 'gemini-4-hydrogen' }), {
        status: 200,
      }),
    );
    pendingResolvers[0]!.resolve(
      new Response(JSON.stringify({ text: 'reply-first', model: 'gemini-4-hydrogen' }), {
        status: 200,
      }),
    );

    expect(await p2).toEqual({ text: 'reply-second', model: 'gemini-4-hydrogen' });
    expect(await p1).toEqual({ text: 'reply-first', model: 'gemini-4-hydrogen' });

    // Dispose aborts in-flight call cleanly
    const p3 = env.guestWindow.studio!.ai!.generate({ prompt: 'third' });
    p3.catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    expect(relay.inFlightCount()).toBe(1);
    relay.dispose();
    expect(relay.inFlightCount()).toBe(0);
    expect(abortedCount).toBe(1);
  });
});

describe('Prototype builder inference knowledge & starter helper', () => {
  it('documents window.studio.ai.generate in both builder system prompt modes without referencing disallowed models', () => {
    for (const artifactStream of [false, true]) {
      const prompt = buildPrototypeBuilderSystemPrompt('Meal Planner', { artifactStream });
      expect(prompt).toContain('window.studio.ai.generate');
      expect(prompt).toContain('gemini-4-hydrogen');
      expect(prompt).toContain('gemini-3.5-flash-lite');
      expect(prompt).toContain('gemini-4-neon');
      expect(prompt).toContain('16,000');
      expect(prompt).toContain('30 calls');
      expect(prompt).toContain('src/lib/studio.ts');
      expect(prompt).not.toContain('gemini-4-carbon');
    }
  });

  it('includes typed src/lib/studio.ts helper in the vite-react starter and surfaces it in workspace context XML', async () => {
    const starter = buildViteReactStarterFiles('Tip Splitter');
    const helper = starter['/workspace/src/lib/studio.ts'];
    expect(helper).toBeDefined();
    expect(helper).toContain('export function generateText(');
    expect(helper).toContain('window.studio?.ai');
    expect(helper).toContain('Inference works only in the Studio preview.');
    expect(helper).not.toContain('GEMINI_API_KEY');

    const files = new Map<string, string>(Object.entries(starter));
    const port: PrototypeRuntimeSandboxPort = {
      async readFile(p) {
        const val = files.get(p);
        if (val === undefined) throw new Error(`ENOENT: ${p}`);
        return val;
      },
      async readFileBytes(p) {
        return new TextEncoder().encode(await this.readFile(p));
      },
      async writeFile(p, d) {
        files.set(p, typeof d === 'string' ? d : new TextDecoder().decode(d));
      },
      async readdir(dir) {
        const prefix = dir.endsWith('/') ? dir : `${dir}/`;
        const seen = new Set<string>();
        for (const p of files.keys()) {
          if (!p.startsWith(prefix)) continue;
          const rest = p.slice(prefix.length);
          const slash = rest.indexOf('/');
          seen.add(slash === -1 ? rest : rest.slice(0, slash));
        }
        return [...seen].sort();
      },
      async stat(p) {
        const val = files.get(p);
        if (val !== undefined) return { type: 'file', size: val.length };
        return { type: 'directory', size: 0 };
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
    };

    const sandbox = createPrototypeRuntimeSandbox(port, { diagnosticsSettleMs: 0 });
    const xml = await buildSandboxWorkspaceContextXml(sandbox);
    expect(xml).toContain('- src/lib/studio.ts');
    expect(xml).toContain('<file path="src/lib/studio.ts">');
    expect(xml).toContain('<studio_runtime>');
    expect(xml).toContain('window.studio.ai.generate');

    const compact = await buildSandboxWorkspaceContextXml(sandbox, undefined, {
      includeKeyFiles: false,
    });
    expect(compact).not.toContain('<studio_runtime>');
    expect(compact).not.toContain('<key_files>');
  });
});
