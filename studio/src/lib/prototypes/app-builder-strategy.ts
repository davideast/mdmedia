/**
 * Phased `AgentStrategy` (`id: 'app-builder'`) for Studio Prototypes.
 *
 * Replaces open-ended ReAct discovery + single-file churn with three deterministic stages:
 * 1. **Stage 1 — Zero-Turn Workspace Context Injection**: Injects `<workspace_context>`
 *    (workspace file tree + key configuration/entry sources) into the leading system
 *    message so the model starts directly with complete architectural context.
 * 2. **Stage 2 — Atomic Batch Synthesis**: Dispatches `apply_workspace_changes` and
 *    sandbox tools (parallelizing read-only tools and serializing mutations) while
 *    emitting `@inbrowser/agent` `Tracer` timing events.
 * 3. **Stage 3 — Mandatory Compile & Live Preview Verification Gate -> Bounded Repair**:
 *    Verifies live preview diagnostics and root entry wiring before settling any turn
 *    that mutated the workspace. Premature completion prose is buffered and discarded
 *    if verification fails so rejected text never leaks into chat or session history.
 */

import {
  isParallelSafe,
  type AgentStrategy,
  type StrategyEvent,
  type StrategyRunInput,
  type ToolHandler,
  type ToolResult,
  type TurnDetails,
} from '@inbrowser/agent';
import type {
  ModelClient,
  ModelEvent,
  ModelMessage,
  ModelRequest,
  ModelUsage,
  ToolSpec,
} from '@inbrowser/model';
import type { Sandbox } from '@inbrowser/sandbox';
import type {
  PrototypeTurnToolActivity,
  PrototypeTurnToolActivityDetails,
} from '../prototype';
import {
  createArtifactStreamParser,
  type ArtifactStreamEvent,
} from './artifact-stream-parser';
import { isPrototypeUiDriverTool } from './preview-driver';
import { isPrototypePracticeTool } from './practice-bridge';
import {
  SHELL_COMMAND_NOT_FOUND_EXIT_CODE,
  type PreviewDiagnosticsSnapshot,
} from './runtime-sandbox';
import {
  NODE_SQLITE_STARTER_PLACEHOLDER_MARKER,
  stripPreviewErrorBridgeFromHtml,
  VITE_REACT_STARTER_PLACEHOLDER_MARKER,
} from './starter-template';

const IGNORED_DIRS = new Set(['node_modules', '.vite', '.git']);
const SKIPPED_CONTEXT_FILES = new Set(['package-lock.json']);
const KEY_WORKSPACE_FILES = [
  'package.json',
  'vite.config.mjs',
  'vite.config.ts',
  'vite.config.js',
  'server.mjs',
  'server.js',
  'src/store.mjs',
  'src/app-config.json',
  'public/index.html',
  'public/client.js',
  'public/styles.css',
  'index.html',
  'src/lib/utils.ts',
  'src/lib/studio.ts',
  'src/main.tsx',
  'src/main.jsx',
  'src/App.tsx',
  'src/App.jsx',
  'src/style.css',
  'src/index.css',
] as const;

const DEFERRED_COUPLED_ENTRY_PATHS = new Set([
  'package.json',
  'vite.config.mjs',
  'vite.config.ts',
  'vite.config.js',
  'index.html',
  'public/index.html',
  'src/main.tsx',
  'src/main.jsx',
  'src/App.tsx',
  'src/App.jsx',
  'server.mjs',
  'server.js',
  'index.js',
  'src/store.mjs',
]);

function shouldDeferArtifactFileWrite(relPath: string): boolean {
  return DEFERRED_COUPLED_ENTRY_PATHS.has(relPath) || relPath.startsWith('public/');
}

const MAX_CONTEXT_FILE_LIST = 140;
const MAX_SINGLE_KEY_FILE_CHARS = 40_000;
const MAX_CSS_KEY_FILE_CHARS = 20_000;
const MAX_TOTAL_KEY_FILES_CHARS = 120_000;
const MUTATING_TOOL_NAMES = new Set([
  'apply_workspace_changes',
  'write',
  'edit',
  'delete_file',
  'install_packages',
  'bash',
]);

export function isWorkspaceMutatingTool(toolName: string | null | undefined): boolean {
  return typeof toolName === 'string' && MUTATING_TOOL_NAMES.has(toolName);
}

export function didToolCallMutateWorkspace(
  toolName: string | null | undefined,
  result: Pick<ToolResult, 'ok' | 'data'>,
): boolean {
  if (!result.ok || !isWorkspaceMutatingTool(toolName)) {
    return false;
  }
  if (toolName === 'bash') {
    const exitCode = (result.data as { exitCode?: unknown } | undefined)?.exitCode;
    if (exitCode === SHELL_COMMAND_NOT_FOUND_EXIT_CODE) {
      return false;
    }
  }
  return true;
}

export interface WorkspaceVerificationResult {
  ok: boolean;
  issues: string[];
  previewDiagnostics?: PreviewDiagnosticsSnapshot;
}

export interface AppBuilderStrategyOptions {
  maxTurns?: number;
  maxRepairAttempts?: number;
  parallelDispatch?: boolean;
  workspaceRoot?: string;
  selectTools?: (tools: ReadonlyArray<ToolHandler>) => ReadonlyArray<ToolHandler>;
  buildWorkspaceContext?: (signal: AbortSignal) => Promise<string>;
  buildTurnContext?: (signal: AbortSignal) => Promise<string>;
  verifyWorkspace?: (info: {
    mutated: boolean;
    mutatedPaths: ReadonlyArray<string>;
    signal: AbortSignal;
  }) => Promise<WorkspaceVerificationResult>;
}

function toRelativeWorkspacePath(root: string, rawPath: string): string {
  const cleanRoot = root.replace(/\/+$/, '') || '/workspace';
  const clean = rawPath.trim().replace(/\/+/g, '/');
  if (clean.startsWith(`${cleanRoot}/`)) {
    return clean.slice(cleanRoot.length + 1);
  }
  return clean.replace(/^\/+/, '');
}

async function listWorkspaceRelativeFiles(
  sandbox: Sandbox,
  signal?: AbortSignal,
): Promise<string[]> {
  const root = sandbox.fs.root.replace(/\/+$/, '') || '/workspace';
  const collected: string[] = [];

  async function walk(dir: string): Promise<void> {
    if (signal?.aborted || collected.length >= MAX_CONTEXT_FILE_LIST) return;
    let dirents;
    try {
      dirents = await sandbox.fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dirents) {
      if (signal?.aborted || collected.length >= MAX_CONTEXT_FILE_LIST) return;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = dir === '/' ? `/${entry.name}` : `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        collected.push(toRelativeWorkspacePath(root, fullPath));
      }
    }
  }

  await walk(root);
  return collected.sort((a, b) => a.localeCompare(b));
}

export async function buildSandboxWorkspaceContextXml(
  sandbox: Sandbox,
  signal?: AbortSignal,
  options?: { includeKeyFiles?: boolean },
): Promise<string> {
  if (signal?.aborted) return '';
  const root = sandbox.fs.root.replace(/\/+$/, '') || '/workspace';
  const relFiles = await listWorkspaceRelativeFiles(sandbox, signal);
  if (relFiles.length === 0 || signal?.aborted) return '';

  const includeKeyFiles = options?.includeKeyFiles ?? true;
  const keyFileSections: string[] = [];

  if (includeKeyFiles) {
    const relFileSet = new Set(relFiles);
    const includedPaths = new Set<string>();
    let remainingBudget = MAX_TOTAL_KEY_FILES_CHARS;

    const prioritizedPaths = [
      ...KEY_WORKSPACE_FILES.filter((p) => relFileSet.has(p)),
      ...relFiles.filter((p) => !SKIPPED_CONTEXT_FILES.has(p)),
    ];

    for (const relPath of prioritizedPaths) {
      if (includedPaths.has(relPath) || remainingBudget <= 0 || signal?.aborted) continue;
      includedPaths.add(relPath);
      try {
        const rawContent = await sandbox.fs.promises.readFile(`${root}/${relPath}`, 'utf8');
        const content = stripPreviewErrorBridgeFromHtml(relPath, rawContent);
        const perFileCap = relPath.endsWith('.css')
          ? MAX_CSS_KEY_FILE_CHARS
          : MAX_SINGLE_KEY_FILE_CHARS;
        const sliceLimit = Math.min(perFileCap, remainingBudget);
        const truncated =
          content.length > sliceLimit
            ? `${content.slice(0, sliceLimit)}\n/* ...truncated... */`
            : content;
        remainingBudget -= truncated.length;
        keyFileSections.push(`<file path="${relPath}">\n${truncated.trimEnd()}\n</file>`);
      } catch {
        // Skip unreadable file
      }
    }
  }

  const lines: string[] = [
    '<workspace_context>',
    `<files root="${root}">`,
    ...relFiles.map((f) => `- ${f}`),
    '</files>',
  ];
  if (keyFileSections.length > 0) {
    lines.push('<key_files>', ...keyFileSections, '</key_files>');
  }
  if (includeKeyFiles) {
    lines.push(
      '<studio_runtime>',
      'Injected globals inside every preview iframe:',
      '- window.studio.ai.generate({ prompt, system?, json?, model? }) -> Promise<{ text, model }>. Models: gemini-4-hydrogen (default), gemini-3.5-flash-lite, gemini-4-neon. Combined prompt+system <= 16,000 chars, 30s timeout, 30 calls/min. No API key is needed or allowed.',
      '- window.studio.rpc.register(name, { description, params? }, handler) & window.studio.rpc.unregister(name). Built-in rpc.list is reserved; register a method for each main action and state reader with plain JSON return values (params <= 64 KB, result <= 256 KB).',
      '- window.studio.state.{get,set,delete,subscribe} persists app data across reloads and lets agents read/write it even when no tab is open (keys <= 64 chars matching /^[A-Za-z][A-Za-z0-9._-]{0,63}$/, JSON values <= 64 KB each, up to 128 keys, 120 writes/min). Store the app\'s main domain data here rather than localStorage.',
      'On Vite workspaces src/lib/studio.ts provides optional typed wrappers (`generateText`, `registerRpcMethod`, `unregisterRpcMethod`, `getStudioState`, `setStudioState`, `deleteStudioState`, `subscribeStudioState`, `useStudioState`).',
      '</studio_runtime>',
    );
  }
  lines.push('</workspace_context>');
  return lines.join('\n');
}

export async function verifySandboxWorkspaceBeforeSettle(
  sandbox: Sandbox,
  info: {
    mutated: boolean;
    mutatedPaths: ReadonlyArray<string>;
    signal: AbortSignal;
  },
  extraVerifyPreview?: (signal: AbortSignal) => Promise<PreviewDiagnosticsSnapshot | void>,
): Promise<WorkspaceVerificationResult> {
  if (!info.mutated || info.signal.aborted) {
    return { ok: true, issues: [] };
  }

  const root = sandbox.fs.root.replace(/\/+$/, '') || '/workspace';
  const issues: string[] = [];
  const collectedContainerErrors = new Set<string>();
  const collectedPreviewErrors = new Set<string>();

  const touchedSrcHelper = info.mutatedPaths.some(
    (p) =>
      p.startsWith('src/') &&
      p !== 'src/App.tsx' &&
      p !== 'src/App.jsx' &&
      p !== 'src/main.tsx' &&
      p !== 'src/main.jsx',
  );
  const touchedAppEntry =
    info.mutatedPaths.includes('src/App.tsx') || info.mutatedPaths.includes('src/App.jsx');

  if (touchedSrcHelper && !touchedAppEntry) {
    try {
      const appSource = await sandbox.fs.promises.readFile(`${root}/src/App.tsx`, 'utf8');
      if (appSource.includes(VITE_REACT_STARTER_PLACEHOLDER_MARKER)) {
        issues.push(
          'Entry file `src/App.tsx` still renders the starter counter placeholder instead of mounting your newly created `src/` components. Update `src/App.tsx` via `apply_workspace_changes` so the live preview renders the requested app.',
        );
      }
    } catch {
      // No src/App.tsx in non-React templates
    }
  }

  const touchedPublicAsset = info.mutatedPaths.some((p) => p.startsWith('public/'));
  const touchedNodeBackend =
    info.mutatedPaths.includes('server.mjs') ||
    info.mutatedPaths.includes('server.js') ||
    info.mutatedPaths.includes('src/store.mjs');

  if (touchedPublicAsset && !touchedNodeBackend) {
    try {
      const [serverSource, storeSource] = await Promise.all([
        sandbox.fs.promises.readFile(`${root}/server.mjs`, 'utf8'),
        sandbox.fs.promises.readFile(`${root}/src/store.mjs`, 'utf8'),
      ]);
      if (
        serverSource.includes('./src/store.mjs') &&
        storeSource.includes(NODE_SQLITE_STARTER_PLACEHOLDER_MARKER)
      ) {
        issues.push(
          'Frontend files under `public/` were updated, while `server.mjs` and `src/store.mjs` still serve the unmodified starter checklist backend. Update `server.mjs` and/or `src/store.mjs` so API routes and SQLite schema match the UI.',
        );
      }
    } catch {
      // Non-node-sqlite workspace
    }
  }

  // Static verification for Node HTTP workspaces (`public/index.html` without Vite `src/App.tsx`):
  // verify local `<script src>` / `<link rel="stylesheet" href>` assets exist under `public/` and
  // guard against accidental uncompiled JSX in browser `.js` files.
  const hasAppTsx = await sandbox.fs.promises
    .stat(`${root}/src/App.tsx`)
    .then(() => true)
    .catch(() => false);
  if (!hasAppTsx) {
    try {
      const publicIndexHtml = await sandbox.fs.promises.readFile(
        `${root}/public/index.html`,
        'utf8',
      );
      const scriptSrcRegex = /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;
      let match: RegExpExecArray | null;
      while ((match = scriptSrcRegex.exec(publicIndexHtml)) !== null) {
        const rawSrc = (match[1] ?? match[2] ?? '').trim();
        if (
          !rawSrc ||
          /^(?:https?:|data:|blob:|\/\/)/i.test(rawSrc) ||
          rawSrc.includes('__inbrowser') ||
          rawSrc.includes('preview-socket')
        ) {
          continue;
        }
        const cleanAsset = rawSrc
          .split(/[?#]/)[0]!
          .replace(/^\.\//, '')
          .replace(/^\/+/, '')
          .replace(/^public\/+/, '');
        if (!cleanAsset) continue;
        const assetPath = `${root}/public/${cleanAsset}`;
        try {
          const jsContent = await sandbox.fs.promises.readFile(assetPath, 'utf8');
          if (
            /\bfrom\s+['"]react['"]/.test(jsContent) ||
            /return\s*\(\s*<[A-Za-z]/.test(jsContent)
          ) {
            issues.push(
              `\`public/${cleanAsset}\` contains uncompiled JSX/React syntax, which throws \`SyntaxError: Unexpected token '<'\` in a Node HTTP workspace without Vite. Rewrite \`public/${cleanAsset}\` as valid plain browser JavaScript.`,
            );
          }
        } catch {
          issues.push(
            `\`public/index.html\` references \`<script src="${rawSrc}">\`, which was not found at \`public/${cleanAsset}\` (causing a 404 or HTML fallback \`Unexpected token '<'\` error). Create \`public/${cleanAsset}\` or fix the \`<script src>\` path and ensure \`server.mjs\` serves it with \`Content-Type: text/javascript\`.`,
          );
        }
      }
    } catch {
      // No public/index.html present
    }
  }

  try {
    const extraDiag = await extraVerifyPreview?.(info.signal);
    if (extraDiag) {
      for (const err of extraDiag.containerErrors) {
        if (err.trim()) {
          collectedContainerErrors.add(err.trim());
          issues.push(err.trim());
        }
      }
      for (const err of extraDiag.previewErrors) {
        if (err.trim()) {
          collectedPreviewErrors.add(err.trim());
          issues.push(err.trim());
        }
      }
    }
  } catch {
    // Non-fatal probe error
  }

  try {
    const diagRes = await sandbox.tools.run(
      'read_preview_diagnostics',
      {},
      { signal: info.signal },
    );
    const data = diagRes.data as Partial<PreviewDiagnosticsSnapshot> | undefined;
    if (Array.isArray(data?.containerErrors)) {
      for (const err of data.containerErrors) {
        if (typeof err === 'string' && err.trim()) {
          collectedContainerErrors.add(err.trim());
          issues.push(err.trim());
        }
      }
    }
    if (Array.isArray(data?.previewErrors)) {
      for (const err of data.previewErrors) {
        if (typeof err === 'string' && err.trim()) {
          collectedPreviewErrors.add(err.trim());
          issues.push(err.trim());
        }
      }
    }
  } catch {
    // Diagnostics tool unavailable
  }

  const deduped = [...new Set(issues)];
  return {
    ok: deduped.length === 0,
    issues: deduped,
    previewDiagnostics: {
      containerErrors: [...collectedContainerErrors],
      previewErrors: [...collectedPreviewErrors],
    },
  };
}

function recordMutatedPathsFromCall(
  root: string,
  toolName: string,
  rawArgs: unknown,
  result: ToolResult,
  targetSet: Set<string>,
): void {
  const args = rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, unknown>) : {};
  if (toolName === 'write' || toolName === 'edit') {
    if (typeof args.path === 'string' && args.path.trim()) {
      targetSet.add(toRelativeWorkspacePath(root, args.path));
    }
    return;
  }
  if (toolName === 'apply_workspace_changes') {
    const data =
      result.data && typeof result.data === 'object'
        ? (result.data as { written?: unknown; edited?: unknown })
        : undefined;
    if (Array.isArray(data?.written)) {
      for (const p of data.written) {
        if (typeof p === 'string') targetSet.add(toRelativeWorkspacePath(root, p));
      }
    }
    if (Array.isArray(data?.edited)) {
      for (const p of data.edited) {
        if (typeof p === 'string') targetSet.add(toRelativeWorkspacePath(root, p));
      }
    }
    if (Array.isArray(args.writes)) {
      for (const item of args.writes) {
        const path = (item as { path?: unknown } | undefined)?.path;
        if (typeof path === 'string') targetSet.add(toRelativeWorkspacePath(root, path));
      }
    }
    if (Array.isArray(args.edits)) {
      for (const item of args.edits) {
        const path = (item as { path?: unknown } | undefined)?.path;
        if (typeof path === 'string') targetSet.add(toRelativeWorkspacePath(root, path));
      }
    }
  }
}

function formatVerificationRepairPrompt(
  issues: ReadonlyArray<string>,
  attempt: number,
  maxAttempts: number,
): string {
  return [
    `<verification_failed attempt="${attempt}" max_attempts="${maxAttempts}">`,
    'Live preview verification detected the following compile or runtime issue(s) before completion:',
    ...issues.map((issue, idx) => `${idx + 1}. ${issue}`),
    '',
    'Fix all reported issues now using `apply_workspace_changes` (or `edit`/`write`), ensure the root entry (`src/App.tsx` or `server.mjs`) compiles and renders cleanly without missing imports or unsupported packages (use `window.studio.ai.generate(...)` for AI features instead of SDK/API keys), and then summarize the verified app concisely.',
    '</verification_failed>',
  ].join('\n');
}

function formatArtifactStreamRepairPrompt(
  issues: ReadonlyArray<string>,
  attempt: number,
  maxAttempts: number,
): string {
  return [
    `<verification_failed attempt="${attempt}" max_attempts="${maxAttempts}">`,
    'Live preview verification detected the following compile or runtime issue(s) after applying your workspace changes:',
    ...issues.map((issue, idx) => `${idx + 1}. ${issue}`),
    '',
    'Emit targeted `<edit path="..."><search>...</search><replace>...</replace></edit>` or complete `<file path="...">...</file>` blocks now to fix every issue above (refer to the updated `<workspace_context>` in the system prompt for current file contents; use `window.studio.ai.generate(...)` for AI features instead of SDK/API keys). Ensure the root entry (`src/App.tsx` or `server.mjs`) compiles and renders cleanly with zero missing imports or unsupported packages, followed by one concise sentence confirming the fix.',
    '</verification_failed>',
  ].join('\n');
}

export interface StreamingArtifactActivityStartPayload {
  callId: string;
  toolName: string;
  label: string;
  details?: PrototypeTurnToolActivityDetails;
}

export interface StreamingArtifactActivityProgressPayload {
  callId: string;
  label: string;
  details?: PrototypeTurnToolActivityDetails;
}

export interface StreamingArtifactActivityFinishPayload {
  activity: PrototypeTurnToolActivity;
}

function buildInitialMessages(
  input: StrategyRunInput,
  workspaceContextXml: string,
  turnContextXml = '',
): ModelMessage[] {
  const systemText = workspaceContextXml
    ? `${input.systemPrompt}\n\n${workspaceContextXml}`
    : input.systemPrompt;

  const out: ModelMessage[] = [{ role: 'system', text: systemText }];
  for (const m of input.history) {
    if (m.role === 'system') continue;
    if (m.role === 'assistant') {
      const tc =
        m.toolCalls?.map((c) => ({
          id: c.id,
          name: c.name,
          args: safeParseJson(c.argsJson),
          ...(c.signature ? { signature: c.signature } : {}),
        })) ?? [];
      out.push({
        role: 'assistant',
        text: m.text,
        ...(tc.length > 0 ? { toolCalls: tc } : {}),
      });
      for (const c of m.toolCalls ?? []) {
        if (c.resultJson !== undefined) {
          out.push({
            role: 'tool',
            toolCallId: c.id,
            name: c.name,
            resultJson: c.resultJson,
            text: '',
          });
        }
      }
    } else {
      out.push({ role: m.role, text: m.text });
    }
  }
  const userText = turnContextXml ? `${input.prompt}\n\n${turnContextXml}` : input.prompt;
  out.push({ role: 'user', text: userText });
  return out;
}

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function safeSerializableResult(value: ToolResult, toolName?: string): unknown {
  if (isPrototypeUiDriverTool(toolName) && !isPrototypePracticeTool(toolName)) {
    return { ok: value.ok, summary: value.summary };
  }
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return { ok: value.ok, summary: value.summary };
  }
}

function getLatestStepUsageFromClient(client: ModelClient): ModelUsage | null {
  const candidate = client as { getLatestStepUsage?: () => ModelUsage | null };
  return typeof candidate.getLatestStepUsage === 'function'
    ? candidate.getLatestStepUsage()
    : null;
}

export function createAppBuilderStrategy(
  options: AppBuilderStrategyOptions = {},
): AgentStrategy {
  const maxTurns = options.maxTurns ?? 32;
  const maxRepairAttempts = Math.max(0, options.maxRepairAttempts ?? 2);
  const parallelDispatch = options.parallelDispatch ?? true;
  const workspaceRoot = options.workspaceRoot ?? '/workspace';

  return {
    id: 'app-builder',
    async *run(input: StrategyRunInput, signal: AbortSignal): AsyncIterable<StrategyEvent> {
      if (signal.aborted) {
        yield { kind: 'error', message: 'aborted' };
        return;
      }

      const [workspaceContextXml, turnContextXml] = await Promise.all([
        options.buildWorkspaceContext
          ? options.buildWorkspaceContext(signal).catch(() => '')
          : Promise.resolve(''),
        options.buildTurnContext
          ? options.buildTurnContext(signal).catch(() => '')
          : Promise.resolve(''),
      ]);
      if (signal.aborted) {
        yield { kind: 'error', message: 'aborted' };
        return;
      }

      const messages = buildInitialMessages(input, workspaceContextXml, turnContextXml);
      const turnDetails: TurnDetails = { requestedModel: input.llm.id };
      const mutatedPathsThisTurn = new Set<string>();
      let mutatedWorkspaceThisTurn = false;
      let repairAttempts = 0;

      const accumulatedUsage = {
        promptTokens: 0,
        outputTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
        hasCached: false,
        hasReasoning: false,
      };

      for (let turn = 0; turn < maxTurns; turn++) {
        if (signal.aborted) {
          yield { kind: 'error', message: 'aborted' };
          return;
        }

        const activeToolList = options.selectTools
          ? options.selectTools(input.toolList)
          : input.toolList;
        const activeToolNames = new Set(activeToolList.map((h) => h.name));

        const toolDecls = activeToolList.map((h) => ({
          name: h.name,
          description: h.description,
          parameters: h.parameters as unknown,
        }));
        const tools: ToolSpec[] = toolDecls.map((t) => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          },
        }));

        const chatRequest: ModelRequest = {
          messages,
          tools,
          toolUseEnabled: tools.length > 0 && input.llm.supportsTools,
        };
        if (input.reasoningEffort !== undefined && input.reasoningEffort !== null) {
          chatRequest.reasoningEffort = input.reasoningEffort;
        }

        const turnIdForReq = input.turnId ?? 'turn-anon';
        const requestId = `${turnIdForReq}#${turn}`;

        // Fast Real-Time Artifact Streaming path (`supportsTools === false`):
        // Streams thoughts, plan prose, and `<file>` / `<edit>` / `<delete_file>` / `<install_packages>`
        // directly from `models.generateContentStream` without JSON tool-call buffering.
        if (!input.llm.supportsTools) {
          const streamRequest: ModelRequest = {
            messages,
            tools: [],
            toolUseEnabled: false,
          };
          if (input.reasoningEffort !== undefined && input.reasoningEffort !== null) {
            streamRequest.reasoningEffort = input.reasoningEffort;
          }

          if (input.tracer) {
            input.tracer.emit({
              kind: 'llm_request',
              data: {
                requestId,
                turnId: turnIdForReq,
                iteration: turn,
                ts: Date.now(),
                systemPrompt: messages[0]?.text ?? input.systemPrompt,
                messages: messages.map((m) => ({ ...m })),
                tools: [],
                llm: { id: input.llm.id, supportsTools: false },
              },
            });
          }

          const parser = createArtifactStreamParser(`${turnIdForReq}_s${turn}`);
          let stepRawText = '';
          let stepProseText = '';
          let stepThinking = '';
          let sawNativeThought = false;
          let stepUsage: ModelUsage | undefined;
          let emittedProseInPass = false;

          const deferredEntryWrites: Array<{
            callId: string;
            path: string;
            content: string;
            lineCount: number;
          }> = [];
          const deferredEdits: Array<{
            callId: string;
            path: string;
            replacements: Array<{ oldText: string; newText: string }>;
            lineCount: number;
            codePreview: string;
          }> = [];
          const deferredDeletes: Array<{ callId: string; path: string }> = [];
          let deferredPackages: {
            callId: string;
            packages: string[];
            devPackages: string[];
          } | null = null;
          const unclosedArtifacts: Array<{ tagName: string; path?: string }> = [];
          const recordedStepOps: string[] = [];
          const stepToolErrors: Array<{ toolName: string; summary: string; error: string }> = [];

          const handleArtifactEvents = async function* (
            artEvents: ReadonlyArray<ArtifactStreamEvent>,
          ): AsyncGenerator<StrategyEvent> {
            for (const artEv of artEvents) {
              if (artEv.kind === 'prose') {
                if (!emittedProseInPass && turn > 0 && artEv.delta.trim().length > 0) {
                  yield { kind: 'text', chunk: '\n\n' };
                  emittedProseInPass = true;
                } else if (artEv.delta.trim().length > 0) {
                  emittedProseInPass = true;
                }
                stepProseText += artEv.delta;
                yield { kind: 'text', chunk: artEv.delta };
              } else if (artEv.kind === 'thinking') {
                if (!sawNativeThought && artEv.delta) {
                  stepThinking += artEv.delta;
                  yield { kind: 'thinking', chunk: artEv.delta };
                }
              } else if (artEv.kind === 'title') {
                yield {
                  kind: 'custom',
                  name: 'artifact_title',
                  data: { title: artEv.title },
                };
              } else if (artEv.kind === 'install_packages') {
                const allNames = [...artEv.packages, ...artEv.devPackages];
                const joined = allNames.join(', ').slice(0, 56);
                if (deferredPackages) {
                  deferredPackages.packages.push(...artEv.packages);
                  deferredPackages.devPackages.push(...artEv.devPackages);
                } else {
                  deferredPackages = {
                    callId: artEv.callId,
                    packages: [...artEv.packages],
                    devPackages: [...artEv.devPackages],
                  };
                  yield {
                    kind: 'custom',
                    name: 'artifact_activity_started',
                    data: {
                      callId: artEv.callId,
                      toolName: 'install_packages',
                      label: `Installing ${joined || 'packages'}…`,
                      details: {
                        operation: 'install',
                        codePreview: allNames.join('\n'),
                      },
                    } satisfies StreamingArtifactActivityStartPayload,
                  };
                }
              } else if (artEv.kind === 'file.started') {
                yield {
                  kind: 'custom',
                  name: 'artifact_activity_started',
                  data: {
                    callId: artEv.callId,
                    toolName: 'write',
                    label: `Writing ${artEv.path}…`,
                    details: {
                      path: artEv.path,
                      operation: 'write',
                    },
                  } satisfies StreamingArtifactActivityStartPayload,
                };
              } else if (artEv.kind === 'file.progress') {
                yield {
                  kind: 'custom',
                  name: 'artifact_activity_progress',
                  data: {
                    callId: artEv.callId,
                    label: `Writing ${artEv.path} · ${artEv.lineCount} line${artEv.lineCount === 1 ? '' : 's'}…`,
                    details: {
                      path: artEv.path,
                      operation: 'write',
                      lineCount: artEv.lineCount,
                      codePreview: artEv.codePreview,
                    },
                  } satisfies StreamingArtifactActivityProgressPayload,
                };
              } else if (artEv.kind === 'file.completed') {
                recordedStepOps.push(`write:${artEv.path}`);
                const shouldDefer =
                  shouldDeferArtifactFileWrite(artEv.path) || deferredPackages !== null;
                if (shouldDefer) {
                  deferredEntryWrites.push({
                    callId: artEv.callId,
                    path: artEv.path,
                    content: artEv.content,
                    lineCount: artEv.lineCount,
                  });
                  yield {
                    kind: 'custom',
                    name: 'artifact_activity_progress',
                    data: {
                      callId: artEv.callId,
                      label: `Prepared ${artEv.path} · ${artEv.lineCount} line${artEv.lineCount === 1 ? '' : 's'}`,
                      details: {
                        path: artEv.path,
                        operation: 'write',
                        lineCount: artEv.lineCount,
                        codePreview: artEv.content.slice(0, 6_000),
                      },
                    } satisfies StreamingArtifactActivityProgressPayload,
                  };
                } else {
                  const writeRes = await input.tools.execute(
                    {
                      id: artEv.callId,
                      name: 'write',
                      args: { path: artEv.path, content: artEv.content },
                    },
                    input.toolContext(),
                  );
                  if (writeRes.ok) {
                    mutatedWorkspaceThisTurn = true;
                    mutatedPathsThisTurn.add(artEv.path);
                  } else {
                    const rawWriteErr = (writeRes as { error?: unknown }).error;
                    const errDetail =
                      typeof rawWriteErr === 'string' ? rawWriteErr : writeRes.summary;
                    stepToolErrors.push({
                      toolName: 'write',
                      summary: writeRes.summary,
                      error: errDetail,
                    });
                  }
                  yield {
                    kind: 'custom',
                    name: 'artifact_activity_finished',
                    data: {
                      activity: {
                        callId: artEv.callId,
                        toolName: 'write',
                        label: writeRes.ok
                          ? `Wrote ${artEv.path} · ${artEv.lineCount} line${artEv.lineCount === 1 ? '' : 's'}`
                          : `Failed writing ${artEv.path}`,
                        ok: writeRes.ok,
                        summary: writeRes.summary,
                        details: {
                          path: artEv.path,
                          operation: 'write',
                          lineCount: artEv.lineCount,
                          codePreview: artEv.content.slice(0, 6_000),
                          ...(!writeRes.ok ? { diagnostics: [writeRes.summary] } : {}),
                        },
                      },
                    } satisfies StreamingArtifactActivityFinishPayload,
                  };
                }
              } else if (artEv.kind === 'edit.started') {
                yield {
                  kind: 'custom',
                  name: 'artifact_activity_started',
                  data: {
                    callId: artEv.callId,
                    toolName: 'edit',
                    label: `Editing ${artEv.path}…`,
                    details: {
                      path: artEv.path,
                      operation: 'edit',
                    },
                  } satisfies StreamingArtifactActivityStartPayload,
                };
              } else if (artEv.kind === 'edit.progress') {
                yield {
                  kind: 'custom',
                  name: 'artifact_activity_progress',
                  data: {
                    callId: artEv.callId,
                    label: `Editing ${artEv.path} · ${artEv.lineCount} line${artEv.lineCount === 1 ? '' : 's'}…`,
                    details: {
                      path: artEv.path,
                      operation: 'edit',
                      lineCount: artEv.lineCount,
                      codePreview: artEv.codePreview,
                    },
                  } satisfies StreamingArtifactActivityProgressPayload,
                };
              } else if (artEv.kind === 'edit.completed') {
                recordedStepOps.push(`edit:${artEv.path}`);
                deferredEdits.push({
                  callId: artEv.callId,
                  path: artEv.path,
                  replacements: artEv.replacements,
                  lineCount: artEv.lineCount,
                  codePreview: artEv.codePreview,
                });
              } else if (artEv.kind === 'delete_file') {
                recordedStepOps.push(`delete:${artEv.path}`);
                deferredDeletes.push({
                  callId: artEv.callId,
                  path: artEv.path,
                });
                yield {
                  kind: 'custom',
                  name: 'artifact_activity_started',
                  data: {
                    callId: artEv.callId,
                    toolName: 'delete_file',
                    label: `Deleting ${artEv.path}…`,
                    details: {
                      path: artEv.path,
                      operation: 'delete',
                    },
                  } satisfies StreamingArtifactActivityStartPayload,
                };
              } else if (artEv.kind === 'unclosed_artifact') {
                unclosedArtifacts.push({
                  tagName: artEv.tagName,
                  ...(artEv.path ? { path: artEv.path } : {}),
                });
              }
            }
          };

          for await (const ev of input.llm.chat(streamRequest, signal) as AsyncIterable<ModelEvent>) {
            if (ev.kind === 'thinking') {
              sawNativeThought = true;
              stepThinking += ev.text;
              yield { kind: 'thinking', chunk: ev.text };
            } else if (ev.kind === 'text') {
              stepRawText += ev.text;
              for await (const outEv of handleArtifactEvents(parser.push(ev.text))) {
                yield outEv;
              }
            } else if (ev.kind === 'usage') {
              stepUsage = ev.usage;
            } else if (ev.kind === 'error') {
              yield ev as Extract<StrategyEvent, { kind: 'error' }>;
              return;
            }
          }

          for await (const outEv of handleArtifactEvents(parser.finish())) {
            yield outEv;
          }

          const resolvedStepUsage = getLatestStepUsageFromClient(input.llm) ?? stepUsage;
          if (resolvedStepUsage) {
            accumulatedUsage.promptTokens += resolvedStepUsage.promptTokens ?? 0;
            accumulatedUsage.outputTokens += resolvedStepUsage.outputTokens ?? 0;
            if (resolvedStepUsage.cachedTokens !== undefined) {
              accumulatedUsage.cachedTokens += resolvedStepUsage.cachedTokens;
              accumulatedUsage.hasCached = true;
            }
            if (resolvedStepUsage.reasoningTokens !== undefined) {
              accumulatedUsage.reasoningTokens += resolvedStepUsage.reasoningTokens;
              accumulatedUsage.hasReasoning = true;
            }
          }

          if (input.tracer) {
            input.tracer.emit({
              kind: 'llm_response',
              data: {
                requestId,
                ts: Date.now(),
                text: stepProseText,
                thinking: stepThinking,
                toolCalls: recordedStepOps.map((op, idx) => ({
                  id: `${requestId}_op_${idx}`,
                  name: op,
                  args: {},
                })),
                ...(resolvedStepUsage
                  ? {
                      usage: {
                        promptTokens: resolvedStepUsage.promptTokens,
                        outputTokens: resolvedStepUsage.outputTokens,
                        ...(resolvedStepUsage.cachedTokens !== undefined
                          ? { cachedTokens: resolvedStepUsage.cachedTokens }
                          : {}),
                        ...(resolvedStepUsage.reasoningTokens !== undefined
                          ? { reasoningTokens: resolvedStepUsage.reasoningTokens }
                          : {}),
                      },
                    }
                  : {}),
              },
            });
          }

          // Flush deferred packages + coupled entry files + edits + deletes atomically
          const flushIssues: string[] = [];
          for (const unclosed of unclosedArtifacts) {
            flushIssues.push(
              `Model output ended with an unclosed <${unclosed.tagName}${unclosed.path ? ` path="${unclosed.path}"` : ''}> tag. Emit the complete closed <file> block.`,
            );
          }

          for (const editItem of deferredEdits) {
            if (editItem.replacements.length === 0) {
              flushIssues.push(
                `<edit path="${editItem.path}"> did not contain valid <search>...</search><replace>...</replace> blocks. Re-emit using exact <search>/<replace> tags or a full <file path="${editItem.path}"> block.`,
              );
            }
          }

          const validEdits = deferredEdits.flatMap((item) =>
            item.replacements.map((rep) => ({
              path: item.path,
              oldText: rep.oldText,
              newText: rep.newText,
            })),
          );

          const hasDeferredBatch =
            deferredPackages !== null ||
            deferredEntryWrites.length > 0 ||
            validEdits.length > 0 ||
            deferredDeletes.length > 0;

          if (hasDeferredBatch && !signal.aborted) {
            const batchArgs: Record<string, unknown> = {};
            const pkgSpec = deferredPackages as {
              callId: string;
              packages: string[];
              devPackages: string[];
            } | null;
            if (pkgSpec) {
              if (pkgSpec.packages.length > 0) batchArgs.packages = pkgSpec.packages;
              if (pkgSpec.devPackages.length > 0) batchArgs.devPackages = pkgSpec.devPackages;
            }
            if (deferredEntryWrites.length > 0) {
              batchArgs.writes = deferredEntryWrites.map((w) => ({
                path: w.path,
                content: w.content,
              }));
            }
            if (validEdits.length > 0) {
              batchArgs.edits = validEdits;
            }
            if (deferredDeletes.length > 0) {
              batchArgs.deletes = deferredDeletes.map((d) => d.path);
            }

            const batchRes = await input.tools.execute(
              {
                id: `${requestId}_flush`,
                name: 'apply_workspace_changes',
                args: batchArgs,
              },
              input.toolContext(),
            );

            const rawBatchErr = (batchRes as { error?: unknown }).error;
            const errMessage =
              !batchRes.ok && typeof rawBatchErr === 'string'
                ? rawBatchErr
                : batchRes.summary;

            if (!batchRes.ok) {
              flushIssues.push(`Workspace apply failed: ${errMessage}`);
              stepToolErrors.push({
                toolName: 'apply_workspace_changes',
                summary: batchRes.summary,
                error: errMessage,
              });
            } else {
              mutatedWorkspaceThisTurn = true;
              for (const w of deferredEntryWrites) mutatedPathsThisTurn.add(w.path);
              for (const e of deferredEdits) {
                if (e.replacements.length > 0) mutatedPathsThisTurn.add(e.path);
              }
              for (const d of deferredDeletes) mutatedPathsThisTurn.add(d.path);
            }

            if (pkgSpec) {
              const allNames = [...pkgSpec.packages, ...pkgSpec.devPackages];
              yield {
                kind: 'custom',
                name: 'artifact_activity_finished',
                data: {
                  activity: {
                    callId: pkgSpec.callId,
                    toolName: 'install_packages',
                    label: batchRes.ok
                      ? `Installed ${allNames.join(', ').slice(0, 56)}`
                      : `Package install failed`,
                    ok: batchRes.ok,
                    summary: batchRes.summary,
                    details: {
                      operation: 'install',
                      codePreview: allNames.join('\n'),
                      ...(!batchRes.ok ? { diagnostics: [errMessage] } : {}),
                    },
                  },
                } satisfies StreamingArtifactActivityFinishPayload,
              };
            }

            for (const w of deferredEntryWrites) {
              yield {
                kind: 'custom',
                name: 'artifact_activity_finished',
                data: {
                  activity: {
                    callId: w.callId,
                    toolName: 'write',
                    label: batchRes.ok
                      ? `Wrote ${w.path} · ${w.lineCount} line${w.lineCount === 1 ? '' : 's'}`
                      : `Failed writing ${w.path}`,
                    ok: batchRes.ok,
                    summary: batchRes.summary,
                    details: {
                      path: w.path,
                      operation: 'write',
                      lineCount: w.lineCount,
                      codePreview: w.content.slice(0, 6_000),
                      ...(!batchRes.ok ? { diagnostics: [errMessage] } : {}),
                    },
                  },
                } satisfies StreamingArtifactActivityFinishPayload,
              };
            }

            for (const e of deferredEdits) {
              const editValid = e.replacements.length > 0 && batchRes.ok;
              yield {
                kind: 'custom',
                name: 'artifact_activity_finished',
                data: {
                  activity: {
                    callId: e.callId,
                    toolName: 'edit',
                    label: editValid
                      ? `Edited ${e.path} (${e.replacements.length} change${e.replacements.length === 1 ? '' : 's'})`
                      : `Failed editing ${e.path}`,
                    ok: editValid,
                    summary: editValid ? `Edited ${e.path}` : errMessage,
                    details: {
                      path: e.path,
                      operation: 'edit',
                      lineCount: e.lineCount,
                      codePreview: e.codePreview,
                      ...(!editValid ? { diagnostics: [errMessage] } : {}),
                    },
                  },
                } satisfies StreamingArtifactActivityFinishPayload,
              };
            }

            for (const d of deferredDeletes) {
              yield {
                kind: 'custom',
                name: 'artifact_activity_finished',
                data: {
                  activity: {
                    callId: d.callId,
                    toolName: 'delete_file',
                    label: batchRes.ok ? `Deleted ${d.path}` : `Failed deleting ${d.path}`,
                    ok: batchRes.ok,
                    summary: batchRes.summary,
                    details: {
                      path: d.path,
                      operation: 'delete',
                    },
                  },
                } satisfies StreamingArtifactActivityFinishPayload,
              };
            }

            if (batchRes.ok && (deferredEntryWrites.length > 0 || validEdits.length > 0)) {
              yield {
                kind: 'custom',
                name: 'artifact_entry_flushed',
                data: { paths: [...mutatedPathsThisTurn] },
              };
            }
          } else if (mutatedWorkspaceThisTurn) {
            yield {
              kind: 'custom',
              name: 'artifact_entry_flushed',
              data: { paths: [...mutatedPathsThisTurn] },
            };
          }

          if (input.tracer) {
            input.tracer.emit({
              kind: 'turn_dispatch_complete',
              data: {
                requestId,
                turnId: turnIdForReq,
                iteration: turn,
                ts: Date.now(),
                toolCallCount: recordedStepOps.length,
              },
            });
          }

          if (stepToolErrors.length > 0) {
            yield {
              kind: 'custom',
              name: 'artifact_step_errors',
              data: { requestId, errors: stepToolErrors },
            };
          }

          if (signal.aborted) {
            yield { kind: 'error', message: 'aborted' };
            return;
          }

          // Catch missing `<file>` blocks if workspace is still on starter placeholder for a build prompt
          if (
            !mutatedWorkspaceThisTurn &&
            flushIssues.length === 0 &&
            input.history.length === 0 &&
            /\b(?:build|create|make|design|implement|replace|turn|prototype)\b/i.test(input.prompt) &&
            (workspaceContextXml.includes(VITE_REACT_STARTER_PLACEHOLDER_MARKER) ||
              workspaceContextXml.includes(NODE_SQLITE_STARTER_PLACEHOLDER_MARKER))
          ) {
            flushIssues.push(
              'No `<file path="...">` or `<edit path="...">` tags were emitted, leaving the unbuilt starter placeholder intact. Emit complete `<file path="...">...</file>` blocks for the requested application (including `src/App.tsx` or `server.mjs`).',
            );
          }

          const shouldVerify = mutatedWorkspaceThisTurn || flushIssues.length > 0;
          const verifyCallId = `${requestId}_verify`;

          if (shouldVerify) {
            yield {
              kind: 'custom',
              name: 'artifact_activity_started',
              data: {
                callId: verifyCallId,
                toolName: 'verify_preview',
                label: 'Verifying live preview…',
                details: { operation: 'verify' },
              } satisfies StreamingArtifactActivityStartPayload,
            };
          }

          const baseVerification =
            shouldVerify && options.verifyWorkspace
              ? await options.verifyWorkspace({
                  mutated: mutatedWorkspaceThisTurn,
                  mutatedPaths: [...mutatedPathsThisTurn],
                  signal,
                })
              : { ok: true, issues: [] };

          if (signal.aborted) {
            yield { kind: 'error', message: 'aborted' };
            return;
          }

          const combinedIssues = [...new Set([...flushIssues, ...baseVerification.issues])];
          const verificationOk = combinedIssues.length === 0 && baseVerification.ok;

          if (shouldVerify) {
            yield {
              kind: 'custom',
              name: 'artifact_activity_finished',
              data: {
                activity: {
                  callId: verifyCallId,
                  toolName: 'verify_preview',
                  label: verificationOk
                    ? 'Verified live preview'
                    : `Preview check found ${combinedIssues.length} issue${combinedIssues.length === 1 ? '' : 's'}`,
                  ok: verificationOk,
                  summary: verificationOk
                    ? 'Preview healthy (0 build or runtime errors)'
                    : combinedIssues.join('; '),
                  details: {
                    operation: 'verify',
                    diagnostics: verificationOk
                      ? ['Container stderr: clean', 'Live preview DOM & console: 0 errors']
                      : combinedIssues,
                  },
                },
              } satisfies StreamingArtifactActivityFinishPayload,
            };
          }

          if (!verificationOk && repairAttempts < maxRepairAttempts && turn + 1 < maxTurns) {
            repairAttempts += 1;
            yield {
              kind: 'custom',
              name: 'app_builder_repair',
              data: {
                attempt: repairAttempts,
                issues: combinedIssues,
              },
            };
            yield {
              kind: 'thinking',
              chunk: `\n**Repairing preview diagnostic (${repairAttempts}/${maxRepairAttempts})**\n${combinedIssues.map((i) => `- ${i}`).join('\n')}\n`,
            };

            if (options.buildWorkspaceContext) {
              const refreshedXml = await options.buildWorkspaceContext(signal).catch(() => '');
              if (refreshedXml && messages[0]?.role === 'system') {
                messages[0] = {
                  role: 'system',
                  text: `${input.systemPrompt}\n\n${refreshedXml}`,
                };
              }
            }

            const compactAttemptSummary = [
              stepProseText.trim(),
              recordedStepOps.length > 0 ? `[Applied: ${recordedStepOps.join(', ')}]` : '',
            ]
              .filter(Boolean)
              .join('\n');

            messages.push({
              role: 'assistant',
              text: compactAttemptSummary || stepRawText.slice(0, 1200) || 'Attempted workspace update.',
            });
            messages.push({
              role: 'user',
              text: formatArtifactStreamRepairPrompt(
                combinedIssues,
                repairAttempts,
                maxRepairAttempts,
              ),
            });
            continue;
          }

          yield {
            kind: 'custom',
            name: 'app_builder_verification',
            data: {
              verificationPassed: verificationOk,
              mutatedWorkspace: mutatedWorkspaceThisTurn,
              repairAttempts,
              issues: combinedIssues,
              ...(baseVerification.previewDiagnostics
                ? { previewDiagnostics: baseVerification.previewDiagnostics }
                : {}),
            },
          };

          const finalUsage: ModelUsage = {
            promptTokens: accumulatedUsage.promptTokens,
            outputTokens: accumulatedUsage.outputTokens,
            ...(accumulatedUsage.hasCached
              ? { cachedTokens: accumulatedUsage.cachedTokens }
              : {}),
            ...(accumulatedUsage.hasReasoning
              ? { reasoningTokens: accumulatedUsage.reasoningTokens }
              : {}),
          };
          yield {
            kind: 'turn_complete',
            usage: finalUsage,
            details: turnDetails,
          };
          return;
        }

        if (input.tracer) {
          input.tracer.emit({
            kind: 'llm_request',
            data: {
              requestId,
              turnId: turnIdForReq,
              iteration: turn,
              ts: Date.now(),
              systemPrompt: messages[0]?.text ?? input.systemPrompt,
              messages: messages.map((m) => ({ ...m })),
              tools: toolDecls.map((t) => ({ ...t })),
              llm: { id: input.llm.id, supportsTools: input.llm.supportsTools },
            },
          });
        }

        const pendingToolCalls: Array<{
          id: string;
          name: string;
          args: unknown;
          signature?: string;
        }> = [];
        const stepTextChunks: string[] = [];
        let stepAssistantText = '';
        let stepThinking = '';
        let stepUsage: ModelUsage | undefined;

        for await (const ev of input.llm.chat(chatRequest, signal) as AsyncIterable<ModelEvent>) {
          if (ev.kind === 'text') {
            stepAssistantText += ev.text;
            stepTextChunks.push(ev.text);
          } else if (ev.kind === 'thinking') {
            stepThinking += ev.text;
            yield { kind: 'thinking', chunk: ev.text };
          } else if (ev.kind === 'tool_call') {
            pendingToolCalls.push({
              id: ev.id,
              name: ev.name,
              args: ev.args,
              ...(ev.signature ? { signature: ev.signature } : {}),
            });
            yield {
              kind: 'tool_call',
              id: ev.id,
              name: ev.name,
              args: ev.args,
              ...(ev.signature ? { signature: ev.signature } : {}),
            };
          } else if (ev.kind === 'usage') {
            stepUsage = ev.usage;
          } else if (ev.kind === 'error') {
            yield ev as Extract<StrategyEvent, { kind: 'error' }>;
            return;
          }
        }

        const resolvedStepUsage = getLatestStepUsageFromClient(input.llm) ?? stepUsage;
        if (resolvedStepUsage) {
          accumulatedUsage.promptTokens += resolvedStepUsage.promptTokens ?? 0;
          accumulatedUsage.outputTokens += resolvedStepUsage.outputTokens ?? 0;
          if (resolvedStepUsage.cachedTokens !== undefined) {
            accumulatedUsage.cachedTokens += resolvedStepUsage.cachedTokens;
            accumulatedUsage.hasCached = true;
          }
          if (resolvedStepUsage.reasoningTokens !== undefined) {
            accumulatedUsage.reasoningTokens += resolvedStepUsage.reasoningTokens;
            accumulatedUsage.hasReasoning = true;
          }
        }

        if (input.tracer) {
          input.tracer.emit({
            kind: 'llm_response',
            data: {
              requestId,
              ts: Date.now(),
              text: stepAssistantText,
              thinking: stepThinking,
              toolCalls: pendingToolCalls.map((tc) => ({
                id: tc.id,
                name: tc.name,
                args: tc.args,
                ...(tc.signature ? { signature: tc.signature } : {}),
              })),
              ...(resolvedStepUsage
                ? {
                    usage: {
                      promptTokens: resolvedStepUsage.promptTokens,
                      outputTokens: resolvedStepUsage.outputTokens,
                      ...(resolvedStepUsage.cachedTokens !== undefined
                        ? { cachedTokens: resolvedStepUsage.cachedTokens }
                        : {}),
                      ...(resolvedStepUsage.reasoningTokens !== undefined
                        ? { reasoningTokens: resolvedStepUsage.reasoningTokens }
                        : {}),
                      ...(resolvedStepUsage.costUsd !== undefined
                        ? { costUsd: resolvedStepUsage.costUsd }
                        : {}),
                    },
                  }
                : {}),
            },
          });
        }

        // Candidate completion: run Stage 3 verification gate before emitting text or settling.
        if (pendingToolCalls.length === 0) {
          const verification = options.verifyWorkspace
            ? await options.verifyWorkspace({
                mutated: mutatedWorkspaceThisTurn,
                mutatedPaths: [...mutatedPathsThisTurn],
                signal,
              })
            : { ok: true, issues: [] };

          if (signal.aborted) {
            yield { kind: 'error', message: 'aborted' };
            return;
          }

          if (!verification.ok && repairAttempts < maxRepairAttempts && turn + 1 < maxTurns) {
            repairAttempts += 1;
            yield {
              kind: 'custom',
              name: 'app_builder_repair',
              data: {
                attempt: repairAttempts,
                issues: verification.issues,
              },
            };
            yield {
              kind: 'thinking',
              chunk: `\n**Repairing preview diagnostic (${repairAttempts}/${maxRepairAttempts})**\n`,
            };
            messages.push({
              role: 'assistant',
              text: stepAssistantText,
            });
            messages.push({
              role: 'user',
              text: formatVerificationRepairPrompt(
                verification.issues,
                repairAttempts,
                maxRepairAttempts,
              ),
            });
            continue;
          }

          yield {
            kind: 'custom',
            name: 'app_builder_verification',
            data: {
              verificationPassed: verification.ok,
              mutatedWorkspace: mutatedWorkspaceThisTurn,
              repairAttempts,
              issues: verification.issues,
              ...(verification.previewDiagnostics
                ? { previewDiagnostics: verification.previewDiagnostics }
                : {}),
            },
          };

          for (const chunk of stepTextChunks) {
            yield { kind: 'text', chunk };
          }

          const finalUsage: ModelUsage = {
            promptTokens: accumulatedUsage.promptTokens,
            outputTokens: accumulatedUsage.outputTokens,
            ...(accumulatedUsage.hasCached
              ? { cachedTokens: accumulatedUsage.cachedTokens }
              : {}),
            ...(accumulatedUsage.hasReasoning
              ? { reasoningTokens: accumulatedUsage.reasoningTokens }
              : {}),
          };
          yield {
            kind: 'turn_complete',
            usage: finalUsage,
            details: turnDetails,
          };
          return;
        }

        // Stage 2: Tool execution
        messages.push({
          role: 'assistant',
          text: stepAssistantText,
          toolCalls: pendingToolCalls.map((tc) => ({
            id: tc.id,
            name: tc.name,
            args: tc.args,
            ...(tc.signature ? { signature: tc.signature } : {}),
          })),
        });

        const executeScopedTool = async (call: {
          id: string;
          name: string;
          args: unknown;
        }): Promise<ToolResult> => {
          if (!activeToolNames.has(call.name)) {
            return {
              ok: false,
              summary: `Tool "${call.name}" is unavailable in this mode (UI interaction and read-only inspection only).`,
            };
          }
          return input.tools.execute(
            { id: call.id, name: call.name, args: call.args },
            input.toolContext(),
          );
        };

        const results: ToolResult[] = new Array(pendingToolCalls.length);
        if (parallelDispatch) {
          const handlersByName = new Map<string, ToolHandler>();
          for (const h of activeToolList) handlersByName.set(h.name, h);
          const parallelIndices: number[] = [];
          const sequentialIndices: number[] = [];
          for (let i = 0; i < pendingToolCalls.length; i++) {
            const call = pendingToolCalls[i]!;
            const handler = handlersByName.get(call.name);
            if (handler && isParallelSafe(handler)) {
              parallelIndices.push(i);
            } else {
              sequentialIndices.push(i);
            }
          }

          if (parallelIndices.length > 0) {
            await Promise.all(
              parallelIndices.map(async (i) => {
                const call = pendingToolCalls[i]!;
                results[i] = await executeScopedTool(call);
              }),
            );
          }

          for (const i of sequentialIndices) {
            if (signal.aborted) {
              yield { kind: 'error', message: 'aborted' };
              return;
            }
            const call = pendingToolCalls[i]!;
            results[i] = await executeScopedTool(call);
          }
        } else {
          for (let i = 0; i < pendingToolCalls.length; i++) {
            if (signal.aborted) {
              yield { kind: 'error', message: 'aborted' };
              return;
            }
            const call = pendingToolCalls[i]!;
            results[i] = await executeScopedTool(call);
          }
        }

        for (let i = 0; i < pendingToolCalls.length; i++) {
          const call = pendingToolCalls[i]!;
          const result = results[i]!;
          if (didToolCallMutateWorkspace(call.name, result)) {
            mutatedWorkspaceThisTurn = true;
            recordMutatedPathsFromCall(
              workspaceRoot,
              call.name,
              call.args,
              result,
              mutatedPathsThisTurn,
            );
          }
          yield { kind: 'tool_result', id: call.id, result };
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            name: call.name,
            resultJson: JSON.stringify(safeSerializableResult(result, call.name)),
            text: '',
          });
        }

        if (input.tracer) {
          input.tracer.emit({
            kind: 'turn_dispatch_complete',
            data: {
              requestId,
              turnId: turnIdForReq,
              iteration: turn,
              ts: Date.now(),
              toolCallCount: pendingToolCalls.length,
            },
          });
        }
      }

      yield {
        kind: 'error',
        message: `app-builder: exceeded maxTurns (${maxTurns}) without settling`,
      };
    },
  };
}
