import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'bun:test';
import {
  PrototypeRuntimeClient,
  PrototypeRuntimeRpcError,
  createPrototypeContainerRecovery,
  isRecoverableContainerClosedError,
} from '../../studio/src/lib/prototypes';

describe('Prototype container close detection & recovery', () => {
  it('classifies closed BrowserContainer/SandboxContainer errors as recoverable without matching disposed clients or ENOENT', () => {
    expect(
      isRecoverableContainerClosedError(
        Object.assign(new Error('Container closed'), { code: 'EPIPE' }),
      ),
    ).toBe(true);
    expect(
      isRecoverableContainerClosedError(
        Object.assign(new Error('Service-worker controller changed; reboot the container'), {
          code: 'EPIPE',
        }),
      ),
    ).toBe(true);
    expect(isRecoverableContainerClosedError(new Error('Sandbox container closed'))).toBe(true);
    expect(
      isRecoverableContainerClosedError(
        new PrototypeRuntimeRpcError('ENOTBOOTED', 'SandboxContainer is not booted.'),
      ),
    ).toBe(true);

    expect(
      isRecoverableContainerClosedError(
        new PrototypeRuntimeRpcError('EPIPE', 'Prototype runtime client is disposed.'),
      ),
    ).toBe(false);
    expect(
      isRecoverableContainerClosedError(
        new PrototypeRuntimeRpcError('EPIPE', 'Prototype runtime client disposed.'),
      ),
    ).toBe(false);
    expect(
      isRecoverableContainerClosedError(
        Object.assign(new Error('ENOENT: /workspace/package.json'), { code: 'ENOENT' }),
      ),
    ).toBe(false);
  });

  it('propagates EPIPE Container closed from listFiles, reports isContainerAlive() === false, and recovers on re-boot()', async () => {
    let bootSeq = 0;
    let currentClosed = false;

    const createFakeSandbox = (id: string) => {
      const files = new Map<string, Uint8Array>([
        ['/workspace/package.json', new TextEncoder().encode('{"name":"demo"}')],
      ]);
      const guard = () => {
        if (currentClosed) {
          throw Object.assign(new Error('Container closed'), { code: 'EPIPE' });
        }
      };
      return {
        id,
        origin: 'http://sandbox.localhost:3102',
        fs: {
          async readdir(dirPath: string) {
            guard();
            if (dirPath === '/workspace') return ['package.json'];
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          },
          async lstat(targetPath: string) {
            guard();
            const entry = files.get(targetPath);
            if (!entry) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
            return { type: 'file' as const, mode: 0o644, size: entry.byteLength };
          },
          async stat(targetPath: string) {
            return this.lstat(targetPath);
          },
          async readFile(targetPath: string, encoding?: 'utf8') {
            guard();
            const entry = files.get(targetPath);
            if (!entry) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
            return encoding === 'utf8' ? new TextDecoder().decode(entry) : entry;
          },
          async writeFile(targetPath: string, data: string | Uint8Array) {
            guard();
            files.set(
              targetPath,
              typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data),
            );
          },
          async mkdir() {
            guard();
          },
          async rm() {
            guard();
          },
          async rename() {
            guard();
          },
          async watch() {
            guard();
            return new ReadableStream();
          },
        },
        async mount() {
          guard();
        },
        async install() {
          guard();
        },
        async spawn() {
          guard();
          return {
            pid: 1,
            exit: new Promise<number>(() => {}),
            stdoutStream: new ReadableStream(),
            stderrStream: new ReadableStream(),
            stdin: null,
            stdout: [],
            stderr: [],
            stdoutText: '',
            stderrText: '',
            stdoutTruncatedBytes: 0,
            stderrTruncatedBytes: 0,
            async kill() {},
            resize() {},
          };
        },
        async preview(port: number) {
          guard();
          return `http://${id}-${port}.localhost:3103/`;
        },
        onPreviewClient() {
          guard();
          return () => {};
        },
        async snapshot() {
          guard();
          return { version: 1 as const, entries: [] };
        },
        async restore() {
          guard();
        },
        async resources() {
          guard();
          return { processes: 1, descriptors: 2, listeners: 1 };
        },
        async teardown() {},
        async dispose() {},
      };
    };

    const client = PrototypeRuntimeClient.createSandboxClient({
      hostUrl: 'http://sandbox.localhost:3102/sandbox.html',
      previewMode: 'origin',
      bootSandbox: async () => {
        currentClosed = false;
        bootSeq += 1;
        return createFakeSandbox(`sbx-${bootSeq}`) as never;
      },
    });

    expect(await client.isContainerAlive()).toBe(false);

    const firstBoot = await client.boot();
    expect(firstBoot.containerId).toBe('sbx-1');
    expect(await client.isContainerAlive()).toBe(true);
    expect((await client.listFiles('/workspace')).map((item) => item.relativePath)).toEqual([
      'package.json',
    ]);

    // Simulate BrowserContainer.teardown() inside the sandbox host iframe
    currentClosed = true;
    expect(await client.isContainerAlive()).toBe(false);
    await expect(client.listFiles('/workspace')).rejects.toMatchObject({
      code: 'EPIPE',
      message: 'Container closed',
    });

    // Re-booting the same PrototypeRuntimeClient swaps in a fresh SandboxContainer
    const secondBoot = await client.boot();
    expect(secondBoot.containerId).toBe('sbx-2');
    expect(await client.isContainerAlive()).toBe(true);
    expect((await client.listFiles('/workspace')).map((item) => item.relativePath)).toEqual([
      'package.json',
    ]);
  });

  it('does not trigger ServiceWorkerRegistration.update() when /__prototype_runtime_sw.js already controls / in prefix mode', async () => {
    const prevWindow = Reflect.get(globalThis, 'window');
    const prevNavigator = Reflect.get(globalThis, 'navigator');
    let updateCalls = 0;
    let registerCalls = 0;

    const swScriptUrl = 'https://studio-proxy.example.com/__prototype_runtime_sw.js';
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: {
          origin: 'https://studio-proxy.example.com',
          hostname: 'studio-proxy.example.com',
        },
      },
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        serviceWorker: {
          controller: { scriptURL: swScriptUrl },
          async getRegistration() {
            return {
              active: { scriptURL: swScriptUrl },
              async update() {
                updateCalls += 1;
              },
            };
          },
          async register() {
            registerCalls += 1;
          },
          addEventListener() {},
          removeEventListener() {},
        },
      },
    });

    try {
      const client = PrototypeRuntimeClient.createSandboxClient({
        hostUrl: 'https://studio-proxy.example.com/__prototype_runtime/proxy-sandbox.html',
        previewMode: 'prefix',
        allowSameOrigin: true,
        bootSandbox: async () =>
          ({
            id: 'sbx-prefix-1',
            async dispose() {},
          }) as never,
      });

      const booted = await client.boot();
      expect(booted.containerId).toBe('sbx-prefix-1');
      expect(registerCalls).toBe(0);
      expect(updateCalls).toBe(0);
    } finally {
      if (prevWindow === undefined) {
        Reflect.deleteProperty(globalThis, 'window');
      } else {
        Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
      }
      if (prevNavigator === undefined) {
        Reflect.deleteProperty(globalThis, 'navigator');
      } else {
        Object.defineProperty(globalThis, 'navigator', {
          configurable: true,
          value: prevNavigator,
        });
      }
    }
  });

  it('reboots a closed container, re-attaches previewDriver, restores persisted snapshot, preserves unsaved editor edits, and restarts the server', async () => {
    let bootSeq = 0;
    let closed = false;
    const files = new Map<string, Uint8Array>();
    const dirs = new Set<string>(['/', '/workspace', '/workspace/src']);
    const driverAttachedIds: string[] = [];
    const watchedPaths: string[] = [];
    const stages: string[] = [];
    const startedContainers: string[] = [];

    const writeMap = (p: string, text: string) => {
      files.set(p, new TextEncoder().encode(text));
    };

    const client = PrototypeRuntimeClient.createSandboxClient({
      hostUrl: 'http://sandbox.localhost:3102/sandbox.html',
      previewMode: 'origin',
      bootSandbox: async () => {
        bootSeq += 1;
        closed = false;
        files.clear();
        const id = `sbx-recover-${bootSeq}`;
        const guard = () => {
          if (closed) {
            throw Object.assign(new Error('Container closed'), { code: 'EPIPE' });
          }
        };
        return {
          id,
          origin: 'http://sandbox.localhost:3102',
          fs: {
            async readdir(dirPath: string) {
              guard();
              if (dirPath === '/workspace') return ['package.json', 'src'];
              if (dirPath === '/workspace/src') return ['App.tsx'];
              return [];
            },
            async lstat(targetPath: string) {
              guard();
              if (dirs.has(targetPath)) return { type: 'directory' as const, mode: 0o755, size: 0 };
              const entry = files.get(targetPath);
              if (!entry) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
              return { type: 'file' as const, mode: 0o644, size: entry.byteLength };
            },
            async stat(targetPath: string) {
              return this.lstat(targetPath);
            },
            async readFile(targetPath: string, encoding?: 'utf8') {
              guard();
              const entry = files.get(targetPath);
              if (!entry) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
              return encoding === 'utf8' ? new TextDecoder().decode(entry) : entry;
            },
            async mkdir(dirPath: string) {
              guard();
              dirs.add(dirPath);
            },
            async writeFile(targetPath: string, data: string | Uint8Array) {
              guard();
              files.set(
                targetPath,
                typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data),
              );
            },
            async watch(targetPath: string) {
              guard();
              watchedPaths.push(`${id}:${targetPath}`);
              return new ReadableStream();
            },
          },
          async mount() {
            guard();
          },
          async install() {
            guard();
          },
          async restore(snap: { entries: Array<{ path: string; type: string; data?: Uint8Array }> }) {
            guard();
            for (const entry of snap.entries) {
              if (entry.type === 'directory') dirs.add(entry.path);
              if (entry.type === 'file' && entry.data) {
                files.set(entry.path, new Uint8Array(entry.data));
              }
            }
          },
          async resources() {
            guard();
            return { processes: 1, descriptors: 2, listeners: 1 };
          },
          onPreviewClient() {
            guard();
            driverAttachedIds.push(id);
            return () => {};
          },
          async dispose() {},
        } as never;
      },
    });

    await client.boot();
    writeMap('/workspace/package.json', '{"name":"arcade","scripts":{"dev":"vite"}}');
    writeMap('/workspace/src/App.tsx', 'export default function App() { return <div>Saved v1</div>; }');
    // Simulate container closing while user has an unsaved edit in the editor
    closed = true;

    let unsaved: { path: string; content: string } | null = {
      path: '/workspace/src/App.tsx',
      content: 'export default function App() { return <div>Unsaved v2</div>; }',
    };
    let syncedHadUnsaved: boolean | null = null;
    let activeBootedId = 'sbx-recover-1';

    const recovery = createPrototypeContainerRecovery({
      client,
      isCancelled: () => false,
      onStage: (stage) => stages.push(stage),
      onBooted: ({ containerId }) => {
        activeBootedId = containerId;
        client.onPreviewClient(3000, () => {});
      },
      consumeUnsavedEdit: () => {
        const current = unsaved;
        unsaved = null;
        return current;
      },
      loadPersistedSnapshot: async () => ({
        version: 1,
        entries: [
          { path: '/workspace', type: 'directory', mode: 0o755 },
          { path: '/workspace/node_modules', type: 'directory', mode: 0o755 },
          { path: '/workspace/node_modules/vite', type: 'directory', mode: 0o755 },
          {
            path: '/workspace/node_modules/vite/package.json',
            type: 'file',
            mode: 0o644,
            data: new TextEncoder().encode('{"name":"vite"}'),
          },
          {
            path: '/workspace/package.json',
            type: 'file',
            mode: 0o644,
            data: new TextEncoder().encode('{"name":"arcade","scripts":{"dev":"vite"}}'),
          },
          { path: '/workspace/src', type: 'directory', mode: 0o755 },
          {
            path: '/workspace/src/App.tsx',
            type: 'file',
            mode: 0o644,
            data: new TextEncoder().encode(
              'export default function App() { return <div>Saved v1</div>; }',
            ),
          },
        ],
      }),
      buildStarterFiles: () => ({ '/workspace/server.mjs': '// fallback' }),
      onSyncEditorAfterRestore: async ({ hadUnsavedEdit }) => {
        syncedHadUnsaved = hadUnsavedEdit;
      },
      inspectServerPlan: async () => ({
        kind: 'vite' as const,
        command: 'node' as const,
        args: ['/workspace/node_modules/vite/bin/vite.js'],
        label: 'Vite dev server',
        requiresInstall: false,
      }),
      startWorkspaceServer: async () => {
        startedContainers.push(activeBootedId);
      },
    });

    await recovery.restartOrRecover();

    expect(bootSeq).toBe(2);
    expect(activeBootedId).toBe('sbx-recover-2');
    expect(driverAttachedIds).toEqual(['sbx-recover-2']);
    expect(stages).toEqual(['booting', 'restoring']);
    expect(syncedHadUnsaved).toBe(true);
    expect(watchedPaths).toEqual(['sbx-recover-2:/workspace']);
    expect(startedContainers).toEqual(['sbx-recover-2']);
    expect(await client.readFile('/workspace/src/App.tsx')).toBe(
      'export default function App() { return <div>Unsaved v2</div>; }',
    );
  });

  it('deduplicates concurrent recover() calls into a single container boot and falls back to recover() if server restart races container teardown', async () => {
    let bootSeq = 0;
    let failNextStartWithClosed = false;
    const startedOn: string[] = [];
    let activeId = '';

    const client = PrototypeRuntimeClient.createSandboxClient({
      hostUrl: 'http://sandbox.localhost:3102/sandbox.html',
      previewMode: 'origin',
      bootSandbox: async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        bootSeq += 1;
        const id = `sbx-singleflight-${bootSeq}`;
        return {
          id,
          origin: 'http://sandbox.localhost:3102',
          fs: {
            async watch() {
              return new ReadableStream();
            },
          },
          async restore() {},
          async mount() {},
          async install() {},
          async resources() {
            return { processes: 0, descriptors: 0, listeners: 0 };
          },
          async dispose() {},
        } as never;
      },
    });

    const booted = await client.boot();
    activeId = booted.containerId;
    expect(bootSeq).toBe(1);

    const recovery = createPrototypeContainerRecovery({
      client,
      isCancelled: () => false,
      onStage: () => {},
      onBooted: ({ containerId }) => {
        activeId = containerId;
      },
      consumeUnsavedEdit: () => null,
      loadPersistedSnapshot: async () => ({
        version: 1,
        entries: [{ path: '/workspace', type: 'directory', mode: 0o755 }],
      }),
      buildStarterFiles: () => ({}),
      onSyncEditorAfterRestore: async () => {},
      inspectServerPlan: async () => ({
        kind: 'node' as const,
        command: 'node' as const,
        args: ['server.mjs'],
        label: 'Node server',
        requiresInstall: false,
      }),
      startWorkspaceServer: async () => {
        if (failNextStartWithClosed) {
          failNextStartWithClosed = false;
          throw Object.assign(new Error('Container closed'), { code: 'EPIPE' });
        }
        startedOn.push(activeId);
      },
    });

    // 1) Concurrent recover() calls share a single boot
    await Promise.all([recovery.recover(), recovery.recover(), recovery.recover()]);
    expect(bootSeq).toBe(2);
    expect(startedOn).toEqual(['sbx-singleflight-2']);

    // 2) If isContainerAlive() returned true just before teardown and startWorkspaceServer throws
    // EPIPE Container closed, restartOrRecover() catches it and recovers onto sbx-singleflight-3
    failNextStartWithClosed = true;
    await recovery.restartOrRecover();
    expect(bootSeq).toBe(3);
    expect(startedOn).toEqual(['sbx-singleflight-2', 'sbx-singleflight-3']);
  });

  it('bounds automatic background recoveries with a circuit breaker until markHealthy() while allowing manual restartOrRecover()', async () => {
    let bootSeq = 0;

    const client = PrototypeRuntimeClient.createSandboxClient({
      hostUrl: 'http://sandbox.localhost:3102/sandbox.html',
      previewMode: 'origin',
      bootSandbox: async () => {
        bootSeq += 1;
        return {
          id: `sbx-cb-${bootSeq}`,
          origin: 'http://sandbox.localhost:3102',
          fs: {
            async watch() {
              return new ReadableStream();
            },
          },
          async restore() {},
          async mount() {},
          async install() {},
          async resources() {
            throw Object.assign(new Error('Container closed'), { code: 'EPIPE' });
          },
          async dispose() {},
        } as never;
      },
    });

    const recovery = createPrototypeContainerRecovery({
      client,
      maxAutoRecoveries: 2,
      isCancelled: () => false,
      onStage: () => {},
      onBooted: () => {},
      consumeUnsavedEdit: () => null,
      loadPersistedSnapshot: async () => ({
        version: 1,
        entries: [{ path: '/workspace', type: 'directory', mode: 0o755 }],
      }),
      buildStarterFiles: () => ({}),
      onSyncEditorAfterRestore: async () => {},
      inspectServerPlan: async () => ({
        kind: 'node' as const,
        command: 'node' as const,
        args: ['server.mjs'],
        label: 'Node server',
        requiresInstall: false,
      }),
      startWorkspaceServer: async () => {
        throw Object.assign(new Error('Container closed'), { code: 'EPIPE' });
      },
    });

    await expect(recovery.recoverAuto()).rejects.toThrow('Container closed');
    await expect(recovery.recoverAuto()).rejects.toThrow('Container closed');
    expect(bootSeq).toBe(2);

    // 3rd automatic attempt is suppressed by the circuit breaker (no infinite loop!)
    expect(await recovery.recoverAuto()).toBe(false);
    expect(bootSeq).toBe(2);

    // Once marked healthy (or manually triggered via recover()), budget resets
    recovery.markHealthy();
    await expect(recovery.recoverAuto()).rejects.toThrow('Container closed');
    expect(bootSeq).toBe(3);
  });

  it('uses message-driven mdmedia:skip-waiting instead of unconditional install skipWaiting() in prototype-runtime-server.mjs and triggers it only when replacing another controller', async () => {
    const serverScript = fs.readFileSync(
      path.resolve(import.meta.dir, '../../studio/scripts/prototype-runtime-server.mjs'),
      'utf8',
    );
    expect(serverScript).not.toContain(
      'self.addEventListener("install", () => { self.skipWaiting(); });',
    );
    expect(serverScript).toContain('mdmedia:skip-waiting');

    const prevWindow = Reflect.get(globalThis, 'window');
    const prevNavigator = Reflect.get(globalThis, 'navigator');
    const postedMessages: unknown[] = [];
    const swListeners = new Set<() => void>();
    const targetUrl = 'https://studio-proxy.example.com/__prototype_runtime_sw.js';
    let currentController: { scriptURL: string } | null = {
      scriptURL: 'https://studio-proxy.example.com/sw.js',
    };

    const waitingSw = {
      scriptURL: targetUrl,
      state: 'installed',
      postMessage(msg: unknown) {
        postedMessages.push(msg);
        currentController = { scriptURL: targetUrl };
        for (const fn of swListeners) fn();
      },
    };

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        location: {
          origin: 'https://studio-proxy.example.com',
          hostname: 'studio-proxy.example.com',
        },
      },
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        serviceWorker: {
          get controller() {
            return currentController;
          },
          async getRegistration() {
            return {
              active: currentController,
              waiting: null,
              installing: null,
            };
          },
          async register() {
            return {
              active: currentController,
              waiting: waitingSw,
              installing: null,
            };
          },
          addEventListener(_type: string, fn: () => void) {
            swListeners.add(fn);
          },
          removeEventListener(_type: string, fn: () => void) {
            swListeners.delete(fn);
          },
        },
      },
    });

    try {
      const client = PrototypeRuntimeClient.createSandboxClient({
        hostUrl: 'https://studio-proxy.example.com/__prototype_runtime/proxy-sandbox.html',
        previewMode: 'prefix',
        allowSameOrigin: true,
        bootSandbox: async () =>
          ({
            id: 'sbx-replace-sw',
            async dispose() {},
          }) as never,
      });

      const booted = await client.boot();
      expect(booted.containerId).toBe('sbx-replace-sw');
      expect(postedMessages).toEqual([{ type: 'mdmedia:skip-waiting' }]);
    } finally {
      if (prevWindow === undefined) {
        Reflect.deleteProperty(globalThis, 'window');
      } else {
        Object.defineProperty(globalThis, 'window', { configurable: true, value: prevWindow });
      }
      if (prevNavigator === undefined) {
        Reflect.deleteProperty(globalThis, 'navigator');
      } else {
        Object.defineProperty(globalThis, 'navigator', {
          configurable: true,
          value: prevNavigator,
        });
      }
    }
  });
});
