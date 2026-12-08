import { describe, expect, it } from 'bun:test';
import type { GenerateContentResponse } from '@google/genai';
import type { ModelClient, ModelEvent, ModelRequest } from '@inbrowser/model';
import {
  runStreamingContentStep,
  type ChatContentStreamClient,
} from '../../studio/src/lib/chat/interactions-stream';
import {
  DEFAULT_PROTOTYPE_EFFORT,
  DEFAULT_PROTOTYPE_MODEL,
  PROTOTYPE_EFFORT_STORAGE_KEY,
  PROTOTYPE_MODEL_STORAGE_KEY,
} from '../../studio/src/components/prototypes/prototype-model-picker';
import { derivePrototypeTitle } from '../../studio/src/lib/prototype-server';
import {
  VITE_REACT_STARTER_PLACEHOLDER_MARKER,
  buildNodeSqliteStarterFiles,
  buildSandboxWorkspaceContextXml,
  buildViteReactStarterFiles,
  createArtifactStreamParser,
  createPrototypeAgentController,
  createPrototypeRuntimeSandbox,
  ensurePreviewErrorBridgeInHtml,
  parseEditReplacements,
  stripPreviewErrorBridgeFromHtml,
  type ArtifactStreamEvent,
  type PrototypeAgentUiEvent,
  type PrototypeOutputPayload,
  type PrototypeProcessExitPayload,
  type PrototypeRuntimeSandboxPort,
  type WorkspaceFileEntry,
} from '../../studio/src/lib/prototypes';
import { createPrototypeModelSseStream } from '../../studio/src/lib/prototypes/prototype-model-server';

function createWorkspacePort(initialFiles: Record<string, string>) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const files = new Map<string, Uint8Array>(
    Object.entries(initialFiles).map(([k, v]) => [k, encoder.encode(v)]),
  );
  const dirs = new Set<string>(['/', '/workspace']);
  const writeLog: string[] = [];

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
  let nextPid = 300;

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
      writeLog.push(norm);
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

  return { port, files, writeLog };
}

function starterRecordToPaths(files: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rel, content] of Object.entries(files)) {
    const clean = rel.replace(/^\/workspace\/+/, '').replace(/^\/+/, '');
    out[`/workspace/${clean}`] = content;
  }
  return out;
}

describe('Real-Time Streaming Artifact Engine & Prototype UX Contracts', () => {
  it('isolates Prototype model defaults (gemini-3.8-flash · low), auto-injects preview error bridge, and strips boilerplate titles + starter counter', () => {
    expect(DEFAULT_PROTOTYPE_MODEL).toBe('gemini-3.8-flash');
    expect(DEFAULT_PROTOTYPE_EFFORT).toBe('low');
    expect(PROTOTYPE_MODEL_STORAGE_KEY).toBe('mdmedia.prototype.model.v1');
    expect(PROTOTYPE_EFFORT_STORAGE_KEY).toBe('mdmedia.prototype.effort.v1');

    expect(
      derivePrototypeTitle(
        'Build a kanban board app with customizable rows and drag and drop cards between them. Use shadcn in dark mode with white and gray as the only other colors.',
      ),
    ).toBe('Kanban board app');
    expect(derivePrototypeTitle('Create an interactive audio cue pad')).toBe(
      'Interactive audio cue pad',
    );

    const starterFiles = buildViteReactStarterFiles('Kanban board app');
    expect(starterFiles['/workspace/src/App.tsx']).toContain(
      VITE_REACT_STARTER_PLACEHOLDER_MARKER,
    );
    expect(starterFiles['/workspace/src/App.tsx']).not.toContain('Count: 0');
    expect(starterFiles['/workspace/src/style.css']).toContain('color-scheme: light dark');

    const bridgedHtml = ensurePreviewErrorBridgeInHtml(
      'public/index.html',
      '<!doctype html><html><head><meta charset="utf-8"><title>Kanban</title></head><body><script src="./client.js"></script></body></html>',
    );
    expect(bridgedHtml).toContain('__mdmediaPreviewErrorBridgeInstalled');
    expect(bridgedHtml.indexOf('__mdmediaPreviewErrorBridgeInstalled')).toBeLessThan(
      bridgedHtml.indexOf('<script src="./client.js">'),
    );
    expect(ensurePreviewErrorBridgeInHtml('src/App.tsx', '<div>hello</div>')).toBe(
      '<div>hello</div>',
    );
  });

  it('parses streaming <prototype_title>, <thinking>, <install_packages>, <file>, <edit>, <delete_file>, and prose across 3-byte chunks', () => {
    const events: ArtifactStreamEvent[] = [];
    const parser = createArtifactStreamParser('test_art');

    const streamSample = `<prototype_title>Monochrome Swimlane Matrix</prototype_title>
<thinking>
**Mapping Swimlanes & Drag State**
- Define Row and Card types with monochrome zinc palette.
</thinking>
Designing a monochrome kanban swimlane board where count < 10 stays compact.
<install_packages packages="canvas-confetti" />
<file path="src/components/BoardCard.tsx">
\`\`\`tsx
export function BoardCard({ title }: { title: string }) {
  return <div className="rounded border p-2">{title}</div>;
}
\`\`\`
</file>
<edit path="src/style.css">
<search>
--background: #ffffff;
</search>
<replace>
--background: #09090b;
</replace>
</edit>
<delete_file path="src/unused.ts" />
Try dragging cards between swimlanes!`;

    for (let i = 0; i < streamSample.length; i += 3) {
      events.push(...parser.push(streamSample.slice(i, i + 3)));
    }
    events.push(...parser.finish());

    expect(events.find((e) => e.kind === 'title')).toEqual({
      kind: 'title',
      title: 'Monochrome Swimlane Matrix',
    });
    const combinedThinking = events
      .filter((e): e is Extract<ArtifactStreamEvent, { kind: 'thinking' }> => e.kind === 'thinking')
      .map((e) => e.delta)
      .join('');
    expect(combinedThinking).toContain('**Mapping Swimlanes & Drag State**');
    expect(combinedThinking).toContain('Define Row and Card types');
    expect(events.find((e) => e.kind === 'install_packages')).toMatchObject({
      kind: 'install_packages',
      packages: ['canvas-confetti'],
      devPackages: [],
    });

    const fileComplete = events.find((e) => e.kind === 'file.completed');
    expect(fileComplete).toBeDefined();
    if (fileComplete?.kind === 'file.completed') {
      expect(fileComplete.path).toBe('src/components/BoardCard.tsx');
      expect(fileComplete.content).not.toContain('```');
      expect(fileComplete.content).toContain('export function BoardCard');
    }

    const editComplete = events.find((e) => e.kind === 'edit.completed');
    expect(editComplete).toBeDefined();
    if (editComplete?.kind === 'edit.completed') {
      expect(editComplete.path).toBe('src/style.css');
      expect(editComplete.replacements).toEqual([
        {
          oldText: '--background: #ffffff;',
          newText: '--background: #09090b;',
        },
      ]);
      expect(parseEditReplacements(editComplete.codePreview)).toEqual([
        {
          oldText: '--background: #ffffff;',
          newText: '--background: #09090b;',
        },
      ]);
    }

    expect(events.find((e) => e.kind === 'delete_file')).toMatchObject({
      kind: 'delete_file',
      path: 'src/unused.ts',
    });

    const combinedProse = events
      .filter((e): e is Extract<ArtifactStreamEvent, { kind: 'prose' }> => e.kind === 'prose')
      .map((e) => e.delta)
      .join('');
    expect(combinedProse).toContain('count < 10 stays compact.');
    expect(combinedProse).toContain('Try dragging cards between swimlanes!');
    expect(combinedProse).not.toContain('<file');
    expect(combinedProse).not.toContain('<thinking');
    expect(combinedProse).not.toContain('Mapping Swimlanes');
    expect(events.some((e) => e.kind === 'unclosed_artifact')).toBe(false);
  });

  it('streams thinking + text tokens through runStreamingContentStep and createPrototypeModelSseStream when toolUseEnabled is false', async () => {
    const capturedParams: unknown[] = [];
    const mockContentClient: ChatContentStreamClient = {
      async generateContentStream(params) {
        capturedParams.push(params);
        async function* gen(): AsyncGenerator<GenerateContentResponse> {
          yield {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ thought: true, text: '**Planning layout**\nMapping swimlanes.' }],
                },
              },
            ],
          } as unknown as GenerateContentResponse;
          yield {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: '<prototype_title>Swimlane Board</prototype_title>\nReady.' }],
                },
              },
            ],
            usageMetadata: {
              promptTokenCount: 410,
              candidatesTokenCount: 95,
              thoughtsTokenCount: 32,
            },
          } as unknown as GenerateContentResponse;
        }
        return gen();
      },
    };

    const directThoughtDeltas: string[] = [];
    const directTextDeltas: string[] = [];
    const stepResult = await runStreamingContentStep({
      contentStreamClient: mockContentClient,
      model: 'gemini-3.8-flash',
      effort: 'medium',
      systemInstruction: 'Builder system prompt',
      contents: [{ role: 'user', text: 'Build a swimlane board' }],
      signal: new AbortController().signal,
      onThoughtDelta: ({ delta }) => {
        directThoughtDeltas.push(delta);
      },
      onTextDelta: (d) => {
        directTextDeltas.push(d);
      },
    });

    expect(directThoughtDeltas.join('')).toContain('Mapping swimlanes.');
    expect(directTextDeltas.join('')).toContain('<prototype_title>Swimlane Board</prototype_title>');
    expect(stepResult.usage).toEqual({
      promptTokens: 410,
      outputTokens: 95,
      reasoningTokens: 32,
    });

    const sseStream = createPrototypeModelSseStream({
      requestBody: {
        messages: [
          { role: 'system', text: 'System instructions' },
          { role: 'user', text: 'Build a swimlane board' },
        ],
        toolUseEnabled: false,
        model: 'gemini-3.8-flash',
        effort: 'medium',
      },
      defaultModel: 'gemini-4-argon',
      defaultEffort: 'high',
      signal: new AbortController().signal,
      contentStreamClient: mockContentClient,
    });

    const sseText = await new Response(sseStream).text();
    expect(sseText).toContain('"kind":"thinking"');
    expect(sseText).toContain('Mapping swimlanes.');
    expect(sseText).toContain('"kind":"text"');
    expect(sseText).toContain('"reasoningTokens":32');
    const lastParam = capturedParams.at(-1) as { model?: string };
    expect(lastParam.model).toBe('gemini-3.8-flash');
  });

  it('streams Vite helper files live, flushes coupled entry + Node public/ files atomically, streams <thinking> on low effort, and self-repairs compile errors', async () => {
    const { port, writeLog } = createWorkspacePort(
      starterRecordToPaths(buildNodeSqliteStarterFiles('Starter')),
    );
    const mutatedBatches: string[][] = [];
    let simulatedDiagError: string | null = null;

    const sandbox = createPrototypeRuntimeSandbox(port, {
      id: 'sbx_stream_1',
      diagnosticsSettleMs: 5,
      getPreviewDiagnostics: () => ({
        containerErrors: simulatedDiagError ? [simulatedDiagError] : [],
        previewErrors: [],
      }),
      onWorkspaceMutated: async (paths) => {
        mutatedBatches.push([...(paths ?? [])]);
      },
    });

    let callIndex = 0;
    const streamingModelClient: ModelClient = {
      id: 'mock-streaming-gemini',
      supportsTools: false,
      async *chat(_req: ModelRequest): AsyncIterable<ModelEvent> {
        callIndex += 1;
        if (callIndex === 1) {
          const pass1 = `<prototype_title>SQLite Kanban</prototype_title>
<thinking>
**Designing SQLite Kanban**
- Splitting shared helper, client UI, store, and HTTP server.
</thinking>
Building the SQLite kanban board.
<file path="src/kanban-helpers.mjs">
export const COLUMNS = ['todo', 'doing', 'done'];
</file>
<file path="public/index.html">
<!doctype html><html><head><title>Kanban</title></head><body><script type="module" src="./client.js"></script></body></html>
</file>
<file path="public/client.js">
console.log('client ready');
</file>
<file path="src/store.mjs">
export function listCards() { return []; }
</file>
<file path="server.mjs">
import { brokenImport } from './src/store.mjs';
</file>
Try adding a card!`;
          for (let i = 0; i < pass1.length; i += 17) {
            yield { kind: 'text', text: pass1.slice(i, i + 17) };
          }
          // Simulate server syntax/import error caught after Pass 1 flush
          simulatedDiagError =
            "SyntaxError: The requested module './src/store.mjs' does not provide an export named 'brokenImport'";
          yield { kind: 'usage', usage: { promptTokens: 300, outputTokens: 120 } };
          return;
        }

        // Pass 2: bounded streaming repair fixes server.mjs cleanly
        simulatedDiagError = null;
        yield {
          kind: 'text',
          text: `<thinking>
**Repairing import mismatch**
- Aligning server.mjs with listCards().
</thinking>
<file path="server.mjs">
import { listCards } from './src/store.mjs';
export const cards = listCards();
</file>
Fixed the store import and verified the live preview.`,
        };
        yield { kind: 'usage', usage: { promptTokens: 360, outputTokens: 60 } };
      },
    };

    const controller = createPrototypeAgentController({
      prototypeTitle: 'Starter',
      sandbox,
      modelClient: streamingModelClient,
    });

    const uiEvents: PrototypeAgentUiEvent[] = [];
    const outcome = await controller.runTurn('Build a SQLite kanban board', {
      onEvent: (ev) => uiEvents.push(ev),
    });

    expect(outcome.aborted).toBe(false);
    expect(outcome.errorMessage).toBeUndefined();
    expect(outcome.suggestedTitle).toBe('SQLite Kanban');
    expect(outcome.thoughtSummary?.text).toContain(
      'Splitting shared helper, client UI, store, and HTTP server.',
    );
    expect(outcome.turnTrace?.verificationPassed).toBe(true);
    expect(outcome.turnTrace?.repairAttempts).toBe(1);

    // Non-public helper `src/kanban-helpers.mjs` wrote immediately BEFORE `public/*` + `src/store.mjs` + `server.mjs` flushed atomically!
    expect(writeLog[0]).toBe('/workspace/src/kanban-helpers.mjs');
    expect(mutatedBatches[0]).toEqual(['src/kanban-helpers.mjs']);
    expect(mutatedBatches[1]).toEqual([
      'public/index.html',
      'public/client.js',
      'src/store.mjs',
      'server.mjs',
    ]);
    expect(port.readText('/workspace/public/index.html')).toContain(
      '__mdmediaPreviewErrorBridgeInstalled',
    );
    expect(port.readText('/workspace/server.mjs')).toContain(
      "import { listCards } from './src/store.mjs'",
    );

    expect(uiEvents.some((e) => e.type === 'thinking' && e.fullText.includes('Designing SQLite Kanban'))).toBe(
      true,
    );
    expect(uiEvents.some((e) => e.type === 'title.suggested' && e.title === 'SQLite Kanban')).toBe(
      true,
    );
    expect(uiEvents.some((e) => e.type === 'entry.flushed')).toBe(true);
    expect(uiEvents.some((e) => e.type === 'tool.progress')).toBe(true);
    expect(
      outcome.toolActivities.some(
        (item) =>
          item.label.includes('Wrote public/client.js') &&
          Boolean(item.details?.codePreview?.includes('client ready')),
      ),
    ).toBe(true);
    expect(outcome.toolActivities.some((item) => item.toolName === 'verify_preview')).toBe(true);
  });

  it('keeps full large CSS/JS files in <workspace_context>, strips internal preview bridge script, and aligns HTML <edit> matching', async () => {
    const rawHtml = [
      '<!doctype html>',
      '<html lang="en">',
      '  <head>',
      '    <meta charset="utf-8" />',
      '    <title>Kanban</title>',
      '  </head>',
      '  <body><div id="app"></div></body>',
      '</html>',
      '',
    ].join('\n');
    const bridgedHtml = ensurePreviewErrorBridgeInHtml('public/index.html', rawHtml);
    expect(bridgedHtml).toContain('__mdmediaPreviewErrorBridgeInstalled');
    expect(stripPreviewErrorBridgeFromHtml('public/index.html', bridgedHtml)).toBe(rawHtml);

    const longCss = `${'.card-rule { color: #fafafa; }\n'.repeat(350)}.footer-sentinel { border-top: 1px solid #27272a; }\n`;
    const longJs = `${'export const noopLine = true;\n'.repeat(700)}export const bottomSentinel = 'ready';\n`;

    const { port } = createWorkspacePort({
      ...starterRecordToPaths(buildNodeSqliteStarterFiles('Kanban')),
      '/workspace/public/index.html': bridgedHtml,
      '/workspace/public/styles.css': longCss,
      '/workspace/public/client.js': longJs,
    });
    const sandbox = createPrototypeRuntimeSandbox(port, { diagnosticsSettleMs: 1 });

    const contextXml = await buildSandboxWorkspaceContextXml(sandbox);
    expect(contextXml).not.toContain('__mdmediaPreviewErrorBridgeInstalled');
    expect(contextXml).not.toContain('/* ...truncated... */');
    expect(contextXml).toContain('.footer-sentinel');
    expect(contextXml).toContain("export const bottomSentinel = 'ready';");

    const applyTool = sandbox.tools.get('apply_workspace_changes');
    expect(applyTool).toBeDefined();
    const editRes = await applyTool!.execute(
      {
        edits: [
          {
            path: 'public/index.html',
            oldText: '  <head>\n    <meta charset="utf-8" />\n    <title>Kanban</title>',
            newText: '  <head>\n    <meta charset="utf-8" />\n    <title>Kanban Pro</title>',
          },
          {
            path: 'public/styles.css',
            oldText: '.footer-sentinel { border-top: 1px solid #27272a; }',
            newText: '.footer-sentinel { border-top: 2px solid #fafafa; }',
          },
          {
            path: 'public/client.js',
            oldText: "export const bottomSentinel = 'ready';",
            newText: "export const bottomSentinel = 'updated';",
          },
        ],
      },
      { cwd: '/workspace', fs: sandbox.fs, runtime: sandbox.runtime },
    );
    expect(editRes.ok).toBe(true);
    const updatedHtml = port.readText('/workspace/public/index.html');
    expect(updatedHtml).toContain('<title>Kanban Pro</title>');
    expect(updatedHtml).toContain('__mdmediaPreviewErrorBridgeInstalled');
    expect(port.readText('/workspace/public/styles.css')).toContain('border-top: 2px solid #fafafa');
    expect(port.readText('/workspace/public/client.js')).toContain("bottomSentinel = 'updated'");
  });
});
