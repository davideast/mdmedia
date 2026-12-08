import { describe, expect, it } from 'bun:test';
import type { ModelRequest } from '@inbrowser/model';
import {
  PROTOTYPE_DRIVE_ALLOWED_TOOLS,
  PROTOTYPE_UI_DRIVER_TOOLS,
  PracticeBridgeError,
  createInMemoryPracticeJournalStore,
  createPrototypeAgentController,
  createPrototypeRuntimeSandbox,
  createStudioPrototypeModelClient,
  isPrototypePracticePrompt,
  parsePrototypeUrlAgentMode,
  resolvePrototypeTurnExecutionMode,
  resolvePrototypeTurnPlan,
  runPrototypePracticeTurn,
  type PracticePolicyParams,
  type PracticePreviewBridge,
  type PracticeSenseResult,
  type PrototypeAgentUiEvent,
  type PrototypeRuntimeSandboxPort,
  type RunPolicyRequest,
  type RunPolicyResult,
} from '../../studio/src/lib/prototypes';
import { formatPrototypeModelSseFrame } from '../../studio/src/lib/prototypes/prototype-model-server';

function sseResponse(
  frames: Array<{ event: unknown; interactionId?: string | null }>,
): Response {
  const body = frames
    .map((f) =>
      formatPrototypeModelSseFrame({
        event: f.event as never,
        ...(f.interactionId !== undefined ? { interactionId: f.interactionId } : {}),
      }),
    )
    .join('');
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

function createMemorySandboxPort(initialFiles: Record<string, string>) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const readPaths: string[] = [];

  const port: PrototypeRuntimeSandboxPort = {
    async readFile(p) {
      readPaths.push(p);
      const val = files.get(p);
      if (val === undefined) throw new Error(`ENOENT: ${p}`);
      return val;
    },
    async readFileBytes(p) {
      return new TextEncoder().encode(await this.readFile(p));
    },
    async writeFile(p, content) {
      files.set(
        p,
        typeof content === 'string' ? content : new TextDecoder().decode(content),
      );
    },
    async readdir(dir) {
      const cleanDir = dir.replace(/\/+$/, '') || '/';
      const prefix = cleanDir === '/' ? '/' : `${cleanDir}/`;
      const children = new Set<string>();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const firstSeg = rest.split('/')[0];
        if (firstSeg) children.add(firstSeg);
      }
      return [...children];
    },
    async stat(p) {
      const clean = p.replace(/\/+$/, '') || '/';
      if (clean === '/workspace') return { type: 'directory', size: 0 };
      const exact = files.get(clean);
      if (exact !== undefined) return { type: 'file', size: exact.length };
      const dirPrefix = `${clean}/`;
      for (const k of files.keys()) {
        if (k.startsWith(dirPrefix)) return { type: 'directory', size: 0 };
      }
      throw new Error(`ENOENT: ${p}`);
    },
    async lstat(p) {
      return this.stat(p);
    },
    async mkdir() {},
    async rm(p) {
      files.delete(p);
    },
    async rename(from, to) {
      const val = files.get(from);
      if (val !== undefined) {
        files.delete(from);
        files.set(to, val);
      }
    },
    async listFiles() {
      return [...files.entries()].map(([path, content]) => ({
        path,
        type: 'file' as const,
        size: content.length,
      }));
    },
    async install() {},
    async spawn() {
      return { pid: 1 };
    },
    async kill() {},
    onOutput() {
      return () => {};
    },
    onProcessExit() {
      return () => {};
    },
  };

  return { port, files, readPaths };
}

const SAMPLE_SENSE_RESULT: PracticeSenseResult = {
  probe: 'runner',
  availableProbes: ['runner'],
  state: {
    probe: 'runner',
    seed: 713,
    phase: 'title',
    survivedSec: 0,
    spansCleared: 0,
    bestSpans: 0,
    defeats: 0,
  },
  schema: {
    type: 'parameter_table',
    probe: 'runner',
    parameters: {
      gapJumpLeadPx: { type: 'number', min: 0, max: 140, unit: 'px', baseline: 0 },
      jumpHoldBaseMs: { type: 'number', min: 0, max: 240, unit: 'ms', baseline: 60 },
      walkerJumpDistPx: { type: 'number', min: 0, max: 180, unit: 'px', baseline: 0 },
      walkerHoldMs: { type: 'number', min: 40, max: 240, unit: 'ms', baseline: 120 },
      springMode: {
        type: 'enum',
        values: ['ride', 'dive_pad', 'vault'],
        baseline: 'ride',
      },
    },
  },
};

describe('Studio Prototypes Practice Mode — Routing & Harness Loop (M2 Slice B)', () => {
  it('routes gameplay/survival/practice prompts to practice mode while preserving stream authoring and agent UI driving', () => {
    expect(PROTOTYPE_UI_DRIVER_TOOLS.has('ui_sense')).toBe(true);
    expect(PROTOTYPE_UI_DRIVER_TOOLS.has('ui_run_policy')).toBe(true);
    expect(PROTOTYPE_DRIVE_ALLOWED_TOOLS.has('ui_sense')).toBe(true);
    expect(PROTOTYPE_DRIVE_ALLOWED_TOOLS.has('ui_run_policy')).toBe(true);

    expect(parsePrototypeUrlAgentMode('practice')).toBe('practice');

    for (const practicePrompt of [
      'Play the runner game',
      'Play the course game until you survive for 30 seconds',
      'Survive 20s on seed 713',
      'Beat 10 spans',
      'Clear 15 spans without falling',
      'Learn from your mistakes and stay alive for 25s',
      'Practice playing until you beat the course',
    ]) {
      expect(isPrototypePracticePrompt(practicePrompt)).toBe(true);
      // Drive pill OFF (`requestedMode` omitted)
      expect(
        resolvePrototypeTurnExecutionMode({
          prompt: practicePrompt,
          hasBuiltApp: true,
        }),
      ).toBe('practice');
      // Drive pill ON (`requestedMode: 'agent'`) also routes gameplay prompts to Practice
      expect(
        resolvePrototypeTurnExecutionMode({
          prompt: practicePrompt,
          requestedMode: 'agent',
          hasBuiltApp: true,
        }),
      ).toBe('practice');
      expect(
        resolvePrototypeTurnPlan({
          prompt: practicePrompt,
          hasBuiltApp: true,
        }),
      ).toEqual({ mode: 'practice', drive: true, practice: true });
    }

    // Authoring prompts stay on `'stream'` even if they mention "survive" or "game"
    for (const buildPrompt of [
      'Create a runner game where players survive obstacles for 30 seconds',
      'Build an arcade platformer with spring pads',
      'Make the jump arc higher and add a score badge',
      'Fix the collision hitbox on moving walkers',
    ]) {
      expect(isPrototypePracticePrompt(buildPrompt)).toBe(false);
      expect(
        resolvePrototypeTurnExecutionMode({
          prompt: buildPrompt,
          hasBuiltApp: true,
        }),
      ).toBe('stream');
    }

    // Ordinary UI click/fill/screenshot prompts stay on `'agent'`
    for (const drivePrompt of [
      'Click Play button in the audio toolbar',
      'Click "Add row" and verify the item count',
      'Take a screenshot of the current score panel',
    ]) {
      expect(isPrototypePracticePrompt(drivePrompt)).toBe(false);
      expect(
        resolvePrototypeTurnExecutionMode({
          prompt: drivePrompt,
          hasBuiltApp: true,
        }),
      ).toBe('agent');
    }

    // Unbuilt starter (`hasBuiltApp: false`) stays on `'stream'` unless explicitly overridden
    expect(
      resolvePrototypeTurnExecutionMode({
        prompt: 'Play the game until you survive 30s',
        hasBuiltApp: false,
      }),
    ).toBe('stream');
    expect(
      resolvePrototypeTurnExecutionMode({
        prompt: 'Play the game until you survive 30s',
        requestedMode: 'practice',
        hasBuiltApp: false,
      }),
    ).toBe('practice');
  });

  it('rejects premature model prose claims and executable policy fields, overrides spoofed seed/until, keeps prompts stateless, and learns across attempts to goal_met', async () => {
    const { port, readPaths } = createMemorySandboxPort({
      '/workspace/package.json': JSON.stringify({ name: 'runner-demo' }),
      '/workspace/src/engine.ts': 'export const SECRET_SOURCE = "must_not_be_read_by_practice_brief";',
      '/workspace/guides/SATISFY.md': [
        '---',
        'name: runner',
        '---',
        '## Intent',
        'Auto-running platform course across gaps and patrolling walkers.',
        '## Interaction',
        'Hold jump longer for wider gaps and jump ahead of walkers to clear them.',
      ].join('\n'),
    });

    const recordedRunRequests: RunPolicyRequest[] = [];
    const bridge: PracticePreviewBridge = {
      async sense() {
        return SAMPLE_SENSE_RESULT;
      },
      async runPolicy(req) {
        recordedRunRequests.push(req);
        const pol: PracticePolicyParams = req.policy ?? {};
        const walkerDist = Number(pol.walkerJumpDistPx ?? 0);
        const gapLead = Number(pol.gapJumpLeadPx ?? 0);
        const survivedSec = walkerDist >= 70 && gapLead >= 14 ? 32.4 : 1.35;
        const spansCleared = survivedSec >= 30 ? 36 : 1;
        const targetSec = req.until?.survivedSec ?? 30;
        const targetMet = survivedSec >= targetSec;

        const result: RunPolicyResult = {
          ok: true,
          probe: 'runner',
          seed: req.seed ?? 713,
          appliedPolicy: {
            gapJumpLeadPx: gapLead,
            jumpHoldBaseMs: Number(pol.jumpHoldBaseMs ?? 60),
            walkerJumpDistPx: walkerDist,
            walkerHoldMs: Number(pol.walkerHoldMs ?? 120),
            springMode: String(pol.springMode ?? 'ride'),
          },
          targetMet,
          bestSurvivedSec: survivedSec,
          bestSpansCleared: spansCleared,
          episodes: [
            {
              episodeIndex: 1,
              seed: req.seed ?? 713,
              survivedSec,
              wallDurationMs: 120,
              frames: 90,
              spansCleared,
              bestSpans: spansCleared,
              outcome: targetMet ? 'target_reached' : 'defeat',
              defeatCause: targetMet ? null : 'foe',
              deathContext: targetMet
                ? null
                : {
                    diagnosticSummary:
                      'Collided with walker on span #1 (relX=8px) without jumping.',
                    currentSpan: { index: 1, kind: 'solid', width: 220, gap: 68, dy: 0 },
                    nearestFoe: { kind: 'walker', relX: 8, relY: 0 },
                  },
              recentDecisions: [],
            },
          ],
        };
        return result;
      },
      async abort() {},
      dispose() {},
    };

    const sandbox = createPrototypeRuntimeSandbox(port, {
      diagnosticsSettleMs: 0,
      practiceBridge: bridge,
      getPreviewDiagnostics: () => ({ containerErrors: [], previewErrors: [] }),
    });

    const journalStore = createInMemoryPracticeJournalStore('proto_prac_1');
    const capturedBodies: Array<Record<string, unknown>> = [];
    let llmCall = 0;

    const modelClient = createStudioPrototypeModelClient({
      prototypeId: 'proto_prac_1',
      initialInteractionId: 'int_stale_before_practice',
      supportsTools: false,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        capturedBodies.push(body);
        llmCall += 1;

        if (llmCall === 1) {
          // Iteration 1: tries spoofing `seed: 42` and `until: { survivedSec: 0.1 }` with baseline `{}`
          return sseResponse([
            {
              event: {
                kind: 'thinking',
                text: '**Probing Baseline Run**\n- Test baseline parameters first.',
              },
            },
            {
              event: {
                kind: 'tool_call',
                id: 'call_prac_1',
                name: 'ui_run_policy',
                args: {
                  policy: {},
                  seed: 42,
                  until: { survivedSec: 0.1 },
                },
              },
            },
            {
              event: { kind: 'usage', usage: { promptTokens: 420, outputTokens: 35 } },
              interactionId: 'int_iter_1',
            },
          ]);
        }

        if (llmCall === 2) {
          // Iteration 2: tries premature victory declaration in prose WITHOUT calling `ui_run_policy`!
          return sseResponse([
            {
              event: {
                kind: 'text',
                text: 'I survived for 35 seconds on seed 713! Goal complete.',
              },
            },
            {
              event: { kind: 'usage', usage: { promptTokens: 460, outputTokens: 20 } },
              interactionId: 'int_iter_2',
            },
          ]);
        }

        if (llmCall === 3) {
          // Iteration 3: tries passing forbidden executable `code` field
          return sseResponse([
            {
              event: {
                kind: 'tool_call',
                id: 'call_prac_bad',
                name: 'ui_run_policy',
                args: {
                  policy: { code: '() => controller.jump({ holdMs: 200 })' },
                },
              },
            },
            {
              event: { kind: 'usage', usage: { promptTokens: 480, outputTokens: 28 } },
              interactionId: 'int_iter_3',
            },
          ]);
        }

        // Iteration 4: inspects `<recent_failures>` + `<harness_feedback>` and submits declarative policy + lesson
        return sseResponse([
          {
            event: {
              kind: 'thinking',
              text: '**Tuning Walker & Gap Lead**\n- Raise walkerJumpDistPx to 76px and gapJumpLeadPx to 18px.',
            },
          },
          {
            event: {
              kind: 'tool_call',
              id: 'call_prac_4',
              name: 'ui_run_policy',
              args: {
                policy: {
                  gapJumpLeadPx: 18,
                  jumpHoldBaseMs: 95,
                  walkerJumpDistPx: 76,
                  walkerHoldMs: 175,
                  springMode: 'dive_pad',
                },
                lessons: [
                  'Set walkerJumpDistPx >= 70px so the runner jumps before walker collision on span #1.',
                ],
              },
            },
          },
          {
            event: { kind: 'usage', usage: { promptTokens: 510, outputTokens: 44 } },
            interactionId: 'int_iter_4',
          },
        ]);
      },
    });

    const controller = createPrototypeAgentController({
      prototypeId: 'proto_prac_1',
      prototypeTitle: 'Course Runner',
      sandbox,
      modelClient,
      practiceBridge: bridge,
      practiceJournalStore: journalStore,
    });

    const uiEvents: PrototypeAgentUiEvent[] = [];
    const outcome = await controller.runTurn(
      'Play the course game until you survive for 30 seconds',
      {
        mode: 'practice',
        drive: true,
        onEvent: (ev) => uiEvents.push(ev),
      },
    );

    expect(outcome.aborted).toBe(false);
    expect(outcome.mutatedWorkspace).toBe(false);
    expect(outcome.checkpoint).toBeNull();
    expect(outcome.assistantText).toContain('32.40s');
    expect(outcome.assistantText).not.toContain('I survived for 35 seconds');

    expect(outcome.turnTrace?.strategyId).toBe('practice-loop');
    expect(outcome.turnTrace?.verificationPassed).toBe(true);
    expect(outcome.turnTrace?.practiceOutcome).toMatchObject({
      goalMet: true,
      stopReason: 'goal_met',
      iterations: 4,
      episodesRun: 2,
      bestSurvivedSec: 32.4,
      bestSpansCleared: 36,
    });
    expect(outcome.turnTrace?.steps).toHaveLength(4);
    expect(outcome.turnTrace?.steps[2]?.toolErrors?.[0]?.toolName).toBe('ui_run_policy');

    // Harness overrode spoofed seed (42 -> 713) and spoofed until (0.1 -> 30.15)
    expect(recordedRunRequests).toHaveLength(2);
    expect(recordedRunRequests[0]?.seed).toBe(713);
    expect(recordedRunRequests[0]?.until?.survivedSec).toBe(30.15);
    expect(recordedRunRequests[0]?.episodes).toBe(1);

    // Every iteration sent a stateless `[system, user]` request with NO `previousInteractionId`
    expect(capturedBodies).toHaveLength(4);
    for (const body of capturedBodies) {
      expect(body.previousInteractionId).toBeUndefined();
      expect(body.driveMode).toBe(true);
      expect(body.toolUseEnabled).toBe(true);
      const msgs = (body.messages ?? []) as ModelRequest['messages'];
      expect(msgs).toHaveLength(2);
      expect(msgs[0]?.role).toBe('system');
      expect(msgs[1]?.role).toBe('user');
      expect(msgs[1]?.text).not.toContain('must_not_be_read_by_practice_brief');
    }

    // Iteration 3 user prompt included both `<recent_failures>` from Attempt 1 AND `<harness_feedback>` from Iteration 2's missing tool call
    const iter3UserPrompt =
      ((capturedBodies[2]?.messages ?? []) as ModelRequest['messages'])[1]?.text ?? '';
    expect(iter3UserPrompt).toContain('<recent_failures>');
    expect(iter3UserPrompt).toContain('Collided with walker on span #1');
    expect(iter3UserPrompt).toContain('No ui_run_policy episode was executed');

    // Only markdown guide was read for brief distillation — never `.ts` source files
    expect(readPaths).toEqual(['/workspace/guides/SATISFY.md']);

    // Journal persisted rulesBrief, 2 ground-truth attempts, 1 lesson, and winning best record
    const savedJournal = await journalStore.load();
    expect(savedJournal.rulesBrief).toContain('walkerJumpDistPx');
    expect(savedJournal.attempts).toHaveLength(2);
    expect(savedJournal.lessons).toHaveLength(1);
    expect(savedJournal.best?.survivedSec).toBe(32.4);
    expect(savedJournal.best?.spansCleared).toBe(36);

    // Restored modelClient `supportsTools` to initial `false` after turn finished
    expect(modelClient.supportsTools).toBe(false);
    expect(uiEvents.some((e) => e.type === 'completed')).toBe(true);
  });

  it('stops honestly on plateau and budget_exhausted without claiming success, and handles missing probes cleanly', async () => {
    const { port } = createMemorySandboxPort({
      '/workspace/package.json': JSON.stringify({ name: 'plateau-demo' }),
    });
    const sandbox = createPrototypeRuntimeSandbox(port, {
      diagnosticsSettleMs: 0,
      getPreviewDiagnostics: () => ({ containerErrors: [], previewErrors: [] }),
    });

    // 1. Plateau stop after `plateauLimit: 2` non-improving attempts following Attempt 1
    let attemptCount = 0;
    const plateauBridge: PracticePreviewBridge = {
      async sense() {
        return SAMPLE_SENSE_RESULT;
      },
      async runPolicy(req) {
        attemptCount += 1;
        const sec = attemptCount === 1 ? 4.2 : 4.3; // +0.1s (< 0.25s improvement threshold)
        return {
          ok: true,
          probe: 'runner',
          seed: req.seed ?? 713,
          appliedPolicy: req.policy ?? {},
          targetMet: false,
          bestSurvivedSec: sec,
          bestSpansCleared: 4,
          episodes: [
            {
              episodeIndex: 1,
              seed: req.seed ?? 713,
              survivedSec: sec,
              wallDurationMs: 40,
              frames: 30,
              spansCleared: 4,
              bestSpans: 4,
              outcome: 'defeat',
              defeatCause: 'lava',
              deathContext: { diagnosticSummary: 'Landed short of span #5.' },
              recentDecisions: [],
            },
          ],
        };
      },
      async abort() {},
      dispose() {},
    };

    const plateauModel = createStudioPrototypeModelClient({
      prototypeId: 'proto_plateau',
      fetchImpl: async () =>
        sseResponse([
          {
            event: {
              kind: 'tool_call',
              id: 'call_p',
              name: 'ui_run_policy',
              args: { policy: { gapJumpLeadPx: 10 } },
            },
          },
          { event: { kind: 'usage', usage: { promptTokens: 200, outputTokens: 20 } } },
        ]),
    });

    const plateauOutcome = await runPrototypePracticeTurn({
      prototypeTitle: 'Plateau Runner',
      prompt: 'Survive 30s',
      sandbox,
      modelClient: plateauModel,
      practiceBridge: plateauBridge,
      maxIterations: 10,
      plateauLimit: 2,
      probeReadyTimeoutMs: 0,
    });

    expect(plateauOutcome.turnTrace?.verificationPassed).toBe(false);
    expect(plateauOutcome.turnTrace?.practiceOutcome).toMatchObject({
      goalMet: false,
      stopReason: 'plateau',
      iterations: 3,
      episodesRun: 3,
      bestSurvivedSec: 4.3,
      bestSpansCleared: 4,
    });
    expect(plateauOutcome.assistantText).toContain('Best verified run: **4.30s**');

    // 2. Budget exhausted when `maxIterations: 2` reached while still improving
    let improvingStep = 0;
    const budgetBridge: PracticePreviewBridge = {
      async sense() {
        return SAMPLE_SENSE_RESULT;
      },
      async runPolicy(req) {
        improvingStep += 1;
        const sec = improvingStep * 5;
        return {
          ok: true,
          probe: 'runner',
          seed: req.seed ?? 713,
          appliedPolicy: req.policy ?? {},
          targetMet: false,
          bestSurvivedSec: sec,
          bestSpansCleared: improvingStep * 4,
          episodes: [
            {
              episodeIndex: 1,
              seed: req.seed ?? 713,
              survivedSec: sec,
              wallDurationMs: 40,
              frames: 30,
              spansCleared: improvingStep * 4,
              bestSpans: improvingStep * 4,
              outcome: 'defeat',
              defeatCause: 'lava',
              deathContext: { diagnosticSummary: 'Fell into gap.' },
              recentDecisions: [],
            },
          ],
        };
      },
      async abort() {},
      dispose() {},
    };

    const budgetOutcome = await runPrototypePracticeTurn({
      prototypeTitle: 'Budget Runner',
      prompt: 'Survive 30s within 2 iterations',
      sandbox,
      modelClient: plateauModel,
      practiceBridge: budgetBridge,
      plateauLimit: 5,
      probeReadyTimeoutMs: 0,
    });

    expect(budgetOutcome.turnTrace?.verificationPassed).toBe(false);
    expect(budgetOutcome.turnTrace?.practiceOutcome).toMatchObject({
      goalMet: false,
      stopReason: 'budget_exhausted',
      iterations: 2,
      episodesRun: 2,
      bestSurvivedSec: 10,
      bestSpansCleared: 8,
    });

    // 3. Clean `no_probe` outcome when preview registers no probes
    const noProbeBridge: PracticePreviewBridge = {
      async sense() {
        throw new PracticeBridgeError(
          'NO_PRACTICE_PROBE',
          'No practice probes are registered on window.__driver.probes.',
        );
      },
      async runPolicy() {
        throw new Error('should not run');
      },
      async abort() {},
      dispose() {},
    };

    const noProbeOutcome = await runPrototypePracticeTurn({
      prototypeTitle: 'Static App',
      prompt: 'Play the game',
      sandbox,
      modelClient: plateauModel,
      practiceBridge: noProbeBridge,
      probeReadyTimeoutMs: 0,
    });

    expect(noProbeOutcome.errorMessage).toBeUndefined();
    expect(noProbeOutcome.turnTrace?.verificationPassed).toBe(false);
    expect(noProbeOutcome.turnTrace?.practiceOutcome?.stopReason).toBe('no_probe');
    expect(noProbeOutcome.assistantText).toContain('window.__driver.probes');
  });

  it('injects Step 0 <live_probe_state> into stateless prompts and scopes next iteration tools to [ui_run_policy] when a model calls ui_sense alone', async () => {
    const { port } = createMemorySandboxPort({
      '/workspace/package.json': JSON.stringify({ name: 'sense-guard-demo' }),
    });
    const sandbox = createPrototypeRuntimeSandbox(port, {
      diagnosticsSettleMs: 0,
      getPreviewDiagnostics: () => ({ containerErrors: [], previewErrors: [] }),
    });

    let senseCallCount = 0;
    const bridge: PracticePreviewBridge = {
      async sense() {
        senseCallCount += 1;
        return {
          ...SAMPLE_SENSE_RESULT,
          state: {
            ...SAMPLE_SENSE_RESULT.state,
            currentSpan: { index: 0, kind: 'solid', width: 280, distToRightEdgePx: 240 },
            upcomingSpans: [
              { index: 1, kind: 'crumble', width: 160, gapFromPrevPx: 72, dyFromPrevPx: 8 },
            ],
            nearestFoes: [{ kind: 'walker', relX: 118, relY: 0, spanIndex: 0 }],
            senseSeq: senseCallCount,
          },
        };
      },
      async runPolicy(req) {
        return {
          ok: true,
          probe: 'runner',
          seed: req.seed ?? 713,
          appliedPolicy: req.policy ?? {},
          targetMet: true,
          bestSurvivedSec: 21.5,
          bestSpansCleared: 24,
          episodes: [
            {
              episodeIndex: 1,
              seed: req.seed ?? 713,
              survivedSec: 21.5,
              wallDurationMs: 80,
              frames: 60,
              spansCleared: 24,
              bestSpans: 24,
              outcome: 'target_reached',
              defeatCause: null,
              deathContext: null,
              recentDecisions: [],
            },
          ],
        };
      },
      async abort() {},
      dispose() {},
    };

    const capturedBodies: Array<Record<string, unknown>> = [];
    let step = 0;
    const modelClient = createStudioPrototypeModelClient({
      prototypeId: 'proto_sense_guard',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        capturedBodies.push(body);
        step += 1;

        if (step === 1) {
          // Iteration 1 calls `ui_sense` alone without `ui_run_policy`
          return sseResponse([
            {
              event: {
                kind: 'tool_call',
                id: 'call_sense_only',
                name: 'ui_sense',
                args: { probe: 'runner' },
              },
            },
            { event: { kind: 'usage', usage: { promptTokens: 210, outputTokens: 12 } } },
          ]);
        }

        // Iteration 2 receives refreshed `<live_probe_state>` and `[ui_run_policy]` tool scope
        return sseResponse([
          {
            event: {
              kind: 'tool_call',
              id: 'call_run_after_sense',
              name: 'ui_run_policy',
              args: { policy: { gapJumpLeadPx: 20, walkerJumpDistPx: 72 } },
            },
          },
          { event: { kind: 'usage', usage: { promptTokens: 225, outputTokens: 24 } } },
        ]);
      },
    });

    const outcome = await runPrototypePracticeTurn({
      prototypeTitle: 'Sense Guard Runner',
      prompt: 'Survive 20s',
      sandbox,
      modelClient,
      practiceBridge: bridge,
      probeReadyTimeoutMs: 0,
    });

    expect(outcome.turnTrace?.practiceOutcome).toMatchObject({
      goalMet: true,
      stopReason: 'goal_met',
      iterations: 2,
      episodesRun: 1,
    });
    expect(senseCallCount).toBe(2); // Step 0 + Iteration 1

    // Iteration 1 already had Step 0 `<live_probe_state>` and exposed `['ui_sense', 'ui_run_policy']`
    const iter1Tools = (
      (capturedBodies[0]?.tools ?? []) as Array<{ function: { name: string } }>
    ).map((t) => t.function.name);
    const iter1User =
      ((capturedBodies[0]?.messages ?? []) as ModelRequest['messages'])[1]?.text ?? '';
    expect(iter1Tools).toEqual(['ui_sense', 'ui_run_policy']);
    expect(iter1User).toContain('<live_probe_state');
    expect(iter1User).toContain('"gapFromPrevPx":72');
    expect(iter1User).toContain('"nearestFoes":[{"kind":"walker","relX":118');

    // Iteration 2 scoped `tools` strictly to `['ui_run_policy']` so a stateless model cannot loop on `ui_sense`
    const iter2Tools = (
      (capturedBodies[1]?.tools ?? []) as Array<{ function: { name: string } }>
    ).map((t) => t.function.name);
    const iter2User =
      ((capturedBodies[1]?.messages ?? []) as ModelRequest['messages'])[1]?.text ?? '';
    expect(iter2Tools).toEqual(['ui_run_policy']);
    expect(iter2User).toContain('<live_probe_state');
    expect(iter2User).toContain('Live ui_sense state has been refreshed');
  });
});
