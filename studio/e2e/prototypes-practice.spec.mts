import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STUDIO_DIR = path.resolve(__dirname, '..');

const STUDIO_PORT = Number(process.env.PORT || 4850);
const RUNTIME_PORT = Number(process.env.PROTOTYPE_RUNTIME_PORT || 4852);
const PREVIEW_PORT = Number(process.env.PROTOTYPE_PREVIEW_PORT || 4853);
const DIST_DIR = process.env.MDMEDIA_DIST_DIR || '.next-practice-e2e';

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

function attachProcessLogs(proc: ChildProcess, ring: string[], prefix: string): void {
  const push = (chunk: Buffer) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) {
        ring.push(`[${prefix}] ${line}`);
        if (ring.length > 80) ring.shift();
      }
    }
  };
  proc.stdout?.on('data', push);
  proc.stderr?.on('data', push);
}

async function waitForHttpOk(
  url: string,
  logs: readonly string[],
  timeoutMs = 45_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: 'manual' });
      if (res.status >= 200 && res.status < 400) {
        return;
      }
      const bodySnippet = (await res.text().catch(() => '')).slice(0, 300);
      lastError = `HTTP ${res.status} ${bodySnippet}`;
    } catch (err) {
      lastError = (err as Error).message;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `Timed out waiting for ${url} (${lastError})\nRecent server logs:\n${logs.slice(-30).join('\n')}`,
  );
}

async function terminateProcessGroup(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return;
  const pid = proc.pid;
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      proc.kill('SIGTERM');
    } catch {}
  }
  await Promise.race([
    new Promise((resolve) => proc.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, 4_000)),
  ]);
  if (proc.exitCode === null) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        proc.kill('SIGKILL');
      } catch {}
    }
  }
}

const RUNNER_README_MD = [
  '# Course Runner Guide',
  '',
  '## Intent',
  'Auto-scrolling obstacle course across elevated spans separated by gaps and guarded by walkers.',
  '',
  '## Interaction',
  'Tune `walkerJumpDistPx` and `walkerHoldMs` to leap over grounded walkers before contact, and set `gapJumpLeadPx` + `jumpHoldBaseMs` to clear pier gaps cleanly.',
].join('\n');

const RUNNER_INDEX_HTML = [
  '<!doctype html>',
  '<html lang="en">',
  '  <head>',
  '    <meta charset="utf-8" />',
  '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
  '    <title>Course Runner</title>',
  '    <link rel="stylesheet" href="./styles.css" />',
  '  </head>',
  '  <body>',
  '    <main style="padding:20px;font-family:system-ui,sans-serif">',
  '      <h1 data-testid="runner-heading">Course Runner</h1>',
  '      <div style="display:flex;gap:16px;margin:8px 0;font-family:monospace">',
  '        <span data-testid="runner-survived" data-driver="runner.stats.survived">0.0s</span>',
  '        <span data-testid="runner-spans" data-driver="runner.stats.spans">0</span>',
  '        <span data-testid="runner-best" data-driver="runner.stats.best">0</span>',
  '      </div>',
  '      <canvas id="runner-canvas" width="640" height="200" style="border:1px solid #333;background:#111"></canvas>',
  '    </main>',
  '    <script src="./client.js"></script>',
  '  </body>',
  '</html>',
].join('\n');

const RUNNER_CLIENT_JS = [
  '(function () {',
  '  var canvas = document.getElementById("runner-canvas");',
  '  var ctx = canvas ? canvas.getContext("2d") : null;',
  '  var survivedEl = document.querySelector("[data-testid=\\"runner-survived\\"]");',
  '  var spansEl = document.querySelector("[data-testid=\\"runner-spans\\"]");',
  '  var bestEl = document.querySelector("[data-testid=\\"runner-best\\"]");',
  '',
  '  var SPANS = [',
  '    { index: 0, kind: "solid", x: 0, width: 320, y: 0, rightEdgeX: 320 },',
  '    { index: 1, kind: "solid", x: 385, width: 700, y: 0, rightEdgeX: 1085 }',
  '  ];',
  '  var WALKER_X = 165;',
  '',
  '  var state = {',
  '    seed: 713,',
  '    phase: "idle",',
  '    survivedSec: 0,',
  '    lastRunSurvivedSec: null,',
  '    spansCleared: 0,',
  '    bestSpans: 0,',
  '    defeats: 0,',
  '    lastDefeat: null,',
  '    lastDefeatState: null,',
  '    worldX: 20,',
  '    y: 0,',
  '    vy: 0,',
  '    grounded: true,',
  '    diving: false,',
  '    holdRemainingSec: 0',
  '  };',
  '',
  '  var holdTimer = null;',
  '',
  '  function currentSpanFor(wx) {',
  '    for (var i = 0; i < SPANS.length; i++) {',
  '      var sp = SPANS[i];',
  '      if (wx >= sp.x - 6 && wx <= sp.rightEdgeX + 6) return sp;',
  '    }',
  '    return wx < SPANS[1].x ? SPANS[0] : SPANS[1];',
  '  }',
  '',
  '  function snapshotState() {',
  '    var cur = currentSpanFor(state.worldX);',
  '    var next = cur.index === 0 ? SPANS[1] : null;',
  '    var speed = state.phase === "active" ? 200 : 0;',
  '    var relWalkerX = Math.round((WALKER_X - state.worldX) * 100) / 100;',
  '    var foes = cur.index === 0 && relWalkerX > -24',
  '      ? [{',
  '          kind: "walker",',
  '          phase: "active",',
  '          spanIndex: 0,',
  '          x: WALKER_X,',
  '          relX: relWalkerX,',
  '          relY: Math.round((0 - state.y) * 100) / 100,',
  '          vx: 0,',
  '          vy: 0',
  '        }]',
  '      : [];',
  '    return {',
  '      probe: "runner",',
  '      seed: state.seed,',
  '      phase: state.phase,',
  '      survivedSec: Math.round(state.survivedSec * 1000) / 1000,',
  '      lastRunSurvivedSec: state.lastRunSurvivedSec,',
  '      spansCleared: state.spansCleared,',
  '      bestSpans: state.bestSpans,',
  '      defeats: state.defeats,',
  '      lastDefeat: state.lastDefeat,',
  '      lastDefeatState: state.lastDefeatState,',
  '      paceTier: 0,',
  '      runner: {',
  '        worldX: Math.round(state.worldX * 100) / 100,',
  '        y: Math.round(state.y * 100) / 100,',
  '        vx: speed,',
  '        vy: Math.round(state.vy * 100) / 100,',
  '        speed: speed,',
  '        grounded: state.grounded,',
  '        diving: state.diving,',
  '        shielded: false',
  '      },',
  '      currentSpan: {',
  '        index: cur.index,',
  '        kind: cur.kind,',
  '        x: cur.x,',
  '        width: cur.width,',
  '        y: cur.y,',
  '        rightEdgeX: cur.rightEdgeX,',
  '        distToRightEdgePx: Math.round((cur.rightEdgeX - state.worldX) * 100) / 100,',
  '        crumbleProgress: 0,',
  '        springRelX: null,',
  '        overhead: null',
  '      },',
  '      upcomingSpans: next ? [{',
  '        index: next.index,',
  '        kind: next.kind,',
  '        x: next.x,',
  '        width: next.width,',
  '        y: next.y,',
  '        rightEdgeX: next.rightEdgeX,',
  '        gapFromPrevPx: next.x - cur.rightEdgeX,',
  '        dyFromPrevPx: 0',
  '      }] : [],',
  '      nearestFoes: foes',
  '    };',
  '  }',
  '',
  '  function triggerDefeat(cause) {',
  '    state.lastDefeat = cause;',
  '    state.lastRunSurvivedSec = Math.round(state.survivedSec * 1000) / 1000;',
  '    state.defeats += 1;',
  '    state.phase = "defeat";',
  '    state.lastDefeatState = snapshotState();',
  '  }',
  '',
  '  function resetRun(opts) {',
  '    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }',
  '    if (opts && typeof opts.seed === "number") state.seed = Math.trunc(opts.seed);',
  '    if (opts && opts.keepBest === false) state.bestSpans = 0;',
  '    state.phase = "idle";',
  '    state.survivedSec = 0;',
  '    state.spansCleared = 0;',
  '    state.lastDefeat = null;',
  '    state.lastDefeatState = null;',
  '    state.worldX = 20;',
  '    state.y = 0;',
  '    state.vy = 0;',
  '    state.grounded = true;',
  '    state.diving = false;',
  '    state.holdRemainingSec = 0;',
  '  }',
  '',
  '  function jump(opts) {',
  '    var holdMs = opts && typeof opts.holdMs === "number" ? Math.max(30, Math.min(360, opts.holdMs)) : 90;',
  '    if (state.phase === "idle" || state.phase === "defeat") {',
  '      if (state.phase === "defeat") resetRun({ seed: state.seed, keepBest: true });',
  '      state.phase = "active";',
  '      return;',
  '    }',
  '    if (state.phase === "active" && state.grounded) {',
  '      state.grounded = false;',
  '      state.diving = false;',
  '      state.vy = 520;',
  '      state.holdRemainingSec = holdMs / 1000;',
  '      if (holdTimer) clearTimeout(holdTimer);',
  '      holdTimer = setTimeout(function () { state.holdRemainingSec = 0; }, holdMs);',
  '    }',
  '  }',
  '',
  '  function releaseJump() {',
  '    state.holdRemainingSec = 0;',
  '    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }',
  '  }',
  '',
  '  function dive() {',
  '    if (state.phase === "active" && !state.grounded) {',
  '      state.diving = true;',
  '      state.holdRemainingSec = 0;',
  '      state.vy = Math.min(state.vy, -620);',
  '    }',
  '  }',
  '',
  '  var drv = (window.__driver = window.__driver || {});',
  '  drv.probes = drv.probes || {};',
  '  drv.controllers = drv.controllers || {};',
  '  drv.schemas = drv.schemas || {};',
  '  drv.probes.runner = snapshotState;',
  '  drv.controllers.runner = { reset: resetRun, jump: jump, releaseJump: releaseJump, dive: dive };',
  '  drv.schemas.runner = {',
  '    type: "parameter_table",',
  '    probe: "runner",',
  '    parameters: {',
  '      gapJumpLeadPx: { type: "number", min: 0, max: 140, unit: "px", baseline: 0 },',
  '      leadSpeedScaleMs: { type: "number", min: 0, max: 200, unit: "ms", baseline: 0 },',
  '      jumpHoldBaseMs: { type: "number", min: 40, max: 260, unit: "ms", baseline: 60 },',
  '      jumpHoldPerGapMs: { type: "number", min: 0, max: 8, unit: "ms/px", baseline: 0 },',
  '      walkerJumpDistPx: { type: "number", min: 0, max: 180, unit: "px", baseline: 0 },',
  '      walkerHoldMs: { type: "number", min: 40, max: 260, unit: "ms", baseline: 120 }',
  '    }',
  '  };',
  '',
  '  var prevNow = performance.now();',
  '  function tick(now) {',
  '    var dt = Math.min(0.05, Math.max(0.001, (now - prevNow) / 1000));',
  '    prevNow = now;',
  '    if (state.phase === "active") {',
  '      state.survivedSec += dt;',
  '      state.worldX += 200 * dt;',
  '      if (!state.grounded) {',
  '        var grav = state.holdRemainingSec > 0 && state.vy > 0 ? 1500 : 1800;',
  '        state.holdRemainingSec = Math.max(0, state.holdRemainingSec - dt);',
  '        state.vy -= grav * dt;',
  '        state.y += state.vy * dt;',
  '      }',
  '      var overSpan = null;',
  '      for (var i = 0; i < SPANS.length; i++) {',
  '        if (state.worldX >= SPANS[i].x && state.worldX <= SPANS[i].rightEdgeX) {',
  '          overSpan = SPANS[i];',
  '          break;',
  '        }',
  '      }',
  '      if (overSpan) {',
  '        if (state.y <= 0 && state.vy <= 0) {',
  '          state.y = 0;',
  '          state.vy = 0;',
  '          state.grounded = true;',
  '          state.diving = false;',
  '          if (overSpan.index > state.spansCleared) {',
  '            state.spansCleared = overSpan.index;',
  '            if (state.spansCleared > state.bestSpans) state.bestSpans = state.spansCleared;',
  '          }',
  '        }',
  '      } else {',
  '        if (state.grounded) {',
  '          state.grounded = false;',
  '        }',
  '        if (state.y < -18) {',
  '          triggerDefeat("lava");',
  '        }',
  '      }',
  '      if (state.phase === "active" && Math.abs(WALKER_X - state.worldX) < 12 && state.y < 24) {',
  '        triggerDefeat("foe");',
  '      }',
  '    }',
  '    if (survivedEl) survivedEl.textContent = state.survivedSec.toFixed(1) + "s";',
  '    if (spansEl) spansEl.textContent = String(state.spansCleared);',
  '    if (bestEl) bestEl.textContent = String(state.bestSpans);',
  '    if (ctx) {',
  '      ctx.fillStyle = "#111827";',
  '      ctx.fillRect(0, 0, 640, 200);',
  '      ctx.fillStyle = "#f97316";',
  '      ctx.fillRect(0, 176, 640, 24);',
  '      var camX = Math.max(0, state.worldX - 90);',
  '      ctx.fillStyle = "#e5e7eb";',
  '      for (var s = 0; s < SPANS.length; s++) {',
  '        ctx.fillRect(SPANS[s].x - camX, 150, SPANS[s].width, 26);',
  '      }',
  '      ctx.fillStyle = "#ef4444";',
  '      ctx.fillRect(WALKER_X - camX - 8, 128, 16, 22);',
  '      ctx.fillStyle = "#38bdf8";',
  '      ctx.fillRect(state.worldX - camX - 8, 130 - state.y, 16, 20);',
  '    }',
  '    requestAnimationFrame(tick);',
  '  }',
  '  requestAnimationFrame(tick);',
  '})();',
].join('\n');

interface CapturedModelMessage {
  role: string;
  text?: string;
}

interface CapturedModelRequestBody {
  driveRecon?: boolean;
  driveMode?: boolean;
  previousInteractionId?: string;
  messages?: CapturedModelMessage[];
  tools?: Array<{ function?: { name?: string } }>;
  toolUseEnabled?: boolean;
}

test.describe('Studio Prototypes Harness-Owned Practice Mode 3-Origin E2E', () => {
  let tempPyricDir = '';
  let originalTsconfig: string | null = null;
  let fontServer: http.Server | null = null;
  let pyricProc: ChildProcess | null = null;
  let runtimeProc: ChildProcess | null = null;
  let studioProc: ChildProcess | null = null;

  test.beforeAll(async () => {
    const serverLogs: string[] = [];
    const pyricPort = await findFreePort();
    const tsconfigPath = path.join(STUDIO_DIR, 'tsconfig.json');
    originalTsconfig = fs.existsSync(tsconfigPath)
      ? fs.readFileSync(tsconfigPath, 'utf8')
      : null;
    tempPyricDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'studio-prototypes-practice-e2e-')),
    );

    const woff2Bytes = fs.readFileSync(
      path.join(STUDIO_DIR, 'node_modules/next/dist/next-devtools/server/font/geist-latin.woff2'),
    );
    fontServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'font/woff2', 'Cache-Control': 'no-store' });
      res.end(woff2Bytes);
    });
    await new Promise<void>((resolve) => fontServer!.listen(0, '127.0.0.1', resolve));
    const fontPort = (fontServer.address() as net.AddressInfo).port;
    const mockFontUrl = `http://127.0.0.1:${fontPort}/font.woff2`;
    const fontMockPath = path.join(tempPyricDir, 'google-fonts-mock.cjs');
    fs.writeFileSync(
      fontMockPath,
      `module.exports = ${JSON.stringify(
        {
          'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap': `@font-face { font-family: 'Plus Jakarta Sans'; font-style: normal; font-weight: 400 700; font-display: swap; src: url(${mockFontUrl}) format('woff2'); }`,
          'https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&display=swap': `@font-face { font-family: 'Inter'; font-style: normal; font-weight: 300 700; font-display: swap; src: url(${mockFontUrl}) format('woff2'); }`,
          'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&display=swap': `@font-face { font-family: 'JetBrains Mono'; font-style: normal; font-weight: 400 600; font-display: swap; src: url(${mockFontUrl}) format('woff2'); }`,
        },
        null,
        2,
      )};\n`,
      'utf8',
    );

    fs.copyFileSync(
      path.join(STUDIO_DIR, 'firestore.rules'),
      path.join(tempPyricDir, 'firestore.rules'),
    );
    fs.copyFileSync(
      path.join(STUDIO_DIR, 'storage.rules'),
      path.join(tempPyricDir, 'storage.rules'),
    );
    if (fs.existsSync(path.join(STUDIO_DIR, '.firebaserc'))) {
      fs.copyFileSync(
        path.join(STUDIO_DIR, '.firebaserc'),
        path.join(tempPyricDir, '.firebaserc'),
      );
    }
    fs.writeFileSync(
      path.join(tempPyricDir, 'pyric.json'),
      JSON.stringify(
        {
          port: pyricPort,
          rules: {
            firestore: 'firestore.rules',
            storage: 'storage.rules',
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    const seedPath = path.join(tempPyricDir, 'seed.json');
    fs.writeFileSync(
      seedPath,
      JSON.stringify(
        {
          'allowlist/e2e@example.test': {
            email: 'e2e@example.test',
            addedAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
            addedBy: 'e2e',
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    runtimeProc = spawn(
      process.execPath,
      [path.join(STUDIO_DIR, 'scripts/prototype-runtime-server.mjs')],
      {
        cwd: STUDIO_DIR,
        detached: true,
        stdio: 'pipe',
        env: {
          ...process.env,
          PROTOTYPE_RUNTIME_PORT: String(RUNTIME_PORT),
          PROTOTYPE_PREVIEW_PORT: String(PREVIEW_PORT),
          MDMEDIA_PROTOTYPE_ALLOWED_ORIGINS: `http://localhost:${STUDIO_PORT},http://127.0.0.1:${STUDIO_PORT}`,
        },
      },
    );
    attachProcessLogs(runtimeProc, serverLogs, 'runtime');
    await waitForHttpOk(`http://127.0.0.1:${RUNTIME_PORT}/sandbox.html`, serverLogs);

    const pyricCli = path.join(STUDIO_DIR, 'node_modules/@pyric/cli/dist/cli/index.js');
    const nextBin = path.join(STUDIO_DIR, 'node_modules/next/dist/bin/next');

    pyricProc = spawn(
      process.execPath,
      [
        pyricCli,
        'sandbox',
        '--hosted',
        '--no-open',
        '--no-run',
        '--no-capture',
        '--host',
        '127.0.0.1',
        '--port',
        String(pyricPort),
        '--seed',
        seedPath,
      ],
      {
        cwd: tempPyricDir,
        detached: true,
        stdio: 'pipe',
        env: {
          ...process.env,
          PYRIC_PROJECT_KEY: tempPyricDir,
        },
      },
    );
    attachProcessLogs(pyricProc, serverLogs, 'pyric');
    await waitForHttpOk(`http://127.0.0.1:${pyricPort}/__pyric/init.json`, serverLogs, 30_000);

    studioProc = spawn(
      process.execPath,
      [
        pyricCli,
        'run',
        '--sandbox',
        `http://127.0.0.1:${pyricPort}`,
        '--wait',
        '--',
        process.execPath,
        nextBin,
        'dev',
        '--hostname',
        '127.0.0.1',
        '--port',
        String(STUDIO_PORT),
      ],
      {
        cwd: STUDIO_DIR,
        detached: true,
        stdio: 'pipe',
        env: {
          ...process.env,
          NEXT_FONT_GOOGLE_MOCKED_RESPONSES: fontMockPath,
          PORT: String(STUDIO_PORT),
          MDMEDIA_PYRIC_PORT: String(pyricPort),
          PYRIC_SANDBOX: `remote:http://127.0.0.1:${pyricPort}`,
          PYRIC_PROJECT_KEY: tempPyricDir,
          MDMEDIA_DIST_DIR: DIST_DIR,
          PROTOTYPE_RUNTIME_PORT: String(RUNTIME_PORT),
          PROTOTYPE_PREVIEW_PORT: String(PREVIEW_PORT),
          NEXT_PUBLIC_PROTOTYPE_RUNTIME_URL: `http://sandbox.localhost:${RUNTIME_PORT}/sandbox.html`,
          NEXT_PUBLIC_PROTOTYPE_PREVIEW_ORIGIN: `http://{container}-{port}.localhost:${PREVIEW_PORT}`,
          NEXT_PUBLIC_FIREBASE_API_KEY:
            process.env.NEXT_PUBLIC_FIREBASE_API_KEY || 'pyric-e2e-api-key',
          NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN:
            process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || 'mdmedia-dev.firebaseapp.com',
          NEXT_PUBLIC_FIREBASE_PROJECT_ID:
            process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || 'mdmedia-dev',
          NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET:
            process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || 'mdmedia-dev.appspot.com',
          NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID:
            process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || '000000000000',
          NEXT_PUBLIC_FIREBASE_APP_ID:
            process.env.NEXT_PUBLIC_FIREBASE_APP_ID || '1:000000000000:web:e2e',
        },
      },
    );
    attachProcessLogs(studioProc, serverLogs, 'studio');
    await waitForHttpOk(`http://localhost:${STUDIO_PORT}/prototypes`, serverLogs, 60_000);
  });

  test.afterAll(async () => {
    await terminateProcessGroup(studioProc);
    await terminateProcessGroup(pyricProc);
    await terminateProcessGroup(runtimeProc);
    if (fontServer) {
      await new Promise<void>((resolve) => fontServer!.close(() => resolve()));
      fontServer = null;
    }
    if (tempPyricDir) {
      fs.rmSync(tempPyricDir, { recursive: true, force: true });
    }
    fs.rmSync(path.join(STUDIO_DIR, DIST_DIR), { recursive: true, force: true });
    if (originalTsconfig !== null) {
      fs.writeFileSync(path.join(STUDIO_DIR, 'tsconfig.json'), originalTsconfig, 'utf8');
    }
  });

  test('routes natural-language play prompt into Practice mode without Drive pill, rejects premature prose completion, learns across live rAF episodes, and persists journal outside /workspace', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    type PersistedTurnPayload = {
      turn?: {
        id?: string;
        status?: string;
        executionMode?: string | null;
        assistantText?: string;
        toolActivities?: Array<{
          toolName?: string;
          label?: string;
          ok?: boolean;
          details?: { captureDataUrl?: string };
        }>;
        turnTrace?: {
          strategyId?: string;
          verificationPassed?: boolean;
          practiceOutcome?: {
            goalMet?: boolean;
            stopReason?: string;
            iterations?: number;
            episodesRun?: number;
            bestSurvivedSec?: number;
            bestSpansCleared?: number;
            bestPolicy?: Record<string, unknown> | null;
          } | null;
        } | null;
      };
    };

    const persistedTurns: PersistedTurnPayload[] = [];
    let capturedAuthHeader = '';
    page.on('request', (req) => {
      if (req.url().includes('/api/v1/prototypes/')) {
        const auth = req.headers()['authorization'];
        if (auth) capturedAuthHeader = auth;
      }
    });
    page.on('response', async (res) => {
      if (
        res.url().includes('/api/v1/prototypes/') &&
        res.url().endsWith('/turns') &&
        res.request().method() === 'POST' &&
        res.status() === 200
      ) {
        const body = (await res.json().catch(() => null)) as PersistedTurnPayload | null;
        if (body?.turn && body.turn.status !== 'pending') {
          persistedTurns.push(body);
        }
      }
    });

    let activePhase: 'build-runner' | 'practice-runner' = 'build-runner';
    let practiceStep = 0;
    const practiceModelRequests: CapturedModelRequestBody[] = [];

    const sseFrame = (envelope: Record<string, unknown>) =>
      `event: model\ndata: ${JSON.stringify(envelope)}\n\n`;

    await page.route('**/api/v1/prototypes/*/model', async (route) => {
      const body = JSON.parse(route.request().postData() ?? '{}') as CapturedModelRequestBody;

      if (activePhase === 'build-runner') {
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream; charset=utf-8',
          body: [
            sseFrame({
              event: {
                kind: 'text',
                text: [
                  '<prototype_title>Course Runner</prototype_title>',
                  '<thinking>**Building Course Runner**\n- Mount canvas runner + probe</thinking>',
                  'Built the Course Runner prototype.',
                  '<file path="README.md">',
                  RUNNER_README_MD,
                  '</file>',
                  '<edit path="src/store.mjs">',
                  '<search>',
                  'Boot isolated in-browser Node server',
                  '</search>',
                  '<replace>',
                  'Course Runner score store initialized',
                  '</replace>',
                  '</edit>',
                  '<file path="public/index.html">',
                  RUNNER_INDEX_HTML,
                  '</file>',
                  '<file path="public/client.js">',
                  RUNNER_CLIENT_JS,
                  '</file>',
                  'Course Runner is live.',
                ].join('\n'),
              },
            }),
            sseFrame({
              event: { kind: 'usage', usage: { promptTokens: 200, outputTokens: 150 } },
              interactionId: null,
            }),
          ].join(''),
        });
        return;
      }

      practiceStep += 1;
      practiceModelRequests.push(body);

      if (practiceStep === 1) {
        // Iteration 1: baseline `{}` (plus spoofed seed/until that harness must override!) -> defeated by walker ~0.66s
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream; charset=utf-8',
          body: [
            sseFrame({
              event: {
                kind: 'thinking',
                text: '**Testing Baseline Policy**\n- Observe first failure mode on course.',
              },
            }),
            sseFrame({
              event: {
                kind: 'tool_call',
                id: 'prac_call_1',
                name: 'ui_run_policy',
                args: {
                  policy: {},
                  seed: 123,
                  until: { survivedSec: 0.05 },
                },
              },
            }),
            sseFrame({
              event: { kind: 'usage', usage: { promptTokens: 320, outputTokens: 30 } },
              interactionId: 'int_prac_step_1',
            }),
          ].join(''),
        });
        return;
      }

      if (practiceStep === 2) {
        // Iteration 2: premature victory claim in prose WITHOUT calling `ui_run_policy`!
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream; charset=utf-8',
          body: [
            sseFrame({
              event: {
                kind: 'text',
                text: 'I survived 5 seconds and beat the runner game!',
              },
            }),
            sseFrame({
              event: { kind: 'usage', usage: { promptTokens: 350, outputTokens: 18 } },
              interactionId: 'int_prac_step_2',
            }),
          ].join(''),
        });
        return;
      }

      // Iteration 3: reads `<recent_failures>` + `<harness_feedback>` and submits tuned declarative parameters + lesson
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream; charset=utf-8',
        body: [
          sseFrame({
            event: {
              kind: 'thinking',
              text: '**Adjusting Walker & Gap Jump Parameters**\n- Set walkerJumpDistPx=75 and gapJumpLeadPx=18.',
            },
          }),
          sseFrame({
            event: {
              kind: 'tool_call',
              id: 'prac_call_3',
              name: 'ui_run_policy',
              args: {
                policy: {
                  gapJumpLeadPx: 18,
                  leadSpeedScaleMs: 35,
                  jumpHoldBaseMs: 110,
                  jumpHoldPerGapMs: 2.5,
                  walkerJumpDistPx: 75,
                  walkerHoldMs: 165,
                },
                lessons: [
                  'Set walkerJumpDistPx >= 70px to leap over the Span 0 walker and gapJumpLeadPx >= 18px to clear the 65px gap.',
                ],
              },
            },
          }),
          sseFrame({
            event: { kind: 'usage', usage: { promptTokens: 390, outputTokens: 45 } },
            interactionId: 'int_prac_step_3',
          }),
        ].join(''),
      });
    });

    // 1. Sign in via Pyric auth and create a Blank canvas prototype
    await page.goto(`http://localhost:${STUDIO_PORT}/prototypes`);
    const signInButton = page.getByRole('button', { name: 'Continue with Google' });
    await expect(signInButton).toBeVisible();
    await signInButton.click();

    const pyricAuthDialog = page.locator('dialog[data-pyric-auth]');
    await expect(pyricAuthDialog).toBeVisible();
    await pyricAuthDialog.locator('input[type="email"]').fill('e2e@example.test');
    await pyricAuthDialog.locator('button.submit').click();

    const blankCanvasButton = page.getByRole('button', { name: 'Blank canvas' });
    await expect(blankCanvasButton).toBeVisible();
    await blankCanvasButton.click();
    await page.waitForURL(/\/prototypes\/pt[A-Za-z0-9_-]+$/);

    const prototypeId = page.url().split('/prototypes/')[1]!.split(/[?#]/)[0]!;
    expect(await page.evaluate(() => window.crossOriginIsolated)).toBe(true);

    const previewIframeEl = page.getByTestId('prototype-preview-iframe');
    await expect(previewIframeEl).toBeVisible({ timeout: 25_000 });
    const previewSrc = (await previewIframeEl.getAttribute('src')) ?? '';
    expect(
      new Set([
        new URL(page.url()).origin,
        `http://sandbox.localhost:${RUNTIME_PORT}`,
        new URL(previewSrc).origin,
      ]).size,
    ).toBe(3);

    // 2. Turn 0: Build the self-contained canvas runner game (`executionMode: 'stream'`)
    const threadInput = page.getByTestId('prototype-thread-input');
    await expect(threadInput).toBeVisible();
    await threadInput.fill('Build a runner game with a live state probe');
    await threadInput.press('Enter');

    await expect(page.getByText('Course Runner is live.')).toBeVisible({ timeout: 25_000 });
    await expect.poll(() => persistedTurns.length, { timeout: 15_000 }).toBe(1);
    await expect(page.getByRole('button', { name: 'Restore version' })).toBeVisible({
      timeout: 15_000,
    });
    const previewFrame = page.frameLocator('[data-testid="prototype-preview-iframe"]');
    await expect(previewFrame.getByTestId('runner-heading')).toHaveText('Course Runner');

    // 3. Turn 1: Without toggling the Drive pill (`aria-pressed="false"`), send a play/survive prompt!
    const driveToggle = page.getByTestId('prototype-thread-agent-toggle');
    await expect(driveToggle).toHaveAttribute('aria-pressed', 'false');

    activePhase = 'practice-runner';
    await threadInput.fill('Play the runner game until you survive for 2 seconds');
    const sendPromptButton = page.getByRole('button', { name: 'Send prompt' });
    await expect(sendPromptButton).toBeEnabled({ timeout: 15_000 });
    await threadInput.press('Enter');

    await expect(
      page.getByText(/meeting the 2s target in 2 live practice attempts/i),
    ).toBeVisible({ timeout: 30_000 });

    // Confirm premature prose from Iteration 2 never leaked into the chat thread
    await expect(
      page.getByText('I survived 5 seconds and beat the runner game!'),
    ).toHaveCount(0);

    // Confirm all 3 Practice LLM calls were stateless (`[system, user]`, no `previousInteractionId`)
    // and exposed `ui_sense` + `ui_run_policy`
    expect(practiceStep).toBe(3);
    for (const req of practiceModelRequests) {
      expect(req.driveMode).toBe(true);
      expect(req.toolUseEnabled).toBe(true);
      expect(req.previousInteractionId).toBeUndefined();
      expect(req.messages).toHaveLength(2);
      const toolNames = (req.tools ?? []).map((t) => t.function?.name);
      expect(toolNames).toEqual(['ui_sense', 'ui_run_policy']);
    }

    // Confirm Iteration 3 received `<recent_failures>` from Attempt 1 (`foe`) AND `<harness_feedback>` from Iteration 2
    const iter3User = practiceModelRequests[2]?.messages?.[1]?.text ?? '';
    expect(iter3User).toContain('<rules_brief>');
    expect(iter3User).toContain('walkerJumpDistPx');
    expect(iter3User).toContain('<recent_failures>');
    expect(iter3User).toContain('walker');
    expect(iter3User).toContain('No ui_run_policy episode was executed');

    // Confirm persisted Turn 1 metadata (`executionMode: 'practice'`, `goalMet: true`, `iterations: 3`, `episodesRun: 2`)
    await expect.poll(() => persistedTurns.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    const practiceTurn = persistedTurns.at(-1)?.turn;
    expect(practiceTurn?.executionMode).toBe('practice');
    expect(practiceTurn?.turnTrace?.strategyId).toBe('practice-loop');
    expect(practiceTurn?.turnTrace?.verificationPassed).toBe(true);
    expect(practiceTurn?.turnTrace?.practiceOutcome).toMatchObject({
      goalMet: true,
      stopReason: 'goal_met',
      iterations: 3,
      episodesRun: 2,
    });
    expect(practiceTurn?.turnTrace?.practiceOutcome?.bestSurvivedSec ?? 0).toBeGreaterThanOrEqual(
      2,
    );
    expect(practiceTurn?.turnTrace?.practiceOutcome?.bestSpansCleared ?? 0).toBeGreaterThanOrEqual(
      1,
    );

    // Confirm Practice Journal persisted outside `/workspace` via `GET /api/v1/prototypes/:id/practice-journal`
    expect(capturedAuthHeader).toMatch(/^Bearer\s+/);
    const journalRes = await fetch(
      `http://localhost:${STUDIO_PORT}/api/v1/prototypes/${encodeURIComponent(prototypeId)}/practice-journal`,
      {
        headers: { Authorization: capturedAuthHeader },
      },
    );
    expect(journalRes.status).toBe(200);
    const journalBody = (await journalRes.json()) as {
      journal?: {
        probe?: string;
        rulesBrief?: string | null;
        attempts?: Array<{ survivedSec: number; outcome: string; seed: number }>;
        lessons?: Array<{ rule: string }>;
        best?: { survivedSec: number; spansCleared: number; seed: number } | null;
      };
    };
    const verifiedJournal = journalBody.journal;

    expect(verifiedJournal?.probe).toBe('runner');
    expect(verifiedJournal?.rulesBrief).toContain('Course Runner');
    expect(verifiedJournal?.attempts).toHaveLength(2);
    expect(verifiedJournal?.attempts?.[0]?.outcome).toBe('defeat');
    expect(verifiedJournal?.attempts?.[0]?.seed).toBe(713);
    expect(verifiedJournal?.attempts?.[1]?.outcome).toBe('target_reached');
    expect(verifiedJournal?.attempts?.[1]?.survivedSec ?? 0).toBeGreaterThanOrEqual(2);
    expect(verifiedJournal?.lessons).toHaveLength(1);
    expect(verifiedJournal?.lessons?.[0]?.rule).toContain('walkerJumpDistPx');
    expect(verifiedJournal?.best?.seed).toBe(713);
    expect(verifiedJournal?.best?.survivedSec ?? 0).toBeGreaterThanOrEqual(2);

    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
