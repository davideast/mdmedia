import type {
  ChatEffortLevel,
  ChatEntityReference,
  ChatModelName,
  ChatResultPart,
  SlashCommandId,
} from './chat/types';

export type PrototypeTemplateId = 'node-sqlite' | 'vite-react';

export interface SavedPrototypeState {
  revision: number;
  updatedAt: number;
  fileCount: number;
  snapshotBytes: number;
}

export interface PrototypeResource {
  id: string;
  title: string;
  template: PrototypeTemplateId;
  entryPort: number;
  createdAt: number;
  updatedAt: number;
  lastPrompt?: string | null;
  lastInteractionId?: string | null;
  prototype: SavedPrototypeState;
}

export interface PrototypeSummary {
  id: string;
  title: string;
  template: PrototypeTemplateId;
  fileCount: number;
  updatedAt: number;
  lastPrompt?: string | null;
}

export type PrototypeTurnStatus = 'pending' | 'completed' | 'aborted' | 'failed';

export type PrototypeTurnExecutionMode = 'auto' | 'agent' | 'stream' | 'practice';

export type PrototypeResolvedExecutionMode = 'agent' | 'stream' | 'practice';

export type PrototypePracticeMetric = 'survivedSec' | 'spansCleared';

export type PrototypePracticeStopReason =
  | 'goal_met'
  | 'budget_exhausted'
  | 'plateau'
  | 'aborted'
  | 'no_probe'
  | 'error';

export interface PrototypePracticeGoal {
  metric: PrototypePracticeMetric;
  target: number;
  seed?: number;
  maxIterations: number;
  maxDurationMs: number;
  plateauLimit: number;
}

export interface PrototypeTurnPracticeOutcome {
  goal: PrototypePracticeGoal;
  goalMet: boolean;
  stopReason: PrototypePracticeStopReason;
  iterations: number;
  episodesRun: number;
  bestSurvivedSec: number;
  bestSpansCleared: number;
  bestPolicy: Record<string, number | string | boolean> | null;
}

export interface PrototypeTurnThoughtSummary {
  durationMs: number;
  steps: string[];
  text?: string;
}

export type PrototypeToolActivityOperation =
  | 'write'
  | 'edit'
  | 'delete'
  | 'install'
  | 'verify'
  | 'command'
  | 'tool';

export interface PrototypeTurnToolActivityDetails {
  path?: string;
  operation?: PrototypeToolActivityOperation;
  lineCount?: number;
  codePreview?: string;
  diagnostics?: string[];
  captureDataUrl?: string;
  captureMimeType?: string;
  captureWidth?: number;
  captureHeight?: number;
  captureBytes?: number;
}

export interface PrototypeTurnToolActivity {
  callId: string;
  toolName: string;
  label: string;
  ok: boolean;
  summary?: string;
  details?: PrototypeTurnToolActivityDetails;
}

export interface PrototypeTurnToolErrorTrace {
  toolName: string;
  summary: string;
  error: string;
}

export interface PrototypeTurnStepTrace {
  iteration: number;
  llmDurationMs: number;
  toolDurationMs: number;
  promptTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  toolCalls: string[];
  toolErrors?: PrototypeTurnToolErrorTrace[];
}

export interface PrototypeTurnPreviewDiagnostics {
  containerErrors: string[];
  previewErrors: string[];
}

export interface PrototypeTurnTrace {
  strategyId: string;
  totalDurationMs: number;
  repairAttempts: number;
  verificationPassed: boolean;
  verificationIssues?: string[];
  previewDiagnostics?: PrototypeTurnPreviewDiagnostics;
  practiceOutcome?: PrototypeTurnPracticeOutcome;
  steps: PrototypeTurnStepTrace[];
}

export interface PrototypeCheckpointSnapshotEntry {
  path: string;
  type: 'file' | 'directory';
  content?: string;
}

export interface PrototypeCheckpointSnapshot {
  root: string;
  entries: PrototypeCheckpointSnapshotEntry[];
  createdAt: number;
}

export interface PrototypeTurnRecord {
  id: string;
  userPrompt: string;
  assistantText: string;
  status: PrototypeTurnStatus;
  executionMode?: PrototypeResolvedExecutionMode | null;
  model: ChatModelName | null;
  /** True when Auto model chose `model` for this turn. */
  autoModel?: boolean;
  effort: ChatEffortLevel | null;
  interactionId: string | null;
  references?: ChatEntityReference[];
  slashCommand?: SlashCommandId | null;
  resultParts?: ChatResultPart[];
  thoughtSummary: PrototypeTurnThoughtSummary | null;
  toolActivities: PrototypeTurnToolActivity[];
  turnTrace?: PrototypeTurnTrace | null;
  checkpointId: string | null;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export type PrototypeView = 'preview' | 'code';

export function prototypeView(value: string | null): PrototypeView {
  return value === 'code' ? 'code' : 'preview';
}

export const prototypePath = (id: string): string =>
  `/prototypes/${encodeURIComponent(id)}`;

export function prototypeHref(
  id: string,
  view: PrototypeView = 'preview',
  file?: string | null,
): string {
  const search = new URLSearchParams();
  if (view === 'code' || file) search.set('view', view);
  if (file) search.set('file', file);
  const query = search.toString();
  return query ? `${prototypePath(id)}?${query}` : prototypePath(id);
}

export function prototypeRoute(path: string): string | null {
  const match = /^\/prototypes\/([^/?#]+)\/?$/.exec(path);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return null;
  }
}

export function collectMergedPrototypeReferences(
  priorTurns: ReadonlyArray<PrototypeTurnRecord>,
  currentReferences?: ReadonlyArray<ChatEntityReference>,
): ChatEntityReference[] | undefined {
  const seen = new Set<string>();
  const merged: ChatEntityReference[] = [];

  const pushUnique = (items?: ReadonlyArray<ChatEntityReference>) => {
    if (!items) return;
    for (const ref of items) {
      if (!ref?.uri || seen.has(ref.uri)) continue;
      seen.add(ref.uri);
      merged.push(ref);
    }
  };

  pushUnique(currentReferences);
  for (let i = priorTurns.length - 1; i >= 0; i -= 1) {
    const turn = priorTurns[i];
    if (!turn || turn.slashCommand) continue;
    pushUnique(turn.references);
  }

  return merged.length > 0 ? merged : undefined;
}
