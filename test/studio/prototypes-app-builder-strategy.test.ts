import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'bun:test';
import type { ModelClient, ModelEvent, ModelRequest } from '@inbrowser/model';
import {
  buildNodeSqliteStarterFiles,
  buildSandboxWorkspaceContextXml,
  buildViteReactStarterFiles,
  createPrototypeAgentController,
  createPrototypeRuntimeSandbox,
  createStudioPrototypeModelClient,
  isEffortSupportedForModel,
  type PrototypeOutputPayload,
  type PrototypeProcessExitPayload,
  type PrototypeRuntimeSandboxPort,
  type WorkspaceFileEntry,
} from '../../studio/src/lib/prototypes';
import { extractLifecycleScriptsFromTarball } from '../../studio/src/lib/prototypes/prototype-lockfile-server';
import { formatPrototypeModelSseFrame } from '../../studio/src/lib/prototypes/prototype-model-server';

function createWorkspacePort(initialFiles: Record<string, string>) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const files = new Map<string, Uint8Array>(
    Object.entries(initialFiles).map(([k, v]) => [k, encoder.encode(v)]),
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

  const outputListeners = new Set<(ev: PrototypeOutputPayload) => void>();
  const exitListeners = new Set<(ev: PrototypeProcessExitPayload) => void>();
  let nextPid = 200;

  const port: PrototypeRuntimeSandboxPort & {
    readText: (path: string) => string | undefined;
  } = {
    readText(path) {
      const bytes = files.get(normalize(path));
      return bytes ? decoder.decode(bytes) : undefined;
    },
    async readFile(path) {
      const val = files.get(normalize(path));
      if (!val) throw new Error(`ENOENT: ${path}`);
      return decoder.decode(val);
    },
    async readFileBytes(path) {
      const val = files.get(normalize(path));
      if (!val) throw new Error(`ENOENT: ${path}`);
      return new Uint8Array(val);
    },
    async writeFile(path, data) {
      const norm = normalize(path);
      ensureParentDirs(norm);
      files.set(norm, typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data));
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
      const bytes = files.get(norm);
      if (bytes) return { type: 'file', size: bytes.byteLength };
      if (dirs.has(norm)) return { type: 'directory', size: 0 };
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
      files.delete(norm);
      dirs.delete(norm);
      if (options?.recursive) {
        const prefix = `${norm}/`;
        for (const key of [...files.keys()]) {
          if (key.startsWith(prefix)) files.delete(key);
        }
        for (const dir of [...dirs]) {
          if (dir.startsWith(prefix)) dirs.delete(dir);
        }
      }
    },
    async rename(from, to) {
      const src = normalize(from);
      const dst = normalize(to);
      const bytes = files.get(src);
      if (!bytes) throw new Error(`ENOENT: ${src}`);
      files.delete(src);
      ensureParentDirs(dst);
      files.set(dst, bytes);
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
    async install() {},
    async spawn() {
      const pid = ++nextPid;
      queueMicrotask(() => {
        for (const fn of exitListeners) fn({ pid, exitCode: 0 });
      });
      return { pid };
    },
    async kill() {},
    onOutput(listener) {
      outputListeners.add(listener);
      return () => outputListeners.delete(listener);
    },
    onProcessExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
  };

  return { port, files };
}

function makeSseResponse(
  frames: Array<{ event: ModelEvent; interactionId?: string | null }>,
): Response {
  const encoder = new TextEncoder();
  const body = frames.map((f) => formatPrototypeModelSseFrame(f)).join('');
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(body));
        controller.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
}

describe('Phased AppBuilderStrategy, mandatory preview verification gate, and turnTrace telemetry', () => {
  it('injects <workspace_context> on Step 0 so a multi-file Vite + shadcn app builds in 1 apply_workspace_changes call with zero ls/read turns', async () => {
    const starterFiles = buildViteReactStarterFiles('Shadcn Todo');
    const { port } = createWorkspacePort(starterFiles);

    const sandbox = createPrototypeRuntimeSandbox(port, {
      id: 'sbx_app_builder_1',
      diagnosticsSettleMs: 5,
      getPreviewDiagnostics: () => ({ containerErrors: [], previewErrors: [] }),
    });

    const observedSystemMessages: string[] = [];
    let callCount = 0;

    const modelClient: ModelClient = {
      id: 'studio-gemini:gemini-3.8-flash',
      supportsTools: true,
      async *chat(req: ModelRequest): AsyncIterable<ModelEvent> {
        callCount += 1;
        const sys = req.messages.find((m) => m.role === 'system')?.text ?? '';
        observedSystemMessages.push(sys);

        if (callCount === 1) {
          yield { kind: 'thinking', text: '**Synthesizing Todo App**\nApplying atomic workspace batch.' };
          yield {
            kind: 'tool_call',
            id: 'call_batch_1',
            name: 'apply_workspace_changes',
            args: {
              writes: [
                {
                  path: 'src/components/ui/button.tsx',
                  content:
                    'import { cn } from "@/lib/utils";\nexport function Button({ className, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) { return <button className={cn("px-3 py-1.5 rounded-md bg-primary text-primary-foreground", className)} {...props} />; }\n',
                },
                {
                  path: 'src/App.tsx',
                  content:
                    'import { Button } from "@/components/ui/button";\nexport function App() { return <main className="p-6 bg-background text-foreground"><h1>Shadcn Todo</h1><Button>Add Task</Button></main>; }\nexport default App;\n',
                },
              ],
            },
          };
          return;
        }

        yield {
          kind: 'text',
          text: 'Built the Shadcn Todo app with task creation controls in the live preview.',
        };
        yield { kind: 'usage', usage: { promptTokens: 420, outputTokens: 65 } };
      },
    };

    const controller = createPrototypeAgentController({
      prototypeTitle: 'Shadcn Todo',
      sandbox,
      modelClient,
    });

    const outcome = await controller.runTurn('Build a todo app that uses shadcn and Vite');

    expect(callCount).toBe(2);
    expect(observedSystemMessages[0]).toContain('<workspace_context>');
    expect(observedSystemMessages[0]).toContain('package.json');
    expect(observedSystemMessages[0]).toContain('@twind/core');
    expect(observedSystemMessages[0]).toContain('src/lib/utils.ts');
    expect(observedSystemMessages[0]).not.toContain('"lockfileVersion": 3');

    expect(outcome.errorMessage).toBeUndefined();
    expect(outcome.toolActivities.map((a) => a.toolName)).toEqual(['apply_workspace_changes']);
    expect(outcome.toolActivities[0]?.label).toBe('Updated 2 workspace files');
    expect(port.readText('/workspace/src/App.tsx')).toContain('<h1>Shadcn Todo</h1>');

    expect(outcome.turnTrace).toBeDefined();
    expect(outcome.turnTrace?.strategyId).toBe('app-builder');
    expect(outcome.turnTrace?.repairAttempts).toBe(0);
    expect(outcome.turnTrace?.verificationPassed).toBe(true);
    expect(outcome.turnTrace?.steps.length).toBe(2);
    expect(outcome.turnTrace?.steps[0]?.toolCalls).toEqual(['apply_workspace_changes']);
  });

  it('blocks premature completion when live preview diagnostics report an error, repairs cleanly without leaking premature text, and preserves previousInteractionId on Turn 2', async () => {
    const starterFiles = buildViteReactStarterFiles('Todo Repair');
    const { port } = createWorkspacePort(starterFiles);

    const sandbox = createPrototypeRuntimeSandbox(port, {
      id: 'sbx_app_builder_repair',
      diagnosticsSettleMs: 5,
      getPreviewDiagnostics: () => {
        const appSource = port.readText('/workspace/src/App.tsx') ?? '';
        if (appSource.includes('./MissingBadge')) {
          return {
            containerErrors: [
              '[vite] Internal server error: Failed to resolve import "./MissingBadge" from "src/App.tsx". Does the file exist?',
            ],
            previewErrors: [],
          };
        }
        return { containerErrors: [], previewErrors: [] };
      },
    });

    const postedBodies: Array<Record<string, unknown>> = [];
    let httpStep = 0;

    const modelClient = createStudioPrototypeModelClient({
      prototypeId: 'pt_repair_chain',
      model: 'gemini-3.8-flash',
      effort: 'medium',
      fetchImpl: async (_url, init) => {
        httpStep += 1;
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        postedBodies.push(parsedBody);

        if (httpStep === 1) {
          // Turn 1 Step 0: writes broken import ./MissingBadge in src/App.tsx
          return makeSseResponse([
            {
              event: {
                kind: 'tool_call',
                id: 'tc_broken',
                name: 'apply_workspace_changes',
                args: {
                  writes: [
                    {
                      path: 'src/App.tsx',
                      content:
                        'import { MissingBadge } from "./MissingBadge";\nexport function App() { return <MissingBadge />; }\nexport default App;\n',
                    },
                  ],
                },
              },
            },
            {
              event: { kind: 'usage', usage: { promptTokens: 300, outputTokens: 50 } },
              interactionId: 'int_t1_s0',
            },
          ]);
        }

        if (httpStep === 2) {
          // Turn 1 Step 1: Model prematurely claims success without fixing the broken import!
          return makeSseResponse([
            {
              event: {
                kind: 'text',
                text: 'PREMATURE_REJECTED_SUMMARY: Everything works great!',
              },
            },
            {
              event: { kind: 'usage', usage: { promptTokens: 340, outputTokens: 20 } },
              interactionId: 'int_t1_s1_premature',
            },
          ]);
        }

        if (httpStep === 3) {
          // Turn 1 Step 2 (Verification Repair!): Strategy injected exact Vite error -> model fixes src/App.tsx
          return makeSseResponse([
            {
              event: {
                kind: 'tool_call',
                id: 'tc_fix',
                name: 'apply_workspace_changes',
                args: {
                  writes: [
                    {
                      path: 'src/App.tsx',
                      content:
                        'export function App() { return <main>Verified Shadcn Todo</main>; }\nexport default App;\n',
                    },
                  ],
                },
              },
            },
            {
              event: { kind: 'usage', usage: { promptTokens: 410, outputTokens: 45 } },
              interactionId: 'int_t1_s2_fix',
            },
          ]);
        }

        if (httpStep === 4) {
          // Turn 1 Step 3: Clean post-repair summary
          return makeSseResponse([
            {
              event: {
                kind: 'text',
                text: 'Built and verified the Shadcn Todo app in the live preview.',
              },
            },
            {
              event: { kind: 'usage', usage: { promptTokens: 440, outputTokens: 24 } },
              interactionId: 'int_t1_final',
            },
          ]);
        }

        // httpStep === 5: Turn 2 Step 0! Must chain previousInteractionId = 'int_t1_final'
        return makeSseResponse([
          {
            event: {
              kind: 'text',
              text: 'Added priority filters to the Todo list.',
            },
          },
          {
            event: { kind: 'usage', usage: { promptTokens: 480, outputTokens: 18 } },
            interactionId: 'int_t2_final',
          },
        ]);
      },
    });

    const streamedTextDeltas: string[] = [];
    const controller = createPrototypeAgentController({
      prototypeTitle: 'Todo Repair',
      sandbox,
      modelClient,
    });

    const turn1 = await controller.runTurn('Build a todo app that uses shadcn and Vite', {
      onEvent: (ev) => {
        if (ev.type === 'text') streamedTextDeltas.push(ev.delta);
      },
    });

    expect(httpStep).toBe(4);
    // Repair step (httpStep === 3) chained previousInteractionId from premature step and contained the Vite error!
    expect(postedBodies[2]?.previousInteractionId).toBe('int_t1_s1_premature');
    expect(JSON.stringify(postedBodies[2]?.deltaMessages)).toContain('MissingBadge');

    // Premature rejected text NEVER leaked to streamed UI deltas, assistantText, or session history!
    expect(streamedTextDeltas.join('')).not.toContain('PREMATURE_REJECTED_SUMMARY');
    expect(turn1.assistantText).toBe(
      'Built and verified the Shadcn Todo app in the live preview.',
    );
    expect(turn1.turnTrace?.repairAttempts).toBe(1);
    expect(turn1.turnTrace?.verificationPassed).toBe(true);
    expect(turn1.turnTrace?.verificationIssues).toEqual([
      '[vite] Internal server error: Failed to resolve import "./MissingBadge" from "src/App.tsx". Does the file exist?',
    ]);
    expect(turn1.turnTrace?.previewDiagnostics).toEqual({
      containerErrors: [],
      previewErrors: [],
    });
    // Per-step token telemetry is recorded on EVERY step (including tool-calling & repair steps)
    expect(
      turn1.turnTrace?.steps.map((s) => ({
        promptTokens: s.promptTokens,
        outputTokens: s.outputTokens,
        toolCalls: s.toolCalls,
      })),
    ).toEqual([
      { promptTokens: 300, outputTokens: 50, toolCalls: ['apply_workspace_changes'] },
      { promptTokens: 340, outputTokens: 20, toolCalls: [] },
      { promptTokens: 410, outputTokens: 45, toolCalls: ['apply_workspace_changes'] },
      { promptTokens: 440, outputTokens: 24, toolCalls: [] },
    ]);
    expect(port.readText('/workspace/src/App.tsx')).toContain('Verified Shadcn Todo');

    // Turn 2 preserves previousInteractionId = 'int_t1_final' despite Turn 1 repair + updated <workspace_context>!
    const turn2 = await controller.runTurn('Add priority filters');
    expect(turn2.assistantText).toBe('Added priority filters to the Todo list.');
    expect(postedBodies[4]?.previousInteractionId).toBe('int_t1_final');
    expect(postedBodies[4]?.deltaMessages).toEqual([
      { role: 'user', text: 'Add priority filters' },
    ]);
  });

  it('catches unwired starter src/App.tsx when new src/ components were written without mounting them in src/App.tsx', async () => {
    const starterFiles = buildViteReactStarterFiles('Unwired Todo');
    const { port } = createWorkspacePort(starterFiles);

    const sandbox = createPrototypeRuntimeSandbox(port, {
      id: 'sbx_unwired_entry',
      diagnosticsSettleMs: 0,
      getPreviewDiagnostics: () => ({ containerErrors: [], previewErrors: [] }),
    });

    let step = 0;
    const modelClient: ModelClient = {
      id: 'studio-gemini:gemini-3.8-flash',
      supportsTools: true,
      async *chat(req: ModelRequest): AsyncIterable<ModelEvent> {
        step += 1;
        if (step === 1) {
          // Writes a helper UI component but forgets to update src/App.tsx!
          yield {
            kind: 'tool_call',
            id: 'tc_helper_only',
            name: 'apply_workspace_changes',
            args: {
              writes: [
                {
                  path: 'src/components/ui/card.tsx',
                  content: 'export function Card({ children }: { children: React.ReactNode }) { return <div>{children}</div>; }\n',
                },
              ],
            },
          };
          return;
        }
        if (step === 2) {
          yield { kind: 'text', text: 'Done building components!' };
          yield { kind: 'usage', usage: { promptTokens: 100, outputTokens: 10 } };
          return;
        }
        if (step === 3) {
          // Repair prompt reminds model that src/App.tsx still renders the starter placeholder
          expect(JSON.stringify(req.messages)).toContain('src/App.tsx');
          yield {
            kind: 'tool_call',
            id: 'tc_wire_app',
            name: 'apply_workspace_changes',
            args: {
              writes: [
                {
                  path: 'src/App.tsx',
                  content:
                    'import { Card } from "@/components/ui/card";\nexport function App() { return <Card>Mounted Todo App</Card>; }\nexport default App;\n',
                },
              ],
            },
          };
          return;
        }
        yield { kind: 'text', text: 'Mounted the Todo workspace in src/App.tsx.' };
        yield { kind: 'usage', usage: { promptTokens: 120, outputTokens: 14 } };
      },
    };

    const controller = createPrototypeAgentController({
      prototypeTitle: 'Unwired Todo',
      sandbox,
      modelClient,
    });

    const outcome = await controller.runTurn('Build a todo app');
    expect(step).toBe(4);
    expect(outcome.turnTrace?.repairAttempts).toBe(1);
    expect(outcome.turnTrace?.verificationPassed).toBe(true);
    expect(outcome.assistantText).toBe('Mounted the Todo workspace in src/App.tsx.');
    expect(port.readText('/workspace/src/App.tsx')).toContain('Mounted Todo App');
  });

  it('records full failed tool error payloads in turnTrace.steps[i].toolErrors', async () => {
    const starterFiles = buildViteReactStarterFiles('Error Trace');
    const { port } = createWorkspacePort(starterFiles);

    const sandbox = createPrototypeRuntimeSandbox(port, {
      id: 'sbx_error_trace',
      diagnosticsSettleMs: 0,
      getPreviewDiagnostics: () => ({ containerErrors: [], previewErrors: [] }),
    });

    let step = 0;
    const modelClient: ModelClient = {
      id: 'studio-gemini:gemini-3.8-flash',
      supportsTools: true,
      async *chat(): AsyncIterable<ModelEvent> {
        step += 1;
        if (step === 1) {
          yield {
            kind: 'tool_call',
            id: 'tc_bad_edit',
            name: 'apply_workspace_changes',
            args: {
              edits: [
                {
                  path: 'src/App.tsx',
                  oldText: 'THIS_SNIPPET_DOES_NOT_EXIST_IN_STARTER',
                  newText: 'replacement',
                },
              ],
            },
          };
          return;
        }
        yield { kind: 'text', text: 'Left starter intact after inspecting mismatch.' };
        yield { kind: 'usage', usage: { promptTokens: 80, outputTokens: 12 } };
      },
    };

    const controller = createPrototypeAgentController({
      prototypeTitle: 'Error Trace',
      sandbox,
      modelClient,
    });

    const outcome = await controller.runTurn('Try bad edit');
    expect(outcome.turnTrace?.steps[0]?.toolErrors).toBeDefined();
    expect(outcome.turnTrace?.steps[0]?.toolErrors?.length).toBe(1);
    expect(outcome.turnTrace?.steps[0]?.toolErrors?.[0]?.toolName).toBe('apply_workspace_changes');
    expect(outcome.turnTrace?.steps[0]?.toolErrors?.[0]?.error).toContain(
      'oldText snippet was not found in src/App.tsx',
    );
  });

  it('does not retry HTTP 4xx errors in StudioPrototypeModelClient while retrying transient HTTP 503 errors', async () => {
    expect(isEffortSupportedForModel('gemini-4-argon', 'minimal')).toBe(false);
    expect(isEffortSupportedForModel('gemini-4-argon', 'low')).toBe(true);
    expect(isEffortSupportedForModel('gemini-3.8-flash', 'minimal')).toBe(false);
    expect(isEffortSupportedForModel('gemini-3.8-flash', 'low')).toBe(true);
    expect(isEffortSupportedForModel('gemini-3.5-flash-lite', 'minimal')).toBe(true);

    let badRequestCalls = 0;
    const client400 = createStudioPrototypeModelClient({
      prototypeId: 'pt_400_no_retry',
      retryDelayMs: 1,
      maxTransientRetries: 2,
      fetchImpl: async () => {
        badRequestCalls += 1;
        return new Response(
          JSON.stringify({
            error: {
              code: 'invalid_argument',
              message: 'THINKING_LEVEL_MINIMAL is not supported for this model',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const events400: ModelEvent[] = [];
    for await (const ev of client400.chat(
      { messages: [{ role: 'user', text: 'Build todo' }], tools: [], toolUseEnabled: false },
      new AbortController().signal,
    )) {
      events400.push(ev);
    }
    expect(badRequestCalls).toBe(1);
    expect(events400).toEqual([
      { kind: 'error', message: 'THINKING_LEVEL_MINIMAL is not supported for this model' },
    ]);

    let transient503Calls = 0;
    const client503 = createStudioPrototypeModelClient({
      prototypeId: 'pt_503_retry',
      retryDelayMs: 1,
      maxTransientRetries: 1,
      fetchImpl: async () => {
        transient503Calls += 1;
        if (transient503Calls === 1) {
          return new Response(
            JSON.stringify({ error: { message: 'Upstream temporarily unavailable' } }),
            { status: 503, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return makeSseResponse([
          { event: { kind: 'text', text: 'Recovered after 503.' } },
          {
            event: { kind: 'usage', usage: { promptTokens: 50, outputTokens: 8 } },
            interactionId: 'int_503_ok',
          },
        ]);
      },
    });

    const events503: ModelEvent[] = [];
    for await (const ev of client503.chat(
      { messages: [{ role: 'user', text: 'Build todo' }], tools: [], toolUseEnabled: false },
      new AbortController().signal,
    )) {
      events503.push(ev);
    }
    expect(transient503Calls).toBe(2);
    expect(events503[0]).toEqual({ kind: 'text', text: 'Recovered after 503.' });
  });

  it('pre-validates apply_workspace_changes edits in memory before running package resolution or port.install', async () => {
    const starterFiles = buildViteReactStarterFiles('Atomic Prevalidate');
    const { port } = createWorkspacePort(starterFiles);
    let installCalls = 0;
    let resolveLockfileCalls = 0;
    port.install = async () => {
      installCalls += 1;
    };
    const originalPkg = port.readText('/workspace/package.json');

    const sandbox = createPrototypeRuntimeSandbox(port, {
      id: 'sbx_atomic_prevalidate',
      diagnosticsSettleMs: 0,
      resolveLockfile: async ({ packageJson, packageLockJson }) => {
        resolveLockfileCalls += 1;
        return { packageJson, packageLockJson: packageLockJson ?? '{}' };
      },
      getPreviewDiagnostics: () => ({ containerErrors: [], previewErrors: [] }),
    });

    const batchRes = await sandbox.tools.run('apply_workspace_changes', {
      packages: ['nanoid@^5.1.0'],
      edits: [
        {
          path: 'src/App.tsx',
          oldText: 'SNIPPET_THAT_DOES_NOT_EXIST',
          newText: 'replacement',
        },
      ],
    });

    expect(batchRes.ok).toBe(false);
    expect(batchRes.summary).toContain('oldText snippet was not found in src/App.tsx');
    expect(resolveLockfileCalls).toBe(0);
    expect(installCalls).toBe(0);
    expect(port.readText('/workspace/package.json')).toBe(originalPkg);
  });

  it('injects full node-sqlite workspace context and awaits async onWorkspaceMutated restart before reading preview diagnostics', async () => {
    const starterFiles = buildNodeSqliteStarterFiles('SQLite Kanban');
    const { port } = createWorkspacePort(starterFiles);

    const restartEvents: string[] = [];
    let restartedServerErrors: string[] = [];

    const sandbox = createPrototypeRuntimeSandbox(port, {
      id: 'sbx_node_sqlite',
      diagnosticsSettleMs: 5,
      onWorkspaceMutated: async (mutatedPaths) => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        restartEvents.push((mutatedPaths ?? []).join(','));
        const serverSource = port.readText('/workspace/server.mjs') ?? '';
        restartedServerErrors = serverSource.includes('BROKEN_SQL_COLUMN')
          ? ['SqliteError: no such column: BROKEN_SQL_COLUMN']
          : [];
      },
      getPreviewDiagnostics: () => ({
        containerErrors: [...restartedServerErrors],
        previewErrors: [],
      }),
    });

    const contextXml = await buildSandboxWorkspaceContextXml(sandbox);
    expect(contextXml).toContain('server.mjs');
    expect(contextXml).toContain('src/store.mjs');
    expect(contextXml).toContain('src/app-config.json');
    expect(contextXml).toContain('public/index.html');
    expect(contextXml).toContain('public/client.js');
    expect(contextXml).toContain('public/styles.css');

    // Async onWorkspaceMutated is awaited BEFORE getPreviewDiagnostics runs in apply_workspace_changes
    const brokenBatch = await sandbox.tools.run('apply_workspace_changes', {
      writes: [
        {
          path: 'server.mjs',
          content: '// BROKEN_SQL_COLUMN\n',
        },
      ],
    });
    expect(brokenBatch.ok).toBe(true);
    expect(restartEvents).toEqual(['server.mjs']);
    expect(brokenBatch.summary).toContain('1 preview diagnostic issue(s) detected');
    expect((brokenBatch.data as { diagnostics: { containerErrors: string[] } }).diagnostics.containerErrors).toEqual([
      'SqliteError: no such column: BROKEN_SQL_COLUMN',
    ]);
  });

  it('extracts hidden lifecycle scripts directly from a gzipped ustar npm package tarball', () => {
    function createTarArchive(entryPath: string, content: string): Uint8Array {
      const encoder = new TextEncoder();
      const bodyBytes = encoder.encode(content);
      const header = new Uint8Array(512);

      header.set(encoder.encode(entryPath).slice(0, 100), 0);
      header.set(encoder.encode('0000644\0'), 100);
      header.set(encoder.encode('0000000\0'), 108);
      header.set(encoder.encode('0000000\0'), 116);
      const octalSize = `${bodyBytes.byteLength.toString(8).padStart(11, '0')}\0`;
      header.set(encoder.encode(octalSize), 124);
      header.set(encoder.encode('00000000000\0'), 136);
      header.fill(0x20, 148, 156); // spaces while computing header checksum
      header[156] = '0'.charCodeAt(0);
      header.set(encoder.encode('ustar\0'), 257);
      header.set(encoder.encode('00'), 263);

      let checksum = 0;
      for (let i = 0; i < 512; i++) checksum += header[i]!;
      header.set(encoder.encode(`${checksum.toString(8).padStart(6, '0')}\0 `), 148);

      const paddedDataLen = Math.ceil(bodyBytes.byteLength / 512) * 512;
      const archive = new Uint8Array(512 + paddedDataLen + 1024);
      archive.set(header, 0);
      archive.set(bodyBytes, 512);
      return new Uint8Array(gzipSync(Buffer.from(archive)));
    }

    const tgzWithPrepare = createTarArchive(
      'package/package.json',
      JSON.stringify({
        name: 'postcss-selector-parser',
        version: '6.1.6',
        scripts: { test: 'ava', prepare: 'npm run build' },
      }),
    );
    expect(extractLifecycleScriptsFromTarball(tgzWithPrepare)).toEqual(['prepare']);

    const tgzPureJs = createTarArchive(
      'package/package.json',
      JSON.stringify({
        name: 'clsx',
        version: '2.1.1',
        scripts: { test: 'uvu' },
      }),
    );
    expect(extractLifecycleScriptsFromTarball(tgzPureJs)).toEqual([]);
  });
});
