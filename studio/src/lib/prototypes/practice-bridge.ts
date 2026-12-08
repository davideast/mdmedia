/**
 * Host-side `postMessage` bridge and `@inbrowser/sandbox` tool definitions
 * (`ui_sense` and `ui_run_policy`) for Studio Prototypes Practice Mode.
 *
 * Talks directly to the guest preview iframe (`previewIframe.contentWindow`)
 * via `STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT` (`mdmedia.prototype-practice-rpc`),
 * requiring zero changes to `@inbrowser/driver`.
 */

import type { SandboxTool } from '@inbrowser/sandbox';

export const PRACTICE_RPC_REQUEST_CHANNEL = 'mdmedia.prototype-practice-rpc';
export const PRACTICE_RPC_RESPONSE_CHANNEL = 'mdmedia.prototype-practice-rpc-result';

export const PROTOTYPE_PRACTICE_TOOLS: ReadonlySet<string> = new Set([
  'ui_sense',
  'ui_run_policy',
]);

export function isPrototypePracticeTool(toolName: string | null | undefined): boolean {
  return typeof toolName === 'string' && PROTOTYPE_PRACTICE_TOOLS.has(toolName);
}

const FORBIDDEN_POLICY_KEYS = new Set([
  'code',
  'fn',
  'script',
  'eval',
  'body',
  'expression',
  'function',
]);

export type PracticePolicyValue = number | string | boolean;
export type PracticePolicyParams = Record<string, PracticePolicyValue>;

export interface PracticeParameterSchemaField {
  type: 'number' | 'enum' | 'boolean';
  min?: number;
  max?: number;
  unit?: string;
  values?: readonly string[];
  baseline: PracticePolicyValue;
  description?: string;
}

export interface PracticePolicySchema {
  type?: string;
  probe?: string;
  parameters?: Record<string, PracticeParameterSchemaField>;
}

export interface PracticeProbeState {
  probe?: string;
  seed?: number;
  phase?: string;
  survivedSec?: number;
  lastRunSurvivedSec?: number | null;
  spansCleared?: number;
  bestSpans?: number;
  defeats?: number;
  lastDefeat?: string | null;
  [key: string]: unknown;
}

export interface PracticeSenseResult {
  probe: string;
  availableProbes: string[];
  state: PracticeProbeState;
  schema: PracticePolicySchema | null;
}

export interface PracticeDecisionEntry {
  atSec: number;
  action: string;
  spanIndex?: number | null;
  spanKind?: string | null;
  runnerWorldX?: number;
  runnerY?: number;
  distToRightEdgePx?: number | null;
  nextGapPx?: number | null;
  nextDyPx?: number | null;
  holdMs?: number;
  note?: string;
}

export interface PracticeDeathContext {
  diagnosticSummary: string;
  runner?: Record<string, unknown> | null;
  currentSpan?: Record<string, unknown> | null;
  nextSpan?: Record<string, unknown> | null;
  lastJump?: Record<string, unknown> | null;
  lavaEntry?: Record<string, unknown> | null;
  nearestFoe?: Record<string, unknown> | null;
}

export interface PracticeEpisodeReport {
  episodeIndex: number;
  seed: number;
  survivedSec: number;
  wallDurationMs: number;
  frames: number;
  spansCleared: number;
  bestSpans: number;
  outcome: 'target_reached' | 'defeat' | 'limit_reached';
  defeatCause: string | null;
  deathContext: PracticeDeathContext | null;
  recentDecisions: PracticeDecisionEntry[];
}

export interface RunPolicyUntil {
  survivedSec?: number;
  spansCleared?: number;
  maxWallMs?: number;
}

export interface RunPolicyRequest {
  probe?: string;
  policy?: PracticePolicyParams;
  until?: RunPolicyUntil;
  episodes?: number;
  seed?: number;
  keepBest?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RunPolicyResult {
  ok: true;
  probe: string;
  seed: number;
  appliedPolicy: PracticePolicyParams;
  targetMet: boolean;
  bestSurvivedSec: number;
  bestSpansCleared: number;
  episodes: PracticeEpisodeReport[];
}

export class PracticeBridgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PracticeBridgeError';
  }
}

export function validateDeclarativePolicyParams(raw: unknown): PracticePolicyParams {
  if (raw === undefined || raw === null) {
    return {};
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PracticeBridgeError(
      'INVALID_PRACTICE_POLICY',
      'Policy must be a declarative JSON parameter object; functions and code strings are forbidden.',
    );
  }
  const out: PracticePolicyParams = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_POLICY_KEYS.has(key)) {
      throw new PracticeBridgeError(
        'INVALID_PRACTICE_POLICY',
        `Executable policy field "${key}" is forbidden; supply numeric, boolean, or tactic enum parameters only.`,
      );
    }
    if (typeof val === 'function') {
      throw new PracticeBridgeError(
        'INVALID_PRACTICE_POLICY',
        `Function value at "${key}" is forbidden; supply JSON primitives only.`,
      );
    }
    if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        throw new PracticeBridgeError(
          'INVALID_PRACTICE_POLICY',
          `Policy parameter "${key}" must be a finite number.`,
        );
      }
      out[key] = val;
    } else if (typeof val === 'boolean') {
      out[key] = val;
    } else if (typeof val === 'string') {
      if (val.length > 64) {
        throw new PracticeBridgeError(
          'INVALID_PRACTICE_POLICY',
          `String policy parameter "${key}" exceeds maximum enum token length (64).`,
        );
      }
      out[key] = val;
    } else if (val !== undefined) {
      throw new PracticeBridgeError(
        'INVALID_PRACTICE_POLICY',
        `Nested or non-scalar value at "${key}" is forbidden; supply flat scalar parameter-table entries only.`,
      );
    }
  }
  return out;
}

export interface PracticeMessageHost {
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

export interface CreatePracticePreviewBridgeOptions {
  readonly hostWindow?: PracticeMessageHost;
  readonly defaultSenseTimeoutMs?: number;
  readonly defaultPolicyBufferMs?: number;
}

export interface PracticePreviewBridge {
  sense(options?: {
    probe?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<PracticeSenseResult>;
  runPolicy(request: RunPolicyRequest): Promise<RunPolicyResult>;
  abort(): Promise<void>;
  dispose(): void;
}

const DEFAULT_SENSE_TIMEOUT_MS = 4_000;
const DEFAULT_POLICY_BUFFER_MS = 8_000;

export function createPracticePreviewBridge(
  getContentWindow: () => Pick<Window, 'postMessage'> | null | undefined,
  options: CreatePracticePreviewBridgeOptions = {},
): PracticePreviewBridge {
  const defaultSenseTimeoutMs = options.defaultSenseTimeoutMs ?? DEFAULT_SENSE_TIMEOUT_MS;
  const defaultPolicyBufferMs = options.defaultPolicyBufferMs ?? DEFAULT_POLICY_BUFFER_MS;
  let disposed = false;
  let seq = 0;
  const pendingCleanups = new Set<(err: Error) => void>();

  const resolveHost = (): PracticeMessageHost | null => {
    if (options.hostWindow) return options.hostWindow;
    if (typeof window !== 'undefined') return window;
    return null;
  };

  const sendRpc = <T>(
    method: 'sense' | 'run_policy' | 'abort',
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> => {
    if (disposed) {
      return Promise.reject(
        new PracticeBridgeError('PRACTICE_DISPOSED', 'Practice preview bridge has been disposed.'),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        new PracticeBridgeError('PRACTICE_ABORTED', 'Practice operation aborted by signal.'),
      );
    }
    const targetWin = getContentWindow();
    const hostWin = resolveHost();
    if (!targetWin || !hostWin) {
      return Promise.reject(
        new PracticeBridgeError(
          'PREVIEW_UNAVAILABLE',
          'Live preview iframe window is not currently available.',
        ),
      );
    }

    const requestId = `prac_${Date.now()}_${++seq}_${Math.random().toString(36).slice(2, 7)}`;

    return new Promise<T>((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        hostWin.removeEventListener('message', onMessage);
        signal?.removeEventListener('abort', onAbort);
        pendingCleanups.delete(failWith);
      };

      const failWith = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onMessage = (event: MessageEvent) => {
        if (event.source && event.source !== targetWin) return;
        const data = event.data as
          | {
              channel?: string;
              requestId?: string;
              ok?: boolean;
              data?: T;
              error?: { code?: string; message?: string };
            }
          | undefined;
        if (
          !data ||
          data.channel !== PRACTICE_RPC_RESPONSE_CHANNEL ||
          data.requestId !== requestId
        ) {
          return;
        }
        if (settled) return;
        settled = true;
        cleanup();
        if (data.ok) {
          resolve(data.data as T);
        } else {
          reject(
            new PracticeBridgeError(
              data.error?.code ?? 'PRACTICE_RPC_ERROR',
              data.error?.message ?? 'Practice RPC failed in preview.',
            ),
          );
        }
      };

      const onAbort = () => {
        if (method === 'run_policy') {
          try {
            targetWin.postMessage(
              {
                channel: PRACTICE_RPC_REQUEST_CHANNEL,
                requestId: `${requestId}_abort`,
                method: 'abort',
                params: {},
              },
              '*',
            );
          } catch {
            // Ignore postMessage failure if frame navigated
          }
        }
        failWith(
          new PracticeBridgeError('PRACTICE_ABORTED', 'Practice operation aborted by signal.'),
        );
      };

      const timer = setTimeout(() => {
        if (method === 'run_policy') {
          try {
            targetWin.postMessage(
              {
                channel: PRACTICE_RPC_REQUEST_CHANNEL,
                requestId: `${requestId}_timeout_abort`,
                method: 'abort',
                params: {},
              },
              '*',
            );
          } catch {
            // Ignore
          }
        }
        failWith(
          new PracticeBridgeError(
            'PRACTICE_TIMEOUT',
            `Timed out after ${timeoutMs}ms waiting for preview practice ${method}.`,
          ),
        );
      }, Math.max(100, timeoutMs));

      pendingCleanups.add(failWith);
      hostWin.addEventListener('message', onMessage);
      signal?.addEventListener('abort', onAbort, { once: true });

      try {
        targetWin.postMessage(
          {
            channel: PRACTICE_RPC_REQUEST_CHANNEL,
            requestId,
            method,
            params,
          },
          '*',
        );
      } catch (err) {
        failWith(
          new PracticeBridgeError(
            'PREVIEW_UNAVAILABLE',
            err instanceof Error ? err.message : 'Failed to postMessage to preview window.',
          ),
        );
      }
    });
  };

  return {
    sense(senseOptions = {}) {
      return sendRpc<PracticeSenseResult>(
        'sense',
        senseOptions.probe ? { probe: senseOptions.probe } : {},
        senseOptions.timeoutMs ?? defaultSenseTimeoutMs,
        senseOptions.signal,
      );
    },

    async runPolicy(request: RunPolicyRequest) {
      const validatedPolicy = validateDeclarativePolicyParams(request.policy);
      const episodes = Math.min(5, Math.max(1, Math.round(request.episodes ?? 1)));
      const targetSec = request.until?.survivedSec ?? 30;
      const perEpisodeWallMs =
        request.until?.maxWallMs ?? Math.max(15_000, Math.round((targetSec + 10) * 1000));
      const computedTimeoutMs =
        request.timeoutMs ?? episodes * perEpisodeWallMs + defaultPolicyBufferMs;

      return sendRpc<RunPolicyResult>(
        'run_policy',
        {
          ...(request.probe ? { probe: request.probe } : {}),
          policy: validatedPolicy,
          ...(request.until ? { until: request.until } : {}),
          episodes,
          ...(request.seed !== undefined ? { seed: request.seed } : {}),
          ...(request.keepBest !== undefined ? { keepBest: request.keepBest } : {}),
        },
        computedTimeoutMs,
        request.signal,
      );
    },

    async abort() {
      if (disposed) return;
      await sendRpc<{ aborted: boolean }>('abort', {}, 2_000).catch(() => undefined);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const fail of [...pendingCleanups]) {
        fail(
          new PracticeBridgeError('PRACTICE_DISPOSED', 'Practice preview bridge has been disposed.'),
        );
      }
      pendingCleanups.clear();
    },
  };
}

function summarizeSenseResult(result: PracticeSenseResult): string {
  const st = result.state;
  const parts: string[] = [`probe=${result.probe}`];
  if (typeof st.phase === 'string') parts.push(`phase=${st.phase}`);
  if (typeof st.survivedSec === 'number') parts.push(`survivedSec=${st.survivedSec}`);
  if (typeof st.spansCleared === 'number') parts.push(`spansCleared=${st.spansCleared}`);
  if (typeof st.bestSpans === 'number') parts.push(`bestSpans=${st.bestSpans}`);
  if (typeof st.defeats === 'number') parts.push(`defeats=${st.defeats}`);
  if (result.schema?.parameters) {
    parts.push(`params=[${Object.keys(result.schema.parameters).join(', ')}]`);
  }
  return parts.join(' | ').slice(0, 480);
}

function summarizeRunPolicyResult(result: RunPolicyResult): string {
  const lastEp = result.episodes.at(-1);
  const diag = lastEp?.deathContext?.diagnosticSummary
    ? ` — ${lastEp.deathContext.diagnosticSummary}`
    : '';
  const base = `probe=${result.probe} seed=${result.seed} targetMet=${result.targetMet} bestSurvivedSec=${result.bestSurvivedSec}s bestSpans=${result.bestSpansCleared} episodes=${result.episodes.length}${
    lastEp ? ` (${lastEp.outcome}${lastEp.defeatCause ? `:${lastEp.defeatCause}` : ''})` : ''
  }${diag}`;
  return base.slice(0, 480);
}

function buildPolicyParameterJsonSchema(
  schema?: PracticePolicySchema | null,
): Record<string, unknown> {
  const baseDescription =
    'Declarative parameter-table object mapping parameter names to finite numbers, booleans, or tactic enum strings. Code strings and functions are strictly forbidden.';
  const params = schema?.parameters;
  if (!params || Object.keys(params).length === 0) {
    return {
      type: 'object',
      description: baseDescription,
    };
  }
  const properties: Record<string, Record<string, unknown>> = {};
  for (const [name, spec] of Object.entries(params)) {
    const descParts: string[] = [];
    if (spec.description) descParts.push(spec.description);
    if (spec.type === 'number') {
      if (spec.min !== undefined && spec.max !== undefined) {
        descParts.push(`Range: ${spec.min}..${spec.max}${spec.unit ? ` ${spec.unit}` : ''}.`);
      } else if (spec.unit) {
        descParts.push(`Unit: ${spec.unit}.`);
      }
      descParts.push(`Baseline: ${spec.baseline}.`);
      properties[name] = {
        type: 'number',
        description: descParts.join(' '),
      };
    } else if (spec.type === 'enum') {
      descParts.push(`Baseline: ${JSON.stringify(spec.baseline)}.`);
      properties[name] = {
        type: 'string',
        ...(spec.values && spec.values.length > 0 ? { enum: [...spec.values] } : {}),
        description: descParts.join(' '),
      };
    } else {
      descParts.push(`Baseline: ${JSON.stringify(spec.baseline)}.`);
      properties[name] = {
        type: 'boolean',
        description: descParts.join(' '),
      };
    }
  }
  return {
    type: 'object',
    description: baseDescription,
    properties,
  };
}

export function createPracticeTools(
  bridge: PracticePreviewBridge,
  options?: { schema?: PracticePolicySchema | null },
): SandboxTool[] {
  const uiSenseTool: SandboxTool = {
    name: 'ui_sense',
    description:
      'Read live structured application state and parameter-table schema from a named preview probe (`window.__driver.probes.<name>`). Pure read-only inspection.',
    parameters: {
      type: 'object',
      properties: {
        probe: {
          type: 'string',
          description:
            'Optional probe name registered on `window.__driver.probes` (auto-selected when exactly one probe is registered).',
        },
      },
    },
    pure: true,
    async execute(rawArgs, context) {
      const args = (rawArgs ?? {}) as { probe?: unknown };
      const probe = typeof args.probe === 'string' && args.probe.trim() ? args.probe.trim() : undefined;
      try {
        const res = await bridge.sense({
          ...(probe ? { probe } : {}),
          signal: context?.signal,
        });
        return {
          ok: true,
          summary: summarizeSenseResult(res),
          data: res,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          summary: message.slice(0, 480),
          error: message,
        };
      }
    },
  };

  const uiRunPolicyTool: SandboxTool = {
    name: 'ui_run_policy',
    description:
      'Execute a purely declarative parameter-table policy at real-time animation frame rate inside the preview against a registered probe and controller, stopping on defeat, target completion (`until`), or wall-clock limit and returning structured episode telemetry and failure diagnostics.',
    parameters: {
      type: 'object',
      properties: {
        probe: {
          type: 'string',
          description: 'Optional registered probe/controller name.',
        },
        policy: buildPolicyParameterJsonSchema(options?.schema),
        lessons: {
          type: 'array',
          description:
            'Optional 1-2 concise, evidence-based causal rules learned from prior attempt telemetry (`deathContext`) to persist in the practice journal.',
          items: {
            type: 'string',
          },
        },
        until: {
          type: 'object',
          description: 'Episode target stop condition.',
          properties: {
            survivedSec: {
              type: 'number',
              description: 'Target active survival duration in seconds.',
            },
            spansCleared: {
              type: 'number',
              description: 'Optional target spans cleared.',
            },
            maxWallMs: {
              type: 'number',
              description: 'Optional safety wall-clock timeout per episode in milliseconds.',
            },
          },
        },
        episodes: {
          type: 'number',
          description: 'Number of sequential live episodes to run (1..5, default 1).',
        },
        seed: {
          type: 'number',
          description: 'Optional deterministic course seed.',
        },
        keepBest: {
          type: 'boolean',
          description: 'Whether to keep best score across resets (default true).',
        },
      },
      required: ['policy'],
    },
    pure: false,
    async execute(rawArgs, context) {
      const args = (rawArgs ?? {}) as {
        probe?: unknown;
        policy?: unknown;
        until?: unknown;
        episodes?: unknown;
        seed?: unknown;
        keepBest?: unknown;
      };
      try {
        const validatedPolicy = validateDeclarativePolicyParams(args.policy);
        const untilRaw =
          args.until && typeof args.until === 'object' && !Array.isArray(args.until)
            ? (args.until as Record<string, unknown>)
            : undefined;
        const until: RunPolicyUntil | undefined = untilRaw
          ? {
              ...(typeof untilRaw.survivedSec === 'number' && Number.isFinite(untilRaw.survivedSec)
                ? { survivedSec: untilRaw.survivedSec }
                : {}),
              ...(typeof untilRaw.spansCleared === 'number' && Number.isFinite(untilRaw.spansCleared)
                ? { spansCleared: untilRaw.spansCleared }
                : {}),
              ...(typeof untilRaw.maxWallMs === 'number' && Number.isFinite(untilRaw.maxWallMs)
                ? { maxWallMs: untilRaw.maxWallMs }
                : {}),
            }
          : undefined;

        const result = await bridge.runPolicy({
          ...(typeof args.probe === 'string' && args.probe.trim()
            ? { probe: args.probe.trim() }
            : {}),
          policy: validatedPolicy,
          ...(until ? { until } : {}),
          ...(typeof args.episodes === 'number' && Number.isFinite(args.episodes)
            ? { episodes: args.episodes }
            : {}),
          ...(typeof args.seed === 'number' && Number.isFinite(args.seed)
            ? { seed: args.seed }
            : {}),
          ...(typeof args.keepBest === 'boolean' ? { keepBest: args.keepBest } : {}),
          signal: context?.signal,
        });

        return {
          ok: true,
          summary: summarizeRunPolicyResult(result),
          data: result,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          summary: message.slice(0, 480),
          error: message,
        };
      }
    },
  };

  return [uiSenseTool, uiRunPolicyTool];
}
