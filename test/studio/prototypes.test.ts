import { describe, expect, it } from 'bun:test';
import { resolveIsolationGateStep } from '../../studio/src/components/prototypes/cross-origin-isolation-gate';
import {
  prototypeHref,
  prototypePath,
  prototypeRoute,
  prototypeView,
} from '../../studio/src/lib/prototype';
import {
  PROTOTYPE_RPC_CHANNEL,
  PROTOTYPE_RPC_VERSION,
  PrototypeRuntimeClient,
  PrototypeRuntimeRpcError,
  VITE_REACT_DEFAULT_FILE,
  buildStarterSnapshot,
  buildViteReactStarterFiles,
  decodeSnapshotBinary,
  encodeSnapshotBinary,
  parseRpcEvent,
  parseRpcRequest,
  parseRpcResponse,
  pruneSnapshot,
  resolveRuntimeTopology,
  sanitizeGuestEnv,
  type FilesystemSnapshot,
  type PrototypeRpcRequest,
  type RuntimeMessageTransport,
} from '../../studio/src/lib/prototypes';
import { WorkspaceStore, workspaceRoute } from '../../studio/src/lib/workspace';
import {
  isWorkRoute,
  matchesWork,
  workPage,
  workspaceItems,
} from '../../studio/src/lib/workspace-navigation';

function createMockTransport(targetOrigin = 'http://runtime.localhost:3102') {
  const sent: PrototypeRpcRequest[] = [];
  const listeners = new Set<
    (event: { origin: string; sourceMatched: boolean; data: unknown }) => void
  >();
  let destroyed = false;

  const transport: RuntimeMessageTransport = {
    targetOrigin,
    postMessage(message) {
      sent.push(message);
    },
    subscribe(handler) {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    destroy() {
      destroyed = true;
    },
  };

  return {
    transport,
    sent,
    isDestroyed: () => destroyed,
    emit(data: unknown, origin = targetOrigin, sourceMatched = true) {
      for (const listener of listeners) {
        listener({ origin, sourceMatched, data });
      }
    },
  };
}

describe('PrototypeRuntimeClient protocol & security', () => {
  it('validates versioned RPC requests, responses, and streaming events', () => {
    expect(
      parseRpcRequest({
        channel: PROTOTYPE_RPC_CHANNEL,
        version: PROTOTYPE_RPC_VERSION,
        kind: 'request',
        id: 'req_1',
        method: 'boot',
        params: { previewOriginTemplate: 'http://{container}-{port}.localhost:3103' },
      }),
    ).toEqual({
      channel: PROTOTYPE_RPC_CHANNEL,
      version: PROTOTYPE_RPC_VERSION,
      kind: 'request',
      id: 'req_1',
      method: 'boot',
      params: { previewOriginTemplate: 'http://{container}-{port}.localhost:3103' },
    });

    for (const invalid of [
      null,
      {},
      { channel: 'other', version: 1, kind: 'request', id: '1', method: 'boot', params: {} },
      {
        channel: PROTOTYPE_RPC_CHANNEL,
        version: 2,
        kind: 'request',
        id: '1',
        method: 'boot',
        params: {},
      },
      {
        channel: PROTOTYPE_RPC_CHANNEL,
        version: 1,
        kind: 'request',
        id: '',
        method: 'boot',
        params: {},
      },
      {
        channel: PROTOTYPE_RPC_CHANNEL,
        version: 1,
        kind: 'request',
        id: '1',
        method: 'eval',
        params: {},
      },
    ]) {
      expect(parseRpcRequest(invalid)).toBeNull();
    }

    expect(
      parseRpcResponse({
        channel: PROTOTYPE_RPC_CHANNEL,
        version: PROTOTYPE_RPC_VERSION,
        kind: 'response',
        id: 'req_1',
        ok: false,
        error: { code: 'EBUSY', message: 'Busy container' },
      }),
    ).toEqual({
      channel: PROTOTYPE_RPC_CHANNEL,
      version: PROTOTYPE_RPC_VERSION,
      kind: 'response',
      id: 'req_1',
      ok: false,
      error: { code: 'EBUSY', message: 'Busy container' },
    });

    expect(
      parseRpcEvent({
        channel: PROTOTYPE_RPC_CHANNEL,
        version: PROTOTYPE_RPC_VERSION,
        kind: 'event',
        event: 'output',
        payload: { pid: 4, stream: 'stdout', text: 'VITE v7.3.6 ready\n' },
      }),
    )?.toMatchObject({
      event: 'output',
      payload: { pid: 4, stream: 'stdout', text: 'VITE v7.3.6 ready\n' },
    });

    expect(
      parseRpcEvent({
        channel: PROTOTYPE_RPC_CHANNEL,
        version: PROTOTYPE_RPC_VERSION,
        kind: 'event',
        event: 'output',
        payload: { pid: 4, stream: 'stdin', text: 'bad' },
      }),
    ).toBeNull();
  });

  it('ignores forged postMessage origins or mismatched frame sources and handles RPC lifecycle', async () => {
    const harness = createMockTransport('http://runtime.localhost:3102');
    const client = new PrototypeRuntimeClient(harness.transport, 250);

    const outputs: string[] = [];
    const exits: number[] = [];
    const fsPaths: Array<string | null> = [];
    client.onOutput((evt) => outputs.push(evt.text));
    client.onProcessExit((evt) => exits.push(evt.exitCode));
    client.onFsChange((evt) => fsPaths.push(evt.filename));

    const bootPromise = client.boot();
    await Promise.resolve();
    const bootReq = harness.sent[0]!;
    expect(bootReq.method).toBe('boot');

    // Forged origin must be ignored.
    harness.emit(
      {
        channel: PROTOTYPE_RPC_CHANNEL,
        version: PROTOTYPE_RPC_VERSION,
        kind: 'response',
        id: bootReq.id,
        ok: true,
        result: { containerId: 'forged', crossOriginIsolated: false },
      },
      'https://attacker.example',
      true,
    );

    // Unmatched source window must be ignored.
    harness.emit(
      {
        channel: PROTOTYPE_RPC_CHANNEL,
        version: PROTOTYPE_RPC_VERSION,
        kind: 'response',
        id: bootReq.id,
        ok: true,
        result: { containerId: 'wrong-window', crossOriginIsolated: false },
      },
      'http://runtime.localhost:3102',
      false,
    );

    // Forged output event must be ignored.
    harness.emit(
      {
        channel: PROTOTYPE_RPC_CHANNEL,
        version: PROTOTYPE_RPC_VERSION,
        kind: 'event',
        event: 'output',
        payload: { pid: 1, stream: 'stdout', text: 'forged' },
      },
      'https://attacker.example',
      true,
    );
    expect(outputs).toEqual([]);

    // Valid response from exact host frame resolves boot.
    harness.emit({
      channel: PROTOTYPE_RPC_CHANNEL,
      version: PROTOTYPE_RPC_VERSION,
      kind: 'response',
      id: bootReq.id,
      ok: true,
      result: { containerId: 'abc12345', crossOriginIsolated: true },
    });
    expect(await bootPromise).toEqual({
      containerId: 'abc12345',
      crossOriginIsolated: true,
    });

    // Streaming events from exact host frame dispatch to listeners.
    harness.emit({
      channel: PROTOTYPE_RPC_CHANNEL,
      version: PROTOTYPE_RPC_VERSION,
      kind: 'event',
      event: 'output',
      payload: { pid: 2, stream: 'stdout', text: 'Local: http://localhost:3000/' },
    });
    harness.emit({
      channel: PROTOTYPE_RPC_CHANNEL,
      version: PROTOTYPE_RPC_VERSION,
      kind: 'event',
      event: 'fs-change',
      payload: { watchPath: '/workspace', eventType: 'change', filename: 'src/App.tsx' },
    });
    harness.emit({
      channel: PROTOTYPE_RPC_CHANNEL,
      version: PROTOTYPE_RPC_VERSION,
      kind: 'event',
      event: 'process-exit',
      payload: { pid: 2, exitCode: 0 },
    });

    expect(outputs).toEqual(['Local: http://localhost:3000/']);
    expect(fsPaths).toEqual(['src/App.tsx']);
    expect(exits).toEqual([0]);

    // Error response surfaces typed PrototypeRuntimeRpcError.
    const readPromise = client.readFile('/workspace/missing.tsx');
    await Promise.resolve();
    const readReq = harness.sent.at(-1)!;
    harness.emit({
      channel: PROTOTYPE_RPC_CHANNEL,
      version: PROTOTYPE_RPC_VERSION,
      kind: 'response',
      id: readReq.id,
      ok: false,
      error: { code: 'ENOENT', message: 'No such file' },
    });
    await expect(readPromise).rejects.toMatchObject({
      name: 'PrototypeRuntimeRpcError',
      code: 'ENOENT',
    });

    // Timeout surfaces ETIMEDOUT.
    const slowPromise = client.readdir('/workspace');
    await expect(slowPromise).rejects.toEqual(
      expect.objectContaining({ code: 'ETIMEDOUT' }),
    );

    // dispose() sends teardown and destroys transport.
    const disposePromise = client.dispose();
    await Promise.resolve();
    const teardownReq = harness.sent.at(-1)!;
    expect(teardownReq.method).toBe('teardown');
    harness.emit({
      channel: PROTOTYPE_RPC_CHANNEL,
      version: PROTOTYPE_RPC_VERSION,
      kind: 'response',
      id: teardownReq.id,
      ok: true,
      result: { tornDown: true },
    });
    await disposePromise;
    expect(harness.isDestroyed()).toBe(true);

    await expect(client.readFile('/workspace/src/App.tsx')).rejects.toBeInstanceOf(
      PrototypeRuntimeRpcError,
    );
  });

  it('never forwards GEMINI_API_KEY, ELEVENLABS_API_KEY, or Firebase secrets into container env or starter files', async () => {
    const sanitized = sanitizeGuestEnv({
      PORT: '3000',
      PREVIEW_BASE: '/',
      GEMINI_API_KEY: 'secret-gemini-key',
      ELEVENLABS_API_KEY: 'secret-elevenlabs-key',
      GOOGLE_API_KEY: 'secret-google-key',
      FIREBASE_PRIVATE_KEY: 'secret-firebase-key',
      NEXT_PUBLIC_FIREBASE_API_KEY: 'public-firebase-key',
      MDMEDIA_INTERNAL_SECRET: 'secret-mdmedia',
    });
    expect(sanitized).toEqual({
      PORT: '3000',
      PREVIEW_BASE: '/',
    });

    const harness = createMockTransport();
    const client = new PrototypeRuntimeClient(harness.transport, 1_000);
    const spawnPromise = client.spawn('node', ['/workspace/node_modules/vite/bin/vite.js'], {
      cwd: '/workspace',
      env: {
        PORT: '3000',
        GEMINI_API_KEY: 'must-never-leak',
        ELEVENLABS_API_KEY: 'must-never-leak',
      },
    });
    await Promise.resolve();
    const spawnReq = harness.sent[0]!;
    expect(spawnReq.params.env).toEqual({ PORT: '3000' });
    expect(JSON.stringify(spawnReq)).not.toContain('must-never-leak');

    harness.emit({
      channel: PROTOTYPE_RPC_CHANNEL,
      version: PROTOTYPE_RPC_VERSION,
      kind: 'response',
      id: spawnReq.id,
      ok: true,
      result: { pid: 7 },
    });
    expect(await spawnPromise).toEqual({ pid: 7 });

    const starter = buildViteReactStarterFiles('Secret Hygiene Check');
    const joinedStarter = Object.values(starter).join('\n');
    expect(joinedStarter).not.toContain('GEMINI_API_KEY');
    expect(joinedStarter).not.toContain('ELEVENLABS_API_KEY');
  });

  it('selects 3-origin preview on loopback hosts and same-origin prefix preview on remote proxy origins', async () => {
    expect(
      resolveRuntimeTopology({ origin: 'http://localhost:3100', hostname: 'localhost' }, {}),
    ).toEqual({
      mode: 'origin',
      hostUrl: 'http://sandbox.localhost:3102/sandbox.html',
      previewOriginTemplate: 'http://{container}-{port}.localhost:3103',
    });

    expect(
      resolveRuntimeTopology({ origin: 'http://127.0.0.1:3100', hostname: '127.0.0.1' }, {}),
    ).toEqual({
      mode: 'origin',
      hostUrl: 'http://sandbox.localhost:3102/sandbox.html',
      previewOriginTemplate: 'http://{container}-{port}.localhost:3103',
    });

    expect(
      resolveRuntimeTopology(
        {
          origin: 'https://preview-proxy.example.com',
          hostname: 'preview-proxy.example.com',
        },
        {},
      ),
    ).toEqual({
      mode: 'prefix',
      hostUrl: 'https://preview-proxy.example.com/__prototype_runtime/proxy-sandbox.html',
      previewOriginTemplate: null,
    });

    const harness = createMockTransport('https://preview-proxy.example.com');
    const prefixClient = new PrototypeRuntimeClient(harness.transport, 1_000, {
      previewMode: 'prefix',
    });
    expect(prefixClient.previewMode).toBe('prefix');

    const bootPromise = prefixClient.boot();
    await Promise.resolve();
    const bootReq = harness.sent[0]!;
    expect(bootReq.params).toEqual({
      previewMode: 'prefix',
      previewOriginTemplate: null,
    });
    harness.emit({
      channel: PROTOTYPE_RPC_CHANNEL,
      version: PROTOTYPE_RPC_VERSION,
      kind: 'response',
      id: bootReq.id,
      ok: true,
      result: { containerId: 'cnt_prefix', crossOriginIsolated: true },
    });
    expect(await bootPromise).toEqual({
      containerId: 'cnt_prefix',
      crossOriginIsolated: true,
    });

    const previewPromise = prefixClient.preview(3000, {
      requestPath: 'preserve',
      webSocket: true,
    });
    await Promise.resolve();
    const previewReq = harness.sent[1]!;
    expect(previewReq.params).toEqual({
      port: 3000,
      requestPath: 'preserve',
      webSocket: true,
    });
    harness.emit({
      channel: PROTOTYPE_RPC_CHANNEL,
      version: PROTOTYPE_RPC_VERSION,
      kind: 'response',
      id: previewReq.id,
      ok: true,
      result: {
        url: 'https://preview-proxy.example.com/__preview__/cnt_prefix/3000/',
        port: 3000,
      },
    });
    expect(await previewPromise).toEqual({
      url: 'https://preview-proxy.example.com/__preview__/cnt_prefix/3000/',
      port: 3000,
    });
    const disposePromise = prefixClient.dispose();
    await Promise.resolve();
    const teardownReq = harness.sent.at(-1)!;
    harness.emit({
      channel: PROTOTYPE_RPC_CHANNEL,
      version: PROTOTYPE_RPC_VERSION,
      kind: 'response',
      id: teardownReq.id,
      ok: true,
      result: { tornDown: true },
    });
    await disposePromise;
  });
});

describe('Snapshot binary codec & pruning', () => {
  it('round-trips starter snapshots, binary files, symlinks, and prunes transient caches', () => {
    const starter = buildStarterSnapshot('Interactive Studio App');
    const withTransient: FilesystemSnapshot = {
      version: 1,
      entries: [
        ...starter.entries,
        ...(starter.entries.some((entry) => entry.path === '/workspace/public')
          ? []
          : [{ path: '/workspace/public', type: 'directory' as const, mode: 0o755 }]),
        {
          path: '/workspace/public/pixel.bin',
          type: 'file',
          mode: 0o644,
          data: new Uint8Array([0, 255, 16, 42]),
        },
        {
          path: '/workspace/current-app',
          type: 'symlink',
          target: '/workspace/src/App.tsx',
        },
        {
          path: '/workspace/node_modules',
          type: 'directory',
          mode: 0o755,
        },
        {
          path: '/workspace/node_modules/vite',
          type: 'directory',
          mode: 0o755,
        },
        {
          path: '/workspace/node_modules/vite/index.js',
          type: 'file',
          mode: 0o644,
          data: new TextEncoder().encode('module.exports = {}'),
        },
        {
          path: '/workspace/.vite',
          type: 'directory',
          mode: 0o755,
        },
        {
          path: '/workspace/.vite/deps',
          type: 'directory',
          mode: 0o755,
        },
        {
          path: '/workspace/.vite/deps/_metadata.json',
          type: 'file',
          mode: 0o644,
          data: new TextEncoder().encode('{}'),
        },
      ],
    };

    const pruned = pruneSnapshot(withTransient);
    expect(pruned.entries.some((entry) => entry.path.includes('node_modules'))).toBe(false);
    expect(pruned.entries.some((entry) => entry.path.includes('.vite'))).toBe(false);
    expect(pruned.entries.some((entry) => entry.path === '/')).toBe(true);
    expect(
      pruned.entries.some((entry) => entry.path === '/workspace/src/app-config.json'),
    ).toBe(true);

    const encoded = encodeSnapshotBinary(pruned);
    const decoded = decodeSnapshotBinary(encoded);
    expect(decoded.version).toBe(1);
    expect(decoded.entries.map((entry) => entry.path)).toEqual(
      pruned.entries.map((entry) => entry.path),
    );
    const binEntry = decoded.entries.find((entry) => entry.path === '/workspace/public/pixel.bin');
    expect(binEntry?.type).toBe('file');
    if (binEntry?.type === 'file') {
      expect(Array.from(binEntry.data)).toEqual([0, 255, 16, 42]);
    }
    const linkEntry = decoded.entries.find((entry) => entry.path === '/workspace/current-app');
    expect(linkEntry?.type).toBe('symlink');
    if (linkEntry?.type === 'symlink') {
      expect(linkEntry.target).toBe('/workspace/src/App.tsx');
    }

    expect(() => decodeSnapshotBinary(new Uint8Array([1, 2, 3]))).toThrow(
      'Snapshot frame is truncated',
    );
    expect(() => decodeSnapshotBinary(new Uint8Array(16))).toThrow(
      'Unsupported snapshot binary header',
    );
    expect(() =>
      encodeSnapshotBinary({
        version: 1,
        entries: [{ path: '/workspace/../etc/passwd', type: 'file', mode: 0o644, data: new Uint8Array() }],
      }),
    ).toThrow('Non-canonical snapshot path');
  });
});

describe('Cross-origin isolation gate & Workspace routing', () => {
  it('triggers at most one reload when unisolated and surfaces an error instead of looping', () => {
    expect(
      resolveIsolationGateStep({ crossOriginIsolated: true, alreadyAttemptedReload: false }),
    ).toBe('ready');
    expect(
      resolveIsolationGateStep({ crossOriginIsolated: true, alreadyAttemptedReload: true }),
    ).toBe('ready');
    expect(
      resolveIsolationGateStep({ crossOriginIsolated: false, alreadyAttemptedReload: false }),
    ).toBe('reload');
    expect(
      resolveIsolationGateStep({ crossOriginIsolated: false, alreadyAttemptedReload: true }),
    ).toBe('error');
  });

  it('integrates /prototypes and /prototypes/[id]?view=preview|code with WorkspaceStore, Recent, Pinned, and Find work', () => {
    expect(prototypeRoute('/prototypes/pt_1')).toBe('pt_1');
    expect(prototypeRoute('/prototypes/pt_1/extra')).toBeNull();
    expect(prototypeRoute('/prototypes/%zz')).toBeNull();
    expect(prototypeView('preview')).toBe('preview');
    expect(prototypeView('code')).toBe('code');
    expect(prototypeView(null)).toBe('preview');
    expect(prototypePath('pt_1')).toBe('/prototypes/pt_1');

    expect(workspaceRoute('/prototypes')).toMatchObject({ key: '/prototypes', title: 'Prototypes' });
    expect(isWorkRoute('/prototypes')).toBe(false);
    expect(isWorkRoute('/prototypes/pt_1')).toBe(true);

    const store = new WorkspaceStore('david');
    store.visit('/prototypes');
    const codeHref = prototypeHref('pt_1', 'code', '/workspace/src/App.tsx');
    const previewHref = prototypeHref('pt_1', 'preview', '/workspace/src/App.tsx');

    const tab = store.visit(codeHref)!;
    store.updateTab(tab.id, { title: 'Synthwave Deck', pinned: true });
    store.visit(previewHref);

    // Switching between ?view=code and ?view=preview keeps a single work item.
    const prototypeTabs = store
      .getSnapshot()
      .tabs.filter((entry) => entry.key === '/prototypes/pt_1');
    expect(prototypeTabs).toHaveLength(1);
    expect(prototypeTabs[0]!.href).toBe(previewHref);

    const items = workspaceItems(store.getSnapshot());
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      key: '/prototypes/pt_1',
      href: previewHref,
      title: 'Synthwave Deck',
      detail: 'Prototype',
      pinned: true,
    });
    expect(matchesWork(items[0]!.search, 'synthwave prototype pt_1')).toBe(true);
    expect(workPage(items, 'prototype', 1).items).toHaveLength(1);
    store.dispose();
  });
});
