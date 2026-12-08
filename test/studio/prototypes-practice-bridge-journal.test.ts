import { describe, expect, it } from 'bun:test';
import {
  MAX_PRACTICE_BRIEF_CHARS,
  MAX_PRACTICE_DURATION_MS,
  MAX_PRACTICE_ITERATIONS,
  STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT,
  applyEpisodeToPracticeJournal,
  createEmptyPracticeJournal,
  createPracticePreviewBridge,
  createPracticeTools,
  createPrototypeRuntimeSandbox,
  didToolCallMutateWorkspace,
  distillPracticeRulesBrief,
  formatPracticeJournalPromptContext,
  isPracticeGoalMetByResult,
  isWorkspaceMutatingTool,
  parsePracticeGoalFromPrompt,
  safeSerializableResult,
  validateDeclarativePolicyParams,
  type PrototypeRuntimeSandboxPort,
  type RunPolicyResult,
} from '../../studio/src/lib/prototypes';

interface SimulatedPreviewEnv {
  hostWindow: {
    addEventListener(type: 'message', fn: (ev: MessageEvent) => void): void;
    removeEventListener(type: 'message', fn: (ev: MessageEvent) => void): void;
  };
  guestWindow: Record<string, unknown> & {
    postMessage(data: unknown, targetOrigin?: string): void;
  };
  cleanup(): void;
}

function createSimulatedPracticePreviewEnv(): SimulatedPreviewEnv {
  const hostListeners = new Set<(ev: MessageEvent) => void>();
  const guestListeners = new Set<(ev: MessageEvent) => void>();
  const rafTimers = new Set<ReturnType<typeof setTimeout>>();
  let virtualNowMs = 1_000;

  const hostProxy = {
    postMessage(data: unknown) {
      queueMicrotask(() => {
        const ev = { data, source: guestWindow } as unknown as MessageEvent;
        for (const fn of [...hostListeners]) fn(ev);
      });
    },
  };

  const guestWindow: Record<string, unknown> & {
    postMessage(data: unknown, targetOrigin?: string): void;
  } = {
    parent: hostProxy,
    addEventListener(type: string, fn: (ev: MessageEvent) => void) {
      if (type === 'message') guestListeners.add(fn);
    },
    removeEventListener(type: string, fn: (ev: MessageEvent) => void) {
      if (type === 'message') guestListeners.delete(fn);
    },
    requestAnimationFrame(cb: (nowMs: number) => void) {
      const timer = setTimeout(() => {
        rafTimers.delete(timer);
        virtualNowMs += 50;
        cb(virtualNowMs);
      }, 1);
      rafTimers.add(timer);
      return timer;
    },
    cancelAnimationFrame(id: ReturnType<typeof setTimeout>) {
      rafTimers.delete(id);
      clearTimeout(id);
    },
    postMessage(data: unknown) {
      queueMicrotask(() => {
        const ev = { data, source: hostProxy } as unknown as MessageEvent;
        for (const fn of [...guestListeners]) fn(ev);
      });
    },
  };

  // Evaluate `STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT` inside the isolated `guestWindow` scope
  const installScript = new Function('window', 'document', 'MutationObserver', 'performance', STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT);
  installScript(guestWindow, { documentElement: null }, undefined, { now: () => virtualNowMs });

  return {
    hostWindow: {
      addEventListener(_type, fn) {
        hostListeners.add(fn);
      },
      removeEventListener(_type, fn) {
        hostListeners.delete(fn);
      },
    },
    guestWindow,
    cleanup() {
      for (const timer of rafTimers) clearTimeout(timer);
      rafTimers.clear();
      hostListeners.clear();
      guestListeners.clear();
    },
  };
}

function createMinimalSandboxPort(): PrototypeRuntimeSandboxPort {
  return {
    async readFile() {
      return '';
    },
    async readFileBytes() {
      return new Uint8Array();
    },
    async writeFile() {},
    async readdir() {
      return [];
    },
    async stat() {
      return { type: 'file', size: 0 };
    },
    async lstat() {
      return { type: 'file', size: 0 };
    },
    async mkdir() {},
    async rm() {},
    async rename() {},
    async listFiles() {
      return [];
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
}

describe('Studio Prototypes Practice Bridge, Tools & Journal (M2 Slice A)', () => {
  it('validates purely declarative parameter tables and rejects executable code keys/functions', () => {
    expect(
      validateDeclarativePolicyParams({
        gapJumpLeadPx: 20,
        jumpHoldPerGapMs: 2.8,
        springMode: 'dive_pad',
        collectBonus: true,
      }),
    ).toEqual({
      gapJumpLeadPx: 20,
      jumpHoldPerGapMs: 2.8,
      springMode: 'dive_pad',
      collectBonus: true,
    });

    for (const forbiddenKey of ['code', 'fn', 'script', 'eval', 'body', 'expression', 'function']) {
      expect(() =>
        validateDeclarativePolicyParams({ [forbiddenKey]: 'return "jump"' }),
      ).toThrow(/forbidden/i);
    }

    expect(() =>
      validateDeclarativePolicyParams({ gapJumpLeadPx: Number.NaN }),
    ).toThrow(/finite number/i);

    expect(() =>
      validateDeclarativePolicyParams({ nested: { a: 1 } as unknown as number }),
    ).toThrow(/forbidden/i);
  });

  it('executes sense, run_policy (defeat + target_reached), and abort over STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT postMessage RPC', async () => {
    const env = createSimulatedPracticePreviewEnv();
    try {
      const bridge = createPracticePreviewBridge(
        () => env.guestWindow as unknown as Window,
        { hostWindow: env.hostWindow },
      );

      // 1. No probe registered -> clear NO_PRACTICE_PROBE error
      await expect(bridge.sense()).rejects.toThrow(/No practice probes are registered/i);

      // Register simulated runner probe, controller, and schema on `window.__driver`
      const drv = env.guestWindow.__driver as {
        probes: Record<string, () => unknown>;
        controllers: Record<string, Record<string, (...args: unknown[]) => void>>;
        schemas: Record<string, unknown>;
      };

      let phase: 'idle' | 'active' | 'defeat' = 'idle';
      let survivedSec = 0;
      let spansCleared = 0;
      let bestSpans = 0;
      let defeats = 0;
      let lastDefeat: 'lava' | 'foe' | null = null;
      let worldX = 82;
      let jumpedForWalker = false;
      let currentSeed = 713;

      drv.schemas.runner = {
        type: 'parameter-table',
        probe: 'runner',
        parameters: {
          gapJumpLeadPx: { type: 'number', min: 0, max: 100, unit: 'px', baseline: 8 },
          walkerJumpDistPx: { type: 'number', min: 0, max: 130, unit: 'px', baseline: 0 },
          springMode: { type: 'enum', values: ['ignore', 'ride', 'dive_pad'], baseline: 'ignore' },
        },
      };

      drv.controllers.runner = {
        reset(opts?: { seed?: number; keepBest?: boolean }) {
          if (opts?.seed !== undefined) currentSeed = opts.seed;
          if (!opts?.keepBest) bestSpans = 0;
          phase = 'idle';
          survivedSec = 0;
          spansCleared = 0;
          worldX = 82;
          jumpedForWalker = false;
        },
        jump(opts?: { holdMs?: number }) {
          if (phase === 'idle') {
            phase = 'active';
            return;
          }
          if ((opts?.holdMs ?? 0) >= 140) {
            jumpedForWalker = true;
          }
        },
        releaseJump() {},
        dive() {},
      };

      drv.probes.runner = () => {
        if (phase === 'active') {
          survivedSec = Math.round((survivedSec + 0.05) * 1000) / 1000;
          worldX += 10;
          spansCleared = Math.floor(survivedSec * 1.2);
          bestSpans = Math.max(bestSpans, spansCleared);
          if (!jumpedForWalker && worldX >= 220) {
            phase = 'defeat';
            defeats += 1;
            lastDefeat = 'foe';
          }
        }
        return {
          probe: 'runner',
          seed: currentSeed,
          phase,
          survivedSec,
          spansCleared,
          bestSpans,
          defeats,
          lastDefeat,
          paceTier: 0,
          runner: {
            worldX,
            screenX: 90,
            y: 42,
            vx: phase === 'active' ? 200 : 0,
            vy: 0,
            speed: phase === 'active' ? 200 : 0,
            grounded: true,
            diving: false,
            shielded: false,
            immune: false,
            stompCombo: 0,
          },
          currentSpan: {
            index: 1,
            kind: 'solid',
            x: 120,
            rightEdgeX: 340,
            width: 220,
            y: 42,
            gapFromPrevPx: 54,
            dyFromPrevPx: 0,
            distToLeftEdgePx: 120 - worldX,
            distToRightEdgePx: 340 - worldX,
            springX: null,
            springRelX: null,
            crumbleState: 'intact',
            crumbleProgress: 0,
            overhead: null,
            gem: null,
          },
          upcomingSpans: [],
          nearestFoes: jumpedForWalker
            ? []
            : [
                {
                  id: 1,
                  kind: 'walker',
                  phase: 'active',
                  spanIndex: 1,
                  x: 240,
                  y: 42,
                  relX: Math.max(16, 240 - worldX),
                  relY: 0,
                  vx: -42,
                  vy: 0,
                },
              ],
          lastDefeatState: { internalOnly: true },
        };
      };

      // 2. Auto-selects sole probe `'runner'` and strips `lastDefeatState`
      const sensed = await bridge.sense();
      expect(sensed.probe).toBe('runner');
      expect(sensed.availableProbes).toEqual(['runner']);
      expect(sensed.state.phase).toBe('idle');
      expect('lastDefeatState' in sensed.state).toBe(false);
      expect(sensed.schema?.parameters?.walkerJumpDistPx?.baseline).toBe(0);

      // 3. Naive baseline policy (`walkerJumpDistPx: 0`) fails with diagnostic foe deathContext
      const naiveRun = await bridge.runPolicy({
        policy: {},
        until: { survivedSec: 2.0 },
        seed: 713,
      });
      expect(naiveRun.targetMet).toBe(false);
      expect(naiveRun.episodes).toHaveLength(1);
      expect(naiveRun.episodes[0]?.outcome).toBe('defeat');
      expect(naiveRun.episodes[0]?.defeatCause).toBe('foe');
      expect(naiveRun.episodes[0]?.deathContext?.diagnosticSummary).toContain('walker');

      // 4. Tuned policy (`walkerJumpDistPx: 80, walkerHoldMs: 175`) reaches target_reached
      const tunedRun = await bridge.runPolicy({
        policy: { walkerJumpDistPx: 80, walkerHoldMs: 175 },
        until: { survivedSec: 1.5 },
        seed: 713,
      });
      expect(tunedRun.targetMet).toBe(true);
      expect(tunedRun.bestSurvivedSec).toBeGreaterThanOrEqual(1.5);
      expect(tunedRun.episodes[0]?.outcome).toBe('target_reached');
      expect(tunedRun.episodes[0]?.deathContext).toBeNull();

      // 5. Abort signal cancels an active runPolicy cleanly
      const abortCtrl = new AbortController();
      const longRunPromise = bridge.runPolicy({
        policy: { walkerJumpDistPx: 80, walkerHoldMs: 175 },
        until: { survivedSec: 50 },
        signal: abortCtrl.signal,
      });
      setTimeout(() => abortCtrl.abort(), 8);
      await expect(longRunPromise).rejects.toThrow(/aborted/i);

      // 6. Ambiguous multiple probes without explicit `probe` throws AMBIGUOUS_PRACTICE_PROBE
      drv.probes.second = () => ({ probe: 'second', phase: 'idle' });
      await expect(bridge.sense()).rejects.toThrow(/Multiple practice probes/i);
      const explicitSense = await bridge.sense({ probe: 'runner' });
      expect(explicitSense.probe).toBe('runner');

      bridge.dispose();
    } finally {
      env.cleanup();
    }
  });

  it('registers ui_sense and ui_run_policy on runtime sandbox as non-mutating tools and preserves structured data in safeSerializableResult', async () => {
    const env = createSimulatedPracticePreviewEnv();
    try {
      const drv = env.guestWindow.__driver as {
        probes: Record<string, () => unknown>;
        controllers: Record<string, Record<string, () => void>>;
        schemas: Record<string, unknown>;
      };
      drv.probes.stage = () => ({
        probe: 'stage',
        seed: 713,
        phase: 'active',
        survivedSec: 3.5,
        spansCleared: 4,
        bestSpans: 4,
        defeats: 0,
        lastDefeat: null,
        runner: { worldX: 400, y: 42, vx: 210, vy: 0, speed: 210, grounded: true, diving: false },
        currentSpan: null,
        upcomingSpans: [],
        nearestFoes: [],
      });
      drv.controllers.stage = {
        reset() {},
        jump() {},
        releaseJump() {},
        dive() {},
      };
      drv.schemas.stage = {
        parameters: { gapJumpLeadPx: { type: 'number', min: 0, max: 100, baseline: 8 } },
      };

      const bridge = createPracticePreviewBridge(
        () => env.guestWindow as unknown as Window,
        { hostWindow: env.hostWindow },
      );
      const sandbox = createPrototypeRuntimeSandbox(createMinimalSandboxPort(), {
        practiceBridge: bridge,
      });

      const toolNames = sandbox.tools.list.map((t) => t.name);
      expect(toolNames).toContain('ui_sense');
      expect(toolNames).toContain('ui_run_policy');

      const senseTool = createPracticeTools(bridge).find((t) => t.name === 'ui_sense')!;
      const runTool = createPracticeTools(bridge).find((t) => t.name === 'ui_run_policy')!;
      expect(senseTool.pure).toBe(true);
      expect(runTool.pure).toBe(false);

      expect(isWorkspaceMutatingTool('ui_sense')).toBe(false);
      expect(isWorkspaceMutatingTool('ui_run_policy')).toBe(false);

      const senseResult = await sandbox.tools.run('ui_sense', {});
      expect(senseResult.ok).toBe(true);
      expect(didToolCallMutateWorkspace('ui_sense', senseResult)).toBe(false);

      const serializedSense = safeSerializableResult(senseResult, 'ui_sense') as {
        ok: boolean;
        summary: string;
        data?: { probe: string };
      };
      expect(serializedSense.ok).toBe(true);
      expect(serializedSense.data?.probe).toBe('stage');

      const runResult = await sandbox.tools.run('ui_run_policy', {
        policy: { gapJumpLeadPx: 22 },
        until: { survivedSec: 2.0 },
      });
      expect(runResult.ok).toBe(true);
      expect(didToolCallMutateWorkspace('ui_run_policy', runResult)).toBe(false);
      const serializedRun = safeSerializableResult(runResult, 'ui_run_policy') as {
        ok: boolean;
        summary: string;
        data?: RunPolicyResult;
      };
      expect(serializedRun.data?.targetMet).toBe(true);
      expect(serializedRun.data?.appliedPolicy.gapJumpLeadPx).toBe(22);

      // Code policy rejected cleanly at tool boundary
      const badRun = await sandbox.tools.run('ui_run_policy', {
        policy: { eval: 'window.pwn = 1' },
      });
      expect(badRun.ok).toBe(false);
      expect(badRun.summary).toContain('forbidden');

      bridge.dispose();
    } finally {
      env.cleanup();
    }
  });

  it('parses practice goals and enforces hard iteration/duration caps', () => {
    const survive30 = parsePracticeGoalFromPrompt(
      'Play the runner until you survive for 30 seconds on seed 713 within 99 iterations and 30 minutes',
    );
    expect(survive30).toEqual({
      metric: 'survivedSec',
      target: 30,
      seed: 713,
      maxIterations: MAX_PRACTICE_ITERATIONS,
      maxDurationMs: MAX_PRACTICE_DURATION_MS,
      plateauLimit: 8,
    });

    const surviveShort = parsePracticeGoalFromPrompt('Survive 25s in 12 batches within 4 mins', 500);
    expect(surviveShort).toEqual({
      metric: 'survivedSec',
      target: 25,
      seed: 500,
      maxIterations: 12,
      maxDurationMs: 240_000,
      plateauLimit: 8,
    });

    const clearSpans = parsePracticeGoalFromPrompt('Beat 15 spans on this course');
    expect(clearSpans.metric).toBe('spansCleared');
    expect(clearSpans.target).toBe(15);

    const barePlay = parsePracticeGoalFromPrompt('Play the game');
    expect(barePlay.metric).toBe('survivedSec');
    expect(barePlay.target).toBe(15);
    expect(barePlay.maxIterations).toBe(40);
    expect(barePlay.maxDurationMs).toBe(600_000);

    const surviveFiveMin = parsePracticeGoalFromPrompt(
      'Play this game and survive for at least 5 minutes',
      713,
    );
    expect(surviveFiveMin).toEqual({
      metric: 'survivedSec',
      target: 300,
      seed: 713,
      maxIterations: 40,
      maxDurationMs: 1_800_000,
      plateauLimit: 8,
    });

    const surviveFiveMinNegated = parsePracticeGoalFromPrompt(
      'I asked you to survive for at least 5 minutes not 15.15 seconds',
      713,
    );
    expect(surviveFiveMinNegated.metric).toBe('survivedSec');
    expect(surviveFiveMinNegated.target).toBe(300);
    expect(surviveFiveMinNegated.maxDurationMs).toBe(1_800_000);

    const openEnded = parsePracticeGoalFromPrompt(
      'Play the game and survive as long as you can',
      713,
    );
    expect(openEnded.metric).toBe('survivedSec');
    expect(openEnded.target).toBe(300);
    expect(openEnded.maxDurationMs).toBe(1_800_000);
  });

  it('supports 5-minute (300s) episode targets without 120s truncation and continues pumping rAF when document.hidden is true', async () => {
    const hostListeners = new Set<(ev: MessageEvent) => void>();
    const guestListeners = new Set<(ev: MessageEvent) => void>();
    const docListeners = new Set<() => void>();
    const rafTimers = new Set<ReturnType<typeof setTimeout>>();
    let virtualNowMs = 1_000;
    const doc = {
      documentElement: null,
      hidden: false,
      addEventListener(type: string, fn: () => void) {
        if (type === 'visibilitychange') docListeners.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        if (type === 'visibilitychange') docListeners.delete(fn);
      },
    };

    const hostProxy = {
      postMessage(data: unknown) {
        queueMicrotask(() => {
          const ev = { data, source: guestWindow } as unknown as MessageEvent;
          for (const fn of [...hostListeners]) fn(ev);
        });
      },
    };

    const guestWindow: Record<string, unknown> & {
      postMessage(data: unknown, targetOrigin?: string): void;
      requestAnimationFrame(cb: (nowMs: number) => void): unknown;
      cancelAnimationFrame(id: unknown): void;
    } = {
      parent: hostProxy,
      addEventListener(type: string, fn: (ev: MessageEvent) => void) {
        if (type === 'message') guestListeners.add(fn);
      },
      removeEventListener(type: string, fn: (ev: MessageEvent) => void) {
        if (type === 'message') guestListeners.delete(fn);
      },
      requestAnimationFrame(cb: (nowMs: number) => void) {
        // Simulate browser freezing native requestAnimationFrame whenever tab is hidden!
        if (doc.hidden) {
          return 999_999;
        }
        const timer = setTimeout(() => {
          if (doc.hidden) return;
          rafTimers.delete(timer);
          virtualNowMs += 5_000;
          cb(virtualNowMs);
        }, 1);
        rafTimers.add(timer);
        return timer;
      },
      cancelAnimationFrame(id: unknown) {
        if (id && typeof id === 'object') {
          rafTimers.delete(id as ReturnType<typeof setTimeout>);
          clearTimeout(id as ReturnType<typeof setTimeout>);
        }
      },
      postMessage(data: unknown) {
        queueMicrotask(() => {
          const ev = { data, source: hostProxy } as unknown as MessageEvent;
          for (const fn of [...guestListeners]) fn(ev);
        });
      },
    };

    const installScript = new Function(
      'window',
      'document',
      'MutationObserver',
      'performance',
      STUDIO_PREVIEW_EXTRA_CLIENT_SCRIPT,
    );
    installScript(guestWindow, doc, undefined, {
      now: () => {
        if (doc.hidden) virtualNowMs += 5_000;
        return virtualNowMs;
      },
    });

    const bridge = createPracticePreviewBridge(
      () => guestWindow as unknown as Window,
      {
        hostWindow: {
          addEventListener(_t, fn) {
            hostListeners.add(fn);
          },
          removeEventListener(_t, fn) {
            hostListeners.delete(fn);
          },
        },
      },
    );

    try {
      const drv = guestWindow.__driver as {
        probes: Record<string, () => unknown>;
        controllers: Record<string, Record<string, () => void>>;
      };

      let phase: 'idle' | 'active' = 'idle';
      let survivedSec = 0;
      let gameLoopRunning = false;

      const scheduleGameFrame = () => {
        if (!gameLoopRunning) return;
        guestWindow.requestAnimationFrame(() => {
          if (phase === 'active') {
            survivedSec = Math.round((survivedSec + 25) * 1000) / 1000;
          }
          if (gameLoopRunning) scheduleGameFrame();
        });
      };

      drv.controllers.endurance = {
        reset() {
          phase = 'idle';
          survivedSec = 0;
          gameLoopRunning = false;
        },
        jump() {
          if (phase === 'idle') {
            phase = 'active';
            gameLoopRunning = true;
            scheduleGameFrame();
          }
        },
        releaseJump() {},
        dive() {},
      };

      drv.probes.endurance = () => ({
        probe: 'endurance',
        seed: 713,
        phase,
        survivedSec,
        spansCleared: Math.floor(survivedSec),
        bestSpans: Math.floor(survivedSec),
        defeats: 0,
      });

      // Start a 300.15s (5-minute) run and flip the tab hidden mid-episode!
      const runPromise = bridge.runPolicy({
        policy: {},
        until: { survivedSec: 300.15, maxWallMs: 320_000 },
        seed: 713,
      });

      setTimeout(() => {
        doc.hidden = true;
        for (const fn of [...docListeners]) fn();
      }, 3);

      const res = await runPromise;
      expect(res.targetMet).toBe(true);
      expect(res.bestSurvivedSec).toBeGreaterThanOrEqual(300.15);
      expect(res.episodes[0]?.outcome).toBe('target_reached');
    } finally {
      doc.hidden = false;
      for (const fn of [...docListeners]) fn();
      bridge.dispose();
      for (const timer of rafTimers) clearTimeout(timer);
    }
  });

  it('tracks ground-truth best in PracticeJournal, distills <=2400-char brief, and bounds prompt context to 4 failures & 8 lessons', () => {
    const goal = parsePracticeGoalFromPrompt('Survive 30s on seed 713');
    let journal = createEmptyPracticeJournal('pt_demo', 1_000);

    const brief = distillPracticeRulesBrief({
      prototypeTitle: 'Bridge Sprint',
      guideMarkdown: `---\nversion: 1\n---\n# Bridge Sprint\n## Intent\nSprint rightward across gaps and crumbling stone spans.\n## Interaction\nPress Space to jump, ArrowDown to fast-fall dive.\n## Sound and silence\n${'Audio synthesis details. '.repeat(300)}`,
      sense: {
        probe: 'runner',
        availableProbes: ['runner'],
        state: { probe: 'runner', phase: 'idle', survivedSec: 0, spansCleared: 0 },
        schema: {
          parameters: {
            gapJumpLeadPx: { type: 'number', min: 0, max: 100, unit: 'px', baseline: 8 },
            springMode: { type: 'enum', values: ['ignore', 'ride', 'dive_pad'], baseline: 'ignore' },
          },
        },
      },
    });
    expect(brief.length).toBeLessThanOrEqual(MAX_PRACTICE_BRIEF_CHARS);
    expect(brief).toContain('gapJumpLeadPx: 0..100 px');
    expect(brief).not.toContain('Audio synthesis details');

    // Feed 10 failed episodes with varying survival times; verify `best` reflects ground-truth peak (14.5s on attempt #6)
    const survivalCurve = [1.2, 3.4, 6.1, 4.0, 9.8, 14.5, 8.2, 11.0, 12.3, 10.4];
    for (let i = 0; i < survivalCurve.length; i += 1) {
      const sec = survivalCurve[i]!;
      const epResult: RunPolicyResult = {
        ok: true,
        probe: 'runner',
        seed: 713,
        appliedPolicy: { gapJumpLeadPx: 10 + i * 2 },
        targetMet: false,
        // Deliberately pass a bogus `bestSurvivedSec` top-level number to prove `applyEpisodeToPracticeJournal`
        // computes `best` strictly from ground-truth `episodes[k].survivedSec`!
        bestSurvivedSec: 999,
        bestSpansCleared: 999,
        episodes: [
          {
            episodeIndex: 0,
            seed: 713,
            survivedSec: sec,
            wallDurationMs: Math.round(sec * 1000),
            frames: Math.round(sec * 60),
            spansCleared: Math.floor(sec),
            bestSpans: Math.floor(sec),
            outcome: 'defeat',
            defeatCause: 'lava',
            deathContext: {
              diagnosticSummary: `Attempt ${i + 1} fell in lava at ${sec}s`,
              lavaEntry: { distShortOfNextPierLeftEdgePx: 18 },
            },
            recentDecisions: [],
          },
        ],
      };
      expect(isPracticeGoalMetByResult(goal, epResult)).toBe(false);
      journal = applyEpisodeToPracticeJournal(journal, {
        result: epResult,
        goal,
        rulesBrief: i === 0 ? brief : undefined,
        lessons: [`Lesson ${i + 1}: adjust lead parameter`, `Extra lesson ${i + 1}`],
        now: 2_000 + i * 100,
      });
    }

    expect(journal.best?.survivedSec).toBe(14.5);
    expect(journal.best?.attemptIndex).toBe(6);
    expect(journal.best?.policy).toEqual({ gapJumpLeadPx: 20 });
    expect(journal.attempts).toHaveLength(10);
    expect(journal.lessons.length).toBeGreaterThan(8);

    const promptXml = formatPracticeJournalPromptContext(journal, goal, {
      iterationsUsed: 10,
      elapsedMs: 90_000,
    });
    expect(promptXml).toContain('remaining_iterations="30"');
    expect(promptXml).toContain('"survivedSec":14.5');

    // Only the last 4 failures (#7, #8, #9, #10) must appear in <recent_failures>
    const recentFailuresSection =
      /<recent_failures>([\s\S]*?)<\/recent_failures>/.exec(promptXml)?.[1] ?? '';
    const failureLines = recentFailuresSection
      .trim()
      .split('\n')
      .filter((l) => l.trim().startsWith('{'));
    expect(failureLines).toHaveLength(4);
    expect(recentFailuresSection).toContain('"attemptIndex":7');
    expect(recentFailuresSection).toContain('"attemptIndex":10');
    expect(recentFailuresSection).not.toContain('"attemptIndex":5');

    // Only the last 8 lessons must appear in <lessons>
    const lessonsSection = /<lessons>([\s\S]*?)<\/lessons>/.exec(promptXml)?.[1] ?? '';
    const lessonBullets = lessonsSection
      .trim()
      .split('\n')
      .filter((l) => l.trim().startsWith('- '));
    expect(lessonBullets).toHaveLength(8);
  });

  it('persists, authorizes, updates, and clears /api/v1/prototypes/[id]/practice-journal via route handlers', () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        'run',
        '--tsconfig-override',
        './studio/tsconfig.json',
        'test/studio/fixtures/prototype-practice-journal-route-fixture.ts',
      ],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString() || result.stdout.toString());
    }
    expect(result.stdout.toString()).toContain('PASS: prototype-practice-journal-route-fixture');
  });
});
