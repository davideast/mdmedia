import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  DEFAULT_PROTOTYPE_FILE,
  DEFAULT_PROTOTYPE_TEMPLATE_ID,
  DEFAULT_RUNTIME_HOST_URL,
  NODE_SQLITE_DEFAULT_FILE,
  NODE_SQLITE_TEMPLATE_ID,
  PrototypeRuntimeClient,
  VITE_REACT_DEFAULT_FILE,
  VITE_REACT_TEMPLATE_ID,
  buildNodeSqliteStarterFiles,
  buildStarterSnapshot,
  buildViteReactStarterFiles,
  resolvePreviewRequestOptions,
  resolveRuntimeTopology,
  resolveWorkspaceServerPlan,
} from '../../studio/src/lib/prototypes';

const studioDir = path.resolve(import.meta.dir, '../../studio');
const runtimeServerScript = path.join(studioDir, 'scripts/prototype-runtime-server.mjs');
const hasStudioInbrowserNode = fs.existsSync(
  path.join(studioDir, 'node_modules/@inbrowser/node/dist/runtime.js'),
);
const hasNodeSqlite =
  spawnSync('node', ['-e', "require('node:sqlite')"], { stdio: 'ignore' }).status === 0;
const nextConfigPath = path.join(studioDir, 'next.config.ts');

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Unable to allocate port')));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
    server.once('error', reject);
  });
}

async function waitForHealthz(port: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for runtime server on :${port}`);
}

describe('Checkpoint 4 :3100 header isolation and :3102/:3103 sandbox runtime host', () => {
  it('keeps COOP/COEP off main Studio routes (including / and /prototypes) and scopes isolation strictly to /prototypes/:path+', () => {
    const source = fs.readFileSync(nextConfigPath, 'utf8');
    expect(source).not.toContain('source: "/prototypes",');
    expect(source).not.toContain('source: "/prototypes/:path*"');
    expect(source).toContain('source: "/prototypes/:path+"');
  });

  describe.skipIf(!hasStudioInbrowserNode)(
    'companion HTTP servers (:3102 sandbox host & :3103 preview origin)',
    () => {
    let runtimePort = 0;
    let previewPort = 0;
    let child: ChildProcess | null = null;

    beforeAll(async () => {
      runtimePort = await findFreePort();
      previewPort = await findFreePort();
      child = spawn(process.execPath, [runtimeServerScript], {
        cwd: studioDir,
        env: {
          ...process.env,
          PROTOTYPE_BIND_HOST: '127.0.0.1',
          PROTOTYPE_RUNTIME_PORT: String(runtimePort),
          PROTOTYPE_PREVIEW_PORT: String(previewPort),
        },
        stdio: 'ignore',
      });
      await waitForHealthz(runtimePort);
    });

    afterAll(async () => {
      if (child && !child.killed) {
        child.kill('SIGTERM');
        await new Promise((resolve) => child?.once('exit', resolve));
      }
    });

    it('sets COOP/COEP/CORP/Cache-Control on every :3102 response and Worker CSP on /kernel.js and /process.js', async () => {
      const [sandboxRes, runtimeJsRes, wasmRes, kernelRes, processRes] = await Promise.all([
        fetch(`http://127.0.0.1:${runtimePort}/sandbox.html`),
        fetch(`http://127.0.0.1:${runtimePort}/runtime.js`),
        fetch(`http://127.0.0.1:${runtimePort}/sqlite.wasm`),
        fetch(`http://127.0.0.1:${runtimePort}/kernel.js`),
        fetch(`http://127.0.0.1:${runtimePort}/process.js`),
      ]);

      for (const response of [sandboxRes, runtimeJsRes, wasmRes, kernelRes, processRes]) {
        expect(response.status).toBe(200);
        expect(response.headers.get('cross-origin-opener-policy')).toBe('same-origin');
        expect(response.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
        expect(response.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
        expect(response.headers.get('cache-control')).toBe('no-store');
      }

      expect(runtimeJsRes.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
      expect(wasmRes.headers.get('content-type')).toBe('application/wasm');

      const expectedWorkerCsp = "worker-src 'self' blob:; object-src 'none'; base-uri 'none'";
      expect(kernelRes.headers.get('content-security-policy')).toBe(expectedWorkerCsp);
      expect(processRes.headers.get('content-security-policy')).toBe(expectedWorkerCsp);
      expect(runtimeJsRes.headers.get('content-security-policy')).toBeNull();
    });

    it('serves /sandbox.html wired to installSandboxHost with origin allowlist, resource ceilings, egress blocklist, and per-origin preview', async () => {
      const html = await (await fetch(`http://127.0.0.1:${runtimePort}/sandbox.html`)).text();
      expect(html).toContain("import { installSandboxHost } from '/runtime.js';");
      expect(html).toContain('http://localhost:3100');
      expect(html).toContain('http://127.0.0.1:3100');
      expect(html).not.toContain('asyncContext');
      expect(html).toContain('"assetBaseURL":"/"');
      expect(html).toContain('"serviceWorker":"register"');
      expect(html).toContain('"maxProcesses":16');
      expect(html).toContain('268435456');
      expect(html).toContain('"maxInodes":20000');
      expect(html).toContain('"maxOpenDescriptors":1024');
      for (const host of ['127.0.0.1', 'localhost', '[::1]', '169.254.169.254']) {
        expect(html).toContain(host);
      }
      expect(html).toContain(`http://{container}-{port}.localhost:${previewPort}`);
    });

    it('serves the same boot limits as JSON for single-origin reverse proxies', async () => {
      const response = await fetch(
        `http://127.0.0.1:${runtimePort}/__prototype_runtime/boot-options.json`,
      );
      expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
      const bootOptions = await response.json();
      expect(bootOptions).toMatchObject({
        assetBaseURL: '/__prototype_runtime/',
        serviceWorker: 'existing',
        httpAgentMode: 'fetch',
        httpBlockedHosts: ['127.0.0.1', 'localhost', '[::1]', '169.254.169.254'],
        resources: {
          child: { maxProcesses: 16 },
          filesystem: { maxTotalBytes: 268435456, maxInodes: 20000, maxOpenDescriptors: 1024 },
        },
      });
      expect(bootOptions).not.toHaveProperty('preview');
      expect(bootOptions).not.toHaveProperty('asyncContext');

      const swRes = await fetch(`http://127.0.0.1:${runtimePort}/__prototype_runtime_sw.js`);
      expect(swRes.status).toBe(200);
      expect(swRes.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
      expect(swRes.headers.get('service-worker-allowed')).toBe('/');
      const swBody = await swRes.text();
      expect(swBody).toContain('mdmedia:skip-waiting');
      expect(swBody).not.toMatch(/\b(?:from|import)\s*["']\.\/chunk-/);
      expect(() => new Function(swBody)).not.toThrow();

      const distChunks = fs
        .readdirSync(path.join(studioDir, 'node_modules/@inbrowser/node/dist'))
        .filter((file) => /^chunk-[A-Z0-9]+\.js$/.test(file));
      expect(distChunks.length).toBeGreaterThan(0);
      const chunkRes = await fetch(
        `http://127.0.0.1:${runtimePort}/__prototype_runtime/${distChunks[0]}`,
      );
      expect(chunkRes.status).toBe(200);
      expect(chunkRes.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
      expect(chunkRes.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
      expect(chunkRes.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
    });

    it('serves @inbrowser/node preview-origin and preview-socket assets unmodified with COEP/CORP headers and 503 fallback', async () => {
      const [swRes, socketRes, bridgeRes, fallbackRes] = await Promise.all([
        fetch(`http://127.0.0.1:${previewPort}/__inbrowser_preview_sw.js`),
        fetch(`http://127.0.0.1:${runtimePort}/preview-socket.js`),
        fetch(`http://127.0.0.1:${previewPort}/__inbrowser__/bridge.html`),
        fetch(`http://127.0.0.1:${previewPort}/unregistered-route`),
      ]);

      expect(swRes.status).toBe(200);
      expect(swRes.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
      expect(swRes.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
      const swText = await swRes.text();
      const previewSwText = fs.readFileSync(
        path.join(studioDir, 'node_modules/@inbrowser/node/dist/preview-origin/__inbrowser_preview_sw.js'),
        'utf8',
      );
      expect(swText).toBe(previewSwText);
      expect(swText).toContain('/__inbrowser__/preview-client.js');
      expect(swText).not.toContain('__mdmediaPreviewErrorBridgeInstalled');

      expect(socketRes.status).toBe(200);
      const socketText = await socketRes.text();
      const vendoredSocketText = fs.readFileSync(
        path.join(studioDir, 'node_modules/@inbrowser/node/dist/preview-socket.js'),
        'utf8',
      );
      expect(socketText).toBe(vendoredSocketText);
      expect(socketText).not.toContain('__mdmediaPreviewErrorBridgeInstalled');

      expect(bridgeRes.status).toBe(200);
      expect(bridgeRes.headers.get('content-type')).toContain('text/html');

      expect(fallbackRes.status).toBe(503);
      expect(fallbackRes.headers.get('content-type')).toContain('text/html');
    });
  });

  describe('SandboxContainer-backed PrototypeRuntimeClient lifecycle', () => {
    it('boots via SandboxContainer.boot on http://sandbox.localhost:3102/sandbox.html, streams stdout/stderr/watch, sanitizes env, resolves preview, and disposes cleanly', async () => {
      expect(DEFAULT_RUNTIME_HOST_URL).toBe('http://sandbox.localhost:3102/sandbox.html');
      expect(
        resolveRuntimeTopology({ origin: 'http://localhost:3100', hostname: 'localhost' }, {}),
      ).toEqual({
        mode: 'origin',
        hostUrl: 'http://sandbox.localhost:3102/sandbox.html',
        previewOriginTemplate: 'http://{container}-{port}.localhost:3103',
      });

      // Custom local ports on loopback use 3-origin sandbox.localhost:<port>
      expect(
        resolveRuntimeTopology(
          { origin: 'http://localhost:4750', hostname: 'localhost' },
          { runtimePort: '4752', previewPort: '4753' },
        ),
      ).toEqual({
        mode: 'origin',
        hostUrl: 'http://sandbox.localhost:4752/sandbox.html',
        previewOriginTemplate: 'http://{container}-{port}.localhost:4753',
      });

      // Remote reverse proxies NEVER connect to loopback `sandbox.localhost` (prevents Chrome LNA
      // permission prompt and 15s handshake timeout when server runs on a remote host)
      expect(
        resolveRuntimeTopology(
          { origin: 'https://studio-preview.example.com', hostname: 'studio-preview.example.com' },
          { runtimePort: '3112', previewPort: '3113' },
        ),
      ).toEqual({
        mode: 'prefix',
        hostUrl: 'https://studio-preview.example.com/__prototype_runtime/boot-options.json',
        previewOriginTemplate: null,
      });
      expect(
        resolveRuntimeTopology(
          { origin: 'https://studio-preview.example.com', hostname: 'studio-preview.example.com' },
          {
            runtimeUrl: 'http://sandbox.localhost:3112/sandbox.html',
            previewOrigin: 'http://{container}-{port}.localhost:3113',
          },
        ),
      ).toEqual({
        mode: 'prefix',
        hostUrl: 'https://studio-preview.example.com/__prototype_runtime/boot-options.json',
        previewOriginTemplate: null,
      });

      const nextConfigSource = fs.readFileSync(nextConfigPath, 'utf8');
      expect(nextConfigSource).not.toContain(
        'http://sandbox.localhost:${process.env.PROTOTYPE_RUNTIME_PORT}/sandbox.html',
      );

      const bootCalls: Array<{ url: string; options: unknown }> = [];
      const spawnCalls: Array<{ command: string; args: string[]; options: unknown }> = [];
      const files = new Map<string, Uint8Array>();
      const dirs = new Set<string>(['/', '/workspace']);
      let killedCount = 0;
      let disposedCount = 0;
      let resolveExit!: (code: number) => void;
      const exitPromise = new Promise<number>((resolve) => {
        resolveExit = resolve;
      });
      let watchController!: ReadableStreamDefaultController<{
        event: 'rename' | 'change';
        filename: string | null;
      }>;

      const fakeSandbox = {
        id: 'sbx-1234-5678',
        origin: 'http://sandbox.localhost:3102',
        fs: {
          async watch() {
            return new ReadableStream<{ event: 'rename' | 'change'; filename: string | null }>({
              start(controller) {
                watchController = controller;
              },
            });
          },
          async readFile(filePath: string, encoding?: 'utf8') {
            const bytes = files.get(filePath);
            if (!bytes) {
              const err = Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
              throw err;
            }
            return encoding === 'utf8' ? new TextDecoder().decode(bytes) : bytes;
          },
          async writeFile(filePath: string, data: string | Uint8Array) {
            const parent = filePath.slice(0, filePath.lastIndexOf('/')) || '/';
            if (!dirs.has(parent)) {
              throw Object.assign(new Error(`ENOENT parent: ${parent}`), { code: 'ENOENT' });
            }
            files.set(
              filePath,
              typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data),
            );
          },
          async readdir(dirPath: string) {
            const prefix = dirPath === '/' ? '/' : `${dirPath}/`;
            const names = new Set<string>();
            for (const d of dirs) {
              if (d !== dirPath && d.startsWith(prefix)) {
                const rest = d.slice(prefix.length);
                if (rest && !rest.includes('/')) names.add(rest);
              }
            }
            for (const f of files.keys()) {
              if (f.startsWith(prefix)) {
                const rest = f.slice(prefix.length);
                if (rest && !rest.includes('/')) names.add(rest);
              }
            }
            return [...names].sort();
          },
          async stat(targetPath: string) {
            if (dirs.has(targetPath)) return { type: 'directory' as const, mode: 0o755, size: 0 };
            const b = files.get(targetPath);
            if (!b) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
            return { type: 'file' as const, mode: 0o644, size: b.byteLength };
          },
          async lstat(targetPath: string) {
            return this.stat(targetPath);
          },
          async mkdir(dirPath: string) {
            const parts = dirPath.split('/').filter(Boolean);
            let cur = '';
            for (const part of parts) {
              cur += `/${part}`;
              dirs.add(cur);
            }
          },
          async rename(oldPath: string, newPath: string) {
            const b = files.get(oldPath);
            if (b) {
              files.delete(oldPath);
              files.set(newPath, b);
            }
          },
          async rm(targetPath: string) {
            files.delete(targetPath);
            dirs.delete(targetPath);
          },
        },
        async mount(entries: Record<string, unknown>) {
          for (const [entryPath, value] of Object.entries(entries)) {
            const parent = entryPath.slice(0, entryPath.lastIndexOf('/')) || '/';
            await this.fs.mkdir(parent);
            if (typeof value === 'string' || value instanceof Uint8Array) {
              await this.fs.writeFile(entryPath, value);
            }
          }
        },
        async install() {},
        async spawn(command: string, args: string[], options?: unknown) {
          spawnCalls.push({ command, args, options });
          const encoder = new TextEncoder();
          return {
            pid: 42,
            exit: exitPromise,
            stdoutStream: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode('Server listening on :3000\n'));
                controller.close();
              },
            }),
            stderrStream: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode('[sqlite] ready\n'));
                controller.close();
              },
            }),
            stdin: null,
            stdout: [],
            stderr: [],
            stdoutText: '',
            stderrText: '',
            stdoutTruncatedBytes: 0,
            stderrTruncatedBytes: 0,
            async kill() {
              killedCount += 1;
              resolveExit(0);
            },
            resize() {},
          };
        },
        async preview(port: number) {
          return `http://sbx-1234-5678-${port}.localhost:3103/`;
        },
        async snapshot() {
          return {
            version: 1 as const,
            entries: [
              ...[...dirs].sort().map((p) => ({ path: p, type: 'directory' as const, mode: 0o755 })),
              ...[...files.entries()].map(([p, data]) => ({
                path: p,
                type: 'file' as const,
                mode: 0o644,
                data,
              })),
            ],
          };
        },
        async restore() {},
        async resources() {
          return { processes: 1, descriptors: 3, listeners: 1 };
        },
        async teardown() {
          await this.dispose();
        },
        async dispose() {
          disposedCount += 1;
        },
      };

      const client = PrototypeRuntimeClient.createSandboxClient({
        hostUrl: 'http://sandbox.localhost:3102/sandbox.html',
        previewMode: 'origin',
        bootSandbox: async (url, options) => {
          bootCalls.push({ url: String(url), options });
          return fakeSandbox as never;
        },
      });

      const outputs: Array<{ stream: string; text: string }> = [];
      const fsChanges: Array<{ eventType: string; filename: string | null }> = [];
      const exits: Array<{ pid: number; exitCode: number }> = [];
      client.onOutput((evt) => outputs.push({ stream: evt.stream, text: evt.text }));
      client.onFsChange((evt) => fsChanges.push({ eventType: evt.eventType, filename: evt.filename }));
      client.onProcessExit((evt) => exits.push(evt));

      const booted = await client.boot();
      expect(booted).toEqual({ containerId: 'sbx-1234-5678', crossOriginIsolated: true });
      expect(bootCalls).toHaveLength(1);
      expect(bootCalls[0]!.url).toBe('http://sandbox.localhost:3102/sandbox.html');
      expect(bootCalls[0]!.options).toMatchObject({
        connectTimeoutMs: 15_000,
        rpcTimeoutMs: 60_000,
      });
      // The runtime host owns the preview origin; @inbrowser/node rejects a client-supplied one.
      expect(bootCalls[0]!.options).not.toHaveProperty('bootOptions');

      await client.mount({ '/workspace/server.mjs': 'console.log("hi");\n' });
      await client.writeFile('/workspace/src/app-config.mjs', 'export const TITLE = "Test";\n');
      expect(await client.readFile('/workspace/src/app-config.mjs')).toContain('TITLE = "Test"');
      const listed = await client.listFiles('/workspace');
      expect(listed.map((e) => e.relativePath)).toEqual([
        'server.mjs',
        'src',
        'src/app-config.mjs',
      ]);

      await client.watch('/workspace', { recursive: true });
      watchController.enqueue({ event: 'change', filename: 'src/app-config.mjs' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(fsChanges).toEqual([{ eventType: 'change', filename: 'src/app-config.mjs' }]);

      const spawned = await client.spawn('node', ['server.mjs'], {
        cwd: '/workspace',
        env: { PORT: '3000', GEMINI_API_KEY: 'never-forward' },
      });
      expect(spawned).toEqual({ pid: 42 });
      expect(spawnCalls[0]!.options).toEqual({
        cwd: '/workspace',
        env: { PORT: '3000' },
        stdin: 'pipe',
        terminal: { columns: 80, rows: 24 },
      });

      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(outputs).toEqual([
        { stream: 'stdout', text: 'Server listening on :3000\n' },
        { stream: 'stderr', text: '[sqlite] ready\n' },
      ]);

      const preview = await client.preview(3000, { webSocket: true });
      expect(preview).toEqual({
        url: 'http://sbx-1234-5678-3000.localhost:3103/',
        port: 3000,
      });

      await client.kill();
      expect(killedCount).toBe(1);
      expect(exits).toEqual([{ pid: 42, exitCode: 0 }]);

      await client.dispose();
      await client.dispose();
      expect(disposedCount).toBe(1);
    });
  });

  describe('Zero-install Node HTTP + node:sqlite + SSE starter template & UI wiring', () => {
    it('defaults new prototypes to zero-install node-sqlite while preserving vite-react server plan detection', () => {
      expect(DEFAULT_PROTOTYPE_TEMPLATE_ID).toBe(NODE_SQLITE_TEMPLATE_ID);
      expect(DEFAULT_PROTOTYPE_FILE).toBe(NODE_SQLITE_DEFAULT_FILE);

      const nodeStarter = buildNodeSqliteStarterFiles('SQLite Live Deck');
      const nodePaths = Object.keys(nodeStarter);
      expect(nodePaths.length).toBeGreaterThanOrEqual(7);
      const nodePkg = JSON.parse(nodeStarter['/workspace/package.json']!);
      expect(nodePkg.dependencies ?? {}).toEqual({});
      expect(nodePkg.devDependencies ?? {}).toEqual({});

      const nodePlan = resolveWorkspaceServerPlan(nodeStarter['/workspace/package.json']!, nodePaths);
      expect(nodePlan).toEqual({
        kind: 'node',
        command: 'node',
        args: ['server.mjs'],
        requiresInstall: false,
        defaultFile: NODE_SQLITE_DEFAULT_FILE,
        label: 'Node HTTP server',
      });

      const viteStarter = buildViteReactStarterFiles('Vite Deck');
      const vitePaths = Object.keys(viteStarter);
      const vitePlan = resolveWorkspaceServerPlan(viteStarter['/workspace/package.json']!, vitePaths);
      expect(vitePlan).toEqual({
        kind: 'vite',
        command: 'node',
        args: ['/workspace/node_modules/vite/bin/vite.js'],
        requiresInstall: true,
        defaultFile: VITE_REACT_DEFAULT_FILE,
        label: 'Vite dev server',
      });

      const defaultSnap = buildStarterSnapshot('Default Snap');
      expect(defaultSnap.entries.some((e) => e.path === NODE_SQLITE_DEFAULT_FILE)).toBe(true);
      const viteSnap = buildStarterSnapshot('Vite Snap', VITE_REACT_TEMPLATE_ID);
      expect(viteSnap.entries.some((e) => e.path === VITE_REACT_DEFAULT_FILE)).toBe(true);
    });

    it.skipIf(!hasNodeSqlite)(
      'runs the starter server.mjs end-to-end with node:sqlite queries, SSE stream, and live file-edit reload',
      async () => {
      const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'proto-starter-'));
      const starterFiles = buildNodeSqliteStarterFiles('Instant SQLite App');
      for (const [containerPath, content] of Object.entries(starterFiles)) {
        const rel = containerPath.replace(/^\/workspace\//, '');
        const full = path.join(tempWorkspace, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
      }

      const serverPort = await findFreePort();
      const serverProc = spawn('node', ['--no-warnings', 'server.mjs'], {
        cwd: tempWorkspace,
        env: { ...process.env, PORT: String(serverPort) },
        stdio: 'ignore',
      });

      try {
        const deadline = Date.now() + 8_000;
        let stateRes: Response | null = null;
        while (Date.now() < deadline) {
          try {
            const res = await fetch(`http://127.0.0.1:${serverPort}/api/state`);
            if (res.ok) {
              stateRes = res;
              break;
            }
          } catch {}
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        expect(stateRes?.ok).toBe(true);
        const initialState = (await stateRes!.json()) as {
          config: { title: string };
          sqliteVersion: string;
          items: Array<{ id: number; label: string; done: boolean }>;
        };
        expect(initialState.config.title).toBe('Instant SQLite App');
        expect(initialState.sqliteVersion).toMatch(/^\d+\.\d+/);
        expect(initialState.items.length).toBeGreaterThanOrEqual(2);

        // Open unbuffered SSE stream, read initial event, then edit src/app-config.json and observe live SSE update
        const sseAbort = new AbortController();
        const sseRes = await fetch(`http://127.0.0.1:${serverPort}/events`, {
          signal: sseAbort.signal,
        });
        expect(sseRes.status).toBe(200);
        expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
        const reader = sseRes.body!.getReader();
        const decoder = new TextDecoder();

        let sseBuffer = '';
        const readUntil = async (predicate: (buf: string) => boolean) => {
          const until = Date.now() + 5_000;
          while (Date.now() < until) {
            const { value, done } = await reader.read();
            if (done) break;
            sseBuffer += decoder.decode(value, { stream: true });
            if (predicate(sseBuffer)) return;
          }
          throw new Error(`Timed out waiting on SSE stream. Received:\n${sseBuffer}`);
        };

        await readUntil((buf) => buf.includes('Instant SQLite App'));

        // Insert a row into node:sqlite via POST /api/items
        const createRes = await fetch(`http://127.0.0.1:${serverPort}/api/items`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ label: 'Verify SSE + SQLite write' }),
        });
        expect(createRes.status).toBe(201);
        await readUntil((buf) => buf.includes('Verify SSE + SQLite write'));

        // Edit src/app-config.json and confirm SSE broadcasts the updated title live
        const configPath = path.join(tempWorkspace, 'src/app-config.json');
        const editedConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        editedConfig.title = 'Live Edited Prototype Title';
        fs.writeFileSync(configPath, `${JSON.stringify(editedConfig, null, 2)}\n`, 'utf8');
        await readUntil((buf) => buf.includes('Live Edited Prototype Title'));

        sseAbort.abort();
      } finally {
        serverProc.kill('SIGTERM');
        await new Promise((resolve) => serverProc.once('exit', resolve));
        fs.rmSync(tempWorkspace, { recursive: true, force: true });
      }
    });

    it('keeps CrossOriginIsolationGate off /prototypes launchpad and sets allow="cross-origin-isolated" on preview iframe', () => {
      const listSource = fs.readFileSync(
        path.join(studioDir, 'src/components/prototypes/prototype-list.tsx'),
        'utf8',
      );
      expect(listSource).not.toContain('<CrossOriginIsolationGate>');

      const pageSource = fs.readFileSync(
        path.join(studioDir, 'src/components/prototypes/prototype-page.tsx'),
        'utf8',
      );
      expect(pageSource).toContain('allow="cross-origin-isolated"');
      expect(pageSource).toContain('resolvePreviewRequestOptions(mode, plan.kind)');
      expect(pageSource).toContain('`${apiPath}/lockfile`');
    });

    it.skipIf(!hasNodeSqlite)(
      'uses prefix-stripping preview options for Node servers and serves HTML (never raw JSON) on prefixed or fallback document routes',
      async () => {
      expect(resolvePreviewRequestOptions('prefix', 'node')).toEqual({ webSocket: true });
      expect(resolvePreviewRequestOptions('origin', 'node')).toEqual({ webSocket: true });
      expect(resolvePreviewRequestOptions('prefix', 'vite')).toEqual({
        requestPath: 'preserve',
        webSocket: true,
      });
      expect(resolvePreviewRequestOptions('origin', 'vite')).toEqual({ webSocket: true });

      const viteStarter = buildViteReactStarterFiles('Styled Vite Deck');
      expect(viteStarter['/workspace/index.html']).not.toContain('href="/src/style.css"');
      expect(viteStarter['/workspace/src/main.tsx']).toContain("import './style.css';");
      expect(viteStarter['/workspace/src/lib/utils.ts']).toContain('export function cn(');
      const vitePkg = JSON.parse(viteStarter['/workspace/package.json']!);
      const viteLock = JSON.parse(viteStarter['/workspace/package-lock.json']!);
      for (const prebundled of [
        'lucide-react',
        'clsx',
        'tailwind-merge',
        'class-variance-authority',
        '@twind/core',
        '@twind/preset-tailwind',
      ]) {
        expect(vitePkg.dependencies[prebundled]).toBeTruthy();
        expect(viteLock.packages[''].dependencies[prebundled]).toBe(
          vitePkg.dependencies[prebundled],
        );
        expect(viteLock.packages[`node_modules/${prebundled}`]?.integrity).toMatch(/^sha512-/);
      }

      const tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'proto-prefix-route-'));
      const starterFiles = buildNodeSqliteStarterFiles('Prefix Safe App');
      for (const [containerPath, content] of Object.entries(starterFiles)) {
        const rel = containerPath.replace(/^\/workspace\//, '');
        const full = path.join(tempWorkspace, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
      }

      const serverPort = await findFreePort();
      const serverProc = spawn('node', ['--no-warnings', 'server.mjs'], {
        cwd: tempWorkspace,
        env: {
          ...process.env,
          PORT: String(serverPort),
          PREVIEW_BASE: '/__preview__/sbx-9999/3000/',
        },
        stdio: 'ignore',
      });

      try {
        const deadline = Date.now() + 8_000;
        let ready = false;
        while (Date.now() < deadline) {
          try {
            const res = await fetch(
              `http://127.0.0.1:${serverPort}/__preview__/sbx-9999/3000/`,
            );
            if (res.status > 0) {
              ready = true;
              break;
            }
          } catch {}
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        expect(ready).toBe(true);

        const prefixedRoot = await fetch(
          `http://127.0.0.1:${serverPort}/__preview__/sbx-9999/3000/`,
        );
        expect(prefixedRoot.status).toBe(200);
        expect(prefixedRoot.headers.get('content-type')).toContain('text/html');
        const rootHtml = await prefixedRoot.text();
        expect(rootHtml).toContain('Prefix Safe App');

        const spaFallback = await fetch(`http://127.0.0.1:${serverPort}/todos/completed`);
        expect(spaFallback.status).toBe(200);
        expect(spaFallback.headers.get('content-type')).toContain('text/html');

        const missingApi = await fetch(`http://127.0.0.1:${serverPort}/api/unknown`);
        expect(missingApi.status).toBe(404);
        expect(missingApi.headers.get('content-type')).toContain('application/json');
      } finally {
        serverProc.kill('SIGTERM');
        await new Promise((resolve) => serverProc.once('exit', resolve));
        fs.rmSync(tempWorkspace, { recursive: true, force: true });
      }
    });
  });
});
