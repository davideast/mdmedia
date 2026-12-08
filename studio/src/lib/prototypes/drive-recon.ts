/**
 * Fast pre-Drive DOM Reconnaissance step for Studio Prototypes.
 *
 * Pre-captures `previewDriver.observe()` (`rev: N` + `[ref=eXX]` + `[driver=<scope>.<name>]`)
 * and optionally requests a concise, tool-free tactical action plan from
 * `gemini-3.5-flash-lite` (`minimal` effort, hard 4s fail-open cap) so Iteration 0
 * of the main Driver model can execute `ui_act` immediately without a cold opening
 * `ui_observe` round-trip.
 */

import type { PageDriver } from '@inbrowser/driver';
import { formatObservationYaml } from '@inbrowser/driver/tools';
import type { PrototypeTurnToolActivityDetails } from '../prototype';
import { formatDriverDiagnosticsForPreview } from './preview-driver';

export const DEFAULT_DRIVE_RECON_OBSERVE_TIMEOUT_MS = 1_500;
export const DEFAULT_DRIVE_RECON_LLM_TIMEOUT_MS = 4_000;
export const MAX_DRIVE_RECON_SNAPSHOT_CHARS = 18_000;

const SCREENSHOT_ONLY_DRIVE_RE =
  /^\s*(?:please\s+)?(?:take\s+|capture\s+)?(?:a\s+|the\s+)?(?:live\s+|preview\s+|full\s+)?(?:screenshot|screen\s*shot|snapshot|picture)(?:\s+of\s+[\w\s-]+)?\s*[.!]?\s*$/i;

export function shouldSkipDriveReconLlm(input: {
  prompt: string;
  currentModel?: string | null;
}): boolean {
  if (input.currentModel === 'gemini-3.5-flash-lite') {
    return true;
  }
  return SCREENSHOT_ONLY_DRIVE_RE.test(input.prompt);
}

export function buildDriveReconSystemPrompt(prototypeTitle: string): string {
  return [
    `You are the fast UI Recon Planner for the live preview of "${prototypeTitle}".`,
    'Given a user Drive goal and the current @inbrowser/driver ARIA + data-driver YAML snapshot (`rev: N`), output ONLY 2-4 ultra-concise bullet points (under 130 words total):',
    '- Name exact `[ref=eXX]` and `[driver=...]` targets to interact with in order.',
    '- Flag any tab switch, modal trigger, or `<select>` (`kind: "select"`) needed first.',
    '- Show how sequential `fill` / `setValue` / `select` / `click` / `press` steps can batch into a single `ui_act` call against `rev: N`.',
    'Never output JSON tool calls, code blocks, or prose preambles.',
  ].join('\n');
}

function createTimeoutChildSignal(
  parentSignal: AbortSignal,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (parentSignal.aborted) {
    controller.abort();
  } else {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort();
  }, Math.max(1, timeoutMs));

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

export interface RunPreDriveReconOptions {
  previewDriver: PageDriver;
  prompt: string;
  prototypeTitle: string;
  signal: AbortSignal;
  currentModel?: string | null;
  observeTimeoutMs?: number;
  llmTimeoutMs?: number;
  runReconModel?: (input: {
    systemPrompt: string;
    userPrompt: string;
    signal: AbortSignal;
  }) => Promise<string>;
}

export interface PreDriveReconResult {
  rev: number;
  snapshotYaml: string;
  tacticalBrief: string;
  reconXml: string;
  usedLlm: boolean;
  summary: string;
  previewErrors: string[];
  details: PrototypeTurnToolActivityDetails;
}

export async function runPreDriveRecon(
  options: RunPreDriveReconOptions,
): Promise<PreDriveReconResult | null> {
  if (options.signal.aborted) {
    return null;
  }

  const observeChild = createTimeoutChildSignal(
    options.signal,
    options.observeTimeoutMs ?? DEFAULT_DRIVE_RECON_OBSERVE_TIMEOUT_MS,
  );
  let snapshot;
  try {
    snapshot = await options.previewDriver.observe({
      includeAllText: true,
      signal: observeChild.signal,
    });
  } catch {
    return null;
  } finally {
    observeChild.cleanup();
  }

  if (options.signal.aborted) {
    return null;
  }

  const rev = snapshot.rev;
  const previewErrors = formatDriverDiagnosticsForPreview(snapshot.diagnostics);
  const snapshotYaml = formatObservationYaml(snapshot, MAX_DRIVE_RECON_SNAPSHOT_CHARS).trim();

  let tacticalBrief = '';
  let usedLlm = false;

  if (
    options.runReconModel &&
    !shouldSkipDriveReconLlm({
      prompt: options.prompt,
      currentModel: options.currentModel,
    })
  ) {
    const llmChild = createTimeoutChildSignal(
      options.signal,
      options.llmTimeoutMs ?? DEFAULT_DRIVE_RECON_LLM_TIMEOUT_MS,
    );
    try {
      const rawBrief = await options.runReconModel({
        systemPrompt: buildDriveReconSystemPrompt(options.prototypeTitle),
        userPrompt: [
          `User Drive goal: ${options.prompt.trim()}`,
          '',
          'Live UI snapshot:',
          snapshotYaml,
        ].join('\n'),
        signal: llmChild.signal,
      });
      const cleaned = rawBrief.trim();
      if (cleaned) {
        tacticalBrief = cleaned.slice(0, 1_600);
        usedLlm = true;
      }
    } catch {
      // Fail open: keep the live snapshot so Iteration 0 still starts with current `rev` and `ref`s.
    } finally {
      llmChild.cleanup();
    }
  }

  const xmlSections = [
    `<drive_recon rev="${rev}">`,
    '<live_snapshot>',
    snapshotYaml,
    '</live_snapshot>',
  ];
  if (tacticalBrief) {
    xmlSections.push('<tactical_plan>', tacticalBrief, '</tactical_plan>');
  }
  xmlSections.push('</drive_recon>');

  const reconXml = xmlSections.join('\n');
  const summary = usedLlm
    ? `Mapped live UI (rev ${rev}) + tactical plan`
    : `Captured live UI snapshot (rev ${rev})`;
  const diagnosticBody = tacticalBrief
    ? `rev: ${rev}\n\n${tacticalBrief}`
    : snapshotYaml.slice(0, 2_000);

  return {
    rev,
    snapshotYaml,
    tacticalBrief,
    reconXml,
    usedLlm,
    summary,
    previewErrors,
    details: {
      operation: 'verify',
      diagnostics: [diagnosticBody],
    },
  };
}
