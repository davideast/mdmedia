import { describe, expect, it } from 'bun:test';
import type { ModelClient, ModelEvent, ModelRequest } from '@inbrowser/model';
import {
  PROTOTYPE_RPC_CHANNEL,
  PROTOTYPE_RPC_VERSION,
  PrototypeRuntimeClient,
  type PrototypeOutputPayload,
  type PrototypeProcessExitPayload,
  type PrototypeRpcRequest,
  type RuntimeMessageTransport,
  type WorkspaceFileEntry,
} from '../../studio/src/lib/prototypes';
import {
  DEFAULT_PROTOTYPE_MAX_TURNS,
  buildPrototypeBuilderSystemPrompt,
  createPrototypeAgentController,
  shouldPersistPrototypeTurnOutcome,
  type PrototypeAgentUiEvent,
} from '../../studio/src/lib/prototypes';
import {
  createPrototypeRuntimeSandbox,
  type PrototypeRuntimeSandboxPort,
} from '../../studio/src/lib/prototypes/runtime-sandbox';

function createInMemoryRuntimePort(initialFiles: Record<string, string | Uint8Array>) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const files = new Map<string, Uint8Array>(
    Object.entries(initialFiles).map(([k, v]) => [
      k,
      typeof v === 'string' ? encoder.encode(v) : new Uint8Array(v),
    ]),
  );
  const dirs = new Set<string>(['/', '/workspace']);
  for (const fullPath of files.keys()) {
    const parts = fullPath.split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur += `/${parts[i]}`;
      dirs.add(cur);
    }
  }

  const writes: string[] = [];
  const deletes: string[] = [];
  const installs: string[] = [];
  const killedPids: number[] = [];
  const outputListeners = new Set<(ev: PrototypeOutputPayload) => void>();
  const exitListeners = new Set<(ev: PrototypeProcessExitPayload) => void>();
  let nextPid = 100;
  let failNextInstallError: Error | null = null;
  let requireSyncedLockfile = false;

  function normalize(p: string): string {
    const clean = p.replace(/\/+/g, '/').replace(/\/$/, '');
    return clean || '/';
  }

  function ensureParentDirs(filePath: string) {
    const parts = filePath.split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur += `/${parts[i]}`;
      dirs.add(cur);
    }
  }

  const port: PrototypeRuntimeSandboxPort & {
    triggerExit: (pid: number, exitCode: number) => void;
    triggerOutput: (pid: number, stream: 'stdout' | 'stderr', text: string) => void;
    onSpawnCommand?: (pid: number, cmd: string, env?: Record<string, string>) => void;
    setFailNextInstall: (err: Error | null) => void;
    setRequireSyncedLockfile: (enabled: boolean) => void;
    readText: (path: string) => string | undefined;
  } = {
    readText(path) {
      const bytes = files.get(normalize(path));
      return bytes ? decoder.decode(bytes) : undefined;
    },
    setFailNextInstall(err) {
      failNextInstallError = err;
    },
    setRequireSyncedLockfile(enabled) {
      requireSyncedLockfile = enabled;
    },
    async readFile(path) {
      const norm = normalize(path);
      const val = files.get(norm);
      if (val === undefined) throw new Error(`ENOENT: ${norm}`);
      return decoder.decode(val);
    },
    async readFileBytes(path) {
      const norm = normalize(path);
      const val = files.get(norm);
      if (val === undefined) throw new Error(`ENOENT: ${norm}`);
      return new Uint8Array(val);
    },
    async writeFile(path, data) {
      const norm = normalize(path);
      ensureParentDirs(norm);
      const bytes = typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data);
      files.set(norm, bytes);
      writes.push(norm);
    },
    async readdir(path) {
      const norm = normalize(path);
      const prefix = norm === '/' ? '/' : `${norm}/`;
      const children = new Set<string>();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const seg = key.slice(prefix.length).split('/')[0];
        if (seg) children.add(seg);
      }
      for (const dir of dirs) {
        if (!dir.startsWith(prefix)) continue;
        const seg = dir.slice(prefix.length).split('/')[0];
        if (seg) children.add(seg);
      }
      return [...children].sort();
    },
    async stat(path) {
      const norm = normalize(path);
      const fileBytes = files.get(norm);
      if (fileBytes !== undefined) {
        return { type: 'file', size: fileBytes.byteLength };
      }
      if (dirs.has(norm)) {
        return { type: 'directory', size: 0 };
      }
      throw new Error(`ENOENT: ${norm}`);
    },
    async lstat(path) {
      return port.stat(path);
    },
    async mkdir(path) {
      const norm = normalize(path);
      ensureParentDirs(`${norm}/_`);
      dirs.add(norm);
    },
    async rm(path, options) {
      const norm = normalize(path);
      if (files.delete(norm)) {
        deletes.push(norm);
      }
      if (dirs.delete(norm)) {
        deletes.push(norm);
      }
      if (options?.recursive) {
        const prefix = `${norm}/`;
        for (const key of [...files.keys()]) {
          if (key.startsWith(prefix)) {
            files.delete(key);
            deletes.push(key);
          }
        }
        for (const dir of [...dirs]) {
          if (dir.startsWith(prefix)) {
            dirs.delete(dir);
            deletes.push(dir);
          }
        }
      }
    },
    async rename(from, to) {
      const src = normalize(from);
      const dst = normalize(to);
      const val = files.get(src);
      if (val === undefined) throw new Error(`ENOENT: ${src}`);
      files.delete(src);
      ensureParentDirs(dst);
      files.set(dst, val);
    },
    async listFiles(rootDir = '/workspace'): Promise<WorkspaceFileEntry[]> {
      const normRoot = normalize(rootDir);
      const prefix = `${normRoot}/`;
      const out: WorkspaceFileEntry[] = [];
      for (const dir of [...dirs].sort()) {
        if (!dir.startsWith(prefix)) continue;
        const rel = dir.slice(prefix.length);
        if (!rel || rel.startsWith('node_modules') || rel.startsWith('.vite') || rel.startsWith('.git')) {
          continue;
        }
        out.push({ path: dir, relativePath: rel, type: 'directory', size: 0 });
      }
      for (const [fullPath, bytes] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        if (!fullPath.startsWith(prefix)) continue;
        const rel = fullPath.slice(prefix.length);
        if (rel.startsWith('node_modules/') || rel.startsWith('.vite/') || rel.startsWith('.git/')) {
          continue;
        }
        out.push({
          path: fullPath,
          relativePath: rel,
          type: 'file',
          size: bytes.byteLength,
        });
      }
      return out;
    },
    async install(options) {
      if (failNextInstallError) {
        const err = failNextInstallError;
        failNextInstallError = null;
        throw err;
      }
      if (requireSyncedLockfile) {
        const cwd = options?.cwd ?? '/workspace';
        const pkgRaw = await port.readFile(`${cwd}/package.json`);
        const lockRaw = await port.readFile(`${cwd}/package-lock.json`);
        const pkg = JSON.parse(pkgRaw) as Record<string, Record<string, string> | undefined>;
        const lock = JSON.parse(lockRaw) as {
          lockfileVersion?: number;
          packages?: Record<string, Record<string, Record<string, string> | undefined>>;
        };
        if (lock.lockfileVersion !== 3 || !lock.packages?.['']) {
          throw new Error('Installation requires a version 3 package lock');
        }
        for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
          const reqDeps = pkg[field] ?? {};
          const lockDeps = lock.packages[''][field] ?? {};
          if (JSON.stringify(reqDeps) !== JSON.stringify(lockDeps)) {
            throw new Error('Package manifest and lockfile are out of sync');
          }
        }
      }
      installs.push(options?.cwd ?? '/workspace');
    },
    async spawn(_command, args, spawnOptions) {
      const pid = ++nextPid;
      const shellCmd = args[1] ?? '';
      if (port.onSpawnCommand) {
        port.onSpawnCommand(pid, shellCmd, spawnOptions?.env);
      } else {
        queueMicrotask(() => {
          port.triggerOutput(pid, 'stdout', `ran: ${shellCmd}\n`);
          port.triggerExit(pid, 0);
        });
      }
      return { pid };
    },
    async kill(pid) {
      if (typeof pid === 'number') {
        killedPids.push(pid);
        port.triggerExit(pid, 130);
      }
    },
    onOutput(listener) {
      outputListeners.add(listener);
      return () => outputListeners.delete(listener);
    },
    onProcessExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    triggerOutput(pid, stream, text) {
      for (const fn of outputListeners) fn({ pid, stream, text });
    },
    triggerExit(pid, exitCode) {
      for (const fn of exitListeners) fn({ pid, exitCode });
    },
  };

  return {
    port,
    files,
    dirs,
    writes,
    deletes,
    installs,
    killedPids,
  };
}

describe('PrototypeRuntimeClient stat/lstat/rename RPC & @inbrowser/sandbox + @inbrowser/agent integration', () => {
  it('supports stat, lstat, and rename RPC calls on PrototypeRuntimeClient', async () => {
    const sent: PrototypeRpcRequest[] = [];
    const listeners = new Set<
      (ev: { origin: string; sourceMatched: boolean; data: unknown }) => void
    >();
    const transport: RuntimeMessageTransport = {
      targetOrigin: 'http://runtime.localhost:3102',
      postMessage(msg) {
        sent.push(msg);
        queueMicrotask(() => {
          const result =
            msg.method === 'stat' || msg.method === 'lstat'
              ? { type: 'file', size: 128 }
              : { renamed: true };
          for (const fn of listeners) {
            fn({
              origin: 'http://runtime.localhost:3102',
              sourceMatched: true,
              data: {
                channel: PROTOTYPE_RPC_CHANNEL,
                version: PROTOTYPE_RPC_VERSION,
                kind: 'response',
                id: msg.id,
                ok: true,
                result,
              },
            });
          }
        });
      },
      subscribe(fn) {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    };

    const client = new PrototypeRuntimeClient(transport);
    const statRes = await client.stat('/workspace/src/App.tsx');
    expect(statRes).toEqual({ type: 'file', size: 128 });
    await client.rename('/workspace/src/old.tsx', '/workspace/src/new.tsx');
    expect(sent.map((r) => r.method)).toEqual(['stat', 'rename']);
  });

  it('provides standardSandboxTools (read, find, grep skipping node_modules), lossless binary & directory checkpoints, install_packages (add/remove/rollback), and parallel/abortable bash', async () => {
    let packageRestartCount = 0;
    const pngHeaderBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x42]);

    const { port, files, dirs, writes, deletes, installs, killedPids } = createInMemoryRuntimePort({
      '/workspace/package.json': JSON.stringify(
        {
          name: 'demo',
          dependencies: { react: '^19.0.0', 'obsolete-lib': '^1.0.0' },
        },
        null,
        2,
      ),
      '/workspace/src/App.tsx': 'export default function App() { return <div>v1</div>; }\n',
      '/workspace/src/keep.ts': 'export const KEEP = 42;\n',
      '/workspace/public/logo.png': pngHeaderBytes,
      '/workspace/node_modules/pkg/index.js': 'export const NOISE = "v1";\n',
    });

    const sandbox = createPrototypeRuntimeSandbox(port, {
      id: 'sbx_test_1',
      diagnosticsSettleMs: 10,
      getPreviewDiagnostics: () => ({
        containerErrors: ['[vite] Internal server error: Unexpected token'],
        previewErrors: ['ReferenceError: foo is not defined'],
      }),
      onPackagesInstalled: async () => {
        packageRestartCount++;
      },
    });

    // read tool reads file contents cleanly
    const readRes = await sandbox.tools.run('read', { path: 'src/keep.ts' });
    expect(readRes.ok).toBe(true);
    expect(JSON.stringify(readRes.data)).toContain('KEEP = 42');

    // find & grep skip node_modules
    const findRes = await sandbox.tools.run('find', { query: 'index.js' });
    expect(findRes.ok).toBe(true);
    expect(JSON.stringify(findRes.data)).not.toContain('node_modules');

    const grepRes = await sandbox.tools.run('grep', { query: 'v1' });
    expect(grepRes.ok).toBe(true);
    expect((grepRes.data as { matches: Array<{ path: string }> }).matches.map((m) => m.path)).toEqual([
      '/workspace/src/App.tsx',
    ]);

    // Create checkpoint 1 (captures UTF-8 text + binary logo.png)
    const cp1 = await sandbox.checkpoints.create({ label: 'Initial v1', reason: 'before-turn' });

    // Mutate App.tsx, corrupt/replace binary logo.png, and create nested directories + extra file
    await sandbox.tools.run('edit', {
      path: 'src/App.tsx',
      oldText: '<div>v1</div>',
      newText: '<main>v2</main>',
    });
    await port.writeFile('/workspace/public/logo.png', new Uint8Array([0x01, 0x02]));
    await port.mkdir('/workspace/src/nested/widgets');
    await sandbox.tools.run('write', {
      path: 'src/nested/widgets/Extra.tsx',
      content: 'export const Extra = () => null;\n',
    });

    expect(port.readText('/workspace/src/App.tsx')).toContain('<main>v2</main>');
    expect(dirs.has('/workspace/src/nested/widgets')).toBe(true);

    // Restore cp1:
    // - keep.ts unchanged -> NOT rewritten
    // - logo.png binary restored byte-for-byte
    // - Extra.tsx AND stale nested directories removed deepest-first
    // - node_modules untouched
    writes.length = 0;
    deletes.length = 0;
    await sandbox.checkpoints.restore(cp1.id);

    expect(port.readText('/workspace/src/App.tsx')).toContain('<div>v1</div>');
    expect(Array.from(files.get('/workspace/public/logo.png')!)).toEqual(Array.from(pngHeaderBytes));
    expect(files.has('/workspace/src/nested/widgets/Extra.tsx')).toBe(false);
    expect(dirs.has('/workspace/src/nested/widgets')).toBe(false);
    expect(dirs.has('/workspace/src/nested')).toBe(false);
    expect(files.has('/workspace/node_modules/pkg/index.js')).toBe(true);
    expect(writes.sort()).toEqual(['/workspace/public/logo.png', '/workspace/src/App.tsx']);

    // Test install_packages: add + remove simultaneously
    const installRes = await sandbox.tools.run('install_packages', {
      packages: ['canvas-confetti@^1.9.3'],
      remove: ['obsolete-lib'],
    });
    expect(installRes.ok).toBe(true);
    expect(installs).toEqual(['/workspace']);
    expect(packageRestartCount).toBe(1);
    const updatedPkg = JSON.parse(port.readText('/workspace/package.json')!);
    expect(updatedPkg.dependencies['canvas-confetti']).toBe('^1.9.3');
    expect(updatedPkg.dependencies['obsolete-lib']).toBeUndefined();

    // Test install_packages failure rolls back package.json cleanly
    const pkgBeforeFailure = port.readText('/workspace/package.json')!;
    port.setFailNextInstall(new Error('Registry 404 for nonexistent-pkg'));
    const failedInstallRes = await sandbox.tools.run('install_packages', {
      packages: ['nonexistent-pkg@^9.9.9'],
    });
    expect(failedInstallRes.ok).toBe(false);
    expect(port.readText('/workspace/package.json')).toBe(pkgBeforeFailure);

    // Test read_preview_diagnostics tool (waits settle window after mutation)
    const diagRes = await sandbox.tools.run('read_preview_diagnostics', {});
    expect(diagRes.ok).toBe(true);
    expect(JSON.stringify(diagRes.data)).toContain('ReferenceError: foo is not defined');

    // Test parallel + synchronous bash exit buffering (out-of-order completion without race)
    port.onSpawnCommand = (pid, cmd) => {
      if (cmd.includes('fast')) {
        // Synchronous immediate exit BEFORE spawn() promise resolves to caller
        port.triggerOutput(pid, 'stdout', 'fast-done\n');
        port.triggerExit(pid, 0);
      } else {
        setTimeout(() => {
          port.triggerOutput(pid, 'stdout', 'slow-done\n');
          port.triggerExit(pid, 7);
        }, 15);
      }
    };
    const [slowRun, fastRun] = await Promise.all([
      sandbox.runtime.run('echo slow'),
      sandbox.runtime.run('echo fast'),
    ]);
    expect(fastRun.exitCode).toBe(0);
    expect(fastRun.stdout).toContain('fast-done');
    expect(slowRun.exitCode).toBe(7);
    expect(slowRun.stdout).toContain('slow-done');

    // Test bash abort kills spawned process
    port.onSpawnCommand = () => {
      // Hang until killed
    };
    const abortCtrl = new AbortController();
    const bashPromise = sandbox.tools.run(
      'bash',
      { command: 'node hang.js' },
      { signal: abortCtrl.signal },
    );
    setTimeout(() => abortCtrl.abort(), 15);
    const bashRes = await bashPromise;
    expect(bashRes.ok).toBe(false);
    expect(killedPids.length).toBe(1);
  });

  it('synchronizes package-lock.json v3 via resolveLockfile on install_packages, rolls back both manifests on failure, and sets node_modules/.bin on bash PATH', async () => {
    const { port, files } = createInMemoryRuntimePort({
      '/workspace/package.json': JSON.stringify(
        {
          name: 'studio-prototype',
          private: true,
          type: 'module',
          dependencies: {},
          devDependencies: {},
        },
        null,
        2,
      ),
    });
    port.setRequireSyncedLockfile(true);

    let observedEnv: Record<string, string> | undefined;
    port.onSpawnCommand = (pid, _cmd, env) => {
      observedEnv = env;
      port.triggerOutput(pid, 'stdout', 'ok\n');
      port.triggerExit(pid, 0);
    };

    const sandbox = createPrototypeRuntimeSandbox(port, {
      id: 'sbx_lock_sync',
      resolveLockfile: async ({ packageJson }) => {
        const deps = (packageJson.dependencies ?? {}) as Record<string, string>;
        if (deps['broken-native-pkg']) {
          throw new Error('Native binary package is not supported in browser runtime');
        }
        const normalizedDeps = { ...deps };
        if (normalizedDeps['lucide-react'] === 'latest') {
          normalizedDeps['lucide-react'] = '^0.544.0';
        }
        const resolvedPkg = {
          ...packageJson,
          dependencies: normalizedDeps,
        };
        const lockObj = {
          name: 'studio-prototype',
          lockfileVersion: 3,
          requires: true,
          packages: {
            '': {
              name: 'studio-prototype',
              dependencies: normalizedDeps,
              devDependencies: (packageJson.devDependencies ?? {}) as Record<string, string>,
            },
            'node_modules/lucide-react': {
              version: '0.544.0',
              resolved: 'https://registry.npmjs.org/lucide-react/-/lucide-react-0.544.0.tgz',
              integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
            },
          },
        };
        return {
          packageJson: resolvedPkg,
          packageLockJson: `${JSON.stringify(lockObj, null, 2)}\n`,
        };
      },
    });

    const bashCheck = await sandbox.runtime.run('node check.mjs');
    expect(bashCheck.exitCode).toBe(0);
    expect(observedEnv?.PATH).toBe('/workspace/node_modules/.bin:/bin');

    // First failed resolve when no package-lock.json existed yet -> leaves no orphan lockfile
    const failedInitial = await sandbox.tools.run('install_packages', {
      packages: ['broken-native-pkg'],
    });
    expect(failedInitial.ok).toBe(false);
    expect(files.has('/workspace/package-lock.json')).toBe(false);
    expect(JSON.parse(port.readText('/workspace/package.json')!).dependencies).toEqual({});

    // Valid install creates synced package.json + v3 package-lock.json and passes port.install()
    const okInstall = await sandbox.tools.run('install_packages', {
      packages: ['lucide-react'],
    });
    expect(okInstall.ok).toBe(true);
    const syncedPkg = JSON.parse(port.readText('/workspace/package.json')!);
    const syncedLock = JSON.parse(port.readText('/workspace/package-lock.json')!);
    expect(syncedPkg.dependencies['lucide-react']).toBe('^0.544.0');
    expect(syncedLock.lockfileVersion).toBe(3);
    expect(syncedLock.packages[''].dependencies['lucide-react']).toBe('^0.544.0');

    // Subsequent failed port.install rolls back BOTH package.json and package-lock.json
    const prevPkgText = port.readText('/workspace/package.json')!;
    const prevLockText = port.readText('/workspace/package-lock.json')!;
    port.setFailNextInstall(new Error('Network timeout downloading archive'));
    const failedSecond = await sandbox.tools.run('install_packages', {
      packages: ['clsx@^2.1.1'],
    });
    expect(failedSecond.ok).toBe(false);
    expect(port.readText('/workspace/package.json')).toBe(prevPkgText);
    expect(port.readText('/workspace/package-lock.json')).toBe(prevLockText);
  });

  it('drives a multi-step @inbrowser/agent session, supports resetHistory(), and kills in-flight bash on controller.cancel()', async () => {
    const { port, killedPids } = createInMemoryRuntimePort({
      '/workspace/package.json': JSON.stringify({
        name: 'cue-deck',
        dependencies: { react: '^19.0.0', 'lucide-react': '^1.47.0' },
      }),
      '/workspace/src/App.tsx': 'export default function App() { return <div>Starter</div>; }\n',
    });

    const sandbox = createPrototypeRuntimeSandbox(port, {
      id: 'sbx_agent_1',
      diagnosticsSettleMs: 5,
      getPreviewDiagnostics: () => ({ containerErrors: [], previewErrors: [] }),
    });

    let callIdx = 0;
    const observedRequestLengths: number[] = [];
    const mockModelClient: ModelClient = {
      id: 'studio-gemini:gemini-3.8-flash',
      supportsTools: true,
      async *chat(req: ModelRequest): AsyncIterable<ModelEvent> {
        callIdx++;
        observedRequestLengths.push(req.messages.length);
        if (callIdx === 1) {
          yield { kind: 'thinking', text: '**Building Cue Pad**\nWriting App.tsx now.' };
          yield {
            kind: 'tool_call',
            id: 'tc_1',
            name: 'write',
            args: {
              path: 'src/App.tsx',
              content: 'export default function App() { return <section>Cue Pad Live</section>; }\n',
            },
          };
          return;
        }
        if (callIdx === 2) {
          yield {
            kind: 'tool_call',
            id: 'tc_2',
            name: 'read_preview_diagnostics',
            args: {},
          };
          return;
        }
        if (callIdx === 3) {
          yield { kind: 'text', text: 'Created the Cue Pad view and verified zero preview errors.' };
          yield { kind: 'usage', usage: { promptTokens: 170, outputTokens: 25 } };
          return;
        }
        if (callIdx >= 4) {
          // After resetHistory([]), messages should be [system, user] (length 2)
          yield {
            kind: 'tool_call',
            id: `tc_hang_${callIdx}`,
            name: 'bash',
            args: { command: 'node infinite.js' },
          };
          return;
        }
        yield { kind: 'text', text: 'Done' };
        yield { kind: 'usage', usage: { promptTokens: 10, outputTokens: 5 } };
      },
    };

    const uiEvents: PrototypeAgentUiEvent[] = [];
    const controller = createPrototypeAgentController({
      prototypeTitle: 'Cue Deck',
      sandbox,
      modelClient: mockModelClient,
    });

    const turnOutcome = await controller.runTurn('Build a live Cue Pad view.', {
      onEvent: (ev) => uiEvents.push(ev),
    });

    expect(port.readText('/workspace/src/App.tsx')).toContain('<section>Cue Pad Live</section>');
    expect(turnOutcome.aborted).toBe(false);
    expect(turnOutcome.assistantText).toBe(
      'Created the Cue Pad view and verified zero preview errors.',
    );
    expect(turnOutcome.toolActivities.map((a) => a.toolName)).toEqual([
      'write',
      'read_preview_diagnostics',
    ]);
    expect(turnOutcome.checkpoint?.id).toBeTruthy();
    expect(uiEvents.some((e) => e.type === 'thinking')).toBe(true);
    expect(uiEvents.some((e) => e.type === 'checkpoint.created')).toBe(true);

    // Rewind history to empty via resetHistory([]) and verify controller.cancel() aborts in-flight bash
    controller.resetHistory([]);
    port.onSpawnCommand = () => {
      // Hang until controller.cancel() aborts activeTurnAbort -> toolContext().signal
    };

    const cancelTurnPromise = controller.runTurn('Run long script', {
      onEvent: (ev) => {
        if (ev.type === 'tool.started' && ev.toolName === 'bash') {
          setTimeout(() => controller.cancel(), 15);
        }
      },
    });

    const cancelledOutcome = await cancelTurnPromise;
    expect(observedRequestLengths[3]).toBe(2); // [system, user] after resetHistory([])
    expect(cancelledOutcome.aborted).toBe(true);
    expect(cancelledOutcome.cancelReason).toBe('user');
    expect(shouldPersistPrototypeTurnOutcome(cancelledOutcome)).toBe(true);
    expect(killedPids.length).toBe(1);

    // Unmount/disposal cancel (`cancel('dispose')`) aborts cleanly WITHOUT persisting status: "aborted"
    const disposeTurnPromise = controller.runTurn('Run interrupted by unmount', {
      onEvent: (ev) => {
        if (ev.type === 'tool.started' && ev.toolName === 'bash') {
          setTimeout(() => controller.cancel('dispose'), 10);
        }
      },
    });
    const disposedOutcome = await disposeTurnPromise;
    expect(disposedOutcome.aborted).toBe(true);
    expect(disposedOutcome.cancelReason).toBe('dispose');
    expect(shouldPersistPrototypeTurnOutcome(disposedOutcome)).toBe(false);
    expect(shouldPersistPrototypeTurnOutcome(turnOutcome)).toBe(true);
    expect(shouldPersistPrototypeTurnOutcome(turnOutcome, { unmounted: true })).toBe(false);
  });

  it('documents accurate @inbrowser/node shell/package/shadcn rules in buildPrototypeBuilderSystemPrompt and allows >20 tool turns by default', async () => {
    expect(DEFAULT_PROTOTYPE_MAX_TURNS).toBe(32);

    const prompt = buildPrototypeBuilderSystemPrompt('Shadcn Todo');
    expect(prompt).not.toContain('`;`');
    expect(prompt).toContain('node -e');
    expect(prompt).toContain('npx');
    expect(prompt).toContain('package-lock.json');
    expect(prompt).toContain('src/components/ui');
    expect(prompt).toContain('@twind/core');

    const { port } = createInMemoryRuntimePort({
      '/workspace/package.json': JSON.stringify({ name: 'demo', dependencies: {} }),
      '/workspace/src/App.tsx': 'export default function App() { return <div>v0</div>; }\n',
    });
    const sandbox = createPrototypeRuntimeSandbox(port, {
      id: 'sbx_turns_22',
      diagnosticsSettleMs: 0,
      getPreviewDiagnostics: () => ({ containerErrors: [], previewErrors: [] }),
    });

    let turnCount = 0;
    const twentyTwoStepModel: ModelClient = {
      id: 'studio-gemini:gemini-3.8-flash',
      supportsTools: true,
      async *chat(): AsyncIterable<ModelEvent> {
        turnCount += 1;
        if (turnCount <= 22) {
          yield {
            kind: 'tool_call',
            id: `tc_${turnCount}`,
            name: 'ls',
            args: { path: '/workspace' },
          };
          return;
        }
        yield { kind: 'text', text: 'Completed 22-step build cleanly.' };
        yield { kind: 'usage', usage: { promptTokens: 50, outputTokens: 12 } };
      },
    };

    const controller = createPrototypeAgentController({
      prototypeTitle: 'Shadcn Todo',
      sandbox,
      modelClient: twentyTwoStepModel,
    });
    const outcome = await controller.runTurn('Build a multi-component shadcn todo app');
    expect(outcome.errorMessage).toBeUndefined();
    expect(outcome.assistantText).toBe('Completed 22-step build cleanly.');
    expect(outcome.toolActivities.length).toBe(22);
  });

  it('cleans existing node_modules/.bin symlinks before port.install, skips redundant installs for pre-bundled packages, and applies multi-file apply_workspace_changes atomically with rollback', async () => {
    let resolveLockCalls = 0;
    let packageRestartCalls = 0;
    const { port, files, installs } = createInMemoryRuntimePort({
      '/workspace/package.json': JSON.stringify(
        {
          name: 'studio-prototype',
          private: true,
          type: 'module',
          dependencies: {
            react: '19.3.0',
            'react-dom': '19.3.0',
            'lucide-react': '0.544.0',
            clsx: '2.1.1',
          },
          devDependencies: {
            vite: '7.3.6',
          },
        },
        null,
        2,
      ),
      '/workspace/src/App.tsx': 'export default function App() { return <div>Starter</div>; }\n',
      '/workspace/node_modules/lucide-react/package.json': '{"name":"lucide-react","version":"0.544.0"}',
      '/workspace/node_modules/clsx/package.json': '{"name":"clsx","version":"2.1.1"}',
      '/workspace/node_modules/.bin/parser': 'existing-symlink-stub',
    });

    const origInstall = port.install.bind(port);
    port.install = async (opts) => {
      if (files.has('/workspace/node_modules/.bin/parser')) {
        throw new Error(
          "EEXIST: file already exists, symlink '../@babel/parser/bin/babel-parser.js' -> '/workspace/node_modules/.bin/parser'",
        );
      }
      await origInstall(opts);
      await port.writeFile('/workspace/node_modules/.bin/parser', 'relinked-symlink-stub');
    };

    const sandbox = createPrototypeRuntimeSandbox(port, {
      id: 'sbx_batch_1',
      diagnosticsSettleMs: 5,
      getPreviewDiagnostics: () => ({ containerErrors: [], previewErrors: [] }),
      resolveLockfile: async ({ packageJson }) => {
        resolveLockCalls += 1;
        return {
          packageJson,
          packageLockJson: JSON.stringify({
            name: 'studio-prototype',
            lockfileVersion: 3,
            requires: true,
            packages: {
              '': {
                dependencies: packageJson.dependencies ?? {},
                devDependencies: packageJson.devDependencies ?? {},
              },
              'node_modules/@babel/parser': {
                version: '7.29.8',
                bin: { parser: 'bin/babel-parser.js' },
              },
            },
          }),
        };
      },
      onPackagesInstalled: () => {
        packageRestartCalls += 1;
      },
    });

    // 1. Requesting already-installed packages skips network lockfile resolution, port.install, and server restart
    const skipRes = await sandbox.tools.run('install_packages', {
      packages: ['lucide-react', 'clsx'],
    });
    expect(skipRes.ok).toBe(true);
    expect(resolveLockCalls).toBe(0);
    expect(installs).toHaveLength(0);
    expect(packageRestartCalls).toBe(0);

    // 2. Installing a genuinely new package cleans /workspace/node_modules/.bin first so EEXIST never happens on repeated installs
    const firstNewPkg = await sandbox.tools.run('install_packages', {
      packages: ['canvas-confetti@^1.9.3'],
    });
    expect(firstNewPkg.ok).toBe(true);
    expect(installs).toHaveLength(1);
    const secondNewPkg = await sandbox.tools.run('install_packages', {
      packages: ['nanoid@^5.0.0'],
    });
    expect(secondNewPkg.ok).toBe(true);
    expect(installs).toHaveLength(2);

    // 3. apply_workspace_changes writes + edits + deletes multiple files atomically in a single tool call
    await port.writeFile('/workspace/src/obsolete.ts', 'export const OLD = true;\n');
    const batchOk = await sandbox.tools.run('apply_workspace_changes', {
      writes: [
        {
          path: 'src/components/ui/button.tsx',
          content: 'export function Button({ children }: { children: React.ReactNode }) { return <button>{children}</button>; }\n',
        },
        {
          path: 'src/data/tasks.ts',
          content: 'export const INITIAL_TASKS = ["Ship atomic batch builder"];\n',
        },
      ],
      edits: [
        {
          path: 'src/App.tsx',
          oldText: '<div>Starter</div>',
          newText: '<main>Todo App Ready</main>',
        },
      ],
      deletes: ['src/obsolete.ts'],
    });
    expect(batchOk.ok).toBe(true);
    expect(port.readText('/workspace/src/components/ui/button.tsx')).toContain('export function Button');
    expect(port.readText('/workspace/src/data/tasks.ts')).toContain('Ship atomic batch builder');
    expect(port.readText('/workspace/src/App.tsx')).toContain('<main>Todo App Ready</main>');
    expect(files.has('/workspace/src/obsolete.ts')).toBe(false);

    // 4. Failed edit inside apply_workspace_changes rolls back ALL writes/deletes from that call cleanly
    const batchFail = await sandbox.tools.run('apply_workspace_changes', {
      writes: [
        {
          path: 'src/components/ui/partial.tsx',
          content: 'export const Partial = 1;\n',
        },
      ],
      edits: [
        {
          path: 'src/App.tsx',
          oldText: '<nonexistent-marker />',
          newText: '<div />',
        },
      ],
      deletes: ['src/data/tasks.ts'],
    });
    expect(batchFail.ok).toBe(false);
    expect(files.has('/workspace/src/components/ui/partial.tsx')).toBe(false);
    expect(port.readText('/workspace/src/data/tasks.ts')).toContain('Ship atomic batch builder');
    expect(port.readText('/workspace/src/App.tsx')).toContain('<main>Todo App Ready</main>');
  });
});
