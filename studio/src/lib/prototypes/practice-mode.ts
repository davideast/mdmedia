/**
 * Harness-owned iterative Practice Mode loop (`strategyId: 'practice-loop'`)
 * for Studio Prototypes.
 *
 * Key invariants:
 * - Bounded product budget: at most `MAX_PRACTICE_ITERATIONS` (40) iterations
 *   and `MAX_PRACTICE_DURATION_MS` (10 minutes).
 * - Stateless compact per-iteration context: resets `lastInteractionId` before
 *   every model step and sends only `[system, user]` containing the distilled
 *   rules brief, current best policy, recent failure diagnostics, and lessons.
 * - Ground-truth verification: the model CANNOT self-declare victory in prose;
 *   only `isPracticeGoalMetByResult(goal, runResult)` against harness-enforced
 *   `seed` and `until` telemetry ends the loop with `goalMet: true`.
 */

import type { PageDriver } from '@inbrowser/driver';
import type {
  ModelEvent,
  ModelRequest,
  ModelUsage,
  ToolSpec,
} from '@inbrowser/model';
import type { Sandbox } from '@inbrowser/sandbox';
import { extractThoughtHeadline } from '../chat/thought-headline';
import type {
  PrototypePracticeGoal,
  PrototypePracticeStopReason,
  PrototypeTurnPracticeOutcome,
  PrototypeTurnStepTrace,
  PrototypeTurnThoughtSummary,
  PrototypeTurnToolActivityDetails,
  PrototypeTurnToolErrorTrace,
  PrototypeTurnTrace,
} from '../prototype';
import {
  PracticeBridgeError,
  createPracticeTools,
  validateDeclarativePolicyParams,
  type PracticePolicyParams,
  type PracticePreviewBridge,
  type PracticeSenseResult,
  type RunPolicyResult,
  type RunPolicyUntil,
} from './practice-bridge';
import {
  MAX_PRACTICE_DURATION_MS,
  MAX_PRACTICE_ITERATIONS,
  applyEpisodeToPracticeJournal,
  createEmptyPracticeJournal,
  distillPracticeRulesBrief,
  formatPracticeJournalPromptContext,
  isPracticeGoalMetByResult,
  parsePracticeGoalFromPrompt,
  type PracticeJournal,
} from './practice-journal';
import type {
  PrototypeAgentUiEvent,
  PrototypeCancelReason,
  PrototypeControllerModelClient,
  PrototypeToolActivityItem,
  PrototypeTurnRunOutcome,
} from './prototype-agent';

export interface SavePracticeJournalInput {
  result?: RunPolicyResult;
  goal?: PrototypePracticeGoal;
  lessons?: ReadonlyArray<{ rule: string; evidence?: string } | string>;
  rulesBrief?: string | null;
  journal?: PracticeJournal;
}

export interface PracticeJournalStorePort {
  load(signal?: AbortSignal): Promise<PracticeJournal>;
  save(input: SavePracticeJournalInput, signal?: AbortSignal): Promise<PracticeJournal>;
}

export function createInMemoryPracticeJournalStore(
  prototypeId = 'proto_practice',
  initial?: PracticeJournal,
): PracticeJournalStorePort {
  let state: PracticeJournal = initial
    ? {
        ...initial,
        best: initial.best ? { ...initial.best, policy: { ...initial.best.policy } } : null,
        attempts: [...initial.attempts],
        lessons: [...initial.lessons],
      }
    : createEmptyPracticeJournal(prototypeId);

  return {
    async load() {
      return {
        ...state,
        best: state.best ? { ...state.best, policy: { ...state.best.policy } } : null,
        attempts: [...state.attempts],
        lessons: [...state.lessons],
      };
    },
    async save(input) {
      if (input.result) {
        state = applyEpisodeToPracticeJournal(state, {
          result: input.result,
          ...(input.goal ? { goal: input.goal } : {}),
          ...(input.lessons ? { lessons: input.lessons } : {}),
          ...(input.rulesBrief !== undefined ? { rulesBrief: input.rulesBrief } : {}),
        });
      } else if (input.journal) {
        state = {
          ...input.journal,
          updatedAt: Date.now(),
        };
      } else if (input.rulesBrief !== undefined) {
        state = {
          ...state,
          rulesBrief: input.rulesBrief,
          updatedAt: Date.now(),
        };
      }
      return this.load();
    },
  };
}

export interface RunPrototypePracticeTurnOptions {
  prototypeId?: string;
  prototypeTitle: string;
  prompt: string;
  sandbox: Sandbox;
  modelClient: PrototypeControllerModelClient;
  practiceBridge: PracticePreviewBridge;
  previewDriver?: PageDriver;
  journalStore?: PracticeJournalStorePort;
  turnId?: string;
  signal?: AbortSignal;
  getCancelReason?: () => PrototypeCancelReason | null;
  onEvent?: (event: PrototypeAgentUiEvent) => void;
  maxIterations?: number;
  maxDurationMs?: number;
  plateauLimit?: number;
  probeReadyTimeoutMs?: number;
}

const IGNORED_GUIDE_DIRS = new Set(['node_modules', '.vite', '.git', 'dist', 'build']);
const MAX_GUIDE_SEARCH_FILES = 120;
const MAX_GUIDE_READ_CHARS = 16_000;
const MAX_INLINE_CAPTURE_IMAGE_BYTES = 180_000;
const INLINE_IMAGE_MIME_TYPES = new Set(['image/webp', 'image/png', 'image/jpeg']);

function encodeBytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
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
  if (mimeType) out.captureMimeType = mimeType;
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

function scoreGuidePath(relPath: string): number {
  const lower = relPath.toLowerCase();
  if (!lower.endsWith('.md')) return -1;
  const base = lower.split('/').pop() ?? lower;
  if (base === 'satisfy.md' || base.endsWith('-satisfy.md')) return 100;
  if (base.includes('guide') || lower.includes('/guides/')) return 85;
  if (base.includes('rules') || base.includes('mechanics')) return 75;
  if (base === 'readme.md') return 60;
  return 30;
}

/**
 * Finds at most ONE markdown rules/mechanics guide inside `/workspace` without
 * ever reading `.ts`/`.tsx`/`.js` implementation source files.
 */
export async function discoverWorkspaceGuideMarkdown(
  sandbox: Sandbox,
  signal?: AbortSignal,
): Promise<string | null> {
  const root = sandbox.fs.root.replace(/\/+$/, '') || '/workspace';
  const candidates: Array<{ fullPath: string; relPath: string; score: number }> = [];
  let visited = 0;

  async function walk(dir: string, depth: number): Promise<void> {
    if (signal?.aborted || depth > 5 || visited >= MAX_GUIDE_SEARCH_FILES) return;
    let dirents;
    try {
      dirents = await sandbox.fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dirents) {
      if (signal?.aborted || visited >= MAX_GUIDE_SEARCH_FILES) return;
      if (IGNORED_GUIDE_DIRS.has(entry.name)) continue;
      const fullPath = dir === '/' ? `/${entry.name}` : `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        visited += 1;
        const relPath = fullPath.startsWith(`${root}/`)
          ? fullPath.slice(root.length + 1)
          : entry.name;
        const score = scoreGuidePath(relPath);
        if (score > 0) {
          candidates.push({ fullPath, relPath, score });
        }
      }
    }
  }

  await walk(root, 0);
  if (candidates.length === 0 || signal?.aborted) return null;

  candidates.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
  const chosen = candidates[0]!;
  try {
    const raw = await sandbox.fs.promises.readFile(chosen.fullPath, 'utf8');
    return typeof raw === 'string' && raw.trim() ? raw.slice(0, MAX_GUIDE_READ_CHARS) : null;
  } catch {
    return null;
  }
}

export function buildPrototypePracticeSystemPrompt(prototypeTitle: string): string {
  return [
    `You are the Studio Practice Policy Optimizer playing "${prototypeTitle}" live at real-time animation frame rate.`,
    'Practice Loop Rules (CRITICAL):',
    '1. Purely Declarative Parameter-Table Policy:',
    '   - Every iteration, propose ONE revised `policy` object via `ui_run_policy({ policy, lessons })` containing ONLY finite numbers, booleans, or tactic enum tokens defined in `<rules_brief>`.',
    '   - Set every relevant parameter explicitly rather than leaving critical thresholds at zero/disabled baselines.',
    '   - Executable code strings, JS expressions, functions, and keys like `code`, `fn`, `script`, or `eval` are strictly forbidden and rejected.',
    '2. Quantitative Telemetry Diagnosis from `<practice_context>`:',
    '   - Inspect `<rules_brief>`, `<best_policy>`, `<recent_failures>` (`diagnosticSummary` and `deathContext`), and `<lessons>`.',
    '   - Map each physical failure mode directly to the corresponding schema parameters in `<rules_brief>`:',
    '     • Late takeoff or running off an edge / unstable surface before jumping -> increase takeoff lead distance and speed-scaled lead time (plus extra lead on crumbling/collapsing surfaces).',
    '     • Falling short of the next platform left edge (`shortOfLeftEdgePx > 0`) -> increase base jump hold duration and gap/elevation hold scaling so the arc carries across wider gaps and upward climbs.',
    '     • Overshooting past a platform right edge (`pastRightEdgePx > 0`) -> moderate hold scaling or set an aerial drop/dive margin to land cleanly inside narrow platforms.',
    '     • Defeated on contact with a moving hazard/foe -> set obstacle jump trigger distance and hold duration so the trajectory clears or lands above the hazard rather than colliding horizontally.',
    '     • Uncontrolled launch or missed landing after a bounce/spring surface -> switch the surface tactic enum in `<rules_brief>` (for example diving onto or vaulting the pad) to control trajectory.',
    '   - Preserve parameter values from `<best_policy>` that improved progress and make decisive, quantitative adjustments to fix the specific failure shown in the latest `deathContext`.',
    '   - Pass 1-2 short, evidence-backed `lessons` strings on `ui_run_policy` recording what the previous attempt proved.',
    '3. Harness Owns Ground-Truth Completion:',
    '   - Live `ui_sense` state is ALREADY provided in `<live_probe_state>` on every iteration—do NOT call `ui_sense` first; call `ui_run_policy({ policy, lessons })` directly.',
    '   - You CANNOT declare victory in text. Do NOT emit conversational prose instead of calling `ui_run_policy`.',
    '   - Call `ui_run_policy` on every iteration; the harness automatically verifies live telemetry on the target seed and finishes immediately once the goal is met.',
  ].join('\n\n');
}

export function formatLiveProbeStateXml(sense: PracticeSenseResult): string {
  const st = sense.state ?? {};
  const compact: Record<string, unknown> = {
    probe: sense.probe,
    ...(st.seed !== undefined ? { seed: st.seed } : {}),
    ...(st.phase !== undefined ? { phase: st.phase } : {}),
    ...(st.survivedSec !== undefined ? { survivedSec: st.survivedSec } : {}),
    ...(st.spansCleared !== undefined ? { spansCleared: st.spansCleared } : {}),
    ...(st.currentSpan !== undefined ? { currentSpan: st.currentSpan } : {}),
    ...(Array.isArray(st.upcomingSpans)
      ? { upcomingSpans: st.upcomingSpans.slice(0, 3) }
      : {}),
    ...(Array.isArray(st.nearestFoes)
      ? { nearestFoes: st.nearestFoes.slice(0, 4) }
      : {}),
  };
  return [
    '<live_probe_state note="Live ui_sense state is already provided here; call ui_run_policy({ policy, lessons }) directly.">',
    JSON.stringify(compact).slice(0, 1_800),
    '</live_probe_state>',
  ].join('\n');
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isNoProbeError(err: unknown): boolean {
  if (err instanceof PracticeBridgeError) {
    return err.code === 'NO_PRACTICE_PROBE' || err.code === 'UNKNOWN_PRACTICE_PROBE';
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no practice probes|unknown practice probe/i.test(msg);
}

function isTransientPreviewStartupError(err: unknown): boolean {
  if (isNoProbeError(err)) return true;
  if (err instanceof PracticeBridgeError) {
    return err.code === 'PREVIEW_UNAVAILABLE' || err.code === 'PRACTICE_TIMEOUT';
  }
  return false;
}

function extractLessonsArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw.slice(0, 4)) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim().slice(0, 320));
    } else if (
      item &&
      typeof item === 'object' &&
      typeof (item as { rule?: unknown }).rule === 'string' &&
      (item as { rule: string }).rule.trim()
    ) {
      out.push((item as { rule: string }).rule.trim().slice(0, 320));
    }
  }
  return out;
}

function buildEnforcedUntil(
  goal: PrototypePracticeGoal,
  remainingBudgetMs: number,
): RunPolicyUntil {
  const safeRemainingMs = Math.max(5_000, Math.round(remainingBudgetMs));
  if (goal.metric === 'spansCleared') {
    return {
      spansCleared: goal.target,
      survivedSec: 600,
      maxWallMs: Math.min(safeRemainingMs, 620_000),
    };
  }
  const episodeWallCapMs = Math.max(15_000, Math.ceil((goal.target + 20) * 1000));
  return {
    survivedSec: Math.round((goal.target + 0.15) * 1000) / 1000,
    maxWallMs: Math.min(safeRemainingMs, episodeWallCapMs),
  };
}

function formatAttemptActivityLabel(
  attemptNumber: number,
  result: RunPolicyResult,
  goalMet: boolean,
): string {
  const ep = result.episodes.at(-1);
  const survived = (ep?.survivedSec ?? result.bestSurvivedSec).toFixed(1);
  const spans = ep?.spansCleared ?? result.bestSpansCleared;
  const spanWord = spans === 1 ? 'span' : 'spans';
  if (goalMet) {
    return `Practice attempt #${attemptNumber}: survived ${survived}s (${spans} ${spanWord}) — goal verified`;
  }
  if (ep?.outcome === 'defeat') {
    return `Practice attempt #${attemptNumber}: survived ${survived}s (${spans} ${spanWord}) — defeated by ${ep.defeatCause ?? 'hazard'}`;
  }
  return `Practice attempt #${attemptNumber}: survived ${survived}s (${spans} ${spanWord})`;
}

function formatAttemptActivitySummary(result: RunPolicyResult): string {
  const ep = result.episodes.at(-1);
  const diag = ep?.deathContext?.diagnosticSummary
    ? ` — ${ep.deathContext.diagnosticSummary}`
    : '';
  return `seed=${result.seed} survivedSec=${result.bestSurvivedSec}s spans=${result.bestSpansCleared}${
    ep ? ` outcome=${ep.outcome}${ep.defeatCause ? `(${ep.defeatCause})` : ''}` : ''
  }${diag}`.slice(0, 480);
}

function formatPracticeCompletionSummary(input: {
  goal: PrototypePracticeGoal;
  stopReason: PrototypePracticeStopReason;
  iterations: number;
  episodesRun: number;
  bestSurvivedSec: number;
  bestSpansCleared: number;
  bestPolicy: PracticePolicyParams | null;
  seed: number | undefined;
}): string {
  const {
    goal,
    stopReason,
    iterations,
    episodesRun,
    bestSurvivedSec,
    bestSpansCleared,
    bestPolicy,
    seed,
  } = input;
  const seedPhrase = seed !== undefined ? ` on seed ${seed}` : '';
  const targetPhrase =
    goal.metric === 'spansCleared'
      ? `${goal.target} spans`
      : `${goal.target}s`;

  if (stopReason === 'goal_met') {
    const policyLine = bestPolicy
      ? `\n\nVerified policy parameters: \`${JSON.stringify(bestPolicy)}\``
      : '';
    return `Survived **${bestSurvivedSec.toFixed(2)}s** (${bestSpansCleared} spans cleared)${seedPhrase}, meeting the ${targetPhrase} target in ${episodesRun} live practice ${episodesRun === 1 ? 'attempt' : 'attempts'} (${iterations} ${iterations === 1 ? 'iteration' : 'iterations'}).${policyLine}`;
  }

  if (stopReason === 'plateau') {
    return `Practice stopped after ${iterations} iterations (${episodesRun} live ${episodesRun === 1 ? 'attempt' : 'attempts'}) without further improvement toward the ${targetPhrase} target${seedPhrase}. Best verified run: **${bestSurvivedSec.toFixed(2)}s** (${bestSpansCleared} spans cleared).`;
  }

  if (stopReason === 'budget_exhausted') {
    return `Reached the practice budget (${iterations} iterations, ${episodesRun} live ${episodesRun === 1 ? 'attempt' : 'attempts'}) before meeting the ${targetPhrase} target${seedPhrase}. Best verified run: **${bestSurvivedSec.toFixed(2)}s** (${bestSpansCleared} spans cleared).`;
  }

  if (stopReason === 'no_probe') {
    return 'Practice mode requires a live state probe registered on `window.__driver.probes.<name>` (with matching `window.__driver.controllers.<name>`), which is not currently exposed by this preview.';
  }

  return `Practice stopped (${stopReason}) after ${episodesRun} ${episodesRun === 1 ? 'attempt' : 'attempts'}. Best verified run: ${bestSurvivedSec.toFixed(2)}s (${bestSpansCleared} spans).`;
}

export async function runPrototypePracticeTurn(
  options: RunPrototypePracticeTurnOptions,
): Promise<PrototypeTurnRunOutcome> {
  const turnStartedWallMs = Date.now();
  const turnId = options.turnId ?? `pt_prac_${turnStartedWallMs.toString(36)}`;
  const signal = options.signal ?? new AbortController().signal;
  const emit = (ev: PrototypeAgentUiEvent) => {
    options.onEvent?.(ev);
  };

  const journalStore =
    options.journalStore ??
    createInMemoryPracticeJournalStore(options.prototypeId ?? 'proto_practice');

  const toolActivities: PrototypeToolActivityItem[] = [];
  const stepTraces: PrototypeTurnStepTrace[] = [];
  const thoughtSteps: string[] = [];
  const seenHeadlines = new Set<string>();
  let fullThoughtText = '';
  let thoughtBuffer = '';
  let thoughtStartedAt: number | null = null;
  let lastThoughtDeltaAt: number | null = null;
  let errorMessage: string | undefined;

  const previousSupportsTools = options.modelClient.supportsTools;
  options.modelClient.setDriveMode?.(true);
  options.modelClient.setSupportsTools?.(true);

  emit({ type: 'turn.started', turnId });

  const buildThoughtSummary = (): PrototypeTurnThoughtSummary | null => {
    const cleaned = fullThoughtText.trim();
    if ((thoughtSteps.length === 0 && cleaned.length === 0) || thoughtStartedAt === null) {
      return null;
    }
    return {
      durationMs: Math.max(1, (lastThoughtDeltaAt ?? Date.now()) - thoughtStartedAt),
      steps: thoughtSteps,
      ...(cleaned ? { text: cleaned } : {}),
    };
  };

  const finalizeOutcome = (params: {
    goal: PrototypePracticeGoal;
    goalMet: boolean;
    stopReason: PrototypePracticeStopReason;
    iterations: number;
    episodesRun: number;
    bestSurvivedSec: number;
    bestSpansCleared: number;
    bestPolicy: PracticePolicyParams | null;
    assistantText: string;
    aborted?: boolean;
  }): PrototypeTurnRunOutcome => {
    const aborted = params.aborted ?? signal.aborted;
    const cancelReason = aborted ? (options.getCancelReason?.() ?? 'user') : null;
    const practiceOutcome: PrototypeTurnPracticeOutcome = {
      goal: params.goal,
      goalMet: params.goalMet,
      stopReason: aborted ? 'aborted' : params.stopReason,
      iterations: params.iterations,
      episodesRun: params.episodesRun,
      bestSurvivedSec: Math.round(params.bestSurvivedSec * 1000) / 1000,
      bestSpansCleared: Math.round(params.bestSpansCleared),
      bestPolicy: params.bestPolicy ? { ...params.bestPolicy } : null,
    };
    const turnTrace: PrototypeTurnTrace = {
      strategyId: 'practice-loop',
      totalDurationMs: Math.max(0, Date.now() - turnStartedWallMs),
      repairAttempts: 0,
      verificationPassed: !aborted && !errorMessage && params.goalMet,
      practiceOutcome,
      steps: stepTraces,
    };
    const trimmedText = params.assistantText.trim();
    if (!aborted && !errorMessage && trimmedText) {
      emit({ type: 'text', turnId, delta: trimmedText });
      emit({ type: 'completed', turnId });
    }
    return {
      aborted,
      cancelReason,
      turnId,
      assistantText: trimmedText,
      thoughtSummary: buildThoughtSummary(),
      toolActivities,
      mutatedWorkspace: false,
      turnTrace,
      checkpoint: null,
      ...(errorMessage ? { errorMessage } : {}),
    };
  };

  try {
    // Step 0: Initial `ui_sense` + one-time rules brief distillation
    const senseCallId = `${turnId}_sense_0`;
    emit({
      type: 'tool.started',
      turnId,
      callId: senseCallId,
      toolName: 'ui_sense',
      label: 'Sensing live preview state',
      details: { operation: 'verify' },
    });

    const probeWaitBudgetMs = Math.max(0, options.probeReadyTimeoutMs ?? 1_500);
    const probeDeadline = Date.now() + probeWaitBudgetMs;
    let initialSense: PracticeSenseResult | null = null;
    let senseErr: unknown = null;

    while (!signal.aborted) {
      try {
        initialSense = await options.practiceBridge.sense({ signal });
        senseErr = null;
        break;
      } catch (err) {
        senseErr = err;
        if (isTransientPreviewStartupError(err) && Date.now() + 120 <= probeDeadline) {
          await waitWithSignal(120, signal);
          continue;
        }
        break;
      }
    }

    if (signal.aborted) {
      const fallbackGoal = parsePracticeGoalFromPrompt(options.prompt, {
        maxIterations: options.maxIterations,
        maxDurationMs: options.maxDurationMs,
        plateauLimit: options.plateauLimit,
      });
      return finalizeOutcome({
        goal: fallbackGoal,
        goalMet: false,
        stopReason: 'aborted',
        iterations: 0,
        episodesRun: 0,
        bestSurvivedSec: 0,
        bestSpansCleared: 0,
        bestPolicy: null,
        assistantText: '',
        aborted: true,
      });
    }

    if (!initialSense) {
      const errMsg =
        senseErr instanceof Error ? senseErr.message : 'Unable to sense live practice probe.';
      const failedSenseActivity: PrototypeToolActivityItem = {
        callId: senseCallId,
        toolName: 'ui_sense',
        label: 'ui_sense reported an issue',
        ok: false,
        summary: errMsg.slice(0, 480),
        details: {
          operation: 'verify',
          diagnostics: [errMsg.slice(0, 480)],
        },
      };
      toolActivities.push(failedSenseActivity);
      emit({ type: 'tool.finished', turnId, activity: failedSenseActivity });

      const fallbackGoal = parsePracticeGoalFromPrompt(options.prompt, {
        maxIterations: options.maxIterations,
        maxDurationMs: options.maxDurationMs,
        plateauLimit: options.plateauLimit,
      });
      if (!isNoProbeError(senseErr)) {
        errorMessage = errMsg;
        emit({ type: 'error', turnId, message: errMsg });
      }
      return finalizeOutcome({
        goal: fallbackGoal,
        goalMet: false,
        stopReason: isNoProbeError(senseErr) ? 'no_probe' : 'error',
        iterations: 0,
        episodesRun: 0,
        bestSurvivedSec: 0,
        bestSpansCleared: 0,
        bestPolicy: null,
        assistantText: isNoProbeError(senseErr)
          ? formatPracticeCompletionSummary({
              goal: fallbackGoal,
              stopReason: 'no_probe',
              iterations: 0,
              episodesRun: 0,
              bestSurvivedSec: 0,
              bestSpansCleared: 0,
              bestPolicy: null,
              seed: fallbackGoal.seed,
            })
          : '',
      });
    }

    const defaultSeed =
      typeof initialSense.state.seed === 'number' && Number.isFinite(initialSense.state.seed)
        ? Math.trunc(initialSense.state.seed)
        : 713;
    const senseSummary = `probe=${initialSense.probe} seed=${defaultSeed}${
      initialSense.schema?.parameters
        ? ` params=[${Object.keys(initialSense.schema.parameters).join(', ')}]`
        : ''
    }`.slice(0, 480);

    const initialSenseActivity: PrototypeToolActivityItem = {
      callId: senseCallId,
      toolName: 'ui_sense',
      label: 'Sensed live preview state',
      ok: true,
      summary: senseSummary,
      details: {
        operation: 'verify',
        diagnostics: [senseSummary],
      },
    };
    toolActivities.push(initialSenseActivity);
    emit({ type: 'tool.finished', turnId, activity: initialSenseActivity });

    const goal = parsePracticeGoalFromPrompt(options.prompt, {
      defaultSeed,
      maxIterations: Math.min(
        MAX_PRACTICE_ITERATIONS,
        options.maxIterations ?? MAX_PRACTICE_ITERATIONS,
      ),
      ...(options.maxDurationMs !== undefined ? { maxDurationMs: options.maxDurationMs } : {}),
      plateauLimit: options.plateauLimit,
    });
    const enforcedSeed = goal.seed ?? defaultSeed;

    let journal = await journalStore.load(signal);
    if (!journal.rulesBrief) {
      const guideMarkdown = await discoverWorkspaceGuideMarkdown(options.sandbox, signal);
      const brief = distillPracticeRulesBrief({
        prototypeTitle: options.prototypeTitle,
        guideMarkdown,
        sense: initialSense,
      });
      journal = await journalStore.save(
        {
          journal: {
            ...journal,
            probe: initialSense.probe,
            rulesBrief: brief,
          },
        },
        signal,
      );
    }

    const practiceSandboxTools = createPracticeTools(options.practiceBridge, {
      schema: initialSense.schema,
    });
    const toolSpecs: ToolSpec[] = practiceSandboxTools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters as unknown,
      },
    }));
    const runPolicyOnlyToolSpecs: ToolSpec[] = toolSpecs.filter(
      (t) => t.function.name === 'ui_run_policy',
    );
    const systemPrompt = buildPrototypePracticeSystemPrompt(options.prototypeTitle);

    let latestSense: PracticeSenseResult = initialSense;
    let forceRunPolicyOnlyNext = false;
    let iterationsCompleted = 0;
    let episodesRun = 0;
    let bestSurvivedSecThisTurn = 0;
    let bestSpansThisTurn = 0;
    let bestPolicyThisTurn: PracticePolicyParams | null = null;
    let noImprovementStreak = 0;
    let nextIterationNudge: string | null = null;

    for (let iteration = 1; iteration <= goal.maxIterations; iteration++) {
      if (signal.aborted) {
        return finalizeOutcome({
          goal,
          goalMet: false,
          stopReason: 'aborted',
          iterations: iterationsCompleted,
          episodesRun,
          bestSurvivedSec: Math.max(bestSurvivedSecThisTurn, journal.best?.survivedSec ?? 0),
          bestSpansCleared: Math.max(bestSpansThisTurn, journal.best?.spansCleared ?? 0),
          bestPolicy: bestPolicyThisTurn ?? journal.best?.policy ?? null,
          assistantText: '',
          aborted: true,
        });
      }

      const elapsedMs = Date.now() - turnStartedWallMs;
      const remainingMs = goal.maxDurationMs - elapsedMs;
      if (remainingMs <= 0) {
        break;
      }

      iterationsCompleted = iteration;

      // Reset server-side interaction chain before EVERY iteration so each model call
      // receives a compact, bounded `[system, user]` journal prompt (~2k-4k tokens).
      options.modelClient.setLastInteractionId?.(null);
      options.modelClient.setDriveMode?.(true);
      options.modelClient.setSupportsTools?.(true);

      const contextXml = formatPracticeJournalPromptContext(journal, goal, {
        iterationsUsed: iteration - 1,
        elapsedMs,
      });
      const userSections: string[] = [
        options.prompt.trim(),
        contextXml,
        formatLiveProbeStateXml(latestSense),
      ];
      if (noImprovementStreak >= 4) {
        userSections.push(
          `<plateau_hint streak="${noImprovementStreak}">Recent attempts have not improved best survival. Inspect the exact failure telemetry in <recent_failures> (\`lavaEntry\`, \`lastJump\`, \`nearestFoe\`, \`currentSpan.kind\`) and make a larger quantitative adjustment to the limiting parameter rather than repeating micro-tweaks.</plateau_hint>`,
        );
      }
      if (nextIterationNudge) {
        userSections.push(`<harness_feedback>${nextIterationNudge}</harness_feedback>`);
        nextIterationNudge = null;
      }

      const activeIterationTools =
        forceRunPolicyOnlyNext && runPolicyOnlyToolSpecs.length > 0
          ? runPolicyOnlyToolSpecs
          : toolSpecs;
      forceRunPolicyOnlyNext = false;

      const request: ModelRequest = {
        messages: [
          { role: 'system', text: systemPrompt },
          { role: 'user', text: userSections.join('\n\n') },
        ],
        tools: activeIterationTools,
        toolUseEnabled: true,
      };

      const llmStartMs = Date.now();
      const pendingCalls: Array<{ id: string; name: string; args: unknown }> = [];
      let stepUsage: ModelUsage | null = null;
      let stepModelError: string | null = null;
      thoughtBuffer = '';

      for await (const ev of options.modelClient.chat(request, signal) as AsyncIterable<ModelEvent>) {
        if (ev.kind === 'thinking') {
          const nowMs = Date.now();
          if (thoughtStartedAt === null) {
            thoughtStartedAt = llmStartMs;
          }
          lastThoughtDeltaAt = nowMs;
          if (/^\s*\*\*[^*]+\*\*/.test(ev.text)) {
            thoughtBuffer = ev.text;
            fullThoughtText = fullThoughtText
              ? `${fullThoughtText.trimEnd()}\n\n${ev.text.trimStart()}`
              : ev.text;
          } else {
            thoughtBuffer += ev.text;
            fullThoughtText += ev.text;
          }
          const headline =
            extractThoughtHeadline(thoughtBuffer) ?? `Analyzing attempt #${episodesRun + 1}…`;
          if (!seenHeadlines.has(headline)) {
            seenHeadlines.add(headline);
            thoughtSteps.push(headline);
          }
          emit({
            type: 'thinking',
            turnId,
            headline,
            delta: ev.text,
            fullText: fullThoughtText,
          });
        } else if (ev.kind === 'tool_call') {
          pendingCalls.push({ id: ev.id, name: ev.name, args: ev.args });
        } else if (ev.kind === 'usage') {
          stepUsage = ev.usage;
        } else if (ev.kind === 'error') {
          stepModelError = ev.message || 'Practice model step failed.';
          break;
        }
        // Intentionally ignore `ev.kind === 'text'`: the model cannot self-declare
        // success or settle a Practice turn via prose.
      }

      const llmEndMs = Date.now();
      const latestClientUsage =
        (options.modelClient.getLatestStepUsage?.() as ModelUsage | null | undefined) ?? null;
      const resolvedUsage = latestClientUsage ?? stepUsage;

      if (signal.aborted) {
        return finalizeOutcome({
          goal,
          goalMet: false,
          stopReason: 'aborted',
          iterations: iterationsCompleted,
          episodesRun,
          bestSurvivedSec: Math.max(bestSurvivedSecThisTurn, journal.best?.survivedSec ?? 0),
          bestSpansCleared: Math.max(bestSpansThisTurn, journal.best?.spansCleared ?? 0),
          bestPolicy: bestPolicyThisTurn ?? journal.best?.policy ?? null,
          assistantText: '',
          aborted: true,
        });
      }

      if (stepModelError) {
        errorMessage = stepModelError;
        emit({ type: 'error', turnId, message: stepModelError });
        return finalizeOutcome({
          goal,
          goalMet: false,
          stopReason: 'error',
          iterations: iterationsCompleted,
          episodesRun,
          bestSurvivedSec: Math.max(bestSurvivedSecThisTurn, journal.best?.survivedSec ?? 0),
          bestSpansCleared: Math.max(bestSpansThisTurn, journal.best?.spansCleared ?? 0),
          bestPolicy: bestPolicyThisTurn ?? journal.best?.policy ?? null,
          assistantText: '',
        });
      }

      const stepToolErrors: PrototypeTurnToolErrorTrace[] = [];
      const dispatchStartMs = Date.now();

      // Execute any optional `ui_sense` calls first
      for (const senseCall of pendingCalls.filter((c) => c.name === 'ui_sense')) {
        const callId = senseCall.id || `${turnId}_sense_${iteration}`;
        emit({
          type: 'tool.started',
          turnId,
          callId,
          toolName: 'ui_sense',
          label: 'Sensing live preview state',
          details: { operation: 'verify' },
        });
        try {
          const sensed = await options.practiceBridge.sense({
            probe: initialSense.probe,
            signal,
          });
          latestSense = sensed;
          const summary = `probe=${sensed.probe} phase=${String(sensed.state.phase ?? 'unknown')} survivedSec=${String(sensed.state.survivedSec ?? 0)}`.slice(
            0,
            480,
          );
          const activity: PrototypeToolActivityItem = {
            callId,
            toolName: 'ui_sense',
            label: 'Sensed live preview state',
            ok: true,
            summary,
            details: { operation: 'verify', diagnostics: [summary] },
          };
          toolActivities.push(activity);
          emit({ type: 'tool.finished', turnId, activity });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          stepToolErrors.push({ toolName: 'ui_sense', summary: msg.slice(0, 240), error: msg });
          const activity: PrototypeToolActivityItem = {
            callId,
            toolName: 'ui_sense',
            label: 'ui_sense reported an issue',
            ok: false,
            summary: msg.slice(0, 480),
            details: { operation: 'verify', diagnostics: [msg.slice(0, 480)] },
          };
          toolActivities.push(activity);
          emit({ type: 'tool.finished', turnId, activity });
        }
      }

      const runPolicyCall = pendingCalls.find((c) => c.name === 'ui_run_policy');
      if (!runPolicyCall) {
        // Model emitted prose or only `ui_sense` without running an episode:
        // reject any premature completion claim and nudge the next iteration.
        const recordStep: PrototypeTurnStepTrace = {
          iteration,
          llmDurationMs: Math.max(0, llmEndMs - llmStartMs),
          toolDurationMs: Math.max(0, Date.now() - dispatchStartMs),
          promptTokens: resolvedUsage?.promptTokens ?? 0,
          outputTokens: resolvedUsage?.outputTokens ?? 0,
          ...(resolvedUsage?.cachedTokens !== undefined
            ? { cachedTokens: resolvedUsage.cachedTokens }
            : {}),
          ...(resolvedUsage?.reasoningTokens !== undefined
            ? { reasoningTokens: resolvedUsage.reasoningTokens }
            : {}),
          toolCalls: pendingCalls.map((c) => c.name),
          ...(stepToolErrors.length > 0 ? { toolErrors: stepToolErrors } : {}),
        };
        stepTraces.push(recordStep);

        const calledSenseOnly = pendingCalls.some((c) => c.name === 'ui_sense');
        if (calledSenseOnly) {
          forceRunPolicyOnlyNext = true;
          nextIterationNudge =
            'Live ui_sense state has been refreshed in <live_probe_state> above; call ui_run_policy({ policy, lessons }) now to execute a live episode.';
        } else {
          nextIterationNudge =
            'No ui_run_policy episode was executed; call ui_run_policy({ policy, lessons }) so the harness can measure live telemetry.';
        }
        if (pendingCalls.length === 0) {
          noImprovementStreak += 1;
          if (noImprovementStreak >= goal.plateauLimit) {
            const bestSec = Math.max(bestSurvivedSecThisTurn, journal.best?.survivedSec ?? 0);
            const bestSpans = Math.max(bestSpansThisTurn, journal.best?.spansCleared ?? 0);
            const bestPol = bestPolicyThisTurn ?? journal.best?.policy ?? null;
            return finalizeOutcome({
              goal,
              goalMet: false,
              stopReason: 'plateau',
              iterations: iterationsCompleted,
              episodesRun,
              bestSurvivedSec: bestSec,
              bestSpansCleared: bestSpans,
              bestPolicy: bestPol,
              assistantText: formatPracticeCompletionSummary({
                goal,
                stopReason: 'plateau',
                iterations: iterationsCompleted,
                episodesRun,
                bestSurvivedSec: bestSec,
                bestSpansCleared: bestSpans,
                bestPolicy: bestPol,
                seed: enforcedSeed,
              }),
            });
          }
        }
        continue;
      }

      const rawArgs =
        runPolicyCall.args && typeof runPolicyCall.args === 'object'
          ? (runPolicyCall.args as Record<string, unknown>)
          : {};
      const callId = runPolicyCall.id || `${turnId}_policy_${iteration}`;
      const attemptNum = episodesRun + 1;
      const lessons = extractLessonsArray(rawArgs.lessons);

      emit({
        type: 'tool.started',
        turnId,
        callId,
        toolName: 'ui_run_policy',
        label: `Running practice attempt #${attemptNum}…`,
        details: {
          operation: 'verify',
          ...(rawArgs.policy && typeof rawArgs.policy === 'object'
            ? { codePreview: JSON.stringify(rawArgs.policy, null, 2).slice(0, 2_000) }
            : {}),
        },
      });

      let validatedPolicy: PracticePolicyParams;
      try {
        validatedPolicy = validateDeclarativePolicyParams(rawArgs.policy);
      } catch (validationErr) {
        const msg =
          validationErr instanceof Error ? validationErr.message : 'Invalid declarative policy.';
        stepToolErrors.push({
          toolName: 'ui_run_policy',
          summary: msg.slice(0, 240),
          error: msg,
        });
        const activity: PrototypeToolActivityItem = {
          callId,
          toolName: 'ui_run_policy',
          label: 'ui_run_policy reported an issue',
          ok: false,
          summary: msg.slice(0, 480),
          details: { operation: 'verify', diagnostics: [msg.slice(0, 480)] },
        };
        toolActivities.push(activity);
        emit({ type: 'tool.finished', turnId, activity });

        stepTraces.push({
          iteration,
          llmDurationMs: Math.max(0, llmEndMs - llmStartMs),
          toolDurationMs: Math.max(0, Date.now() - dispatchStartMs),
          promptTokens: resolvedUsage?.promptTokens ?? 0,
          outputTokens: resolvedUsage?.outputTokens ?? 0,
          ...(resolvedUsage?.cachedTokens !== undefined
            ? { cachedTokens: resolvedUsage.cachedTokens }
            : {}),
          ...(resolvedUsage?.reasoningTokens !== undefined
            ? { reasoningTokens: resolvedUsage.reasoningTokens }
            : {}),
          toolCalls: pendingCalls.map((c) => c.name),
          toolErrors: stepToolErrors,
        });

        nextIterationNudge = `Policy rejected: ${msg} Supply flat scalar numbers, booleans, or enum strings only.`;
        noImprovementStreak += 1;
        if (noImprovementStreak >= goal.plateauLimit) {
          break;
        }
        continue;
      }

      const remainingBeforeRunMs = goal.maxDurationMs - (Date.now() - turnStartedWallMs);
      const enforcedUntil = buildEnforcedUntil(goal, remainingBeforeRunMs);

      let runResult: RunPolicyResult;
      try {
        runResult = await options.practiceBridge.runPolicy({
          probe: initialSense.probe,
          policy: validatedPolicy,
          seed: enforcedSeed,
          episodes: 1,
          until: enforcedUntil,
          keepBest: true,
          signal,
        });
      } catch (bridgeErr) {
        if (signal.aborted) {
          return finalizeOutcome({
            goal,
            goalMet: false,
            stopReason: 'aborted',
            iterations: iterationsCompleted,
            episodesRun,
            bestSurvivedSec: Math.max(bestSurvivedSecThisTurn, journal.best?.survivedSec ?? 0),
            bestSpansCleared: Math.max(bestSpansThisTurn, journal.best?.spansCleared ?? 0),
            bestPolicy: bestPolicyThisTurn ?? journal.best?.policy ?? null,
            assistantText: '',
            aborted: true,
          });
        }
        const msg = bridgeErr instanceof Error ? bridgeErr.message : String(bridgeErr);
        stepToolErrors.push({
          toolName: 'ui_run_policy',
          summary: msg.slice(0, 240),
          error: msg,
        });
        const activity: PrototypeToolActivityItem = {
          callId,
          toolName: 'ui_run_policy',
          label: 'ui_run_policy reported an issue',
          ok: false,
          summary: msg.slice(0, 480),
          details: { operation: 'verify', diagnostics: [msg.slice(0, 480)] },
        };
        toolActivities.push(activity);
        emit({ type: 'tool.finished', turnId, activity });

        stepTraces.push({
          iteration,
          llmDurationMs: Math.max(0, llmEndMs - llmStartMs),
          toolDurationMs: Math.max(0, Date.now() - dispatchStartMs),
          promptTokens: resolvedUsage?.promptTokens ?? 0,
          outputTokens: resolvedUsage?.outputTokens ?? 0,
          toolCalls: pendingCalls.map((c) => c.name),
          toolErrors: stepToolErrors,
        });
        nextIterationNudge = `Episode execution error: ${msg}`;
        noImprovementStreak += 1;
        if (noImprovementStreak >= goal.plateauLimit) {
          break;
        }
        continue;
      }

      episodesRun += runResult.episodes.length;
      const goalMetNow = isPracticeGoalMetByResult(
        { metric: goal.metric, target: goal.target, seed: enforcedSeed },
        runResult,
      );

      const finishedLabel = formatAttemptActivityLabel(attemptNum, runResult, goalMetNow);
      const finishedSummary = formatAttemptActivitySummary(runResult);
      const policyActivity: PrototypeToolActivityItem = {
        callId,
        toolName: 'ui_run_policy',
        label: finishedLabel,
        ok: true,
        summary: finishedSummary,
        details: {
          operation: 'verify',
          codePreview: JSON.stringify(runResult.appliedPolicy, null, 2).slice(0, 2_000),
          diagnostics: [finishedSummary],
        },
      };
      toolActivities.push(policyActivity);
      emit({ type: 'tool.finished', turnId, activity: policyActivity });

      stepTraces.push({
        iteration,
        llmDurationMs: Math.max(0, llmEndMs - llmStartMs),
        toolDurationMs: Math.max(0, Date.now() - dispatchStartMs),
        promptTokens: resolvedUsage?.promptTokens ?? 0,
        outputTokens: resolvedUsage?.outputTokens ?? 0,
        ...(resolvedUsage?.cachedTokens !== undefined
          ? { cachedTokens: resolvedUsage.cachedTokens }
          : {}),
        ...(resolvedUsage?.reasoningTokens !== undefined
          ? { reasoningTokens: resolvedUsage.reasoningTokens }
          : {}),
        toolCalls: pendingCalls.map((c) => c.name),
        ...(stepToolErrors.length > 0 ? { toolErrors: stepToolErrors } : {}),
      });

      const previousTurnBestSec = bestSurvivedSecThisTurn;
      const previousTurnBestSpans = bestSpansThisTurn;
      if (
        runResult.bestSurvivedSec > bestSurvivedSecThisTurn ||
        (runResult.bestSurvivedSec === bestSurvivedSecThisTurn &&
          runResult.bestSpansCleared > bestSpansThisTurn)
      ) {
        bestSurvivedSecThisTurn = runResult.bestSurvivedSec;
        bestSpansThisTurn = Math.max(bestSpansThisTurn, runResult.bestSpansCleared);
        bestPolicyThisTurn = { ...runResult.appliedPolicy };
      } else if (runResult.bestSpansCleared > bestSpansThisTurn) {
        bestSpansThisTurn = runResult.bestSpansCleared;
        if (!bestPolicyThisTurn) {
          bestPolicyThisTurn = { ...runResult.appliedPolicy };
        }
      }

      journal = await journalStore.save(
        {
          result: runResult,
          goal: { ...goal, seed: enforcedSeed },
          ...(lessons.length > 0 ? { lessons } : {}),
        },
        signal,
      );

      if (goalMetNow) {
        // Optional non-fatal live screenshot capture when `previewDriver` is connected
        if (options.previewDriver) {
          const capCallId = `${turnId}_cap_goal`;
          const capAbort = new AbortController();
          const onOuterAbort = () => capAbort.abort();
          signal.addEventListener('abort', onOuterAbort, { once: true });
          const capTimer = setTimeout(() => capAbort.abort(), 3_000);
          try {
            const capDriver = options.previewDriver as PageDriver & {
              isConnected?: () => boolean;
            };
            if (typeof capDriver.isConnected !== 'function' || capDriver.isConnected()) {
              emit({
                type: 'tool.started',
                turnId,
                callId: capCallId,
                toolName: 'ui_capture',
                label: 'Capturing live preview',
                details: { operation: 'verify' },
              });
              const captured = await options.previewDriver.capture({
                mode: 'screenshot',
                format: 'webp',
                signal: capAbort.signal,
              });
              const capMeta = extractInlineCaptureDetails(captured);
              const capActivity: PrototypeToolActivityItem = {
                callId: capCallId,
                toolName: 'ui_capture',
                label: 'Captured live preview',
                ok: true,
                summary: `Captured ${captured.mimeType} (${captured.bytes.byteLength} B)`,
                details: {
                  operation: 'verify',
                  diagnostics: [`Captured verified goal frame (${captured.mimeType})`],
                  ...capMeta,
                },
              };
              toolActivities.push(capActivity);
              emit({ type: 'tool.finished', turnId, activity: capActivity });
            }
          } catch {
            // Non-fatal if preview capture is unavailable in headless or mock environments
          } finally {
            clearTimeout(capTimer);
            signal.removeEventListener('abort', onOuterAbort);
          }
        }

        const verifiedSec = Math.max(runResult.bestSurvivedSec, bestSurvivedSecThisTurn);
        const verifiedSpans = Math.max(runResult.bestSpansCleared, bestSpansThisTurn);
        return finalizeOutcome({
          goal: { ...goal, seed: enforcedSeed },
          goalMet: true,
          stopReason: 'goal_met',
          iterations: iterationsCompleted,
          episodesRun,
          bestSurvivedSec: verifiedSec,
          bestSpansCleared: verifiedSpans,
          bestPolicy: { ...runResult.appliedPolicy },
          assistantText: formatPracticeCompletionSummary({
            goal: { ...goal, seed: enforcedSeed },
            stopReason: 'goal_met',
            iterations: iterationsCompleted,
            episodesRun,
            bestSurvivedSec: verifiedSec,
            bestSpansCleared: verifiedSpans,
            bestPolicy: runResult.appliedPolicy,
            seed: enforcedSeed,
          }),
        });
      }

      const improvedThisAttempt =
        runResult.bestSurvivedSec >= previousTurnBestSec + 0.25 ||
        runResult.bestSpansCleared > previousTurnBestSpans;
      if (improvedThisAttempt) {
        noImprovementStreak = 0;
      } else {
        noImprovementStreak += 1;
      }

      if (noImprovementStreak >= goal.plateauLimit) {
        const finalBestSec = Math.max(bestSurvivedSecThisTurn, journal.best?.survivedSec ?? 0);
        const finalBestSpans = Math.max(bestSpansThisTurn, journal.best?.spansCleared ?? 0);
        const finalBestPolicy = bestPolicyThisTurn ?? journal.best?.policy ?? null;
        return finalizeOutcome({
          goal: { ...goal, seed: enforcedSeed },
          goalMet: false,
          stopReason: 'plateau',
          iterations: iterationsCompleted,
          episodesRun,
          bestSurvivedSec: finalBestSec,
          bestSpansCleared: finalBestSpans,
          bestPolicy: finalBestPolicy,
          assistantText: formatPracticeCompletionSummary({
            goal: { ...goal, seed: enforcedSeed },
            stopReason: 'plateau',
            iterations: iterationsCompleted,
            episodesRun,
            bestSurvivedSec: finalBestSec,
            bestSpansCleared: finalBestSpans,
            bestPolicy: finalBestPolicy,
            seed: enforcedSeed,
          }),
        });
      }
    }

    const finalBestSec = Math.max(bestSurvivedSecThisTurn, journal.best?.survivedSec ?? 0);
    const finalBestSpans = Math.max(bestSpansThisTurn, journal.best?.spansCleared ?? 0);
    const finalBestPolicy = bestPolicyThisTurn ?? journal.best?.policy ?? null;
    const stopReason: PrototypePracticeStopReason =
      noImprovementStreak >= goal.plateauLimit ? 'plateau' : 'budget_exhausted';

    return finalizeOutcome({
      goal: { ...goal, seed: enforcedSeed },
      goalMet: false,
      stopReason,
      iterations: iterationsCompleted,
      episodesRun,
      bestSurvivedSec: finalBestSec,
      bestSpansCleared: finalBestSpans,
      bestPolicy: finalBestPolicy,
      assistantText: formatPracticeCompletionSummary({
        goal: { ...goal, seed: enforcedSeed },
        stopReason,
        iterations: iterationsCompleted,
        episodesRun,
        bestSurvivedSec: finalBestSec,
        bestSpansCleared: finalBestSpans,
        bestPolicy: finalBestPolicy,
        seed: enforcedSeed,
      }),
    });
  } finally {
    options.modelClient.setDriveMode?.(false);
    options.modelClient.setSupportsTools?.(previousSupportsTools);
  }
}
