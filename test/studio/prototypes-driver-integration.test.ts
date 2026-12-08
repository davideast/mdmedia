import { describe, expect, it } from 'bun:test';
import {
  DRIVER_CHANNEL,
  PROTOCOL_VERSION,
  connectContainerPreview,
  type DiagnosticsDelta,
} from '@inbrowser/driver';
import {
  PrototypeRuntimeClient,
  STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT,
  buildStudioPreviewClientScript,
  createManagedPreviewDriver,
  createPrototypeRuntimeSandbox,
  formatDriverDiagnosticsForPreview,
  type PrototypeRuntimeSandboxPort,
} from '../../studio/src/lib/prototypes';

export function createSimulatedGuestEndpoint(
  options: {
    url?: string;
    title?: string;
    initialItems?: string[];
    initialDiagnostics?: Partial<DiagnosticsDelta>;
  } = {},
) {
  let currentRev = 0;
  const items = [...(options.initialItems ?? ['Row A', 'Row B'])];
  let inputValue = '';
  let pendingDiag: DiagnosticsDelta = {
    compileOverlay: options.initialDiagnostics?.compileOverlay ?? null,
    consoleErrors: [...(options.initialDiagnostics?.consoleErrors ?? [])],
    pageErrors: [...(options.initialDiagnostics?.pageErrors ?? [])],
    networkFailures: [...(options.initialDiagnostics?.networkFailures ?? [])],
  };

  const drainDiag = (): DiagnosticsDelta => {
    const out = pendingDiag;
    pendingDiag = {
      compileOverlay: null,
      consoleErrors: [],
      pageErrors: [],
      networkFailures: [],
    };
    return out;
  };

  const buildSnapshot = (rev: number, diagnostics: DiagnosticsDelta) => ({
    rev,
    url: options.url ?? 'http://sbx-3000.localhost:4753/',
    title: options.title ?? 'Untitled prototype',
    viewport: { width: 1280, height: 720 },
    diagnostics,
    elements: [
      { role: 'heading', name: options.title ?? 'Untitled prototype' },
      { role: 'textbox', name: 'New item', ref: 'e1' as const, value: inputValue },
      { role: 'button', name: 'Add row', ref: 'e2' as const },
      ...items.map((item) => ({ role: 'text', name: item })),
    ],
  });

  const attachPort = (): { hostPort: MessagePort; closeGuest: () => void } => {
    const channel = new MessageChannel();
    channel.port2.addEventListener('message', (event) => {
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || msg.channel !== DRIVER_CHANNEL) return;
      if (msg.kind === 'hello') {
        if (typeof msg.minRev === 'number' && msg.minRev > currentRev) {
          currentRev = msg.minRev;
        }
        channel.port2.postMessage({
          channel: DRIVER_CHANNEL,
          protocolVersion: PROTOCOL_VERSION,
          kind: 'hello_ack',
          capabilities: {
            protocolVersion: PROTOCOL_VERSION,
            allowEval: Boolean(msg.allowEval),
            captureModes: ['silent'],
            trustedInput: false,
          },
        });
        return;
      }
      if (msg.kind === 'rpc_request' && typeof msg.id === 'number') {
        if (msg.method === 'observe') {
          currentRev += 1;
          channel.port2.postMessage({
            channel: DRIVER_CHANNEL,
            protocolVersion: PROTOCOL_VERSION,
            kind: 'rpc_response',
            id: msg.id,
            ok: true,
            result: buildSnapshot(currentRev, drainDiag()),
          });
          return;
        }
        if (msg.method === 'act') {
          const params = (msg.params ?? {}) as {
            rev?: number;
            steps?: Array<Record<string, unknown>>;
          };
          const steps = params.steps ?? [];
          for (const step of steps) {
            if (step.kind === 'fill' && typeof step.value === 'string') {
              inputValue = step.value;
            } else if (step.kind === 'click' && inputValue) {
              items.push(inputValue);
              inputValue = '';
            }
          }
          const fromRev = params.rev ?? currentRev;
          currentRev += 1;
          channel.port2.postMessage({
            channel: DRIVER_CHANNEL,
            protocolVersion: PROTOCOL_VERSION,
            kind: 'rpc_response',
            id: msg.id,
            ok: true,
            result: {
              completedSteps: steps.length,
              totalSteps: steps.length,
              rev: currentRev,
              url: options.url ?? 'http://sbx-3000.localhost:4753/',
              title: options.title ?? 'Untitled prototype',
              diff: {
                fromRev,
                toRev: currentRev,
                fullReset: false,
                added: items.length > 0 ? [{ role: 'text', name: items.at(-1)! }] : [],
                removed: [],
                changed: [{ role: 'textbox', name: 'New item', ref: 'e1', value: inputValue }],
              },
              diagnostics: drainDiag(),
            },
          });
          return;
        }
        if (msg.method === 'capture') {
          const webpBytes = new Uint8Array(512);
          webpBytes.set([82, 73, 70, 70]); // RIFF header
          channel.port2.postMessage({
            channel: DRIVER_CHANNEL,
            protocolVersion: PROTOCOL_VERSION,
            kind: 'rpc_response',
            id: msg.id,
            ok: true,
            result: {
              mimeType: 'image/webp',
              bytes: webpBytes,
              width: 1280,
              height: 720,
              modeUsed: 'silent',
            },
          });
        }
      }
    });
    channel.port2.start();
    return {
      hostPort: channel.port1,
      closeGuest: () => channel.port2.close(),
    };
  };

  return {
    items,
    pushDiagnostic(next: Partial<DiagnosticsDelta>) {
      pendingDiag = {
        compileOverlay: next.compileOverlay ?? pendingDiag.compileOverlay,
        consoleErrors: [...pendingDiag.consoleErrors, ...(next.consoleErrors ?? [])],
        pageErrors: [...pendingDiag.pageErrors, ...(next.pageErrors ?? [])],
        networkFailures: [...pendingDiag.networkFailures, ...(next.networkFailures ?? [])],
      };
    },
    attachPort,
  };
}

describe('Checkpoint 5 @inbrowser/driver 3-origin preview transport & sandbox tools', () => {
  it('builds combined preview clientScript with @inbrowser/driver preload, port bootstrapper, ESbuild helpers, and probe responder', () => {
    expect(STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT).toContain('window.__spreadValues');
    expect(STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT).toContain('window.__spreadProps');
    expect(STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT).toContain('window.__objRest');
    expect(STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT).toContain('mdmedia.prototype-preview-probe');
    expect(STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT).toContain('mdmedia.prototype-preview-error');

    const script = buildStudioPreviewClientScript();
    expect(script).toContain('@inbrowser/driver:v1');
    expect(script).toContain('__inbrowserPreviewPort');
    expect(script).toContain(STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT);
  });

  it('forwards clientScript in preview(), delegates onPreviewClient(), and adapts asPreviewContainer() for connectContainerPreview()', async () => {
    const previewCalls: Array<{ port: number; options: unknown }> = [];
    const listeners = new Map<number, Set<(port: MessagePort) => void>>();

    const fakeSandbox = {
      id: 'sbx-driver-test',
      origin: 'http://sandbox.localhost:4752',
      fs: {} as never,
      async mount() {},
      async install() {},
      async spawn() {
        throw new Error('unused');
      },
      async preview(port: number, options?: unknown) {
        previewCalls.push({ port, options });
        return `http://sbx-driver-test-${port}.localhost:4753/`;
      },
      onPreviewClient(port: number, listener: (clientPort: MessagePort) => void) {
        let set = listeners.get(port);
        if (!set) {
          set = new Set();
          listeners.set(port, set);
        }
        set.add(listener);
        return () => {
          set?.delete(listener);
        };
      },
      async snapshot() {
        return { version: 1 as const, entries: [] };
      },
      async restore() {},
      async resources() {
        return { processes: 0, descriptors: 0, listeners: 0 };
      },
      async teardown() {},
      async dispose() {},
    };

    const client = PrototypeRuntimeClient.createSandboxClient({
      hostUrl: 'http://sandbox.localhost:4752/sandbox.html',
      previewMode: 'origin',
      previewOriginTemplate: 'http://{container}-{port}.localhost:4753',
      bootSandbox: async () => fakeSandbox as never,
    });

    await client.boot();

    const emitSimulatedGuestClientPort = (portNumber: number) => {
      const channel = new MessageChannel();
      channel.port2.addEventListener('message', (event) => {
        const msg = event.data as Record<string, unknown> | null;
        if (msg && msg.channel === DRIVER_CHANNEL && msg.kind === 'hello') {
          channel.port2.postMessage({
            channel: DRIVER_CHANNEL,
            protocolVersion: PROTOCOL_VERSION,
            kind: 'hello_ack',
            capabilities: {
              protocolVersion: PROTOCOL_VERSION,
              allowEval: Boolean(msg.allowEval),
              captureModes: ['silent'],
              trustedInput: false,
            },
          });
        }
      });
      channel.port2.start();
      for (const fn of listeners.get(portNumber) ?? []) {
        fn(channel.port1);
      }
      return channel.port2;
    };

    const connectPromise = connectContainerPreview(client.asPreviewContainer(), 3000, {
      previewOptions: {
        webSocket: true,
        extraClientScript: STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT,
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 5));
    const guestPort = emitSimulatedGuestClientPort(3000);

    const { previewUrl, driver } = await connectPromise;
    expect(previewUrl).toBe('http://sbx-driver-test-3000.localhost:4753/');
    expect(previewCalls).toHaveLength(1);
    expect(previewCalls[0]!.port).toBe(3000);
    expect(previewCalls[0]!.options).toMatchObject({
      webSocket: true,
    });
    expect(typeof (previewCalls[0]!.options as { clientScript?: string }).clientScript).toBe(
      'string',
    );
    expect((previewCalls[0]!.options as { clientScript: string }).clientScript).toContain(
      'mdmedia.prototype-preview-probe',
    );
    expect(driver.capabilities.captureModes).toContain('silent');

    driver.dispose();
    guestPort.close();
    expect(listeners.get(3000)?.size ?? 0).toBe(0);
    await client.dispose();
  });

  it('awaits pending first port, hot-swaps on reload preserving monotonic rev, formats >=500 diagnostics, and disposes cleanly', async () => {
    const portListeners = new Set<(port: MessagePort) => void>();
    const source = {
      onPreviewClient(_port: number, listener: (port: MessagePort) => void) {
        portListeners.add(listener);
        return () => {
          portListeners.delete(listener);
        };
      },
    };

    const capturedDiagnostics: DiagnosticsDelta[] = [];
    const managed = createManagedPreviewDriver({
      handshakeTimeoutMs: 2_000,
      onDiagnostics: (diag) => capturedDiagnostics.push(diag),
    });
    expect(managed.isConnected()).toBe(false);
    expect(await managed.drainDiagnostics()).toEqual([]);

    managed.attach(source, 3000);
    expect(portListeners.size).toBe(1);

    const pendingObserve = managed.observe();

    const guest1 = createSimulatedGuestEndpoint({
      title: 'First Mount',
      initialDiagnostics: {
        consoleErrors: ['Hydration mismatch warning'],
        networkFailures: [
          { method: 'GET', url: '/favicon.ico', status: 404, statusText: 'Not Found' },
          { method: 'POST', url: '/api/items', status: 502, statusText: 'Bad Gateway' },
        ],
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    const conn1 = guest1.attachPort();
    for (const fn of portListeners) fn(conn1.hostPort);

    const snap1 = await pendingObserve;
    expect(managed.isConnected()).toBe(true);
    expect(snap1.title).toBe('First Mount');
    expect(snap1.rev).toBe(1);
    expect(capturedDiagnostics).toHaveLength(1);

    const formatted = formatDriverDiagnosticsForPreview(snap1.diagnostics);
    expect(formatted).toEqual([
      'Hydration mismatch warning',
      'HTTP 502 POST /api/items (Bad Gateway)',
    ]);

    const snap2 = await managed.observe();
    expect(snap2.rev).toBe(2);

    const guest2 = createSimulatedGuestEndpoint({ title: 'Reloaded Mount' });
    const conn2 = guest2.attachPort();
    for (const fn of portListeners) fn(conn2.hostPort);

    await new Promise((r) => setTimeout(r, 15));
    const snap3 = await managed.observe();
    expect(snap3.title).toBe('Reloaded Mount');
    expect(snap3.rev).toBeGreaterThan(snap2.rev);

    managed.dispose();
    conn1.closeGuest();
    conn2.closeGuest();
    expect(managed.isConnected()).toBe(false);
    expect(portListeners.size).toBe(0);
    await expect(managed.observe()).rejects.toThrow(/disposed/i);
  });

  it('registers ui_observe, ui_act, and ui_capture on PrototypeRuntimeSandbox and drains live driver diagnostics', async () => {
    const portListeners = new Set<(port: MessagePort) => void>();
    const previewErrors: string[] = [];
    const managed = createManagedPreviewDriver({
      onDiagnostics: (diag) => {
        for (const msg of formatDriverDiagnosticsForPreview(diag)) {
          if (!previewErrors.includes(msg)) previewErrors.push(msg);
        }
      },
    });
    managed.attach(
      {
        onPreviewClient(_port, listener) {
          portListeners.add(listener);
          return () => portListeners.delete(listener);
        },
      },
      3000,
    );

    const guest = createSimulatedGuestEndpoint({
      title: 'SQLite Task Board',
      initialItems: ['Seed row 1'],
    });
    const conn = guest.attachPort();
    for (const fn of portListeners) fn(conn.hostPort);
    await new Promise((r) => setTimeout(r, 15));

    const minimalPort: PrototypeRuntimeSandboxPort = {
      async readFile(p) {
        if (p === '/workspace/package.json') return JSON.stringify({ name: 'demo' });
        if (p === '/workspace/server.mjs') return '// server\n';
        throw new Error(`ENOENT: ${p}`);
      },
      async readFileBytes(p) {
        return new TextEncoder().encode(await this.readFile(p));
      },
      async writeFile() {},
      async readdir(p) {
        return p === '/workspace' ? ['package.json', 'server.mjs'] : [];
      },
      async stat(p) {
        if (p === '/workspace') return { type: 'directory', size: 0 };
        if (p === '/workspace/package.json' || p === '/workspace/server.mjs') {
          return { type: 'file', size: 12 };
        }
        throw new Error(`ENOENT: ${p}`);
      },
      async lstat(p) {
        return this.stat(p);
      },
      async mkdir() {},
      async rm() {},
      async rename() {},
      async listFiles() {
        return [
          { path: '/workspace/package.json', type: 'file', size: 12 },
          { path: '/workspace/server.mjs', type: 'file', size: 12 },
        ];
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

    const sandbox = createPrototypeRuntimeSandbox(minimalPort, {
      diagnosticsSettleMs: 0,
      previewDriver: managed,
      getPreviewDiagnostics: () => ({
        containerErrors: [],
        previewErrors: [...previewErrors],
      }),
    });

    const obsRes = await sandbox.tools.run('ui_observe', {});
    expect(obsRes.ok).toBe(true);
    expect(obsRes.summary).toContain('SQLite Task Board');

    const actRes = await sandbox.tools.run('ui_act', {
      rev: 1,
      steps: [
        { kind: 'fill', target: 'e1', value: 'Added via ui_act' },
        { kind: 'click', target: 'e2' },
      ],
    });
    expect(actRes.ok).toBe(true);
    expect(guest.items).toEqual(['Seed row 1', 'Added via ui_act']);

    const capRes = await sandbox.tools.run('ui_capture', { mode: 'screenshot', format: 'webp' });
    expect(capRes.ok).toBe(true);
    expect(capRes.summary).toContain('image/webp');

    guest.pushDiagnostic({ consoleErrors: ['Runtime console failure from preview'] });
    const diagRes = await sandbox.tools.run('read_preview_diagnostics', {});
    expect(diagRes.ok).toBe(true);
    expect(diagRes.summary).toContain('1 preview diagnostic issue(s) detected');
    expect((diagRes.data as { previewErrors: string[] }).previewErrors).toContain(
      'Runtime console failure from preview',
    );

    managed.dispose();
    conn.closeGuest();
  });

  it('caps default ui_act timeoutMs to 1500ms while preserving explicit overrides and enriches obscured-target errors with layout recovery guidance', async () => {
    const portListeners = new Set<(port: MessagePort) => void>();
    const observedTimeouts: Array<number | undefined> = [];

    const managed = createManagedPreviewDriver();
    managed.attach(
      {
        onPreviewClient(_port, listener) {
          portListeners.add(listener);
          return () => portListeners.delete(listener);
        },
      },
      3000,
    );

    const channel = new MessageChannel();
    channel.port2.addEventListener('message', (event) => {
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || msg.channel !== DRIVER_CHANNEL) return;
      if (msg.kind === 'hello') {
        channel.port2.postMessage({
          channel: DRIVER_CHANNEL,
          protocolVersion: PROTOCOL_VERSION,
          kind: 'hello_ack',
          capabilities: {
            protocolVersion: PROTOCOL_VERSION,
            allowEval: false,
            captureModes: ['silent'],
            trustedInput: false,
          },
        });
        return;
      }
      if (msg.kind === 'rpc_request' && typeof msg.id === 'number' && msg.method === 'act') {
        const params = (msg.params ?? {}) as { timeoutMs?: number; rev?: number };
        observedTimeouts.push(params.timeoutMs);
        channel.port2.postMessage({
          channel: DRIVER_CHANNEL,
          protocolVersion: PROTOCOL_VERSION,
          kind: 'rpc_response',
          id: msg.id,
          ok: true,
          result: {
            completedSteps: 0,
            totalSteps: 1,
            rev: params.rev ?? 1,
            url: 'http://sbx-3000.localhost:4753/',
            title: 'Clipped Form',
            interruptedReason: 'step_error',
            error: 'DRIVER_TIMEOUT: Target obscured at (759, 423).',
            diff: { fromRev: 1, toRev: 1, fullReset: false, added: [], removed: [], changed: [] },
            diagnostics: {
              compileOverlay: null,
              consoleErrors: [],
              pageErrors: [],
              networkFailures: [],
            },
          },
        });
      }
    });
    channel.port2.start();
    for (const fn of portListeners) fn(channel.port1);
    await new Promise((r) => setTimeout(r, 15));

    const minimalPort: PrototypeRuntimeSandboxPort = {
      async readFile() {
        throw new Error('ENOENT');
      },
      async readFileBytes() {
        throw new Error('ENOENT');
      },
      async writeFile() {},
      async readdir() {
        return [];
      },
      async stat() {
        return { type: 'directory', size: 0 };
      },
      async lstat() {
        return { type: 'directory', size: 0 };
      },
      async mkdir() {},
      async rm() {},
      async rename() {},
      async listFiles() {
        return [];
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

    const sandbox = createPrototypeRuntimeSandbox(minimalPort, {
      diagnosticsSettleMs: 0,
      previewDriver: managed,
    });

    const defaultTimeoutRes = await sandbox.tools.run('ui_act', {
      rev: 1,
      steps: [{ kind: 'click', target: 'e9' }],
    });
    expect(observedTimeouts[0]).toBe(1500);
    expect(defaultTimeoutRes.summary).toContain('Target obscured at (759, 423).');
    expect(defaultTimeoutRes.summary).toContain('Do NOT repeat clicking this same ref');

    await managed.act({
      rev: 1,
      timeoutMs: 3200,
      steps: [{ kind: 'click', target: 'e9' }],
    });
    expect(observedTimeouts[1]).toBe(3200);

    managed.dispose();
    channel.port2.close();
  });
});
