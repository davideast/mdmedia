/**
 * Browser-side Prototype Builder Agent controller powered by `@inbrowser/agent`
 * (`createAgentSession` + `createAppBuilderStrategy` + `Tracer`) and `@inbrowser/sandbox`.
 *
 * Pure browser/shared module (no server SDK imports).
 */

import {
  createAgentSession,
  createMetricsCollector,
  type AgentSession,
  type ChatMessage as AgentChatMessage,
  type SandboxObserver,
  type TraceEvent,
  type Tracer,
} from '@inbrowser/agent';
import { createSandboxAgentTools } from '@inbrowser/agent/sandbox';
import type { PageDriver } from '@inbrowser/driver';
import type { ModelClient } from '@inbrowser/model';
import type { Sandbox, SandboxCheckpoint } from '@inbrowser/sandbox';
import { extractThoughtHeadline } from '../chat/thought-headline';
import { runPreDriveRecon } from './drive-recon';
import type { PracticePreviewBridge } from './practice-bridge';
import {
  runPrototypePracticeTurn,
  type PracticeJournalStorePort,
} from './practice-mode';
import { isPrototypeUiDriverTool } from './preview-driver';
import type {
  PrototypeResolvedExecutionMode,
  PrototypeTurnExecutionMode,
  PrototypeTurnRecord,
  PrototypeTurnStepTrace,
  PrototypeTurnThoughtSummary,
  PrototypeTurnToolActivityDetails,
  PrototypeTurnToolErrorTrace,
  PrototypeTurnTrace,
} from '../prototype';
import {
  buildSandboxWorkspaceContextXml,
  createAppBuilderStrategy,
  didToolCallMutateWorkspace,
  isWorkspaceMutatingTool,
  verifySandboxWorkspaceBeforeSettle,
  type StreamingArtifactActivityFinishPayload,
  type StreamingArtifactActivityProgressPayload,
  type StreamingArtifactActivityStartPayload,
} from './app-builder-strategy';
import { countSourceLines } from './artifact-stream-parser';
import type { PreviewDiagnosticsSnapshot } from './runtime-sandbox';
import { VITE_REACT_ENTRY_PORT } from './starter-template';

export interface PrototypeToolActivityItem {
  callId: string;
  toolName: string;
  label: string;
  ok: boolean;
  summary: string;
  details?: PrototypeTurnToolActivityDetails;
}

export type PrototypeAgentUiEvent =
  | { type: 'turn.started'; turnId: string }
  | {
      type: 'thinking';
      turnId: string;
      headline: string;
      delta: string;
      fullText: string;
    }
  | {
      type: 'title.suggested';
      turnId: string;
      title: string;
    }
  | {
      type: 'entry.flushed';
      turnId: string;
      paths: string[];
    }
  | {
      type: 'tool.started';
      turnId: string;
      callId: string;
      toolName: string;
      label: string;
      details?: PrototypeTurnToolActivityDetails;
    }
  | {
      type: 'tool.progress';
      turnId: string;
      callId: string;
      label: string;
      details?: PrototypeTurnToolActivityDetails;
    }
  | {
      type: 'tool.finished';
      turnId: string;
      activity: PrototypeToolActivityItem;
    }
  | { type: 'text'; turnId: string; delta: string }
  | { type: 'checkpoint.created'; turnId: string; checkpoint: SandboxCheckpoint }
  | { type: 'error'; turnId?: string; message: string }
  | { type: 'completed'; turnId: string };

export type PrototypeCancelReason = 'user' | 'dispose';

export interface PrototypeTurnRunOutcome {
  aborted: boolean;
  cancelReason: PrototypeCancelReason | null;
  turnId: string;
  assistantText: string;
  suggestedTitle?: string | null;
  thoughtSummary: PrototypeTurnThoughtSummary | null;
  toolActivities: PrototypeToolActivityItem[];
  mutatedWorkspace: boolean;
  turnTrace?: PrototypeTurnTrace;
  checkpoint: SandboxCheckpoint | null;
  errorMessage?: string;
}

export function shouldPersistPrototypeTurnOutcome(
  outcome: Pick<PrototypeTurnRunOutcome, 'cancelReason'>,
  options?: { unmounted?: boolean },
): boolean {
  return !options?.unmounted && outcome.cancelReason !== 'dispose';
}

export type PrototypeHistoryEntry = {
  role: 'user' | 'assistant';
  text: string;
  createdAt?: number;
};

export function turnsToHistoryEntries(
  items: ReadonlyArray<PrototypeTurnRecord>,
): PrototypeHistoryEntry[] {
  const out: PrototypeHistoryEntry[] = [];
  for (const item of items) {
    if (item.status !== 'completed' || item.slashCommand) continue;
    const trimmedAssistant = item.assistantText?.trim() ?? '';
    const activities = item.toolActivities ?? [];
    if (!trimmedAssistant && activities.length === 0) {
      continue;
    }
    const fallbackAssistant =
      activities.length === 1 && activities[0]?.label
        ? `${activities[0].label.replace(/[.!?]+$/, '')}.`
        : `Completed ${activities.length} tool action${activities.length === 1 ? '' : 's'}.`;
    out.push(
      { role: 'user', text: item.userPrompt, createdAt: item.createdAt },
      {
        role: 'assistant',
        text: trimmedAssistant || fallbackAssistant,
        createdAt: item.updatedAt,
      },
    );
  }
  return out;
}

export type PrototypeControllerModelClient = ModelClient & {
  setSupportsTools?: (enabled: boolean) => void;
  setDriveMode?: (enabled: boolean) => void;
  setLastInteractionId?: (interactionId: string | null) => void;
  getLatestStepUsage?: () => unknown;
  getModelConfig?: () => { model: string; effort: string };
  runDriveRecon?: (input: {
    systemPrompt: string;
    userPrompt: string;
    signal: AbortSignal;
  }) => Promise<string>;
};

export interface CreatePrototypeAgentControllerOptions {
  prototypeId?: string;
  prototypeTitle: string;
  sandbox: Sandbox;
  modelClient: PrototypeControllerModelClient;
  previewDriver?: PageDriver;
  practiceBridge?: PracticePreviewBridge;
  practiceJournalStore?: PracticeJournalStorePort;
  initialHistory?: ReadonlyArray<PrototypeHistoryEntry>;
  observer?: SandboxObserver;
  maxTurns?: number;
  maxRepairAttempts?: number;
  verifyPreview?: (signal: AbortSignal) => Promise<PreviewDiagnosticsSnapshot | void>;
}

export const PROTOTYPE_DRIVE_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'ui_observe',
  'ui_act',
  'ui_capture',
  'ui_eval',
  'ui_sense',
  'ui_run_policy',
  'read',
  'grep',
  'ls',
  'find',
  'read_preview_diagnostics',
]);

export interface PrototypeAgentController {
  readonly session: AgentSession;
  runTurn(
    prompt: string,
    options?: {
      mode?: PrototypeResolvedExecutionMode;
      drive?: boolean;
      signal?: AbortSignal;
      onEvent?: (event: PrototypeAgentUiEvent) => void;
    },
  ): Promise<PrototypeTurnRunOutcome>;
  resetHistory(entries: ReadonlyArray<PrototypeHistoryEntry>): void;
  cancel(reason?: PrototypeCancelReason): void;
}

export interface ResolvePrototypeTurnExecutionModeInput {
  prompt: string;
  requestedMode?: PrototypeTurnExecutionMode | null;
  hasBuiltApp: boolean;
  urlAgentMode?: string | null;
}

export function parsePrototypeUrlAgentMode(
  raw: string | null | undefined,
): PrototypeResolvedExecutionMode | null {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'practice') return 'practice';
  if (normalized === 'tools' || normalized === 'agent') return 'agent';
  if (normalized === 'stream') return 'stream';
  return null;
}

const PURE_AUTHORING_LEAD_RE =
  /^\s*(?:add|create|build|implement|style|design|redesign|make|change|update|modify|refactor|fix|replace|rename|remove|delete|support|wire|allow|enable)\b/i;

const PRACTICE_INTENT_RE = new RegExp(
  [
    String.raw`\b(?:ui_sense|ui_run_policy)\b`,
    String.raw`^\s*play\b(?!\s+(?:button|icon|toggle|audio|video|track|clip)\b)`,
    String.raw`\bplay\s+(?:the\s+|this\s+|a\s+|my\s+)?(?:[a-z0-9_-]+\s+){0,3}(?:game|course|level|runner|run)\b`,
    String.raw`\bpractice(?:\s+(?:playing|running|surviving|beating|clearing|the|this|until|mode)\b|\s*$)`,
    String.raw`\b(?:survive|stay\s+alive)(?:\s+(?:for|at\s+least|over|in|on|the|until|>=?|\d)|\s*$)`,
    String.raw`\b(?:beat|clear)\s+(?:the\s+(?:game|course|level|run)\b|(?:at\s+least\s+|over\s+|>=?\s*)?\d+\s+(?:spans?|seconds?|secs?|levels?|stages?|obstacles?)\b)`,
    String.raw`\blearn\s+(?:from\s+(?:your\s+|its\s+)?(?:mistakes|failures|deaths|attempts)|to\s+(?:play|survive|beat))\b`,
  ].join('|'),
  'i',
);

export function isPrototypePracticePrompt(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (!trimmed) return false;
  if (PURE_AUTHORING_LEAD_RE.test(trimmed)) return false;
  return PRACTICE_INTENT_RE.test(trimmed);
}

const STRONG_AGENT_DRIVE_INTENT_RE = new RegExp(
  [
    String.raw`\b(?:ui_observe|ui_act|ui_capture)\b`,
    String.raw`\b(?:smoke[- ]?test|interact\s+with|walk\s+through|reproduce\s+(?:the\s+|in\s+)|use\s+the\s+(?:live|running|rendered)\s+(?:app|prototype|ui|preview))\b`,
    String.raw`\bverify\s+(?:in\s+the\s+(?:ui|preview)|by\s+clicking|that\s+clicking|the\s+live\b)`,
    String.raw`\b(?:observe\s+the\b|inspect\s+the\s+(?:live|rendered|ui|preview|dom|screen)\b|what(?:'s|\s+is)\s+(?:currently\s+)?(?:on\s+screen|rendered|visible|showing)\b)`,
    String.raw`\b(?:screenshot|screen\s*shot|capture\s+(?:a\s+|the\s+)?(?:screen|preview|frame|image|video)|take\s+a\s+(?:picture|snapshot)|start\s+recording|stop\s+recording|record\s+(?:a\s+|the\s+)?(?:video|clip|interaction|demo|preview))\b`,
  ].join('|'),
  'i',
);

const DIRECT_UI_INTERACTION_RE = new RegExp(
  [
    String.raw`\b(?:click|tap|double[- ]click|hover\s+over|type\s+.+\s+into|type\s+into|fill(?:\s+in|\s+out|\s+"|\s+'|\s+the\b)|press\s+(?:enter|escape|tab|space|the\b)|scroll\s+(?:to|down|up|into)|select\s+.+\s+from)\b`,
    String.raw`\b(?:drive|use\s+the\s+(?:app|prototype|ui|board|form))\b`,
    String.raw`\btest\s+(?:the\b|out\b|whether\b|if\b|that\b|adding\b|creating\b|submitting\b|filtering\b|clicking\b|editing\b|deleting\b|toggling\b|dragging\b)`,
    String.raw`\btry\s+(?:adding\b|creating\b|clicking\b|submitting\b|typing\b|filling\b|filtering\b|toggling\b|opening\b|switching\b|using\b)`,
  ].join('|'),
  'i',
);

export function resolvePrototypeTurnExecutionMode(
  input: ResolvePrototypeTurnExecutionModeInput,
): PrototypeResolvedExecutionMode {
  if (input.requestedMode === 'practice') return 'practice';
  if (input.requestedMode === 'stream') return 'stream';

  const parsedUrlMode = parsePrototypeUrlAgentMode(input.urlAgentMode);
  if (parsedUrlMode === 'practice' || parsedUrlMode === 'stream') {
    return parsedUrlMode;
  }

  if (input.hasBuiltApp && isPrototypePracticePrompt(input.prompt)) {
    return 'practice';
  }

  if (input.requestedMode === 'agent') return 'agent';
  if (parsedUrlMode) {
    return parsedUrlMode;
  }

  if (!input.hasBuiltApp) {
    return 'stream';
  }

  if (STRONG_AGENT_DRIVE_INTENT_RE.test(input.prompt)) {
    return 'agent';
  }

  if (PURE_AUTHORING_LEAD_RE.test(input.prompt)) {
    return 'stream';
  }

  return DIRECT_UI_INTERACTION_RE.test(input.prompt) ? 'agent' : 'stream';
}

export interface ResolvedPrototypeTurnPlan {
  mode: PrototypeResolvedExecutionMode;
  drive: boolean;
  practice?: boolean;
}

export function resolvePrototypeTurnPlan(
  input: ResolvePrototypeTurnExecutionModeInput,
): ResolvedPrototypeTurnPlan {
  const mode = resolvePrototypeTurnExecutionMode(input);
  if (mode === 'practice') {
    return { mode: 'practice', drive: true, practice: true };
  }
  if (mode !== 'agent') {
    return { mode, drive: false };
  }
  const naturalModeWithoutUrlOverride = input.urlAgentMode
    ? resolvePrototypeTurnExecutionMode({
        prompt: input.prompt,
        requestedMode: input.requestedMode,
        hasBuiltApp: input.hasBuiltApp,
      })
    : mode;
  const isToolsBuildOverride =
    input.urlAgentMode?.trim().toLowerCase() === 'tools' &&
    input.requestedMode !== 'agent' &&
    naturalModeWithoutUrlOverride === 'stream';
  return {
    mode,
    drive: !isToolsBuildOverride,
  };
}

function shortenPath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '/workspace';
  return raw.replace(/^\/workspace\/?/, '') || '/workspace';
}

function summarizePackageArgs(rec: Record<string, unknown>, runningVerb: string, doneVerb: string): {
  running: string;
  done: string;
} {
  const added = Array.isArray(rec.packages) ? rec.packages.map(String) : [];
  const removed = Array.isArray(rec.remove) ? rec.remove.map(String) : [];
  if (added.length === 0 && removed.length > 0) {
    const names = removed.join(', ').slice(0, 48);
    return { running: `Removing ${names}`, done: `Removed ${names}` };
  }
  const names = (added.length > 0 ? added.join(', ') : 'packages').slice(0, 48);
  return { running: `${runningVerb} ${names}`, done: `${doneVerb} ${names}` };
}

type ToolLabelFormatter = {
  running: (rec: Record<string, unknown>) => string;
  finished: (rec: Record<string, unknown>) => string;
};

function summarizeWorkspaceBatchArgs(
  rec: Record<string, unknown>,
  mixedVerb: string,
  directVerb: string,
): string {
  const writes = Array.isArray(rec.writes) ? rec.writes : [];
  const edits = Array.isArray(rec.edits) ? rec.edits : [];
  const deletes = Array.isArray(rec.deletes) ? rec.deletes : [];
  const fileCount = writes.length + edits.length + deletes.length;
  const pkgCount =
    (Array.isArray(rec.packages) ? rec.packages.length : 0) +
    (Array.isArray(rec.devPackages) ? rec.devPackages.length : 0);
  if (fileCount > 0 && pkgCount > 0) {
    return `${mixedVerb} ${fileCount} file${fileCount === 1 ? '' : 's'} + ${pkgCount} package${pkgCount === 1 ? '' : 's'}`;
  }
  if (fileCount === 1) {
    const first = (writes[0] ?? edits[0]) as { path?: unknown } | undefined;
    const singlePath =
      first?.path ?? (typeof deletes[0] === 'string' ? deletes[0] : '/workspace');
    return `${directVerb} ${shortenPath(singlePath)}`;
  }
  if (fileCount > 1) {
    return `${directVerb} ${fileCount} workspace files`;
  }
  if (pkgCount > 0) {
    return `${directVerb} ${pkgCount} package${pkgCount === 1 ? '' : 's'}`;
  }
  return `${directVerb} workspace changes`;
}

const TOOL_LABEL_DESCRIPTORS: Readonly<Record<string, ToolLabelFormatter>> = {
  apply_workspace_changes: {
    running: (rec) =>
      summarizeWorkspaceBatchArgs(rec, 'Applying changes to', 'Applying changes to'),
    finished: (rec) =>
      summarizeWorkspaceBatchArgs(rec, 'Applied changes to', 'Updated'),
  },
  read: {
    running: (rec) => `Reading ${shortenPath(rec.path)}`,
    finished: (rec) => `Read ${shortenPath(rec.path)}`,
  },
  write: {
    running: (rec) => `Writing ${shortenPath(rec.path)}`,
    finished: (rec) => `Wrote ${shortenPath(rec.path)}`,
  },
  edit: {
    running: (rec) => `Editing ${shortenPath(rec.path)}`,
    finished: (rec) => `Edited ${shortenPath(rec.path)}`,
  },
  ls: {
    running: (rec) => `Listing ${shortenPath(rec.path)}`,
    finished: (rec) => `Listed ${shortenPath(rec.path)}`,
  },
  grep: {
    running: (rec) => `Searching for "${String(rec.query ?? '').slice(0, 32)}"`,
    finished: (rec) => `Searched "${String(rec.query ?? '').slice(0, 32)}"`,
  },
  find: {
    running: (rec) => `Finding "${String(rec.query ?? '').slice(0, 32)}"`,
    finished: (rec) => `Located files matching "${String(rec.query ?? '').slice(0, 32)}"`,
  },
  bash: {
    running: (rec) => `Running ${String(rec.command ?? 'command').slice(0, 48)}`,
    finished: (rec) => `Ran ${String(rec.command ?? 'command').slice(0, 48)}`,
  },
  install_packages: {
    running: (rec) => summarizePackageArgs(rec, 'Installing', 'Installed').running,
    finished: (rec) => summarizePackageArgs(rec, 'Installing', 'Installed').done,
  },
  read_preview_diagnostics: {
    running: () => 'Checking live preview diagnostics',
    finished: () => 'Verified live preview',
  },
  drive_recon: {
    running: () => 'Mapping live UI',
    finished: () => 'Mapped live UI',
  },
  ui_observe: {
    running: () => 'Observing live preview UI',
    finished: () => 'Observed live preview UI',
  },
  ui_act: {
    running: (rec) => `Interacting with live preview${summarizeUiActSteps(rec)}`,
    finished: (rec) => `Interacted with live preview${summarizeUiActSteps(rec)}`,
  },
  ui_capture: {
    running: (rec) => summarizeUiCaptureLabel(rec, 'running'),
    finished: (rec) => summarizeUiCaptureLabel(rec, 'finished'),
  },
  ui_eval: {
    running: () => 'Evaluating in live preview',
    finished: () => 'Evaluated in live preview',
  },
  ui_sense: {
    running: () => 'Sensing live preview state',
    finished: () => 'Sensed live preview state',
  },
  ui_run_policy: {
    running: () => 'Running practice policy',
    finished: () => 'Completed practice policy run',
  },
};

function summarizeUiActSteps(rec: Record<string, unknown>): string {
  const steps = Array.isArray(rec.steps) ? rec.steps : [];
  if (steps.length === 0) return '';
  if (steps.length <= 3) {
    const kinds = steps
      .map((s) =>
        s && typeof s === 'object' && typeof (s as { kind?: unknown }).kind === 'string'
          ? (s as { kind: string }).kind
          : null,
      )
      .filter((k): k is string => Boolean(k));
    if (kinds.length > 0) {
      return ` (${kinds.join(' → ')})`;
    }
  }
  return ` (${steps.length} steps)`;
}

function summarizeUiCaptureLabel(
  rec: Record<string, unknown>,
  phase: 'running' | 'finished',
): string {
  if (rec.mode === 'start_recording') {
    return phase === 'running' ? 'Starting preview recording' : 'Started preview recording';
  }
  if (rec.mode === 'stop_recording') {
    return phase === 'running' ? 'Stopping preview recording' : 'Saved preview recording';
  }
  return phase === 'running' ? 'Capturing live preview' : 'Captured live preview';
}

export function formatPrototypeToolRunningLabel(toolName: string, args: unknown): string {
  const rec = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  return TOOL_LABEL_DESCRIPTORS[toolName]?.running(rec) ?? `Running ${toolName}`;
}

export function formatPrototypeToolFinishedLabel(
  toolName: string,
  args: unknown,
  ok: boolean,
): string {
  if (!ok) {
    return `${toolName} reported an issue`;
  }
  const rec = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
  return TOOL_LABEL_DESCRIPTORS[toolName]?.finished(rec) ?? `Completed ${toolName}`;
}

export const DEFAULT_PROTOTYPE_MAX_TURNS = 32;

export function buildPrototypeBuilderSystemPrompt(
  prototypeTitle: string,
  options?: { artifactStream?: boolean },
): string {
  const artifactStream = options?.artifactStream ?? false;

  if (artifactStream) {
    return [
      `You are the Studio Prototype Builder creating "${prototypeTitle}" inside an isolated in-browser Node container (/workspace).`,
      `A live server is ALREADY running on port ${VITE_REACT_ENTRY_PORT} and connected to the user's main preview stage (either the Vite + React + Tailwind/shadcn starter when vite is in package.json, or the zero-install Node HTTP + node:sqlite + SSE starter in server.mjs).`,
      'Real-Time Streaming Artifact Protocol (CRITICAL — DO NOT wrap files in markdown code fences and DO NOT output JSON tool calls):',
      '1. All current workspace files and entry points are injected automatically in `<workspace_context>`. Start immediately with:',
      '   - On initial builds (or if the title is generic), emit `<prototype_title>Concise 2-4 Word App Name</prototype_title>` on the very first line.',
      '   - Immediately emit a brief `<thinking>` block (under 80 words) with a bold headline and 2-4 bullets mapping out your module layout, data model, and visual interactions:\n     <thinking>\n     **Designing Component & State Architecture**\n     - ...\n     </thinking>',
      '   - A crisp 1-2 sentence build plan in plain markdown explaining what you are creating or updating.',
      '   - Stream every workspace mutation using unescaped XML artifact tags (never wrap file contents in ``` fences and never include the literal string `</file>` inside code):',
      '     • Full file create/overwrite:\n       <file path="src/components/Board.tsx">\n       ...raw TypeScript/JS/CSS/HTML source...\n       </file>',
      '     • Surgical search-and-replace edit on an existing file (preferred for small follow-up changes):\n       <edit path="src/App.tsx">\n       <search>\n       exact existing lines\n       </search>\n       <replace>\n       updated lines\n       </replace>\n       </edit>',
      '     • Delete an obsolete file: `<delete_file path="src/old.ts" />`',
      '     • Add a pure-JS npm package ONLY when genuinely needed: `<install_packages packages="pkgA" />` (Studio syncs v3 `package-lock.json` automatically; never emit `<file path="package-lock.json">`).',
      '   - Order helper modules (`src/types/*`, `src/components/*`, `public/*`, `src/store.mjs`) BEFORE the root entry (`src/App.tsx` or `server.mjs`).',
      '   - End with 2-3 concise bullet points telling the user what they can try in the live preview (never paste source code into conversational prose).',
      '2. Pre-bundled Vite + Tailwind + shadcn stack: in Vite workspaces (`vite` in `package.json`), `react`, `react-dom`, `lucide-react`, `clsx`, `tailwind-merge`, `class-variance-authority`, `@twind/core`, and `@twind/preset-tailwind` are ALREADY installed in `node_modules`, `@/` resolves to `/workspace/src`, `src/lib/utils.ts` exports `cn(...)`, and `src/main.tsx` activates Tailwind utility classes + shadcn semantic theme tokens (`bg-background`, `text-foreground`, `bg-card`, `text-card-foreground`, `text-muted-foreground`, `border-border`, `bg-primary`, `text-primary-foreground`, `bg-secondary`, `bg-accent`, `bg-destructive`, etc.). Do NOT emit `<install_packages>` for any of these. When building a dark-mode or custom-palette theme, update the CSS custom properties in `src/style.css` (or set explicit Tailwind palette classes like `bg-zinc-950 text-zinc-100 border-zinc-800`) so `bg-background`/`bg-card` match the requested theme.',
      '3. Pure-JS browser runtime rule: packages with npm lifecycle scripts (`preinstall`/`install`/`postinstall`/`prepare`) or native Rust/C++ addons (`@tailwindcss/vite`, `tailwindcss`, `@tailwindcss/oxide`, `postcss-selector-parser`, `lightningcss`, `@swc/*`, `@radix-ui/*`, `better-sqlite3`, `@dnd-kit/*`) are rejected or unnecessary. Never run `npx` or `node -e`. When asked for **shadcn** or **Tailwind**, build clean accessible shadcn UI primitives (`Button`, `Card`, `Input`, `Badge`, `Dialog`, `Tabs`) directly in `src/components/ui/` using `cn` from `@/lib/utils` and `lucide-react` icons, and use native HTML5 Drag-and-Drop or pointer state for drag-and-drop interactions.',
      '4. Node HTTP + `node:sqlite` workspace rules (when `vite` is NOT in `package.json`):',
      '   - There is NO JSX or TypeScript compiler in Node HTTP workspaces: keep all browser logic in `public/client.js` (do not split `public/` into extra JS modules) and write valid plain browser JavaScript (`document.*` + `fetch("./api/...")` + `EventSource("./events")`, NEVER JSX `<div ...>` syntax).',
      '   - Put all JSON endpoints under `/api/...`, normalize `PREVIEW_BASE` in `server.mjs`, serve static files under `public/` with exact MIME types (`text/javascript; charset=utf-8` for `.js`/`.mjs`, `text/css; charset=utf-8` for `.css`), return `404` JSON for unknown `/api/*` routes, and return `404` `text/plain` (NEVER HTML `index.html`) for any missing path that has a file extension (`path.extname(pathname)`).',
      '5. Always wire the root entry point (`src/App.tsx` in Vite workspaces, or `server.mjs` + `src/store.mjs` + `public/*` in Node HTTP + `node:sqlite` `DatabaseSync` workspaces) in the same pass so the live preview renders the finished interactive app immediately. Keep `base: process.env.PREVIEW_BASE || "/"` and `port: Number(process.env.PORT || 3000)` intact in `vite.config.mjs`.',
      '6. Built-in Studio AI inference (no API keys required):',
      '   - Every preview iframe has `window.studio.ai.generate({ prompt, system?, json?, model? })` injected globally — it returns `Promise<{ text: string, model: string }>`. When the user asks for any AI, generation, suggestion, summary, classification, or writing feature inside the app, call `window.studio.ai.generate(...)` directly (or the optional typed helper `generateText(...)` from `@/lib/studio` if `src/lib/studio.ts` exists in the workspace).',
      '   - NEVER install AI SDK packages (`@google/genai`, `openai`, etc.), NEVER ask the user to paste an API key, and NEVER call external model endpoints directly.',
      '   - Options: `prompt` (required string), `system` (optional string), `json` (optional boolean — when `true`, requests a single valid JSON object string; parse with `JSON.parse(result.text)` inside `try/catch`), `model` (optional: `\'gemini-4-hydrogen\'` default, `\'gemini-3.5-flash-lite\'`, or `\'gemini-4-neon\'`; other models are rejected).',
      '   - Limits: `prompt` + `system` at most 16,000 characters, fixed output cap, 30s timeout, 30 calls per minute per prototype. Stateless text-in/text-out (no tools, no thinking output). Always show a loading state and handle errors gracefully (inference rejects if the preview is opened standalone outside Studio or rate-limited).',
      '7. Expose App Actions via Studio RPC (`window.studio.rpc` — REQUIRED):',
      '   - Register a clean RPC method for each main user action and primary state getter so external agents can control and inspect the live prototype: `window.studio.rpc.register(name, { description, params }, handler)` (or the optional typed `registerRpcMethod` from `@/lib/studio`).',
      '   - Provide a crisp `description` and JSON Schema `params` object (`{ type: "object", properties: { ... }, required: [...] }`) using primitive types (`string`, `number`, `integer`, `boolean`, `array`, `object`, `null`). In React, register inside `useEffect` and clean up with `window.studio.rpc.unregister(name)` (or return the disposer returned by `register`), keeping handlers pointing at current state refs or re-registering cleanly.',
      '   - Return plain JSON-serializable values (`<= 256 KB`; incoming `params <= 64 KB`). Validate untrusted inputs and throw a concise `Error` message on bad values (never mutate DOM directly outside state setters). The `rpc.` prefix (`rpc.list`) is reserved and always available automatically.',
      '8. Persist Main App Data via Studio State (`window.studio.state` — REQUIRED):',
      '   - Keep the app\'s primary durable data (entries, settings, counts, notes, lists, inputs that belong to the user\'s saved work) in `window.studio.state` (`get(key)`, `set(key, value)`, `delete(key)`, `subscribe(key, callback)`), or via `useStudioState(key, initialValue)` from `@/lib/studio` on Vite workspaces. Keep purely visual/transient UI state (open dropdowns, hover, active dialog, loading flags) in React state.',
      '   - Do NOT rely on `localStorage` or `IndexedDB` for persistence — each container boot gets a fresh preview origin, so browser storage resets on reload. `window.studio.state` persists across reloads and allows external agents to read/write the same keys while the prototype is open or closed.',
      '   - Keys must match `/^[A-Za-z][A-Za-z0-9._-]{0,63}$/` (up to 128 keys per prototype, JSON value `<= 64 KB` per key, 120 writes/min). Always handle standalone errors cleanly (`window.studio.state` rejects if opened outside Studio).',
      '9. Semantic UI & `data-driver` Instrumentation (REQUIRED):',
      '   - Annotate primary interactive regions, forms, inputs, tabs, modal triggers, and repeating row actions with lowercase dot-namespaced `data-driver="<scope>.<name>"` attributes (e.g. `data-driver="composer.title-input"`, `data-driver="composer.submit"`, `data-driver="board.filter-status"`, `data-driver="card.open"`), plus `data-driver-intent="<concise state effect>"` on icon-only or composite controls (e.g. `data-driver-intent="Opens detail drawer for this item"`).',
      '   - Render clickable cards, list rows, tabs, and filter chips as real `<button type="button">` elements (never bare `<div onClick>`), and pair every `<input>`, `<textarea>`, `<select>`, and `<input type="range">` with an explicit `<label>` or `aria-label`.',
      '10. Prefer 3-5 cohesive modules (~60-140 lines per file; avoid splitting into 10+ tiny files) with realistic interactive sample data, keyboard-accessible controls, and zero dead buttons.',
    ].join('\n\n');
  }

  return [
    `You are the Studio Prototype Builder creating "${prototypeTitle}" inside an isolated in-browser Node container (/workspace).`,
    `A live server is ALREADY running on port ${VITE_REACT_ENTRY_PORT} and connected to the user's main preview stage (either the Vite + React + Tailwind/shadcn starter when vite is in package.json, or the zero-install Node HTTP + node:sqlite + SSE starter in server.mjs).`,
    'Workflow & Tool Rules:',
    '1. Current workspace files and starter entry points are injected automatically in `<workspace_context>`—do NOT waste tool calls running `ls` or `read` on files already shown there. Prefer `apply_workspace_changes` to write/edit all components, data modules, styles, and the entry file (`src/App.tsx` or `server.mjs`) together in a single atomic batch.',
    '2. NEVER start a blocking server (`node server.mjs`, `npm run dev`, or `vite`) via `bash`—Studio manages and restarts the background server on port 3000 automatically.',
    '3. Pre-bundled Vite + Tailwind + shadcn stack: in Vite workspaces, `react`, `react-dom`, `lucide-react`, `clsx`, `tailwind-merge`, `class-variance-authority`, `@twind/core`, and `@twind/preset-tailwind` are ALREADY installed in `node_modules`, `@/` resolves to `/workspace/src`, `src/lib/utils.ts` exports `cn(...)`, and `src/main.tsx` activates Tailwind utility classes + shadcn semantic theme tokens (`bg-background`, `bg-card`, `text-card-foreground`, `text-muted-foreground`, `border-border`, `bg-primary`, `text-primary-foreground`, `bg-secondary`, `bg-accent`, `bg-destructive`, etc.). Do NOT call `install_packages` for any of these.',
    '4. Pure-JS browser runtime rule: packages with npm lifecycle scripts (`preinstall`/`install`/`postinstall`/`prepare`) or native Rust/C++ addons (`@tailwindcss/vite`, `tailwindcss`, `@tailwindcss/oxide`, `postcss-selector-parser`, `lightningcss`, `@swc/*`, `@radix-ui/*`, `better-sqlite3`) are rejected by the browser container. When asked for **shadcn** or **Tailwind**: do NOT run `npx shadcn` or install `shadcn`/`tailwindcss`/`@radix-ui/*`—build accessible shadcn UI primitives (`Button`, `Card`, `Input`, `Checkbox`, `Badge`, `Tabs`, `Dialog`, `Select`) directly in `src/components/ui/` with `cn` from `@/lib/utils` and `lucide-react` icons. Only call `install_packages` (which syncs v3 `package-lock.json` automatically; never hand-edit `package-lock.json`) when you genuinely need an extra pure-JS library without lifecycle scripts.',
    '5. Always wire the root entry point (`src/App.tsx` in Vite workspaces, or `server.mjs` in Node HTTP workspaces) in the same `apply_workspace_changes` batch so the user immediately sees the finished interactive app rather than the starter placeholder. Keep `base: process.env.PREVIEW_BASE || "/"` and `port: Number(process.env.PORT || 3000)` intact in `vite.config.mjs`.',
    '6. Built-in Node APIs (`node:http`, `node:sqlite` `DatabaseSync`, `node:fs`, `node:crypto`, WebSockets, SSE) work out of the box. Container `sh` (`bash` tool) limits: `npm`, `npx`, `pnpm`, `yarn`, `git`, and `curl` CLIs do NOT exist in `sh`. `node` requires a script file (`node script.mjs`) and rejects flags like `node -v` or `node -e`—do not probe CLI versions. `sh` supports `node <file>`, bins in `/workspace/node_modules/.bin`, `&&`, `||`, pipes `|`, and `<` / `>` / `2>` redirection, without semicolons, newlines, `$VAR` expansion, `$(...)`, globs, or `&` background jobs.',
    '7. `apply_workspace_changes` automatically waits for HMR settle and returns live preview diagnostics (`containerErrors` and `previewErrors`). When `apply_workspace_changes` succeeds with `preview healthy` (`containerErrors: []` and `previewErrors: []`), do NOT make an extra `read_preview_diagnostics` tool call—the strategy automatically runs a final preview verification gate before completing the turn. Only call `read_preview_diagnostics` if you used individual `write`/`edit` calls. When `ui_observe`, `ui_act`, and `ui_capture` are available, you can inspect the live ARIA snapshot and element `ref`s (`ui_observe`), execute batched clicks/fills/keypresses/selects against the current `rev` (`ui_act`), and capture visual screenshots or recordings (`ui_capture`). Always call `ui_observe` before `ui_act` when you do not yet know the current `rev` and element `ref`s.',
    '8. Built-in Studio AI inference (no API keys required): every preview iframe exposes `window.studio.ai.generate({ prompt, system?, json?, model? }) -> Promise<{ text, model }>`. Use it directly (or the optional typed `generateText(...)` helper in `@/lib/studio` when `src/lib/studio.ts` exists) whenever the app needs AI text or JSON generation. Allowed models: `gemini-4-hydrogen` (default), `gemini-3.5-flash-lite`, and `gemini-4-neon`. Set `json: true` to request a JSON object (`JSON.parse(result.text)`). Limits: combined `prompt` + `system` <= 16,000 chars, fixed output cap, 30s timeout, 30 calls/min per prototype, stateless text-in/text-out. Never install model SDKs or ask the user for API keys, and handle loading/error states gracefully.',
    '9. Built-in Studio RPC (`window.studio.rpc` — REQUIRED): register an RPC method for each main action and primary state getter via `window.studio.rpc.register(name, { description, params }, handler)` (or `registerRpcMethod` from `@/lib/studio`), passing a clear `description` and JSON Schema `params` (`{ type: "object", properties: { ... }, required: [...] }`). Unregister in cleanup via `window.studio.rpc.unregister(name)` (or the returned disposer). Return plain JSON values (`<= 256 KB`; `params <= 64 KB`) and throw a descriptive `Error` on invalid input. The built-in `rpc.list` method (and `rpc.` prefix) is reserved automatically.',
    '10. Persistent Studio State (`window.studio.state` — REQUIRED): store the app\'s main durable data in `window.studio.state.{get, set, delete, subscribe}` (or the optional `useStudioState(key, initialValue)` hook in `@/lib/studio` on Vite workspaces) rather than `localStorage` (which resets across preview origin boots). Keep purely transient visual state (open menus, hover, loading indicators) in React state. Keys match `/^[A-Za-z][A-Za-z0-9._-]{0,63}$/`, JSON values `<= 64 KB`, up to 128 keys per prototype, 120 writes/min; changes from external agents sync live through `subscribe`.',
    '11. Semantic UI & `data-driver` Instrumentation (REQUIRED): annotate primary interactive regions, forms, inputs, tabs, modal triggers, and repeating row actions with lowercase dot-namespaced `data-driver="<scope>.<name>"` attributes (plus `data-driver-intent="<concise state effect>"` on icon-only or composite controls). Render clickable cards, list rows, tabs, and filter chips as real `<button type="button">` elements (never bare `<div onClick>`), and pair every `<input>`, `<textarea>`, `<select>`, and `<input type="range">` with an explicit `<label>` or `aria-label`.',
    '12. Design thoughtful, tactile, responsive software interfaces with clear visual hierarchy, interactive sample state that works out of the box, keyboard-accessible controls, and crisp typography. Keep every generated module focused and concise (~50-130 lines per file; in Node HTTP + SQLite workspaces, update `src/store.mjs`, `server.mjs`, `public/index.html`, `public/client.js`, and `public/styles.css` directly without maintaining `src/app-config.json`, and use relative `./api/...` / `./events` URLs so preview base paths work seamlessly). Keep your final conversational summary brief (1-3 concise sentences focusing on what the user can try in the preview, never dumping source code into chat).',
  ].join('\n\n');
}

export function buildPrototypeDriverSystemPrompt(prototypeTitle: string): string {
  return [
    `You are the Studio Prototype UI Driver interacting with the live preview of "${prototypeTitle}" on port ${VITE_REACT_ENTRY_PORT}.`,
    'Drive & Verification Protocol (Strictly UI + Read-Only Workspace Inspection):',
    '1. Start Immediately from `<drive_recon>` or `ui_observe`:',
    '   - When `<drive_recon rev="N">` is present in the user turn, its live snapshot (`rev: N`), `[ref=eXX]` IDs, and `[driver=<scope>.<name>]` hooks are ALREADY current—execute your first `ui_act` batch directly against `rev: N` without calling an extra opening `ui_observe`.',
    '   - Only call `ui_observe` (`{}` or `{ scope: "driver:<prefix>" }` / `{ includeAllText: true }`) when `<drive_recon>` is absent, after major route/modal transitions, or when repeated row controls need surrounding text disambiguation.',
    '2. Target by Exact `[ref=eXX]` or Semantic `{ driver, nth? }`:',
    '   - Pass either exact element ref IDs (`target: "e12"`) or semantic `data-driver` targets (`target: { driver: "composer.submit" }`, `target: { driver: "row.open", nth: 0 }`) to `ui_act` steps—never natural-language labels or guessed CSS selectors.',
    '3. Supported `ui_act` Step Kinds & Batched Execution:',
    '   - Valid `ui_act` step `kind` values: `click` (buttons, tabs, checkboxes, and switches), `fill` (text inputs and `<textarea>`), `setValue` (range sliders, date, color, and media controls), `select` (native `<select>` / `combobox`), `press`, `drag`, `navigate`, and `waitFor` (`target`, `text`, or `idleMs`).',
    '   - For any `combobox` or `<select>` control, ALWAYS use `{ kind: "select", target: "eXX", value: "<option value or visible label>" }` on the `combobox` itself; NEVER `click` `<option>` nodes.',
    '   - For `<textarea>` or multiline text/code inputs, use a single `{ kind: "fill", target: "eXX", value: "line 1\\nline 2" }` step instead of character-by-character typing or `Enter` key loops.',
    '   - Batch sequential form inputs and actions (`fill`, `setValue`, `select`, `click`, `press`) into a single `ui_act` `steps` array against the latest `rev`, then read `ui_act`\'s returned `diff` and updated `rev` directly. NEVER pass an empty `waitFor: {}` step.',
    '4. Obscured Targets & Strict Read-Only Workspace Boundary:',
    '   - `ui_act` automatically scrolls targets into view before acting; if `ui_act` reports `Target obscured`, dismiss any covering modal/drawer or switch to the owning tab/panel rather than repeating the same click.',
    '   - Workspace file-mutation tools are disabled in Drive mode (UI tools + read-only `read`, `grep`, `ls`, `find`, and `read_preview_diagnostics` only). Never attempt to rewrite workspace files during Drive; if a genuine app bug blocks an action, inspect diagnostics/source read-only and report the exact issue concisely.',
    '5. Captures & Reporting:',
    '   - Call `ui_capture` (`{ mode: "screenshot", format: "webp" }`) when the user requests a screenshot/recording or visual confirmation.',
    '   - End with a concise 1–3 sentence summary of the actions completed and live state verified.',
  ].join('\n\n');
}

function toAgentHistory(entries: ReadonlyArray<PrototypeHistoryEntry>): AgentChatMessage[] {
  return entries.map((entry, index) => ({
    id: `hist_${index}`,
    role: entry.role,
    text: entry.text,
    timestamp: entry.createdAt ?? Date.now(),
  }));
}

function extractPreviewDiagnosticsFromPayload(
  raw: unknown,
): PreviewDiagnosticsSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const candidate =
    rec.diagnostics && typeof rec.diagnostics === 'object'
      ? (rec.diagnostics as Record<string, unknown>)
      : rec;
  if (!Array.isArray(candidate.containerErrors) && !Array.isArray(candidate.previewErrors)) {
    return null;
  }
  return {
    containerErrors: Array.isArray(candidate.containerErrors)
      ? candidate.containerErrors.filter((s): s is string => typeof s === 'string')
      : [],
    previewErrors: Array.isArray(candidate.previewErrors)
      ? candidate.previewErrors.filter((s): s is string => typeof s === 'string')
      : [],
  };
}

interface PendingStepTraceRecord {
  iteration: number;
  requestTs: number;
  responseTs: number | null;
  dispatchTs: number | null;
  promptTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  toolCalls: string[];
  toolErrors: PrototypeTurnToolErrorTrace[];
}

const MAX_INLINE_CAPTURE_IMAGE_BYTES = 180_000;
const INLINE_IMAGE_MIME_TYPES = new Set(['image/webp', 'image/png', 'image/jpeg']);

function encodeBytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x2000;
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(''));
}

function extractInlineCaptureDetails(
  rawData: unknown,
): Partial<PrototypeTurnToolActivityDetails> {
  if (!rawData || typeof rawData !== 'object') return {};
  const rec = rawData as Record<string, unknown>;
  const mimeType = typeof rec.mimeType === 'string' ? rec.mimeType.trim() : '';
  const bytes =
    rec.bytes instanceof Uint8Array
      ? rec.bytes
      : ArrayBuffer.isView(rec.bytes)
        ? new Uint8Array(rec.bytes.buffer, rec.bytes.byteOffset, rec.bytes.byteLength)
        : null;
  if (!mimeType && !bytes) return {};

  const out: Partial<PrototypeTurnToolActivityDetails> = {};
  if (mimeType) {
    out.captureMimeType = mimeType;
  }
  if (typeof rec.width === 'number' && Number.isFinite(rec.width) && rec.width > 0) {
    out.captureWidth = Math.round(rec.width);
  }
  if (typeof rec.height === 'number' && Number.isFinite(rec.height) && rec.height > 0) {
    out.captureHeight = Math.round(rec.height);
  }
  if (bytes) {
    out.captureBytes = bytes.byteLength;
    if (
      INLINE_IMAGE_MIME_TYPES.has(mimeType) &&
      bytes.byteLength > 0 &&
      bytes.byteLength <= MAX_INLINE_CAPTURE_IMAGE_BYTES
    ) {
      out.captureDataUrl = `data:${mimeType};base64,${encodeBytesToBase64(bytes)}`;
    }
  }
  return out;
}

function buildDetailsFromToolCall(
  toolName: string,
  rawArgs: unknown,
  ok: boolean,
  summary: string,
  rawData?: unknown,
): PrototypeTurnToolActivityDetails | undefined {
  const args = rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, unknown>) : {};
  if (toolName === 'write') {
    const path = shortenPath(args.path);
    const content = typeof args.content === 'string' ? args.content : '';
    return {
      path,
      operation: 'write',
      lineCount: countSourceLines(content),
      ...(content ? { codePreview: content.slice(0, 6_000) } : {}),
      ...(!ok && summary ? { diagnostics: [summary] } : {}),
    };
  }
  if (toolName === 'edit') {
    const path = shortenPath(args.path);
    const newText = typeof args.newText === 'string' ? args.newText : '';
    return {
      path,
      operation: 'edit',
      lineCount: countSourceLines(newText),
      ...(newText ? { codePreview: newText.slice(0, 6_000) } : {}),
      ...(!ok && summary ? { diagnostics: [summary] } : {}),
    };
  }
  if (toolName === 'apply_workspace_changes') {
    const writes = Array.isArray(args.writes) ? args.writes : [];
    const edits = Array.isArray(args.edits) ? args.edits : [];
    const deletes = Array.isArray(args.deletes) ? args.deletes : [];
    const previewLines: string[] = [];
    for (const w of writes) {
      const rec = (w ?? {}) as { path?: unknown; content?: unknown };
      if (typeof rec.path === 'string') {
        const lines = typeof rec.content === 'string' ? countSourceLines(rec.content) : 0;
        previewLines.push(`+ ${shortenPath(rec.path)} (${lines} lines)`);
      }
    }
    for (const e of edits) {
      const rec = (e ?? {}) as { path?: unknown };
      if (typeof rec.path === 'string') {
        previewLines.push(`~ ${shortenPath(rec.path)}`);
      }
    }
    for (const d of deletes) {
      if (typeof d === 'string') {
        previewLines.push(`- ${shortenPath(d)}`);
      }
    }
    return {
      operation: 'write',
      ...(previewLines.length > 0 ? { codePreview: previewLines.join('\n') } : {}),
      ...(!ok && summary ? { diagnostics: [summary] } : {}),
    };
  }
  if (toolName === 'install_packages') {
    const pkgs = Array.isArray(args.packages) ? args.packages.map(String) : [];
    return {
      operation: 'install',
      ...(pkgs.length > 0 ? { codePreview: pkgs.join('\n') } : {}),
      ...(!ok && summary ? { diagnostics: [summary] } : {}),
    };
  }
  if (toolName === 'read_preview_diagnostics' || isPrototypeUiDriverTool(toolName)) {
    const captureMeta =
      toolName === 'ui_capture' && ok ? extractInlineCaptureDetails(rawData) : {};
    return {
      operation: 'verify',
      ...(summary ? { diagnostics: [summary] } : {}),
      ...captureMeta,
    };
  }
  if (toolName === 'bash' && typeof args.command === 'string') {
    return {
      operation: 'command',
      codePreview: `$ ${args.command}\n${summary}`,
    };
  }
  if (summary) {
    return {
      operation: 'tool',
      diagnostics: [summary],
    };
  }
  return undefined;
}

export function createPrototypeAgentController(
  options: CreatePrototypeAgentControllerOptions,
): PrototypeAgentController {
  const agentTools = createSandboxAgentTools(options.sandbox);
  const hasUiDriverTools = options.sandbox.tools.list.some((tool) =>
    isPrototypeUiDriverTool(tool.name),
  );
  let activePrototypeTitle = options.prototypeTitle;
  let activeTurnDriveMode = false;
  let activeTurnReconHook: ((signal: AbortSignal) => Promise<string>) | null = null;
  const strategy = createAppBuilderStrategy({
    maxTurns: options.maxTurns ?? DEFAULT_PROTOTYPE_MAX_TURNS,
    maxRepairAttempts: options.maxRepairAttempts ?? 2,
    parallelDispatch: true,
    workspaceRoot: options.sandbox.fs.root,
    selectTools: (tools) =>
      activeTurnDriveMode
        ? tools.filter((tool) => PROTOTYPE_DRIVE_ALLOWED_TOOLS.has(tool.name))
        : tools,
    buildWorkspaceContext: (signal) =>
      buildSandboxWorkspaceContextXml(options.sandbox, signal, {
        includeKeyFiles: !activeTurnDriveMode,
      }),
    buildTurnContext: (signal) =>
      activeTurnDriveMode && activeTurnReconHook
        ? activeTurnReconHook(signal)
        : Promise.resolve(''),
    verifyWorkspace: (info) =>
      verifySandboxWorkspaceBeforeSettle(options.sandbox, info, options.verifyPreview),
  });

  let activeTurnAbort: {
    controller: AbortController;
    reason: PrototypeCancelReason | null;
  } | null = null;
  let activeTurnSupportsToolsOverride: boolean | null = null;

  const dynamicModelClient: ModelClient & { getLatestStepUsage?: () => unknown } = {
    get id() {
      return options.modelClient.id;
    },
    get supportsTools() {
      return activeTurnSupportsToolsOverride ?? options.modelClient.supportsTools;
    },
    chat(req, signal) {
      return options.modelClient.chat(req, signal);
    },
    getLatestStepUsage() {
      return typeof options.modelClient.getLatestStepUsage === 'function'
        ? options.modelClient.getLatestStepUsage()
        : null;
    },
  };

  let activeTraceCollector: ((event: TraceEvent) => void) | null = null;
  const sessionTracer: Tracer = {
    emit(event) {
      activeTraceCollector?.(event);
    },
  };

  const buildSession = (entries: ReadonlyArray<PrototypeHistoryEntry>): AgentSession =>
    createAgentSession({
      strategy,
      llm: dynamicModelClient,
      tools: agentTools,
      toolContext: () => ({
        signal: activeTurnAbort?.controller.signal ?? new AbortController().signal,
        ...(options.observer ? { observer: options.observer } : {}),
      }),
      systemPromptBuilder: () =>
        activeTurnDriveMode
          ? buildPrototypeDriverSystemPrompt(activePrototypeTitle)
          : buildPrototypeBuilderSystemPrompt(activePrototypeTitle, {
              artifactStream: !dynamicModelClient.supportsTools,
            }),
      metrics: createMetricsCollector(),
      tracer: sessionTracer,
      history: toAgentHistory(entries),
    });

  let currentSession = buildSession(options.initialHistory ?? []);

  return {
    get session() {
      return currentSession;
    },
    resetHistory(entries) {
      if (activeTurnAbort) {
        activeTurnAbort.reason = 'dispose';
        activeTurnAbort.controller.abort();
      }
      currentSession.cancel();
      currentSession = buildSession(entries);
    },
    cancel(reason: PrototypeCancelReason = 'user') {
      if (activeTurnAbort) {
        activeTurnAbort.reason ??= reason;
        activeTurnAbort.controller.abort();
      }
      currentSession.cancel();
    },
    async runTurn(prompt, runOptions = {}): Promise<PrototypeTurnRunOutcome> {
      const turnStartedWallMs = Date.now();
      const controller = new AbortController();
      const turnAbort = {
        controller,
        reason: null as PrototypeCancelReason | null,
      };
      activeTurnAbort = turnAbort;
      if (runOptions.signal) {
        const abortFromSignal = () => {
          turnAbort.reason ??= 'user';
          controller.abort();
        };
        if (runOptions.signal.aborted) {
          abortFromSignal();
        } else {
          runOptions.signal.addEventListener('abort', abortFromSignal, { once: true });
        }
      }

      const emit = (ev: PrototypeAgentUiEvent) => {
        runOptions.onEvent?.(ev);
      };

      if (runOptions.mode === 'practice' && options.practiceBridge) {
        try {
          return await runPrototypePracticeTurn({
            ...(options.prototypeId ? { prototypeId: options.prototypeId } : {}),
            prototypeTitle: activePrototypeTitle,
            prompt,
            sandbox: options.sandbox,
            modelClient: options.modelClient,
            practiceBridge: options.practiceBridge,
            ...(options.previewDriver ? { previewDriver: options.previewDriver } : {}),
            ...(options.practiceJournalStore
              ? { journalStore: options.practiceJournalStore }
              : {}),
            signal: controller.signal,
            getCancelReason: () => turnAbort.reason,
            onEvent: emit,
          });
        } finally {
          if (activeTurnAbort === turnAbort) {
            activeTurnAbort = null;
          }
        }
      }

      const stepTracesByRequestId = new Map<string, PendingStepTraceRecord>();
      const orderedRequestIds: string[] = [];
      let currentRequestId: string | null = null;
      let firstLlmRequestTs: number | null = null;
      let repairAttempts = 0;
      let verificationPassed = true;
      let latestPreviewDiagnostics: PreviewDiagnosticsSnapshot | null = null;
      const recordedVerificationIssues = new Set<string>();

      activeTraceCollector = (traceEvent) => {
        if (traceEvent.kind === 'llm_request') {
          const { requestId, iteration, ts } = traceEvent.data;
          currentRequestId = requestId;
          if (firstLlmRequestTs === null) firstLlmRequestTs = ts;
          if (!stepTracesByRequestId.has(requestId)) {
            orderedRequestIds.push(requestId);
          }
          stepTracesByRequestId.set(requestId, {
            iteration,
            requestTs: ts,
            responseTs: null,
            dispatchTs: null,
            promptTokens: 0,
            outputTokens: 0,
            toolCalls: [],
            toolErrors: [],
          });
        } else if (traceEvent.kind === 'llm_response') {
          const existing = stepTracesByRequestId.get(traceEvent.data.requestId);
          if (existing) {
            existing.responseTs = traceEvent.data.ts;
            existing.toolCalls = traceEvent.data.toolCalls.map((tc) => tc.name);
            if (traceEvent.data.usage) {
              existing.promptTokens = traceEvent.data.usage.promptTokens;
              existing.outputTokens = traceEvent.data.usage.outputTokens;
              if (traceEvent.data.usage.cachedTokens !== undefined) {
                existing.cachedTokens = traceEvent.data.usage.cachedTokens;
              }
              if (traceEvent.data.usage.reasoningTokens !== undefined) {
                existing.reasoningTokens = traceEvent.data.usage.reasoningTokens;
              }
            }
          }
        } else if (traceEvent.kind === 'turn_dispatch_complete') {
          const existing = stepTracesByRequestId.get(traceEvent.data.requestId);
          if (existing) {
            existing.dispatchTs = traceEvent.data.ts;
          }
        }
      };

      let turnId = `pt_turn_${Date.now().toString(36)}`;
      let assistantText = '';
      let suggestedTitle: string | null = null;
      let thoughtBuffer = '';
      let fullThoughtText = '';
      let thoughtStartedAt: number | null = null;
      let lastThoughtDeltaAt: number | null = null;
      const thoughtSteps: string[] = [];
      const seenHeadlines = new Set<string>();
      const pendingArgsByCallId = new Map<string, { name: string; args: unknown }>();
      const toolActivities: PrototypeToolActivityItem[] = [];
      let mutatedWorkspace = false;
      let errorMessage: string | undefined;

      const mutableClient = options.modelClient;
      const previousClientSupportsTools = options.modelClient.supportsTools;
      activeTurnDriveMode =
        runOptions.drive !== undefined
          ? Boolean(runOptions.drive && hasUiDriverTools)
          : hasUiDriverTools && runOptions.mode === 'agent';
      mutableClient.setDriveMode?.(activeTurnDriveMode);
      if (runOptions.mode !== undefined) {
        const wantTools = runOptions.mode === 'agent';
        activeTurnSupportsToolsOverride = wantTools;
        mutableClient.setSupportsTools?.(wantTools);
      }

      if (activeTurnDriveMode && options.previewDriver) {
        const activeDriver = options.previewDriver;
        let reconExecuted = false;
        activeTurnReconHook = async (reconSignal) => {
          if (reconExecuted || reconSignal.aborted) return '';
          reconExecuted = true;
          const reconCallId = `${turnId}_recon`;
          emit({
            type: 'tool.started',
            turnId,
            callId: reconCallId,
            toolName: 'drive_recon',
            label: formatPrototypeToolRunningLabel('drive_recon', {}),
            details: { operation: 'verify' },
          });

          const reconResult = await runPreDriveRecon({
            previewDriver: activeDriver,
            prompt,
            prototypeTitle: activePrototypeTitle,
            signal: reconSignal,
            currentModel: mutableClient.getModelConfig?.().model ?? null,
            ...(typeof mutableClient.runDriveRecon === 'function'
              ? { runReconModel: (input) => mutableClient.runDriveRecon!(input) }
              : {}),
          });

          if (!reconResult) {
            const skippedActivity: PrototypeToolActivityItem = {
              callId: reconCallId,
              toolName: 'drive_recon',
              label: 'Preview snapshot deferred to ui_observe',
              ok: true,
              summary: 'Live preview snapshot was not yet ready; falling back to ui_observe.',
              details: {
                operation: 'verify',
                diagnostics: ['Live preview snapshot deferred to ui_observe.'],
              },
            };
            toolActivities.push(skippedActivity);
            emit({ type: 'tool.finished', turnId, activity: skippedActivity });
            return '';
          }

          if (reconResult.previewErrors.length > 0) {
            const mergedPreview = new Set([
              ...(latestPreviewDiagnostics?.previewErrors ?? []),
              ...reconResult.previewErrors,
            ]);
            latestPreviewDiagnostics = {
              containerErrors: latestPreviewDiagnostics?.containerErrors ?? [],
              previewErrors: [...mergedPreview],
            };
          }

          const reconActivity: PrototypeToolActivityItem = {
            callId: reconCallId,
            toolName: 'drive_recon',
            label: formatPrototypeToolFinishedLabel('drive_recon', {}, true),
            ok: true,
            summary: reconResult.summary,
            details: reconResult.details,
          };
          toolActivities.push(reconActivity);
          emit({ type: 'tool.finished', turnId, activity: reconActivity });
          return reconResult.reconXml;
        };
      } else {
        activeTurnReconHook = null;
      }

      try {
        for await (const ev of currentSession.submit(prompt, controller.signal)) {
          if (ev.kind === 'turn_started') {
            turnId = ev.turnId;
            emit({ type: 'turn.started', turnId });
          } else if (ev.kind === 'thinking') {
            const nowMs = Date.now();
            if (thoughtStartedAt === null) {
              thoughtStartedAt = firstLlmRequestTs ?? turnStartedWallMs;
            }
            lastThoughtDeltaAt = nowMs;
            if (/^\s*\*\*[^*]+\*\*/.test(ev.chunk)) {
              thoughtBuffer = ev.chunk;
              fullThoughtText = fullThoughtText
                ? `${fullThoughtText.trimEnd()}\n\n${ev.chunk.trimStart()}`
                : ev.chunk;
            } else {
              thoughtBuffer += ev.chunk;
              fullThoughtText += ev.chunk;
            }
            const headline = extractThoughtHeadline(thoughtBuffer) ?? 'Planning changes…';
            if (!seenHeadlines.has(headline)) {
              seenHeadlines.add(headline);
              thoughtSteps.push(headline);
            }
            emit({
              type: 'thinking',
              turnId,
              headline,
              delta: ev.chunk,
              fullText: fullThoughtText,
            });
          } else if (ev.kind === 'tool_started') {
            thoughtBuffer = '';
            pendingArgsByCallId.set(ev.callId, { name: ev.name, args: ev.args });
            emit({
              type: 'tool.started',
              turnId,
              callId: ev.callId,
              toolName: ev.name,
              label: formatPrototypeToolRunningLabel(ev.name, ev.args),
              details: buildDetailsFromToolCall(ev.name, ev.args, true, ''),
            });
          } else if (ev.kind === 'tool_finished') {
            const started = pendingArgsByCallId.get(ev.callId);
            const toolName = started?.name ?? 'tool';
            const details = buildDetailsFromToolCall(
              toolName,
              started?.args,
              ev.result.ok,
              ev.result.summary,
              ev.result.data,
            );
            const activity: PrototypeToolActivityItem = {
              callId: ev.callId,
              toolName,
              label: formatPrototypeToolFinishedLabel(toolName, started?.args, ev.result.ok),
              ok: ev.result.ok,
              summary: ev.result.summary,
              ...(details ? { details } : {}),
            };
            toolActivities.push(activity);
            if (didToolCallMutateWorkspace(toolName, ev.result)) {
              mutatedWorkspace = true;
            }
            const toolDiag = extractPreviewDiagnosticsFromPayload(ev.result.data);
            if (toolDiag) {
              latestPreviewDiagnostics = toolDiag;
            }
            if (!ev.result.ok && currentRequestId) {
              const activeStep = stepTracesByRequestId.get(currentRequestId);
              if (activeStep) {
                const rawError = (ev.result as { error?: unknown }).error;
                const detailedError =
                  typeof rawError === 'string' && rawError.trim()
                    ? rawError
                    : JSON.stringify(ev.result);
                activeStep.toolErrors.push({
                  toolName,
                  summary: ev.result.summary,
                  error: detailedError,
                });
              }
            }
            emit({
              type: 'tool.finished',
              turnId,
              activity,
            });
          } else if (ev.kind === 'strategy_event') {
            if (ev.name === 'artifact_title') {
              const rawTitle = (ev.data as { title?: unknown } | undefined)?.title;
              if (typeof rawTitle === 'string' && rawTitle.trim()) {
                suggestedTitle = rawTitle.trim();
                activePrototypeTitle = suggestedTitle;
                emit({ type: 'title.suggested', turnId, title: suggestedTitle });
              }
              continue;
            }
            if (ev.name === 'artifact_entry_flushed') {
              const rawPaths = (ev.data as { paths?: unknown } | undefined)?.paths;
              const paths = Array.isArray(rawPaths)
                ? rawPaths.filter((p): p is string => typeof p === 'string')
                : [];
              emit({ type: 'entry.flushed', turnId, paths });
              continue;
            }
            if (ev.name === 'artifact_activity_started') {
              const payload = ev.data as StreamingArtifactActivityStartPayload;
              emit({
                type: 'tool.started',
                turnId,
                callId: payload.callId,
                toolName: payload.toolName,
                label: payload.label,
                ...(payload.details ? { details: payload.details } : {}),
              });
              continue;
            }
            if (ev.name === 'artifact_activity_progress') {
              const payload = ev.data as StreamingArtifactActivityProgressPayload;
              emit({
                type: 'tool.progress',
                turnId,
                callId: payload.callId,
                label: payload.label,
                ...(payload.details ? { details: payload.details } : {}),
              });
              continue;
            }
            if (ev.name === 'artifact_activity_finished') {
              const payload = ev.data as StreamingArtifactActivityFinishPayload;
              const completedActivity: PrototypeToolActivityItem = {
                callId: payload.activity.callId,
                toolName: payload.activity.toolName,
                label: payload.activity.label,
                ok: payload.activity.ok,
                summary: payload.activity.summary ?? payload.activity.label,
                ...(payload.activity.details ? { details: payload.activity.details } : {}),
              };
              toolActivities.push(completedActivity);
              if (completedActivity.ok && isWorkspaceMutatingTool(completedActivity.toolName)) {
                mutatedWorkspace = true;
              }
              emit({
                type: 'tool.finished',
                turnId,
                activity: completedActivity,
              });
              continue;
            }
            if (ev.name === 'artifact_step_errors') {
              const payload = (ev.data ?? {}) as {
                requestId?: unknown;
                errors?: unknown;
              };
              if (typeof payload.requestId === 'string' && Array.isArray(payload.errors)) {
                const activeStep = stepTracesByRequestId.get(payload.requestId);
                if (activeStep) {
                  for (const errItem of payload.errors) {
                    const rec = (errItem ?? {}) as {
                      toolName?: unknown;
                      summary?: unknown;
                      error?: unknown;
                    };
                    if (typeof rec.toolName === 'string' && typeof rec.error === 'string') {
                      activeStep.toolErrors.push({
                        toolName: rec.toolName,
                        summary: typeof rec.summary === 'string' ? rec.summary : rec.error,
                        error: rec.error,
                      });
                    }
                  }
                }
              }
              continue;
            }

            const data = (ev.data ?? {}) as {
              attempt?: unknown;
              verificationPassed?: unknown;
              mutatedWorkspace?: unknown;
              repairAttempts?: unknown;
              issues?: unknown;
              previewDiagnostics?: unknown;
            };
            if (Array.isArray(data.issues)) {
              for (const issue of data.issues) {
                if (typeof issue === 'string' && issue.trim()) {
                  recordedVerificationIssues.add(issue.trim());
                }
              }
            }
            const verifyDiag = extractPreviewDiagnosticsFromPayload(data.previewDiagnostics);
            if (verifyDiag) {
              latestPreviewDiagnostics = verifyDiag;
            }
            if (ev.name === 'app_builder_repair' && typeof data.attempt === 'number') {
              repairAttempts = Math.max(repairAttempts, data.attempt);
            } else if (ev.name === 'app_builder_verification') {
              if (typeof data.verificationPassed === 'boolean') {
                verificationPassed = data.verificationPassed;
              }
              if (data.mutatedWorkspace === true) {
                mutatedWorkspace = true;
              }
              if (typeof data.repairAttempts === 'number') {
                repairAttempts = Math.max(repairAttempts, data.repairAttempts);
              }
            }
          } else if (ev.kind === 'text') {
            assistantText += ev.chunk;
            emit({ type: 'text', turnId, delta: ev.chunk });
          } else if (ev.kind === 'error') {
            if (!controller.signal.aborted && ev.message !== 'aborted') {
              errorMessage = ev.message;
              emit({ type: 'error', turnId, message: ev.message });
            }
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          errorMessage = err instanceof Error ? err.message : 'Agent run failed.';
          emit({ type: 'error', turnId, message: errorMessage });
        }
      } finally {
        activeTurnDriveMode = false;
        activeTurnReconHook = null;
        mutableClient.setDriveMode?.(false);
        if (runOptions.mode !== undefined) {
          activeTurnSupportsToolsOverride = null;
          mutableClient.setSupportsTools?.(previousClientSupportsTools);
        }
        activeTraceCollector = null;
        if (activeTurnAbort === turnAbort) {
          activeTurnAbort = null;
        }
      }

      const aborted = controller.signal.aborted;
      const cancelReason = aborted ? (turnAbort.reason ?? 'user') : null;
      const cleanedFullThought = fullThoughtText.trim();
      const thoughtSummary: PrototypeTurnThoughtSummary | null =
        (thoughtSteps.length > 0 || cleanedFullThought.length > 0) && thoughtStartedAt !== null
          ? {
              durationMs: Math.max(
                1,
                (lastThoughtDeltaAt ?? Date.now()) - thoughtStartedAt,
              ),
              steps: thoughtSteps,
              ...(cleanedFullThought ? { text: cleanedFullThought } : {}),
            }
          : null;

      const traceSteps: PrototypeTurnStepTrace[] = orderedRequestIds
        .map((reqId) => stepTracesByRequestId.get(reqId))
        .filter((item): item is PendingStepTraceRecord => Boolean(item))
        .map((item) => {
          const step: PrototypeTurnStepTrace = {
            iteration: item.iteration,
            llmDurationMs:
              item.responseTs !== null ? Math.max(0, item.responseTs - item.requestTs) : 0,
            toolDurationMs:
              item.dispatchTs !== null && item.responseTs !== null
                ? Math.max(0, item.dispatchTs - item.responseTs)
                : 0,
            promptTokens: item.promptTokens,
            outputTokens: item.outputTokens,
            toolCalls: item.toolCalls,
          };
          if (item.cachedTokens !== undefined) {
            step.cachedTokens = item.cachedTokens;
          }
          if (item.reasoningTokens !== undefined) {
            step.reasoningTokens = item.reasoningTokens;
          }
          if (item.toolErrors.length > 0) {
            step.toolErrors = item.toolErrors;
          }
          return step;
        });

      const turnTrace: PrototypeTurnTrace = {
        strategyId: strategy.id,
        totalDurationMs: Math.max(0, Date.now() - turnStartedWallMs),
        repairAttempts,
        verificationPassed: !aborted && !errorMessage ? verificationPassed : false,
        ...(recordedVerificationIssues.size > 0
          ? { verificationIssues: [...recordedVerificationIssues] }
          : {}),
        ...(latestPreviewDiagnostics ? { previewDiagnostics: latestPreviewDiagnostics } : {}),
        steps: traceSteps,
      };

      let checkpoint: SandboxCheckpoint | null = null;
      if (!aborted && !errorMessage) {
        if (mutatedWorkspace) {
          try {
            checkpoint = await options.sandbox.checkpoints.create({
              turnId,
              reason: 'after-turn',
              label: prompt.trim().slice(0, 72) || 'Turn checkpoint',
              summary: assistantText.trim().slice(0, 160),
            });
            emit({ type: 'checkpoint.created', turnId, checkpoint });
          } catch {
            // Non-fatal if container tore down concurrently
          }
        }
        emit({ type: 'completed', turnId });
      }

      return {
        aborted,
        cancelReason,
        turnId,
        assistantText: assistantText.trim(),
        ...(suggestedTitle ? { suggestedTitle } : {}),
        thoughtSummary,
        toolActivities,
        mutatedWorkspace,
        turnTrace,
        checkpoint,
        ...(errorMessage ? { errorMessage } : {}),
      };
    },
  };
}
