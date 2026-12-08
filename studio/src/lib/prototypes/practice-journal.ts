/**
 * Goal parsing, bounded rules distillation, ground-truth attempt/best tracking,
 * and prompt context formatting for Studio Prototypes Practice Mode.
 *
 * Stored per prototype outside `/workspace` (`prototypes/{id}/practice/journal`)
 * so read-only Practice/Drive turns accumulate cross-attempt lessons and
 * harness-verified telemetry without modifying workspace files.
 */

import type { PrototypePracticeGoal, PrototypePracticeMetric } from '../prototype';
import {
  validateDeclarativePolicyParams,
  type PracticeDeathContext,
  type PracticePolicyParams,
  type PracticeSenseResult,
  type RunPolicyResult,
} from './practice-bridge';

export const MAX_PRACTICE_ITERATIONS = 40;
export const MAX_PRACTICE_DURATION_MS = 600_000;
export const MAX_EXTENDED_PRACTICE_DURATION_MS = 2_400_000;
export const DEFAULT_PRACTICE_SURVIVAL_TARGET_SEC = 15;
export const OPEN_ENDED_PRACTICE_SURVIVAL_TARGET_SEC = 300;
export const MAX_PRACTICE_EPISODE_SURVIVAL_SEC = 600;
export const DEFAULT_PRACTICE_PLATEAU_LIMIT = 8;
export const MAX_PRACTICE_BRIEF_CHARS = 2_400;
export const MAX_STORED_PRACTICE_ATTEMPTS = 60;
export const MAX_STORED_PRACTICE_LESSONS = 24;
export const PROMPT_RECENT_FAILURES_LIMIT = 4;
export const PROMPT_LESSONS_LIMIT = 8;

export interface PracticeJournalAttempt {
  attemptIndex: number;
  createdAt: number;
  seed: number;
  policy: PracticePolicyParams;
  outcome: 'target_reached' | 'defeat' | 'limit_reached';
  targetMet: boolean;
  survivedSec: number;
  spansCleared: number;
  defeatCause: string | null;
  diagnosticSummary: string | null;
  deathContext: PracticeDeathContext | null;
}

export interface PracticeJournalLesson {
  id: string;
  attemptIndex: number;
  rule: string;
  evidence: string;
  createdAt: number;
}

export interface PracticeJournalBestRecord {
  attemptIndex: number;
  seed: number;
  survivedSec: number;
  spansCleared: number;
  outcome: 'target_reached' | 'defeat' | 'limit_reached';
  policy: PracticePolicyParams;
  updatedAt: number;
}

export interface PracticeJournal {
  version: 1;
  prototypeId: string;
  probe: string | null;
  rulesBrief: string | null;
  best: PracticeJournalBestRecord | null;
  attempts: PracticeJournalAttempt[];
  lessons: PracticeJournalLesson[];
  createdAt: number;
  updatedAt: number;
}

export interface ParsePracticeGoalOptions {
  defaultSeed?: number;
  maxIterations?: number;
  maxDurationMs?: number;
  plateauLimit?: number;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

const NEGATED_TARGET_RE =
  /\b(?:not|instead\s+of|rather\s+than)\s+(?:just\s+|only\s+)?\d+(?:\.\d+)?\s*(?:minutes?|mins?|seconds?|secs?|s|spans?)\b/gi;

const SURVIVAL_MINUTES_RE =
  /\b(?:survive|last|stay\s+alive|endure|run|play|keep\s+going)(?:\s+for)?(?:\s+(?:at\s+least|over|more\s+than))?\s*(?:>=?\s*)?(\d+(?:\.\d+)?)\s*(?:minutes?|mins?)(?:\s*(?:and\s*)?(\d+(?:\.\d+)?)\s*(?:seconds?|secs?|s))?\b/i;

const SURVIVAL_SECONDS_RE =
  /\b(?:survive|last|stay\s+alive|endure|run)(?:\s+for)?(?:\s+(?:at\s+least|over|more\s+than))?\s*(?:>=?\s*)?(\d+(?:\.\d+)?)\s*(?:seconds?|secs?|s)\b/i;

const GENERIC_MINUTES_TARGET_RE =
  /\b(?:for(?:\s+(?:at\s+least|over|more\s+than))?|at\s+least|over|more\s+than|>=?)\s*(\d+(?:\.\d+)?)\s*(?:minutes?|mins?)(?:\s*(?:and\s*)?(\d+(?:\.\d+)?)\s*(?:seconds?|secs?|s))?\b/i;

const GENERIC_SECONDS_TARGET_RE =
  /\b(?:for(?:\s+(?:at\s+least|over|more\s+than))?|at\s+least|over|more\s+than|>=?)\s*(\d+(?:\.\d+)?)\s*(?:seconds?|secs?|s)\b/i;

const OPEN_ENDED_SURVIVAL_RE =
  /\b(?:as\s+(?:long|far)\s+as\s+(?:you\s+can|possible|it\s+can)|how\s+long\s+you\s+can|forever|endless(?:ly)?|indefinitely|until\s+(?:defeat|you\s+(?:die|lose|fall))|maximi[sz]e\s+survival|maximum\s+survival)\b/i;

const SPANS_TARGET_RE =
  /\b(?:clear|beat|reach|pass|complete|survive)(?:\s+for)?(?:\s+(?:at\s+least|over|more\s+than))?\s*(?:>=?\s*)?(\d+)\s+spans?\b|\bspan\s+(\d+)\b/i;

const SEED_OVERRIDE_RE = /\bseed(?:\s*[=:]\s*|\s+)(-?\d+)\b/i;

const ITERATION_BUDGET_RE =
  /\b(?:within|in|at\s+most|under|<=?)\s*(\d+)\s*(?:iterations?|batches?|attempts?|rounds?)\b/i;

const MINUTE_BUDGET_RE =
  /\b(?:within|in|under|at\s+most|<=?)\s*(\d+(?:\.\d+)?)\s*(?:minutes?|mins?)\b/i;

export function parsePracticeGoalFromPrompt(
  prompt: string,
  seedOrOptions?: number | ParsePracticeGoalOptions,
): PrototypePracticeGoal {
  const opts: ParsePracticeGoalOptions =
    typeof seedOrOptions === 'number'
      ? { defaultSeed: seedOrOptions }
      : (seedOrOptions ?? {});

  const normalized = prompt.replace(/\s+/g, ' ').trim();
  const positiveText = normalized.replace(NEGATED_TARGET_RE, ' ');

  let metric: PrototypePracticeMetric = 'survivedSec';
  let target = DEFAULT_PRACTICE_SURVIVAL_TARGET_SEC;
  let matchedMinutesTarget = false;

  const verbMinMatch = SURVIVAL_MINUTES_RE.exec(positiveText);
  const verbSecMatch = !verbMinMatch ? SURVIVAL_SECONDS_RE.exec(positiveText) : null;
  const genericMinMatch =
    !verbMinMatch && !verbSecMatch ? GENERIC_MINUTES_TARGET_RE.exec(positiveText) : null;
  const genericSecMatch =
    !verbMinMatch && !verbSecMatch && !genericMinMatch
      ? GENERIC_SECONDS_TARGET_RE.exec(positiveText)
      : null;
  const minSurviveMatch = verbMinMatch ?? genericMinMatch;
  const secMatch = verbSecMatch ?? genericSecMatch;
  const spanMatch = !minSurviveMatch && !secMatch ? SPANS_TARGET_RE.exec(positiveText) : null;
  const openEndedMatch =
    !minSurviveMatch && !secMatch && !spanMatch ? OPEN_ENDED_SURVIVAL_RE.exec(positiveText) : null;

  if (minSurviveMatch) {
    const parsedMin = Number(minSurviveMatch[1]);
    const extraSec = minSurviveMatch[2] !== undefined ? Number(minSurviveMatch[2]) : 0;
    const totalSec = parsedMin * 60 + (Number.isFinite(extraSec) && extraSec > 0 ? extraSec : 0);
    if (Number.isFinite(parsedMin) && totalSec > 0) {
      metric = 'survivedSec';
      target = clamp(round3(totalSec), 1, MAX_PRACTICE_EPISODE_SURVIVAL_SEC);
      matchedMinutesTarget = true;
    }
  } else if (secMatch) {
    const parsed = Number(secMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0) {
      metric = 'survivedSec';
      target = clamp(round3(parsed), 1, MAX_PRACTICE_EPISODE_SURVIVAL_SEC);
    }
  } else if (spanMatch) {
    const rawSpan = spanMatch[1] ?? spanMatch[2];
    const parsedSpan = Number(rawSpan);
    if (Number.isFinite(parsedSpan) && parsedSpan >= 1) {
      metric = 'spansCleared';
      target = clamp(Math.round(parsedSpan), 1, 1000);
    }
  } else if (openEndedMatch) {
    metric = 'survivedSec';
    target = OPEN_ENDED_PRACTICE_SURVIVAL_TARGET_SEC;
  }

  const seedMatch = SEED_OVERRIDE_RE.exec(normalized);
  const resolvedSeed =
    seedMatch && Number.isFinite(Number(seedMatch[1]))
      ? Math.trunc(Number(seedMatch[1]))
      : typeof opts.defaultSeed === 'number' && Number.isFinite(opts.defaultSeed)
        ? Math.trunc(opts.defaultSeed)
        : undefined;

  const iterMatch = ITERATION_BUDGET_RE.exec(positiveText);
  const requestedIters =
    iterMatch && Number.isFinite(Number(iterMatch[1]))
      ? Math.round(Number(iterMatch[1]))
      : (opts.maxIterations ?? MAX_PRACTICE_ITERATIONS);
  const maxIterations = clamp(requestedIters, 1, MAX_PRACTICE_ITERATIONS);

  const durationCapMs =
    metric === 'survivedSec' && target > 60
      ? Math.min(
          MAX_EXTENDED_PRACTICE_DURATION_MS,
          Math.max(MAX_PRACTICE_DURATION_MS, Math.round(target * 6 * 1000)),
        )
      : MAX_PRACTICE_DURATION_MS;

  const budgetMinMatch = !matchedMinutesTarget ? MINUTE_BUDGET_RE.exec(positiveText) : null;
  const requestedDurationMs =
    budgetMinMatch && Number.isFinite(Number(budgetMinMatch[1]))
      ? Math.round(Number(budgetMinMatch[1]) * 60_000)
      : (opts.maxDurationMs ?? durationCapMs);
  const maxDurationMs = clamp(requestedDurationMs, 5_000, durationCapMs);

  const plateauLimit = clamp(
    Math.round(opts.plateauLimit ?? DEFAULT_PRACTICE_PLATEAU_LIMIT),
    2,
    maxIterations,
  );

  return {
    metric,
    target,
    ...(resolvedSeed !== undefined ? { seed: resolvedSeed } : {}),
    maxIterations,
    maxDurationMs,
    plateauLimit,
  };
}

export function isPracticeGoalMetByResult(
  goal: Pick<PrototypePracticeGoal, 'metric' | 'target' | 'seed'>,
  result: Pick<RunPolicyResult, 'episodes'>,
): boolean {
  return result.episodes.some((ep) => {
    if (goal.seed !== undefined && ep.seed !== goal.seed) {
      return false;
    }
    if (goal.metric === 'spansCleared') {
      return ep.spansCleared >= goal.target;
    }
    return ep.survivedSec >= goal.target;
  });
}

export function createEmptyPracticeJournal(
  prototypeId: string,
  now = Date.now(),
): PracticeJournal {
  return {
    version: 1,
    prototypeId,
    probe: null,
    rulesBrief: null,
    best: null,
    attempts: [],
    lessons: [],
    createdAt: now,
    updatedAt: now,
  };
}

function sanitizeDeathContext(raw: PracticeDeathContext | null | undefined): PracticeDeathContext | null {
  if (!raw || typeof raw !== 'object') return null;
  return {
    diagnosticSummary: String(raw.diagnosticSummary ?? '').slice(0, 600),
    ...(raw.runner ? { runner: { ...raw.runner } } : {}),
    ...(raw.currentSpan ? { currentSpan: { ...raw.currentSpan } } : {}),
    ...(raw.nextSpan ? { nextSpan: { ...raw.nextSpan } } : {}),
    ...(raw.lastJump ? { lastJump: { ...raw.lastJump } } : {}),
    ...(raw.lavaEntry ? { lavaEntry: { ...raw.lavaEntry } } : {}),
    ...(raw.nearestFoe ? { nearestFoe: { ...raw.nearestFoe } } : {}),
  };
}

function isEpisodeBetterThanBest(
  candidate: { survivedSec: number; spansCleared: number },
  currentBest: PracticeJournalBestRecord | null,
  metric: PrototypePracticeMetric,
): boolean {
  if (!currentBest) return true;
  if (metric === 'spansCleared') {
    if (candidate.spansCleared !== currentBest.spansCleared) {
      return candidate.spansCleared > currentBest.spansCleared;
    }
    return candidate.survivedSec > currentBest.survivedSec;
  }
  if (candidate.survivedSec !== currentBest.survivedSec) {
    return candidate.survivedSec > currentBest.survivedSec;
  }
  return candidate.spansCleared > currentBest.spansCleared;
}

export interface ApplyEpisodeToPracticeJournalInput {
  result: RunPolicyResult;
  goal?: Pick<PrototypePracticeGoal, 'metric' | 'target' | 'seed'>;
  lessons?: ReadonlyArray<{ rule: string; evidence?: string } | string>;
  rulesBrief?: string | null;
  now?: number;
}

export function applyEpisodeToPracticeJournal(
  journal: PracticeJournal,
  input: ApplyEpisodeToPracticeJournalInput,
): PracticeJournal {
  const now = input.now ?? Date.now();
  const metric: PrototypePracticeMetric = input.goal?.metric ?? 'survivedSec';
  const appliedPolicy = validateDeclarativePolicyParams(input.result.appliedPolicy);

  let nextAttemptIndex = journal.attempts.reduce(
    (maxIdx, item) => Math.max(maxIdx, item.attemptIndex),
    journal.best?.attemptIndex ?? 0,
  );
  let nextBest: PracticeJournalBestRecord | null = journal.best
    ? { ...journal.best, policy: { ...journal.best.policy } }
    : null;

  const appendedAttempts: PracticeJournalAttempt[] = [];
  for (const ep of input.result.episodes) {
    nextAttemptIndex += 1;
    const survivedSec =
      typeof ep.survivedSec === 'number' && Number.isFinite(ep.survivedSec) && ep.survivedSec >= 0
        ? round3(ep.survivedSec)
        : 0;
    const spansCleared =
      typeof ep.spansCleared === 'number' && Number.isFinite(ep.spansCleared) && ep.spansCleared >= 0
        ? Math.round(ep.spansCleared)
        : 0;
    const seed =
      typeof ep.seed === 'number' && Number.isFinite(ep.seed)
        ? Math.trunc(ep.seed)
        : Math.trunc(input.result.seed ?? 0);
    const outcome =
      ep.outcome === 'target_reached' || ep.outcome === 'limit_reached' ? ep.outcome : 'defeat';

    const targetMet = input.goal
      ? (input.goal.seed === undefined || seed === input.goal.seed) &&
        (input.goal.metric === 'spansCleared'
          ? spansCleared >= input.goal.target
          : survivedSec >= input.goal.target)
      : outcome === 'target_reached';

    const deathContext = sanitizeDeathContext(ep.deathContext);
    const diagnosticSummary = deathContext?.diagnosticSummary ?? null;

    appendedAttempts.push({
      attemptIndex: nextAttemptIndex,
      createdAt: now,
      seed,
      policy: { ...appliedPolicy },
      outcome,
      targetMet,
      survivedSec,
      spansCleared,
      defeatCause: typeof ep.defeatCause === 'string' ? ep.defeatCause.slice(0, 64) : null,
      diagnosticSummary,
      deathContext,
    });

    if (isEpisodeBetterThanBest({ survivedSec, spansCleared }, nextBest, metric)) {
      nextBest = {
        attemptIndex: nextAttemptIndex,
        seed,
        survivedSec,
        spansCleared,
        outcome,
        policy: { ...appliedPolicy },
        updatedAt: now,
      };
    }
  }

  const latestAttempt = appendedAttempts.at(-1) ?? journal.attempts.at(-1);
  const defaultEvidence = latestAttempt
    ? `attempt #${latestAttempt.attemptIndex}: survivedSec=${latestAttempt.survivedSec}s, spans=${latestAttempt.spansCleared}, outcome=${latestAttempt.outcome}${
        latestAttempt.defeatCause ? ` (${latestAttempt.defeatCause})` : ''
      }`
    : 'initial observation';

  const appendedLessons: PracticeJournalLesson[] = [];
  if (Array.isArray(input.lessons)) {
    for (const rawLesson of input.lessons) {
      const ruleText =
        typeof rawLesson === 'string'
          ? rawLesson.trim()
          : typeof rawLesson?.rule === 'string'
            ? rawLesson.rule.trim()
            : '';
      if (!ruleText) continue;
      const evidenceText =
        typeof rawLesson === 'object' &&
        rawLesson !== null &&
        typeof rawLesson.evidence === 'string' &&
        rawLesson.evidence.trim()
          ? rawLesson.evidence.trim()
          : defaultEvidence;
      const anchorIdx = latestAttempt?.attemptIndex ?? nextAttemptIndex;
      appendedLessons.push({
        id: `les_${anchorIdx}_${journal.lessons.length + appendedLessons.length + 1}`,
        attemptIndex: anchorIdx,
        rule: ruleText.slice(0, 320),
        evidence: evidenceText.slice(0, 240),
        createdAt: now,
      });
    }
  }

  const nextBrief =
    input.rulesBrief !== undefined
      ? input.rulesBrief
        ? input.rulesBrief.trim().slice(0, MAX_PRACTICE_BRIEF_CHARS)
        : null
      : journal.rulesBrief;

  const combinedAttempts = [...journal.attempts, ...appendedAttempts].slice(
    -MAX_STORED_PRACTICE_ATTEMPTS,
  );
  const combinedLessons = [...journal.lessons, ...appendedLessons].slice(
    -MAX_STORED_PRACTICE_LESSONS,
  );

  return {
    version: 1,
    prototypeId: journal.prototypeId,
    probe: input.result.probe || journal.probe,
    rulesBrief: nextBrief,
    best: nextBest,
    attempts: combinedAttempts,
    lessons: combinedLessons,
    createdAt: journal.createdAt,
    updatedAt: now,
  };
}

export interface DistillPracticeRulesBriefInput {
  prototypeTitle?: string;
  guideMarkdown?: string | null;
  sense?: PracticeSenseResult | null;
  maxChars?: number;
}

function stripYamlFrontmatter(md: string): string {
  if (!md.startsWith('---')) return md;
  const end = md.indexOf('\n---', 3);
  return end === -1 ? md : md.slice(end + 4).trimStart();
}

function extractMechanicsFromGuide(markdown: string, budgetChars: number): string {
  const body = stripYamlFrontmatter(markdown);
  const sections = body.split(/^##\s+/m);
  const kept: string[] = [];
  for (const sec of sections) {
    const firstNl = sec.indexOf('\n');
    const heading = (firstNl === -1 ? sec : sec.slice(0, firstNl)).trim().toLowerCase();
    if (
      heading.startsWith('intent') ||
      heading.startsWith('interaction') ||
      heading.startsWith('rule') ||
      heading.startsWith('mechanic') ||
      heading.startsWith('physic') ||
      heading.startsWith('control') ||
      heading.startsWith('hazard')
    ) {
      const content = (firstNl === -1 ? '' : sec.slice(firstNl + 1))
        .replace(/^This draft describes[\s\S]*?(?=\n\n|$)/m, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (content) {
        kept.push(`[${heading}] ${content}`);
      }
    }
  }
  const joined = (kept.length > 0 ? kept.join('\n') : body.replace(/\s+/g, ' ').trim());
  return joined.slice(0, budgetChars);
}

export function distillPracticeRulesBrief(input: DistillPracticeRulesBriefInput): string {
  const cap = clamp(input.maxChars ?? MAX_PRACTICE_BRIEF_CHARS, 400, MAX_PRACTICE_BRIEF_CHARS);
  const lines: string[] = [];

  if (input.prototypeTitle?.trim()) {
    lines.push(`App: ${input.prototypeTitle.trim()}`);
  }

  if (input.sense) {
    lines.push(`Probe: "${input.sense.probe}"`);
    const st = input.sense.state;
    const stateKeys = Object.keys(st).join(', ');
    lines.push(`State fields: ${stateKeys}`);

    if (input.sense.schema?.parameters) {
      lines.push('Declarative Parameter-Table Schema (`ui_run_policy({ policy })`):');
      for (const [name, spec] of Object.entries(input.sense.schema.parameters)) {
        const descSuffix = spec.description ? ` — ${spec.description}` : '';
        if (spec.type === 'enum') {
          lines.push(
            `- ${name}: enum [${(spec.values ?? []).join(' | ')}] (baseline=${JSON.stringify(spec.baseline)})${descSuffix}`,
          );
        } else if (spec.type === 'number') {
          const range =
            spec.min !== undefined && spec.max !== undefined ? `${spec.min}..${spec.max}` : 'number';
          const unit = spec.unit ? ` ${spec.unit}` : '';
          lines.push(`- ${name}: ${range}${unit} (baseline=${spec.baseline})${descSuffix}`);
        } else {
          lines.push(`- ${name}: ${spec.type} (baseline=${JSON.stringify(spec.baseline)})${descSuffix}`);
        }
      }
    }
  }

  const headerBlock = lines.join('\n');
  if (input.guideMarkdown && input.guideMarkdown.trim()) {
    const remaining = Math.max(200, cap - headerBlock.length - 24);
    const mechanics = extractMechanicsFromGuide(input.guideMarkdown, remaining);
    if (mechanics) {
      const combined = headerBlock ? `${headerBlock}\nRules:\n${mechanics}` : mechanics;
      return combined.slice(0, cap);
    }
  }

  return headerBlock.slice(0, cap);
}

export function formatPracticeJournalPromptContext(
  journal: PracticeJournal,
  goal: PrototypePracticeGoal,
  budget?: { iterationsUsed?: number; elapsedMs?: number },
): string {
  const usedIters = Math.max(0, Math.round(budget?.iterationsUsed ?? 0));
  const remIters = Math.max(0, goal.maxIterations - usedIters);
  const remSec = Math.max(0, Math.round((goal.maxDurationMs - (budget?.elapsedMs ?? 0)) / 1000));

  const sections: string[] = [
    '<practice_context>',
    `<practice_goal metric="${goal.metric}" target="${goal.target}"${
      goal.seed !== undefined ? ` seed="${goal.seed}"` : ''
    } remaining_iterations="${remIters}" max_iterations="${goal.maxIterations}" remaining_sec="${remSec}" plateau_limit="${goal.plateauLimit}" />`,
  ];

  if (journal.rulesBrief) {
    sections.push('<rules_brief>', journal.rulesBrief, '</rules_brief>');
  }

  if (journal.best) {
    sections.push(
      '<best_policy>',
      JSON.stringify({
        attemptIndex: journal.best.attemptIndex,
        seed: journal.best.seed,
        survivedSec: journal.best.survivedSec,
        spansCleared: journal.best.spansCleared,
        outcome: journal.best.outcome,
        policy: journal.best.policy,
      }),
      '</best_policy>',
    );
  } else {
    sections.push('<best_policy>none yet</best_policy>');
  }

  const recentFailures = journal.attempts
    .filter((a) => !a.targetMet)
    .slice(-PROMPT_RECENT_FAILURES_LIMIT)
    .map((a) => ({
      attemptIndex: a.attemptIndex,
      seed: a.seed,
      survivedSec: a.survivedSec,
      spansCleared: a.spansCleared,
      outcome: a.outcome,
      defeatCause: a.defeatCause,
      policy: a.policy,
      diagnosticSummary: a.diagnosticSummary,
      ...(a.deathContext
        ? {
            deathContext: {
              ...(a.deathContext.currentSpan ? { currentSpan: a.deathContext.currentSpan } : {}),
              ...(a.deathContext.nextSpan ? { nextSpan: a.deathContext.nextSpan } : {}),
              ...(a.deathContext.lastJump ? { lastJump: a.deathContext.lastJump } : {}),
              ...(a.deathContext.lavaEntry ? { lavaEntry: a.deathContext.lavaEntry } : {}),
              ...(a.deathContext.nearestFoe ? { nearestFoe: a.deathContext.nearestFoe } : {}),
            },
          }
        : {}),
    }));

  if (recentFailures.length > 0) {
    sections.push(
      '<recent_failures>',
      ...recentFailures.map((f) => JSON.stringify(f)),
      '</recent_failures>',
    );
  } else {
    sections.push('<recent_failures>none yet</recent_failures>');
  }

  const recentLessons = journal.lessons.slice(-PROMPT_LESSONS_LIMIT);
  if (recentLessons.length > 0) {
    sections.push(
      '<lessons>',
      ...recentLessons.map(
        (l) => `- [#${l.attemptIndex}] ${l.rule} (evidence: ${l.evidence})`,
      ),
      '</lessons>',
    );
  } else {
    sections.push('<lessons>none yet</lessons>');
  }

  sections.push('</practice_context>');
  return sections.join('\n');
}
