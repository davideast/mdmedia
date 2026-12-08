import { randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { apiError } from './api-auth';
import type { ActionCardPart } from './chat/chat-store-server';
import { validateChatEntityReferences } from './chat/references';
import { getSlashCommand } from './chat/slash-commands';
import {
  isChatEffortLevel,
  isChatModelName,
  type ChatEffortLevel,
  type ChatEntityReference,
  type ChatModelName,
  type ChatResultPart,
  type SlashCommandId,
} from './chat/types';
import { adminBucket, adminDb } from './firebase-admin';
import { deriveThreadTitle } from './chat/chat-store-server';
import {
  type PrototypeCheckpointSnapshot,
  type PrototypeCheckpointSnapshotEntry,
  type PrototypePracticeGoal,
  type PrototypePracticeMetric,
  type PrototypePracticeStopReason,
  type PrototypeResolvedExecutionMode,
  type PrototypeResource,
  type PrototypeSummary,
  type PrototypeTemplateId,
  type PrototypeToolActivityOperation,
  type PrototypeTurnPracticeOutcome,
  type PrototypeTurnRecord,
  type PrototypeTurnStatus,
  type PrototypeTurnStepTrace,
  type PrototypeTurnThoughtSummary,
  type PrototypeTurnToolActivity,
  type PrototypeTurnToolActivityDetails,
  type PrototypeTurnToolErrorTrace,
  type PrototypeTurnTrace,
} from './prototype';
import {
  PracticeBridgeError,
  validateDeclarativePolicyParams,
  type PracticeDeathContext,
  type RunPolicyResult,
} from './prototypes/practice-bridge';
import {
  MAX_PRACTICE_BRIEF_CHARS,
  MAX_PRACTICE_DURATION_MS,
  MAX_PRACTICE_ITERATIONS,
  MAX_STORED_PRACTICE_ATTEMPTS,
  MAX_STORED_PRACTICE_LESSONS,
  applyEpisodeToPracticeJournal,
  createEmptyPracticeJournal,
  type PracticeJournal,
  type PracticeJournalAttempt,
  type PracticeJournalBestRecord,
  type PracticeJournalLesson,
} from './prototypes/practice-journal';
import {
  MAX_PERSISTED_SNAPSHOT_BYTES,
  decodeSnapshotBinary,
  encodeSnapshotBinary,
  pruneSnapshot,
} from './prototypes/protocol';
import {
  cleanupPrototypeRpcSubcollections,
} from './prototypes/prototype-rpc-store-server';
import {
  cleanupPrototypeStateSubcollection,
} from './prototypes/prototype-state-store-server';
import {
  NODE_SQLITE_TEMPLATE_ID,
  VITE_REACT_ENTRY_PORT,
  VITE_REACT_TEMPLATE_ID,
  buildStarterSnapshot,
  inferPrototypeTemplateFromPrompt,
} from './prototypes/starter-template';

export const noStore = { 'Cache-Control': 'no-store' };

const MAX_PROMPT_CHARS = 16_000;
const MAX_ASSISTANT_CHARS = 64_000;
const MAX_CHECKPOINT_JSON_BYTES = 8 * 1024 * 1024;
const VALID_TURN_STATUSES: ReadonlySet<PrototypeTurnStatus> = new Set([
  'pending',
  'completed',
  'aborted',
  'failed',
]);

interface StoredSnapshotState {
  revision: number;
  updatedAt: number;
  fileCount: number;
  snapshotBytes: number;
  snapshotPath: string;
}

interface StoredPrototypeDoc {
  ownerUid: string;
  title: string;
  template: PrototypeTemplateId;
  entryPort: number;
  createdAt: number;
  updatedAt: number;
  lastPrompt: string | null;
  lastInteractionId: string | null;
  snapshotState: StoredSnapshotState;
}

interface StoredPrototypeTurnDoc extends PrototypeTurnRecord {
  checkpointPath: string | null;
}

export class PrototypeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function prototypeApi(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof PrototypeError) {
      return apiError(error.status, error.code, error.message, noStore);
    }
    throw error;
  }
}

function assertValidId(id: string, code = 'prototype_not_found'): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    throw new PrototypeError(404, code, 'Resource not found.');
  }
  return id;
}

function prototypeRef(id: string) {
  return adminDb().collection('prototypes').doc(assertValidId(id));
}

function prototypeTurnsCol(id: string) {
  return adminDb().collection(`prototypes/${assertValidId(id)}/turns`);
}

function prototypePracticeJournalRef(id: string) {
  return adminDb().collection(`prototypes/${assertValidId(id)}/practice`).doc('journal');
}

const LEADING_PROTOTYPE_VERB_RE =
  /^(?:(?:please|can\s+you|could\s+you|help\s+me|let'?s|i\s+want\s+to|i'?d\s+like\s+to)\s+)*(?:build|create|make|design|generate|develop|write|implement|craft|scaffold|spin\s+up|prototype)\s+(?:me\s+)?(?:(?:an|a|the)\s+)?/i;

const TRAILING_PROTOTYPE_CLAUSE_RE =
  /\s+(?:that\s+(?:uses|has|supports|allows|lets|renders|includes)|using|powered\s+by|built\s+with|featuring|in\s+(?:dark|light)\s+mode|with\s+[^\n.]{18,}|and\s+(?:drag|drop|allow|let|support|use|include)\b)[\s\S]*$/i;

export function derivePrototypeTitle(prompt: string, fallback = 'Untitled prototype'): string {
  const normalized = prompt.replace(/\s+/g, ' ').trim();
  if (!normalized) return fallback;

  const firstSentence = normalized.split(/[.!?\n]/)[0]?.trim() || normalized;
  let cleaned = firstSentence.replace(LEADING_PROTOTYPE_VERB_RE, '').trim();
  const withoutTrailingClause = cleaned.replace(TRAILING_PROTOTYPE_CLAUSE_RE, '').trim();
  if (withoutTrailingClause.split(/\s+/).filter(Boolean).length >= 2) {
    cleaned = withoutTrailingClause;
  }

  cleaned = cleaned.replace(/[,:;—–-]+$/, '').trim();
  if (!cleaned) {
    return deriveThreadTitle(normalized, fallback);
  }

  const capitalized = `${cleaned.charAt(0).toUpperCase()}${cleaned.slice(1)}`;
  return deriveThreadTitle(capitalized, fallback);
}

function parseStoredDoc(
  uid: string,
  data: FirebaseFirestore.DocumentData | undefined,
): StoredPrototypeDoc {
  const snapshotState = data?.snapshotState as StoredSnapshotState | undefined;
  if (!data || data.ownerUid !== uid || !snapshotState) {
    throw new PrototypeError(404, 'prototype_not_found', 'No prototype of yours with that id.');
  }
  return {
    ownerUid: data.ownerUid as string,
    title: data.title as string,
    template: data.template as PrototypeTemplateId,
    entryPort: data.entryPort as number,
    createdAt: data.createdAt as number,
    updatedAt: data.updatedAt as number,
    lastPrompt: typeof data.lastPrompt === 'string' ? data.lastPrompt : null,
    lastInteractionId: typeof data.lastInteractionId === 'string' ? data.lastInteractionId : null,
    snapshotState,
  };
}

function toResource(id: string, doc: StoredPrototypeDoc): PrototypeResource {
  return {
    id,
    title: doc.title,
    template: doc.template,
    entryPort: doc.entryPort,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    lastPrompt: doc.lastPrompt,
    lastInteractionId: doc.lastInteractionId,
    prototype: {
      revision: doc.snapshotState.revision,
      updatedAt: doc.snapshotState.updatedAt,
      fileCount: doc.snapshotState.fileCount,
      snapshotBytes: doc.snapshotState.snapshotBytes,
    },
  };
}

function toTurnRecord(stored: StoredPrototypeTurnDoc): PrototypeTurnRecord {
  return {
    id: stored.id,
    userPrompt: stored.userPrompt,
    assistantText: stored.assistantText,
    status: stored.status,
    ...(stored.executionMode !== undefined ? { executionMode: stored.executionMode } : {}),
    model: stored.model,
    ...(stored.autoModel ? { autoModel: true } : {}),
    effort: stored.effort,
    interactionId: stored.interactionId,
    ...(stored.references && stored.references.length > 0
      ? { references: stored.references }
      : {}),
    ...(stored.slashCommand !== undefined ? { slashCommand: stored.slashCommand } : {}),
    ...(stored.resultParts && stored.resultParts.length > 0
      ? { resultParts: stored.resultParts }
      : {}),
    thoughtSummary: stored.thoughtSummary,
    toolActivities: stored.toolActivities,
    turnTrace: stored.turnTrace ?? null,
    checkpointId: stored.checkpointId,
    errorMessage: stored.errorMessage,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
  };
}

function parseTitle(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) {
    throw new PrototypeError(400, 'invalid_prototype', 'Provide a title of up to 200 characters.');
  }
  return value.trim();
}

function parseOptionalPrompt(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_PROMPT_CHARS) {
    throw new PrototypeError(
      400,
      'invalid_prototype',
      `Provide a prompt between 1 and ${MAX_PROMPT_CHARS} characters.`,
    );
  }
  return value.trim();
}

function parseOptionalModel(value: unknown): ChatModelName | null {
  if (value === undefined || value === null) return null;
  if (!isChatModelName(value)) {
    throw new PrototypeError(400, 'invalid_prototype', 'Unsupported model selection.');
  }
  return value;
}

function parseOptionalEffort(value: unknown): ChatEffortLevel | null {
  if (value === undefined || value === null) return null;
  if (!isChatEffortLevel(value)) {
    throw new PrototypeError(400, 'invalid_prototype', 'Unsupported effort selection.');
  }
  return value;
}

const VALID_TOOL_OPERATIONS: ReadonlySet<PrototypeToolActivityOperation> = new Set([
  'write',
  'edit',
  'delete',
  'install',
  'verify',
  'command',
  'tool',
]);

function parseThoughtSummary(value: unknown): PrototypeTurnThoughtSummary | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object') {
    throw new PrototypeError(400, 'invalid_turn', 'thoughtSummary must be an object.');
  }
  const raw = value as Record<string, unknown>;
  const durationMs =
    typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
      ? Math.round(raw.durationMs)
      : 0;
  const steps = Array.isArray(raw.steps)
    ? raw.steps
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .slice(0, 32)
        .map((item) => item.slice(0, 240))
    : [];
  const text =
    typeof raw.text === 'string' && raw.text.trim().length > 0
      ? raw.text.trim().slice(0, 32_000)
      : undefined;
  return {
    durationMs,
    steps,
    ...(text ? { text } : {}),
  };
}

const SAFE_CAPTURE_DATA_URL_RE = /^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/=]+$/;
const MAX_CAPTURE_DATA_URL_CHARS = 260_000;
const MAX_TOTAL_TURN_CAPTURE_CHARS = 550_000;

function parseToolActivityDetails(raw: unknown): PrototypeTurnToolActivityDetails | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const details: PrototypeTurnToolActivityDetails = {};
  if (typeof rec.path === 'string' && rec.path.trim()) {
    details.path = rec.path.trim().slice(0, 240);
  }
  if (
    typeof rec.operation === 'string' &&
    VALID_TOOL_OPERATIONS.has(rec.operation as PrototypeToolActivityOperation)
  ) {
    details.operation = rec.operation as PrototypeToolActivityOperation;
  }
  if (
    typeof rec.lineCount === 'number' &&
    Number.isFinite(rec.lineCount) &&
    rec.lineCount >= 0
  ) {
    details.lineCount = Math.round(rec.lineCount);
  }
  if (typeof rec.codePreview === 'string' && rec.codePreview.trim()) {
    details.codePreview = rec.codePreview.slice(0, 6_000);
  }
  if (Array.isArray(rec.diagnostics)) {
    const diags = rec.diagnostics
      .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
      .slice(0, 16)
      .map((d) => d.slice(0, 500));
    if (diags.length > 0) {
      details.diagnostics = diags;
    }
  }
  if (
    typeof rec.captureDataUrl === 'string' &&
    rec.captureDataUrl.length <= MAX_CAPTURE_DATA_URL_CHARS &&
    SAFE_CAPTURE_DATA_URL_RE.test(rec.captureDataUrl)
  ) {
    details.captureDataUrl = rec.captureDataUrl;
  }
  if (typeof rec.captureMimeType === 'string' && rec.captureMimeType.trim()) {
    details.captureMimeType = rec.captureMimeType.trim().slice(0, 64);
  }
  if (
    typeof rec.captureWidth === 'number' &&
    Number.isFinite(rec.captureWidth) &&
    rec.captureWidth > 0
  ) {
    details.captureWidth = Math.round(rec.captureWidth);
  }
  if (
    typeof rec.captureHeight === 'number' &&
    Number.isFinite(rec.captureHeight) &&
    rec.captureHeight > 0
  ) {
    details.captureHeight = Math.round(rec.captureHeight);
  }
  if (
    typeof rec.captureBytes === 'number' &&
    Number.isFinite(rec.captureBytes) &&
    rec.captureBytes >= 0
  ) {
    details.captureBytes = Math.round(rec.captureBytes);
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

function parseToolActivities(value: unknown): PrototypeTurnToolActivity[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new PrototypeError(400, 'invalid_turn', 'toolActivities must be an array.');
  }
  const activities = value.slice(0, 200).map((raw, idx) => {
    const item = (raw ?? {}) as Record<string, unknown>;
    const activity: PrototypeTurnToolActivity = {
      callId: typeof item.callId === 'string' && item.callId ? item.callId.slice(0, 128) : `c_${idx}`,
      toolName:
        typeof item.toolName === 'string' && item.toolName ? item.toolName.slice(0, 64) : 'tool',
      label: typeof item.label === 'string' && item.label ? item.label.slice(0, 240) : 'Ran tool',
      ok: item.ok !== false,
    };
    if (typeof item.summary === 'string' && item.summary) {
      activity.summary = item.summary.slice(0, 500);
    }
    const details = parseToolActivityDetails(item.details);
    if (details) {
      activity.details = details;
    }
    return activity;
  });

  // Cap total inline `captureDataUrl` payload across the turn so Firestore's 1 MiB
  // document limit can never be exceeded when an agent captures many screenshots.
  // Walk newest-to-oldest so the latest captures retain inline `<img>` previews.
  let remainingCaptureBudget = MAX_TOTAL_TURN_CAPTURE_CHARS;
  for (let i = activities.length - 1; i >= 0; i--) {
    const details = activities[i]?.details;
    if (!details?.captureDataUrl) continue;
    const len = details.captureDataUrl.length;
    if (len <= remainingCaptureBudget) {
      remainingCaptureBudget -= len;
    } else {
      delete details.captureDataUrl;
    }
  }

  return activities;
}

function clampNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : 0;
}

function parseTurnTrace(value: unknown): PrototypeTurnTrace | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object') {
    throw new PrototypeError(400, 'invalid_turn', 'turnTrace must be an object.');
  }
  const raw = value as Record<string, unknown>;
  const strategyId =
    typeof raw.strategyId === 'string' && raw.strategyId.trim()
      ? raw.strategyId.trim().slice(0, 64)
      : 'app-builder';
  const stepsRaw = Array.isArray(raw.steps) ? raw.steps.slice(0, 64) : [];
  const steps: PrototypeTurnStepTrace[] = stepsRaw.map((stepRaw, index) => {
    const item = (stepRaw ?? {}) as Record<string, unknown>;
    const step: PrototypeTurnStepTrace = {
      iteration:
        typeof item.iteration === 'number' && Number.isFinite(item.iteration) && item.iteration >= 0
          ? Math.round(item.iteration)
          : index,
      llmDurationMs: clampNonNegativeInt(item.llmDurationMs),
      toolDurationMs: clampNonNegativeInt(item.toolDurationMs),
      promptTokens: clampNonNegativeInt(item.promptTokens),
      outputTokens: clampNonNegativeInt(item.outputTokens),
      toolCalls: Array.isArray(item.toolCalls)
        ? item.toolCalls
            .filter((name): name is string => typeof name === 'string' && name.trim().length > 0)
            .slice(0, 32)
            .map((name) => name.slice(0, 64))
        : [],
    };
    if (typeof item.cachedTokens === 'number' && Number.isFinite(item.cachedTokens)) {
      step.cachedTokens = clampNonNegativeInt(item.cachedTokens);
    }
    if (typeof item.reasoningTokens === 'number' && Number.isFinite(item.reasoningTokens)) {
      step.reasoningTokens = clampNonNegativeInt(item.reasoningTokens);
    }
    if (Array.isArray(item.toolErrors) && item.toolErrors.length > 0) {
      const parsedErrors: PrototypeTurnToolErrorTrace[] = item.toolErrors
        .slice(0, 32)
        .map((errRaw) => {
          const errObj = (errRaw ?? {}) as Record<string, unknown>;
          return {
            toolName:
              typeof errObj.toolName === 'string' && errObj.toolName.trim()
                ? errObj.toolName.trim().slice(0, 64)
                : 'tool',
            summary:
              typeof errObj.summary === 'string' ? errObj.summary.slice(0, 500) : '',
            error:
              typeof errObj.error === 'string' ? errObj.error.slice(0, 2_000) : '',
          };
        });
      if (parsedErrors.length > 0) {
        step.toolErrors = parsedErrors;
      }
    }
    return step;
  });
  const verificationIssues = Array.isArray(raw.verificationIssues)
    ? raw.verificationIssues
        .filter((issue): issue is string => typeof issue === 'string' && issue.trim().length > 0)
        .slice(0, 32)
        .map((issue) => issue.slice(0, 1_000))
    : [];
  const trace: PrototypeTurnTrace = {
    strategyId,
    totalDurationMs: clampNonNegativeInt(raw.totalDurationMs),
    repairAttempts: clampNonNegativeInt(raw.repairAttempts),
    verificationPassed: raw.verificationPassed !== false,
    steps,
  };
  if (verificationIssues.length > 0) {
    trace.verificationIssues = verificationIssues;
  }
  if (raw.previewDiagnostics && typeof raw.previewDiagnostics === 'object') {
    const diagRaw = raw.previewDiagnostics as Record<string, unknown>;
    const containerErrors = Array.isArray(diagRaw.containerErrors)
      ? diagRaw.containerErrors
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .slice(0, 32)
          .map((item) => item.slice(0, 1_000))
      : [];
    const previewErrors = Array.isArray(diagRaw.previewErrors)
      ? diagRaw.previewErrors
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .slice(0, 32)
          .map((item) => item.slice(0, 1_000))
      : [];
    trace.previewDiagnostics = { containerErrors, previewErrors };
  }
  if (raw.practiceOutcome && typeof raw.practiceOutcome === 'object') {
    trace.practiceOutcome = parsePracticeOutcome(raw.practiceOutcome);
  }
  return trace;
}

const VALID_PRACTICE_STOP_REASONS: ReadonlySet<PrototypePracticeStopReason> = new Set([
  'goal_met',
  'budget_exhausted',
  'plateau',
  'aborted',
  'no_probe',
  'error',
]);

function parsePracticeGoalPayload(raw: unknown): PrototypePracticeGoal {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PrototypeError(400, 'invalid_practice_goal', 'practiceOutcome.goal must be an object.');
  }
  const rec = raw as Record<string, unknown>;
  const metric: PrototypePracticeMetric =
    rec.metric === 'spansCleared' ? 'spansCleared' : 'survivedSec';
  const target =
    typeof rec.target === 'number' && Number.isFinite(rec.target) && rec.target > 0
      ? rec.target
      : 15;
  const maxIterations = Math.min(
    MAX_PRACTICE_ITERATIONS,
    Math.max(1, clampNonNegativeInt(rec.maxIterations) || MAX_PRACTICE_ITERATIONS),
  );
  const maxDurationMs = Math.min(
    MAX_PRACTICE_DURATION_MS,
    Math.max(5_000, clampNonNegativeInt(rec.maxDurationMs) || MAX_PRACTICE_DURATION_MS),
  );
  const plateauLimit = Math.min(
    maxIterations,
    Math.max(2, clampNonNegativeInt(rec.plateauLimit) || 8),
  );
  const goal: PrototypePracticeGoal = {
    metric,
    target,
    maxIterations,
    maxDurationMs,
    plateauLimit,
  };
  if (typeof rec.seed === 'number' && Number.isFinite(rec.seed)) {
    goal.seed = Math.trunc(rec.seed);
  }
  return goal;
}

function parsePracticeOutcome(raw: unknown): PrototypeTurnPracticeOutcome {
  const rec = (raw ?? {}) as Record<string, unknown>;
  const goal = parsePracticeGoalPayload(rec.goal);
  const stopReason: PrototypePracticeStopReason =
    typeof rec.stopReason === 'string' &&
    VALID_PRACTICE_STOP_REASONS.has(rec.stopReason as PrototypePracticeStopReason)
      ? (rec.stopReason as PrototypePracticeStopReason)
      : 'error';
  let bestPolicy: PrototypeTurnPracticeOutcome['bestPolicy'] = null;
  if (rec.bestPolicy !== undefined && rec.bestPolicy !== null) {
    try {
      bestPolicy = validateDeclarativePolicyParams(rec.bestPolicy);
    } catch (err) {
      throw new PrototypeError(
        400,
        'invalid_turn',
        err instanceof Error ? err.message : 'Invalid bestPolicy.',
      );
    }
  }
  return {
    goal,
    goalMet: rec.goalMet === true,
    stopReason,
    iterations: clampNonNegativeInt(rec.iterations),
    episodesRun: clampNonNegativeInt(rec.episodesRun),
    bestSurvivedSec:
      typeof rec.bestSurvivedSec === 'number' &&
      Number.isFinite(rec.bestSurvivedSec) &&
      rec.bestSurvivedSec >= 0
        ? Math.round(rec.bestSurvivedSec * 1000) / 1000
        : 0,
    bestSpansCleared: clampNonNegativeInt(rec.bestSpansCleared),
    bestPolicy,
  };
}

function parseCheckpointSnapshot(value: unknown): PrototypeCheckpointSnapshot | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object') {
    throw new PrototypeError(400, 'invalid_checkpoint', 'checkpointSnapshot must be an object.');
  }
  const raw = value as Record<string, unknown>;
  const root = typeof raw.root === 'string' && raw.root.trim() ? raw.root.trim() : '/workspace';
  const createdAt =
    typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
      ? raw.createdAt
      : Date.now();
  if (!Array.isArray(raw.entries) || raw.entries.length > 2_000) {
    throw new PrototypeError(
      400,
      'invalid_checkpoint',
      'checkpointSnapshot.entries must be an array of at most 2000 items.',
    );
  }
  const entries: PrototypeCheckpointSnapshotEntry[] = raw.entries.map((entryRaw) => {
    const entry = (entryRaw ?? {}) as Record<string, unknown>;
    if (typeof entry.path !== 'string' || !entry.path.startsWith('/')) {
      throw new PrototypeError(400, 'invalid_checkpoint', 'Invalid checkpoint entry path.');
    }
    const type = entry.type === 'directory' ? 'directory' : 'file';
    const normalized: PrototypeCheckpointSnapshotEntry = {
      path: entry.path,
      type,
    };
    if (type === 'file') {
      normalized.content = typeof entry.content === 'string' ? entry.content : '';
    }
    return normalized;
  });
  return { root, entries, createdAt };
}

function countAuthoredFiles(entries: ReadonlyArray<{ path: string; type: string }>): number {
  return entries.filter((entry) => entry.type === 'file').length;
}

export async function listPrototypes(uid: string): Promise<{ prototypes: PrototypeSummary[] }> {
  const saved = await adminDb().collection('prototypes').where('ownerUid', '==', uid).get();
  const prototypes = saved.docs
    .map((doc) => {
      const stored = parseStoredDoc(uid, doc.data());
      return {
        id: doc.id,
        title: stored.title,
        template: stored.template,
        fileCount: stored.snapshotState.fileCount,
        updatedAt: stored.updatedAt,
        lastPrompt: stored.lastPrompt,
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  return { prototypes };
}

function parseOptionalReferences(
  value: unknown,
  code = 'invalid_prototype',
): ChatEntityReference[] | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = validateChatEntityReferences(value);
  if (parsed === 'invalid') {
    throw new PrototypeError(
      400,
      code,
      'references must be a list of up to 20 valid Studio entity references.',
    );
  }
  return parsed && parsed.length > 0 ? parsed : undefined;
}

function parseOptionalExecutionMode(
  value: unknown,
): PrototypeResolvedExecutionMode | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (value === 'agent' || value === 'stream' || value === 'practice') return value;
  throw new PrototypeError(400, 'invalid_turn', 'Unsupported executionMode.');
}

function parseOptionalSlashCommand(value: unknown): SlashCommandId | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new PrototypeError(400, 'invalid_turn', 'slashCommand must be a valid command name.');
  }
  const entry = getSlashCommand(value);
  if (!entry || entry.pinMode === 'client-only') {
    throw new PrototypeError(400, 'invalid_turn', `Unsupported slash command "${value}".`);
  }
  return entry.command;
}

function parseOptionalResultParts(value: unknown): ChatResultPart[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > 32) {
    throw new PrototypeError(
      400,
      'invalid_turn',
      'resultParts must be an array of at most 32 items.',
    );
  }
  const validKinds = new Set(['media-embed', 'action-card', 'link-list']);
  for (const item of value) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      !validKinds.has(String((item as Record<string, unknown>).kind))
    ) {
      throw new PrototypeError(400, 'invalid_turn', 'Invalid resultParts item.');
    }
  }
  return value.length > 0 ? (value as ChatResultPart[]) : undefined;
}

export function mergePreservedPrototypeResultParts(
  existingParts: readonly ChatResultPart[] | undefined,
  incomingParts: readonly ChatResultPart[] | undefined,
): ChatResultPart[] | undefined {
  if (!incomingParts || incomingParts.length === 0) {
    return existingParts && existingParts.length > 0 ? [...existingParts] : undefined;
  }
  if (!existingParts || existingParts.length === 0) {
    return [...incomingParts];
  }
  const confirmedByCallId = new Map<string, ActionCardPart>();
  for (const part of existingParts) {
    if (part.kind === 'action-card' && part.state !== 'staged') {
      confirmedByCallId.set(part.callId, part);
    }
  }
  if (confirmedByCallId.size === 0) {
    return [...incomingParts];
  }
  return incomingParts.map((part) => {
    if (part.kind === 'action-card' && part.state === 'staged') {
      return confirmedByCallId.get(part.callId) ?? part;
    }
    return part;
  });
}

/** Whether Auto model chose the turn's model. Absent means "leave as stored". */
function parseOptionalAutoModel(value: unknown, code: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw new PrototypeError(400, code, 'autoModel must be true or false.');
  }
  return value;
}

export async function createPrototype(
  uid: string,
  body: Record<string, unknown>,
): Promise<PrototypeResource> {
  const allowedKeys = new Set([
    'title',
    'template',
    'prompt',
    'references',
    'model',
    'effort',
    'autoModel',
  ]);
  if (Object.keys(body).some((key) => !allowedKeys.has(key))) {
    throw new PrototypeError(
      400,
      'invalid_prototype',
      'Only title, template, prompt, references, model, effort, and autoModel are supported.',
    );
  }
  if (
    body.template !== undefined &&
    body.template !== NODE_SQLITE_TEMPLATE_ID &&
    body.template !== VITE_REACT_TEMPLATE_ID
  ) {
    throw new PrototypeError(400, 'invalid_prototype', 'Unsupported prototype template.');
  }
  const promptText = parseOptionalPrompt(body.prompt);
  const references = parseOptionalReferences(body.references, 'invalid_prototype');
  const effectiveSeedPrompt =
    promptText ||
    (references && references.length > 0
      ? `Build an interactive prototype grounded in ${references.map((r) => `#${r.title}`).join(', ')}.`
      : null);
  const selectedTemplate: PrototypeTemplateId =
    body.template === VITE_REACT_TEMPLATE_ID
      ? VITE_REACT_TEMPLATE_ID
      : body.template === NODE_SQLITE_TEMPLATE_ID
        ? NODE_SQLITE_TEMPLATE_ID
        : inferPrototypeTemplateFromPrompt(effectiveSeedPrompt);
  const model = parseOptionalModel(body.model);
  const effort = parseOptionalEffort(body.effort);
  const autoModel = parseOptionalAutoModel(body.autoModel, 'invalid_prototype');
  const nextTitle =
    body.title !== undefined
      ? parseTitle(body.title)
      : promptText
        ? derivePrototypeTitle(promptText)
        : references?.[0]?.title
          ? derivePrototypeTitle(references[0].title)
          : 'Untitled prototype';

  const id = `pt${randomUUID().replaceAll('-', '')}`;
  const starterSnapshot = buildStarterSnapshot(nextTitle, selectedTemplate);
  const binaryFrame = encodeSnapshotBinary(starterSnapshot);
  const compressed = gzipSync(Buffer.from(binaryFrame));
  const snapshotPath = `prototypes/${uid}/${id}/snapshot-${randomUUID()}.bin.gz`;

  await adminBucket().file(snapshotPath).save(compressed, {
    resumable: false,
    contentType: 'application/gzip',
  });

  const now = Date.now();
  const stored: StoredPrototypeDoc = {
    ownerUid: uid,
    title: nextTitle,
    template: selectedTemplate,
    entryPort: VITE_REACT_ENTRY_PORT,
    createdAt: now,
    updatedAt: now,
    lastPrompt: effectiveSeedPrompt,
    lastInteractionId: null,
    snapshotState: {
      revision: 1,
      updatedAt: now,
      fileCount: countAuthoredFiles(starterSnapshot.entries),
      snapshotBytes: binaryFrame.byteLength,
      snapshotPath,
    },
  };

  await prototypeRef(id).set(stored);

  if (effectiveSeedPrompt) {
    const turnId = `turn_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    const pendingTurn: StoredPrototypeTurnDoc = {
      id: turnId,
      userPrompt: effectiveSeedPrompt,
      assistantText: '',
      status: 'pending',
      model,
      ...(autoModel ? { autoModel: true } : {}),
      effort,
      interactionId: null,
      ...(references ? { references } : {}),
      thoughtSummary: null,
      toolActivities: [],
      turnTrace: null,
      checkpointId: null,
      checkpointPath: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
    };
    await prototypeTurnsCol(id).doc(turnId).set(pendingTurn);
  }

  return toResource(id, stored);
}

export async function getPrototype(uid: string, id: string): Promise<PrototypeResource> {
  const snap = await prototypeRef(id).get();
  return toResource(id, parseStoredDoc(uid, snap.data()));
}

export async function listPrototypeTurns(
  uid: string,
  id: string,
): Promise<{ turns: PrototypeTurnRecord[]; lastInteractionId: string | null }> {
  const protoSnap = await prototypeRef(id).get();
  const storedProto = parseStoredDoc(uid, protoSnap.data());

  const turnSnap = await prototypeTurnsCol(id).orderBy('createdAt', 'asc').get();
  const turns = turnSnap.docs
    .map((doc) => toTurnRecord(doc.data() as StoredPrototypeTurnDoc))
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

  return {
    turns,
    lastInteractionId: storedProto.lastInteractionId,
  };
}

export async function savePrototypeTurn(
  uid: string,
  id: string,
  body: Record<string, unknown>,
): Promise<{ turn: PrototypeTurnRecord }> {
  const protoRef = prototypeRef(id);
  const protoSnap = await protoRef.get();
  parseStoredDoc(uid, protoSnap.data());

  const turnId =
    body.id !== undefined
      ? assertValidId(String(body.id), 'invalid_turn')
      : `turn_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const userPrompt = parseOptionalPrompt(body.userPrompt);
  if (!userPrompt) {
    throw new PrototypeError(400, 'invalid_turn', 'userPrompt is required.');
  }

  const assistantText =
    body.assistantText === undefined || body.assistantText === null
      ? ''
      : typeof body.assistantText === 'string' && body.assistantText.length <= MAX_ASSISTANT_CHARS
        ? body.assistantText
        : (() => {
            throw new PrototypeError(
              400,
              'invalid_turn',
              `assistantText must be a string up to ${MAX_ASSISTANT_CHARS} characters.`,
            );
          })();

  const status = body.status as PrototypeTurnStatus;
  if (!VALID_TURN_STATUSES.has(status)) {
    throw new PrototypeError(400, 'invalid_turn', 'Invalid turn status.');
  }

  const model = parseOptionalModel(body.model);
  const effort = parseOptionalEffort(body.effort);
  const autoModel = parseOptionalAutoModel(body.autoModel, 'invalid_turn');
  const executionMode = parseOptionalExecutionMode(body.executionMode);
  const references = parseOptionalReferences(body.references, 'invalid_turn');
  const slashCommand = parseOptionalSlashCommand(body.slashCommand);
  const resultParts = parseOptionalResultParts(body.resultParts);
  const interactionId =
    typeof body.interactionId === 'string' && body.interactionId.trim()
      ? body.interactionId.trim().slice(0, 256)
      : null;
  const thoughtSummary = parseThoughtSummary(body.thoughtSummary);
  const toolActivities = parseToolActivities(body.toolActivities);
  const turnTrace = parseTurnTrace(body.turnTrace);
  const errorMessage =
    typeof body.errorMessage === 'string' && body.errorMessage.trim()
      ? body.errorMessage.trim().slice(0, 2_000)
      : null;
  const checkpointSnapshot = parseCheckpointSnapshot(body.checkpointSnapshot);

  const turnRef = prototypeTurnsCol(id).doc(turnId);
  const existingSnap = await turnRef.get();
  const existingTurn = existingSnap.exists
    ? (existingSnap.data() as StoredPrototypeTurnDoc)
    : undefined;

  let checkpointId = existingTurn?.checkpointId ?? null;
  let checkpointPath = existingTurn?.checkpointPath ?? null;
  let obsoleteCheckpointPath: string | null = null;

  if (checkpointSnapshot) {
    const serialized = JSON.stringify(checkpointSnapshot);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_CHECKPOINT_JSON_BYTES) {
      throw new PrototypeError(
        413,
        'checkpoint_too_large',
        'Source checkpoint exceeds the 8 MiB persistence limit.',
      );
    }
    const nextCheckpointId = `cp_${turnId}`;
    const nextCheckpointPath = `prototypes/${uid}/${id}/checkpoints/${nextCheckpointId}-${randomUUID().slice(0, 8)}.json.gz`;
    await adminBucket()
      .file(nextCheckpointPath)
      .save(gzipSync(Buffer.from(serialized, 'utf8')), {
        resumable: false,
        contentType: 'application/gzip',
      });
    if (checkpointPath && checkpointPath !== nextCheckpointPath) {
      obsoleteCheckpointPath = checkpointPath;
    }
    checkpointId = nextCheckpointId;
    checkpointPath = nextCheckpointPath;
  }

  const now = Date.now();
  const rawStartedAt = body.startedAt;
  const parsedStartedAt =
    typeof rawStartedAt === 'number' && Number.isFinite(rawStartedAt) && rawStartedAt > 0
      ? Math.round(rawStartedAt)
      : undefined;
  const resolvedCreatedAt =
    existingTurn?.createdAt ??
    (parsedStartedAt !== undefined ? Math.min(parsedStartedAt, now) : now);
  const mergedRefs = references ?? existingTurn?.references;
  const mergedSlash =
    slashCommand !== undefined ? slashCommand : existingTurn?.slashCommand;
  const mergedExecutionMode =
    executionMode !== undefined ? executionMode : existingTurn?.executionMode;
  const mergedResultParts = mergePreservedPrototypeResultParts(
    existingTurn?.resultParts,
    resultParts,
  );
  const storedTurn: StoredPrototypeTurnDoc = {
    id: turnId,
    userPrompt,
    assistantText,
    status,
    ...(mergedExecutionMode !== undefined ? { executionMode: mergedExecutionMode } : {}),
    model: model ?? existingTurn?.model ?? null,
    ...((autoModel ?? existingTurn?.autoModel) ? { autoModel: true } : {}),
    effort: effort ?? existingTurn?.effort ?? null,
    interactionId: interactionId ?? existingTurn?.interactionId ?? null,
    ...(mergedRefs && mergedRefs.length > 0 ? { references: mergedRefs } : {}),
    ...(mergedSlash !== undefined ? { slashCommand: mergedSlash } : {}),
    ...(mergedResultParts && mergedResultParts.length > 0
      ? { resultParts: mergedResultParts }
      : {}),
    thoughtSummary,
    toolActivities,
    turnTrace: turnTrace ?? existingTurn?.turnTrace ?? null,
    checkpointId,
    checkpointPath,
    errorMessage,
    createdAt: resolvedCreatedAt,
    updatedAt: now,
  };

  await turnRef.set(storedTurn);

  const protoPatch: Record<string, unknown> = {
    updatedAt: now,
  };
  if (!mergedSlash) {
    protoPatch.lastPrompt = userPrompt;
    if (interactionId) {
      protoPatch.lastInteractionId = interactionId;
    }
  }
  await protoRef.update(protoPatch);

  if (obsoleteCheckpointPath) {
    await adminBucket()
      .file(obsoleteCheckpointPath)
      .delete()
      .catch(() => {});
  }

  return { turn: toTurnRecord(storedTurn) };
}

export async function getPrototypeTurnActionCard(
  uid: string,
  prototypeId: string,
  turnId: string,
  callId: string,
): Promise<ActionCardPart | null> {
  const protoSnap = await prototypeRef(prototypeId).get();
  parseStoredDoc(uid, protoSnap.data());

  const turnSnap = await prototypeTurnsCol(prototypeId)
    .doc(assertValidId(turnId, 'invalid_turn'))
    .get();
  if (!turnSnap.exists) return null;
  const stored = turnSnap.data() as StoredPrototypeTurnDoc;
  const matched = stored.resultParts?.find(
    (part): part is ActionCardPart => part.kind === 'action-card' && part.callId === callId,
  );
  return matched ?? null;
}

export async function updatePrototypeTurnActionCard(
  uid: string,
  prototypeId: string,
  turnId: string,
  callId: string,
  updater: (current: ActionCardPart) => ActionCardPart,
): Promise<ActionCardPart | null> {
  const protoRef = prototypeRef(prototypeId);
  const turnRef = prototypeTurnsCol(prototypeId).doc(assertValidId(turnId, 'invalid_turn'));

  return adminDb().runTransaction(async (tx) => {
    const protoSnap = await tx.get(protoRef);
    parseStoredDoc(uid, protoSnap.data());

    const turnSnap = await tx.get(turnRef);
    if (!turnSnap.exists) return null;
    const stored = turnSnap.data() as StoredPrototypeTurnDoc;
    if (!stored.resultParts || stored.resultParts.length === 0) return null;

    let updatedCard: ActionCardPart | null = null;
    const nextParts = stored.resultParts.map((part) => {
      if (part.kind === 'action-card' && part.callId === callId) {
        updatedCard = updater(part);
        return updatedCard;
      }
      return part;
    });

    if (!updatedCard) return null;
    tx.update(turnRef, {
      resultParts: nextParts,
      updatedAt: Date.now(),
    });
    return updatedCard;
  });
}

export async function loadPrototypeTurnCheckpoint(
  uid: string,
  id: string,
  turnId: string,
): Promise<{ checkpointId: string; snapshot: PrototypeCheckpointSnapshot }> {
  const protoSnap = await prototypeRef(id).get();
  parseStoredDoc(uid, protoSnap.data());

  const turnSnap = await prototypeTurnsCol(id)
    .doc(assertValidId(turnId, 'checkpoint_not_found'))
    .get();
  const storedTurn = turnSnap.exists
    ? (turnSnap.data() as StoredPrototypeTurnDoc)
    : undefined;
  if (!storedTurn?.checkpointPath || !storedTurn.checkpointId) {
    throw new PrototypeError(
      404,
      'checkpoint_not_found',
      'No saved version checkpoint exists for that turn.',
    );
  }

  const [compressed] = await adminBucket().file(storedTurn.checkpointPath).download();
  const parsed = JSON.parse(
    gunzipSync(compressed).toString('utf8'),
  ) as PrototypeCheckpointSnapshot;
  return {
    checkpointId: storedTurn.checkpointId,
    snapshot: parsed,
  };
}

export async function updatePrototypeMetadata(
  uid: string,
  id: string,
  body: Record<string, unknown>,
): Promise<PrototypeResource> {
  if (Object.keys(body).some((key) => !['title', 'expectedRevision'].includes(key))) {
    throw new PrototypeError(
      400,
      'invalid_prototype',
      'Only title and expectedRevision are supported.',
    );
  }
  const nextTitle = parseTitle(body.title);
  const expectedRevision =
    body.expectedRevision === undefined ? undefined : Number(body.expectedRevision);
  if (
    expectedRevision !== undefined &&
    (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
  ) {
    throw new PrototypeError(
      400,
      'invalid_prototype',
      'expectedRevision must be a non-negative integer.',
    );
  }

  const ref = prototypeRef(id);
  return adminDb().runTransaction(async (tx) => {
    const current = parseStoredDoc(uid, (await tx.get(ref)).data());
    if (expectedRevision !== undefined && current.snapshotState.revision !== expectedRevision) {
      throw new PrototypeError(
        409,
        'prototype_conflict',
        'This prototype changed elsewhere. Reload before applying metadata updates.',
      );
    }
    const updatedAt = Date.now();
    const nextSnapshotState: StoredSnapshotState = {
      ...current.snapshotState,
      revision: current.snapshotState.revision + 1,
      updatedAt,
    };
    const nextDoc: StoredPrototypeDoc = {
      ...current,
      title: nextTitle,
      updatedAt,
      snapshotState: nextSnapshotState,
    };
    tx.update(ref, { title: nextTitle, updatedAt, snapshotState: nextSnapshotState });
    return toResource(id, nextDoc);
  });
}

export async function loadPrototypeSnapshotBinary(
  uid: string,
  id: string,
): Promise<{ binaryFrame: Uint8Array; revision: number }> {
  const snap = await prototypeRef(id).get();
  const stored = parseStoredDoc(uid, snap.data());
  const [compressed] = await adminBucket().file(stored.snapshotState.snapshotPath).download();
  const rawBytes = new Uint8Array(gunzipSync(compressed));
  // Validate snapshot integrity before serving.
  decodeSnapshotBinary(rawBytes);
  return { binaryFrame: rawBytes, revision: stored.snapshotState.revision };
}

export async function savePrototypeSnapshotBinary(
  uid: string,
  id: string,
  rawBinaryFrame: Uint8Array,
  expectedRevision?: number,
): Promise<PrototypeResource> {
  if (
    !rawBinaryFrame.byteLength ||
    rawBinaryFrame.byteLength > MAX_PERSISTED_SNAPSHOT_BYTES + 2 * 1024 * 1024
  ) {
    throw new PrototypeError(
      413,
      'snapshot_too_large',
      'Prototype snapshot is empty or exceeds the 16 MiB persistence limit.',
    );
  }
  if (
    expectedRevision !== undefined &&
    (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
  ) {
    throw new PrototypeError(
      400,
      'invalid_prototype',
      'expectedRevision must be a non-negative integer.',
    );
  }

  let normalizedSnapshot;
  try {
    normalizedSnapshot = pruneSnapshot(decodeSnapshotBinary(rawBinaryFrame));
  } catch (error) {
    throw new PrototypeError(400, 'invalid_snapshot', (error as Error).message);
  }

  const normalizedBinary = encodeSnapshotBinary(normalizedSnapshot);
  const compressed = gzipSync(Buffer.from(normalizedBinary));
  const ref = prototypeRef(id);

  // Verify ownership before writing the new immutable blob to Storage.
  parseStoredDoc(uid, (await ref.get()).data());

  const nextSnapshotPath = `prototypes/${uid}/${id}/snapshot-${randomUUID()}.bin.gz`;
  await adminBucket().file(nextSnapshotPath).save(compressed, {
    resumable: false,
    contentType: 'application/gzip',
  });

  let obsoletePath: string | null = null;
  try {
    const updated = await adminDb().runTransaction(async (tx) => {
      const current = parseStoredDoc(uid, (await tx.get(ref)).data());
      if (expectedRevision !== undefined && current.snapshotState.revision !== expectedRevision) {
        throw new PrototypeError(
          409,
          'prototype_conflict',
          'This prototype was saved in another tab. Reload to sync the latest snapshot.',
        );
      }
      obsoletePath = current.snapshotState.snapshotPath;
      const updatedAt = Date.now();
      const nextSnapshotState: StoredSnapshotState = {
        revision: current.snapshotState.revision + 1,
        updatedAt,
        fileCount: countAuthoredFiles(normalizedSnapshot.entries),
        snapshotBytes: normalizedBinary.byteLength,
        snapshotPath: nextSnapshotPath,
      };
      tx.update(ref, { updatedAt, snapshotState: nextSnapshotState });
      return toResource(id, { ...current, updatedAt, snapshotState: nextSnapshotState });
    });

    if (obsoletePath && obsoletePath !== nextSnapshotPath) {
      await adminBucket()
        .file(obsoletePath)
        .delete()
        .catch(() => {});
    }
    return updated;
  } catch (error) {
    await adminBucket()
      .file(nextSnapshotPath)
      .delete()
      .catch(() => {});
    throw error;
  }
}

export async function resetPrototypeToStarter(
  uid: string,
  id: string,
): Promise<PrototypeResource> {
  const current = await getPrototype(uid, id);
  const starter = buildStarterSnapshot(current.title, current.template);
  const updated = await savePrototypeSnapshotBinary(uid, id, encodeSnapshotBinary(starter));
  await prototypeRef(id).update({ lastPrompt: null, lastInteractionId: null });
  await prototypePracticeJournalRef(id).delete().catch(() => {});
  const turnSnap = await prototypeTurnsCol(id).get();
  await Promise.all(
    turnSnap.docs.map(async (doc) => {
      const turnData = doc.data() as StoredPrototypeTurnDoc;
      if (turnData.checkpointPath) {
        await adminBucket().file(turnData.checkpointPath).delete().catch(() => {});
      }
      await doc.ref.delete().catch(() => {});
    }),
  );
  return {
    ...updated,
    lastPrompt: null,
    lastInteractionId: null,
  };
}

export async function deletePrototype(uid: string, id: string): Promise<void> {
  const ref = prototypeRef(id);
  let snapshotPath: string | null = null;
  await adminDb().runTransaction(async (tx) => {
    const stored = parseStoredDoc(uid, (await tx.get(ref)).data());
    snapshotPath = stored.snapshotState.snapshotPath;
    tx.delete(ref);
  });

  await prototypePracticeJournalRef(id).delete().catch(() => {});
  const turnSnap = await prototypeTurnsCol(id).get();
  await Promise.all(turnSnap.docs.map((doc) => doc.ref.delete().catch(() => {})));
  await cleanupPrototypeRpcSubcollections(id);
  await cleanupPrototypeStateSubcollection(id);

  await adminBucket()
    .deleteFiles({ prefix: `prototypes/${uid}/${id}/` })
    .catch(async () => {
      if (snapshotPath) {
        await adminBucket()
          .file(snapshotPath)
          .delete()
          .catch(() => {});
      }
    });
}

function sanitizeStoredDeathContext(raw: unknown): PracticeDeathContext | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const pickObj = (v: unknown): Record<string, unknown> | null =>
    v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : null;
  return {
    diagnosticSummary:
      typeof rec.diagnosticSummary === 'string' ? rec.diagnosticSummary.slice(0, 600) : '',
    ...(pickObj(rec.runner) ? { runner: pickObj(rec.runner) } : {}),
    ...(pickObj(rec.currentSpan) ? { currentSpan: pickObj(rec.currentSpan) } : {}),
    ...(pickObj(rec.nextSpan) ? { nextSpan: pickObj(rec.nextSpan) } : {}),
    ...(pickObj(rec.lastJump) ? { lastJump: pickObj(rec.lastJump) } : {}),
    ...(pickObj(rec.lavaEntry) ? { lavaEntry: pickObj(rec.lavaEntry) } : {}),
    ...(pickObj(rec.nearestFoe) ? { nearestFoe: pickObj(rec.nearestFoe) } : {}),
  };
}

function parsePracticeJournalDocument(prototypeId: string, raw: unknown): PracticeJournal {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PrototypeError(400, 'invalid_practice_journal', 'Practice journal must be a JSON object.');
  }
  const rec = raw as Record<string, unknown>;
  const now = Date.now();
  const createdAt =
    typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) && rec.createdAt > 0
      ? Math.round(rec.createdAt)
      : now;

  const probe =
    typeof rec.probe === 'string' && rec.probe.trim() ? rec.probe.trim().slice(0, 64) : null;
  const rulesBrief =
    typeof rec.rulesBrief === 'string' && rec.rulesBrief.trim()
      ? rec.rulesBrief.trim().slice(0, MAX_PRACTICE_BRIEF_CHARS)
      : null;

  if (rec.attempts !== undefined && !Array.isArray(rec.attempts)) {
    throw new PrototypeError(400, 'invalid_practice_journal', 'attempts must be an array.');
  }
  const rawAttempts = Array.isArray(rec.attempts)
    ? rec.attempts.slice(-MAX_STORED_PRACTICE_ATTEMPTS)
    : [];
  const attempts: PracticeJournalAttempt[] = rawAttempts.map((itemRaw, idx) => {
    const item = (itemRaw ?? {}) as Record<string, unknown>;
    let policy;
    try {
      policy = validateDeclarativePolicyParams(item.policy ?? {});
    } catch (err) {
      throw new PrototypeError(
        400,
        'invalid_practice_journal',
        err instanceof PracticeBridgeError ? err.message : 'Invalid policy in journal attempt.',
      );
    }
    const outcome =
      item.outcome === 'target_reached' || item.outcome === 'limit_reached'
        ? item.outcome
        : 'defeat';
    return {
      attemptIndex:
        typeof item.attemptIndex === 'number' && Number.isFinite(item.attemptIndex) && item.attemptIndex >= 1
          ? Math.round(item.attemptIndex)
          : idx + 1,
      createdAt:
        typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) && item.createdAt > 0
          ? Math.round(item.createdAt)
          : now,
      seed:
        typeof item.seed === 'number' && Number.isFinite(item.seed) ? Math.trunc(item.seed) : 0,
      policy,
      outcome,
      targetMet: item.targetMet === true,
      survivedSec:
        typeof item.survivedSec === 'number' &&
        Number.isFinite(item.survivedSec) &&
        item.survivedSec >= 0
          ? Math.round(item.survivedSec * 1000) / 1000
          : 0,
      spansCleared: clampNonNegativeInt(item.spansCleared),
      defeatCause:
        typeof item.defeatCause === 'string' && item.defeatCause.trim()
          ? item.defeatCause.trim().slice(0, 64)
          : null,
      diagnosticSummary:
        typeof item.diagnosticSummary === 'string' && item.diagnosticSummary.trim()
          ? item.diagnosticSummary.trim().slice(0, 600)
          : null,
      deathContext: sanitizeStoredDeathContext(item.deathContext),
    };
  });

  let best: PracticeJournalBestRecord | null = null;
  if (rec.best !== undefined && rec.best !== null) {
    if (typeof rec.best !== 'object' || Array.isArray(rec.best)) {
      throw new PrototypeError(400, 'invalid_practice_journal', 'best must be an object or null.');
    }
    const b = rec.best as Record<string, unknown>;
    let bestPolicy;
    try {
      bestPolicy = validateDeclarativePolicyParams(b.policy ?? {});
    } catch (err) {
      throw new PrototypeError(
        400,
        'invalid_practice_journal',
        err instanceof PracticeBridgeError ? err.message : 'Invalid best.policy.',
      );
    }
    best = {
      attemptIndex: Math.max(1, clampNonNegativeInt(b.attemptIndex) || 1),
      seed: typeof b.seed === 'number' && Number.isFinite(b.seed) ? Math.trunc(b.seed) : 0,
      survivedSec:
        typeof b.survivedSec === 'number' && Number.isFinite(b.survivedSec) && b.survivedSec >= 0
          ? Math.round(b.survivedSec * 1000) / 1000
          : 0,
      spansCleared: clampNonNegativeInt(b.spansCleared),
      outcome:
        b.outcome === 'target_reached' || b.outcome === 'limit_reached' ? b.outcome : 'defeat',
      policy: bestPolicy,
      updatedAt:
        typeof b.updatedAt === 'number' && Number.isFinite(b.updatedAt) && b.updatedAt > 0
          ? Math.round(b.updatedAt)
          : now,
    };
  }

  if (rec.lessons !== undefined && !Array.isArray(rec.lessons)) {
    throw new PrototypeError(400, 'invalid_practice_journal', 'lessons must be an array.');
  }
  const rawLessons = Array.isArray(rec.lessons)
    ? rec.lessons.slice(-MAX_STORED_PRACTICE_LESSONS)
    : [];
  const lessons: PracticeJournalLesson[] = rawLessons
    .map((itemRaw, idx) => {
      const item = (itemRaw ?? {}) as Record<string, unknown>;
      const rule = typeof item.rule === 'string' ? item.rule.trim().slice(0, 320) : '';
      if (!rule) return null;
      return {
        id:
          typeof item.id === 'string' && item.id.trim()
            ? item.id.trim().slice(0, 64)
            : `les_${idx + 1}`,
        attemptIndex: Math.max(0, clampNonNegativeInt(item.attemptIndex)),
        rule,
        evidence:
          typeof item.evidence === 'string' && item.evidence.trim()
            ? item.evidence.trim().slice(0, 240)
            : 'recorded telemetry',
        createdAt:
          typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) && item.createdAt > 0
            ? Math.round(item.createdAt)
            : now,
      };
    })
    .filter((item): item is PracticeJournalLesson => item !== null);

  return {
    version: 1,
    prototypeId,
    probe,
    rulesBrief,
    best,
    attempts,
    lessons,
    createdAt,
    updatedAt: now,
  };
}

function parseRunPolicyResultPayload(raw: unknown): RunPolicyResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PrototypeError(400, 'invalid_practice_journal', 'result must be a RunPolicyResult object.');
  }
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.episodes)) {
    throw new PrototypeError(400, 'invalid_practice_journal', 'result.episodes must be an array.');
  }
  let appliedPolicy;
  try {
    appliedPolicy = validateDeclarativePolicyParams(rec.appliedPolicy ?? {});
  } catch (err) {
    throw new PrototypeError(
      400,
      'invalid_practice_journal',
      err instanceof PracticeBridgeError ? err.message : 'Invalid appliedPolicy.',
    );
  }
  const episodes: RunPolicyResult['episodes'] = rec.episodes.slice(0, 10).map((epRaw, idx) => {
    const ep = (epRaw ?? {}) as Record<string, unknown>;
    const outcome: 'target_reached' | 'defeat' | 'limit_reached' =
      ep.outcome === 'target_reached' || ep.outcome === 'limit_reached'
        ? ep.outcome
        : 'defeat';
    return {
      episodeIndex: clampNonNegativeInt(ep.episodeIndex ?? idx),
      seed: typeof ep.seed === 'number' && Number.isFinite(ep.seed) ? Math.trunc(ep.seed) : 0,
      survivedSec:
        typeof ep.survivedSec === 'number' && Number.isFinite(ep.survivedSec) && ep.survivedSec >= 0
          ? Math.round(ep.survivedSec * 1000) / 1000
          : 0,
      wallDurationMs: clampNonNegativeInt(ep.wallDurationMs),
      frames: clampNonNegativeInt(ep.frames),
      spansCleared: clampNonNegativeInt(ep.spansCleared),
      bestSpans: clampNonNegativeInt(ep.bestSpans),
      outcome,
      defeatCause:
        typeof ep.defeatCause === 'string' && ep.defeatCause.trim()
          ? ep.defeatCause.trim().slice(0, 64)
          : null,
      deathContext: sanitizeStoredDeathContext(ep.deathContext),
      recentDecisions: [],
    };
  });
  return {
    ok: true,
    probe: typeof rec.probe === 'string' && rec.probe.trim() ? rec.probe.trim().slice(0, 64) : 'default',
    seed: typeof rec.seed === 'number' && Number.isFinite(rec.seed) ? Math.trunc(rec.seed) : 0,
    appliedPolicy,
    targetMet: rec.targetMet === true,
    bestSurvivedSec: episodes.reduce((m, e) => Math.max(m, e.survivedSec), 0),
    bestSpansCleared: episodes.reduce((m, e) => Math.max(m, e.spansCleared), 0),
    episodes,
  };
}

export async function loadPrototypePracticeJournal(
  uid: string,
  id: string,
): Promise<{ journal: PracticeJournal }> {
  const protoSnap = await prototypeRef(id).get();
  parseStoredDoc(uid, protoSnap.data());

  const journalSnap = await prototypePracticeJournalRef(id).get();
  if (!journalSnap.exists) {
    return { journal: createEmptyPracticeJournal(id) };
  }
  return {
    journal: parsePracticeJournalDocument(id, journalSnap.data()),
  };
}

export async function savePrototypePracticeJournal(
  uid: string,
  id: string,
  body: Record<string, unknown>,
): Promise<{ journal: PracticeJournal }> {
  const protoRef = prototypeRef(id);
  const journalRef = prototypePracticeJournalRef(id);

  if (body.result !== undefined) {
    const parsedResult = parseRunPolicyResultPayload(body.result);
    const parsedGoal =
      body.goal !== undefined && body.goal !== null ? parsePracticeGoalPayload(body.goal) : undefined;
    const rawLessons = Array.isArray(body.lessons) ? body.lessons : undefined;
    const lessons = rawLessons
      ?.map((item): { rule: string; evidence?: string } | string | null => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && typeof (item as { rule?: unknown }).rule === 'string') {
          const rec = item as { rule: string; evidence?: unknown };
          return {
            rule: rec.rule,
            ...(typeof rec.evidence === 'string' ? { evidence: rec.evidence } : {}),
          };
        }
        return null;
      })
      .filter((item): item is { rule: string; evidence?: string } | string => item !== null);
    const rulesBrief =
      body.rulesBrief === undefined
        ? undefined
        : typeof body.rulesBrief === 'string'
          ? body.rulesBrief
          : null;

    const updated = await adminDb().runTransaction(async (tx) => {
      const protoSnap = await tx.get(protoRef);
      parseStoredDoc(uid, protoSnap.data());
      const currentSnap = await tx.get(journalRef);
      const currentJournal = currentSnap.exists
        ? parsePracticeJournalDocument(id, currentSnap.data())
        : createEmptyPracticeJournal(id);
      const nextJournal = applyEpisodeToPracticeJournal(currentJournal, {
        result: parsedResult,
        ...(parsedGoal ? { goal: parsedGoal } : {}),
        ...(lessons ? { lessons } : {}),
        ...(rulesBrief !== undefined ? { rulesBrief } : {}),
      });
      tx.set(journalRef, nextJournal as unknown as Record<string, unknown>);
      return nextJournal;
    });
    return { journal: updated };
  }

  const candidateRaw =
    body.journal !== undefined && body.journal !== null ? body.journal : body;
  const sanitized = parsePracticeJournalDocument(id, candidateRaw);

  await adminDb().runTransaction(async (tx) => {
    const protoSnap = await tx.get(protoRef);
    parseStoredDoc(uid, protoSnap.data());
    tx.set(journalRef, sanitized as unknown as Record<string, unknown>);
  });

  return { journal: sanitized };
}

export async function clearPrototypePracticeJournal(
  uid: string,
  id: string,
): Promise<{ cleared: true; journal: PracticeJournal }> {
  const protoSnap = await prototypeRef(id).get();
  parseStoredDoc(uid, protoSnap.data());
  await prototypePracticeJournalRef(id).delete().catch(() => {});
  return {
    cleared: true,
    journal: createEmptyPracticeJournal(id),
  };
}
