#!/usr/bin/env node
/**
 * Repeatable end-to-end build benchmark for Studio Prototypes (`@inbrowser/node` + `app-builder`).
 *
 * Boots an isolated Pyric sandbox + Next Studio server + cross-origin `@inbrowser/node`
 * runtime host in headless Chromium and evaluates real multi-file synthesis and
 * follow-up edits across:
 *   1. `vite-shadcn-todo`: "Build a todo app that uses shadcn and Vite" + follow-up edit
 *   2. `node-sqlite-kanban`: "Build a SQLite kanban board"
 *
 * Scores:
 *   - Completion rate
 *   - LLM round-trips (`turnTrace.steps.length`)
 *   - Wall-clock build time (`turnTrace.totalDurationMs`)
 *   - Zero preview / compile / browser runtime errors
 *
 * Usage:
 *   npm --prefix studio run eval:prototypes
 *   npm --prefix studio run eval:prototypes -- --scenario=node-sqlite-kanban --effort=low
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = path.resolve(__dirname, '..');

const ALL_SCENARIOS = [
  {
    id: 'vite-shadcn-todo',
    turns: [
      'Build a todo app that uses shadcn and Vite',
      'Add a clear completed button and a task count badge in the header',
    ],
  },
  {
    id: 'node-sqlite-kanban',
    turns: [
      'Build a SQLite kanban board',
      'Add a search filter input and a card count badge per column',
    ],
  },
];

function resolveGeminiApiKey() {
  if (process.env.GEMINI_API_KEY?.trim()) {
    return process.env.GEMINI_API_KEY.trim();
  }
  for (const envName of ['.env.local', '.env']) {
    const filePath = path.join(STUDIO_DIR, envName);
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const match = /^GEMINI_API_KEY\s*=\s*(.*)$/.exec(trimmed);
      if (match) {
        const unquoted = match[1].trim().replace(/^['"]|['"]$/g, '');
        if (unquoted) return unquoted;
      }
    }
  }
  return '';
}

function parseCliArgs(argv) {
  let scenarioFilter = null;
  let model = 'gemini-3.8-flash';
  let effort = 'low';
  let timeoutMs = 300_000;

  for (const arg of argv) {
    if (arg.startsWith('--scenario=')) {
      scenarioFilter = arg.slice('--scenario='.length).trim();
    } else if (arg.startsWith('--model=')) {
      model = arg.slice('--model='.length).trim();
    } else if (arg.startsWith('--effort=')) {
      effort = arg.slice('--effort='.length).trim();
    } else if (arg.startsWith('--timeout-ms=')) {
      const parsed = Number(arg.slice('--timeout-ms='.length));
      if (Number.isFinite(parsed) && parsed > 0) timeoutMs = parsed;
    }
  }

  const scenarios = scenarioFilter
    ? ALL_SCENARIOS.filter((s) => s.id === scenarioFilter)
    : ALL_SCENARIOS;

  if (scenarios.length === 0) {
    throw new Error(
      `Unknown --scenario="${scenarioFilter}". Available: ${ALL_SCENARIOS.map((s) => s.id).join(', ')}`,
    );
  }

  return { scenarios, model, effort, timeoutMs };
}

function findFreePort() {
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

function attachProcessLogs(proc, ring, prefix) {
  const push = (chunk) => {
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

async function waitForHttpOk(url, logs, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: 'manual' });
      if (res.status >= 200 && res.status < 400) return;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `Timed out waiting for ${url} (${lastError})\nRecent logs:\n${logs.slice(-25).join('\n')}`,
  );
}

async function terminateProcessGroup(proc) {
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

async function main() {
  const geminiApiKey = resolveGeminiApiKey();
  if (!geminiApiKey) {
    console.error('Missing GEMINI_API_KEY in environment (.env / .env.local).');
    process.exit(1);
  }

  const { scenarios, model, effort, timeoutMs } = parseCliArgs(process.argv.slice(2));
  const studioPort = await findFreePort();
  const runtimePort = await findFreePort();
  const previewPort = await findFreePort();
  const pyricPort = await findFreePort();

  const tempPyricDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'studio-prototypes-eval-')),
  );
  const distDirName = '.next-eval';
  const tsconfigPath = path.join(STUDIO_DIR, 'tsconfig.json');
  const originalTsconfig = fs.existsSync(tsconfigPath)
    ? fs.readFileSync(tsconfigPath, 'utf8')
    : null;
  const serverLogs = [];
  let fontServer = null;
  let pyricProc = null;
  let runtimeProc = null;
  let studioProc = null;
  let browser = null;

  fs.rmSync(path.join(STUDIO_DIR, distDirName), { recursive: true, force: true });

  const handleSignal = () => {
    void Promise.all([
      terminateProcessGroup(studioProc),
      terminateProcessGroup(pyricProc),
      terminateProcessGroup(runtimeProc),
    ]).finally(() => process.exit(130));
  };
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  try {
    const woff2Bytes = fs.readFileSync(
      path.join(STUDIO_DIR, 'node_modules/next/dist/next-devtools/server/font/geist-latin.woff2'),
    );
    fontServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'font/woff2', 'Cache-Control': 'no-store' });
      res.end(woff2Bytes);
    });
    await new Promise((resolve) => fontServer.listen(0, '127.0.0.1', resolve));
    const fontPort = fontServer.address().port;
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
          rules: { firestore: 'firestore.rules', storage: 'storage.rules' },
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
          'allowlist/eval@example.test': {
            email: 'eval@example.test',
            addedAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
            addedBy: 'eval',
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
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PROTOTYPE_BIND_HOST: '127.0.0.1',
          PROTOTYPE_RUNTIME_PORT: String(runtimePort),
          PROTOTYPE_PREVIEW_PORT: String(previewPort),
          MDMEDIA_PROTOTYPE_ALLOWED_ORIGINS: `http://localhost:${studioPort},http://127.0.0.1:${studioPort}`,
        },
      },
    );
    attachProcessLogs(runtimeProc, serverLogs, `runtime:${runtimePort}`);

    const pyricCli = path.join(STUDIO_DIR, 'node_modules/@pyric/cli/dist/cli/index.js');
    const nextBin = path.join(STUDIO_DIR, 'node_modules/next/dist/bin/next');
    const cleanStudioEnv = { ...process.env };
    delete cleanStudioEnv.FIREBASE_PROJECT_ID;
    delete cleanStudioEnv.FIREBASE_STORAGE_BUCKET;
    delete cleanStudioEnv.FIREBASE_CLIENT_EMAIL;
    delete cleanStudioEnv.FIREBASE_PRIVATE_KEY;
    delete cleanStudioEnv.GOOGLE_APPLICATION_CREDENTIALS;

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
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...cleanStudioEnv,
          PYRIC_PROJECT_KEY: tempPyricDir,
        },
      },
    );
    attachProcessLogs(pyricProc, serverLogs, `pyric:${pyricPort}`);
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
        String(studioPort),
      ],
      {
        cwd: STUDIO_DIR,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...cleanStudioEnv,
          NEXT_FONT_GOOGLE_MOCKED_RESPONSES: fontMockPath,
          GEMINI_API_KEY: geminiApiKey,
          PORT: String(studioPort),
          MDMEDIA_PYRIC_PORT: String(pyricPort),
          PYRIC_SANDBOX: `remote:http://127.0.0.1:${pyricPort}`,
          PYRIC_PROJECT_KEY: tempPyricDir,
          MDMEDIA_DIST_DIR: distDirName,
          PROTOTYPE_RUNTIME_PORT: String(runtimePort),
          PROTOTYPE_PREVIEW_PORT: String(previewPort),
          NEXT_PUBLIC_PROTOTYPE_RUNTIME_URL: `http://sandbox.localhost:${runtimePort}/sandbox.html`,
          NEXT_PUBLIC_PROTOTYPE_PREVIEW_ORIGIN: `http://{container}-{port}.localhost:${previewPort}`,
          NEXT_PUBLIC_FIREBASE_API_KEY: 'pyric-eval-api-key',
          NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'mdmedia-dev.firebaseapp.com',
          NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'mdmedia-dev',
          NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'mdmedia-dev.appspot.com',
          NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID: '000000000000',
          NEXT_PUBLIC_FIREBASE_APP_ID: '1:000000000000:web:eval',
        },
      },
    );
    attachProcessLogs(studioProc, serverLogs, `studio:${studioPort}`);

    await Promise.all([
      waitForHttpOk(`http://127.0.0.1:${runtimePort}/sandbox.html`, serverLogs, 30_000),
      waitForHttpOk(`http://localhost:${studioPort}/prototypes`, serverLogs, 75_000),
    ]);

    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(
      ({ selectedModel, selectedEffort }) => {
        window.localStorage.setItem('mdmedia.prototype.model.v1', selectedModel);
        window.localStorage.setItem('mdmedia.prototype.effort.v1', selectedEffort);
        window.localStorage.setItem('mdmedia.chat.model.v1', selectedModel);
        window.localStorage.setItem('mdmedia.chat.effort.v1', selectedEffort);
      },
      { selectedModel: model, selectedEffort: effort },
    );

    const turnResults = [];

    for (const scenario of scenarios) {
      const page = await context.newPage();
      let turnGuestPageErrors = [];
      page.on('pageerror', (err) => turnGuestPageErrors.push(err.message));
      page.on('framenavigated', (frame) => {
        const frameUrl = frame.url();
        if (
          frame !== page.mainFrame() &&
          frameUrl &&
          !frameUrl.startsWith('about:') &&
          !frameUrl.includes('/sandbox.html')
        ) {
          turnGuestPageErrors = [];
        }
      });

      const completedTurns = [];
      page.on('response', async (response) => {
        if (
          response.request().method() === 'POST' &&
          /\/api\/v1\/prototypes\/[^/]+\/turns$/.test(response.url())
        ) {
          try {
            const payload = await response.json();
            if (payload?.turn && payload.turn.status !== 'pending') {
              completedTurns.push(payload.turn);
            }
          } catch {}
        }
      });

      await page.addInitScript(() => {
        if (window === window.top) {
          window.__evalHostErrors = [];
          window.addEventListener('error', (ev) => {
            window.__evalHostErrors = window.__evalHostErrors || [];
            window.__evalHostErrors.push(
              String((ev && ev.error && ev.error.message) || (ev && ev.message) || 'host error'),
            );
          });
          window.addEventListener('unhandledrejection', (ev) => {
            window.__evalHostErrors = window.__evalHostErrors || [];
            const reason = ev && ev.reason;
            window.__evalHostErrors.push(
              String((reason && reason.message) || reason || 'host unhandledrejection'),
            );
          });
        }
        window.__evalPreviewErrors = [];
        window.addEventListener('message', (ev) => {
          if (ev.data && ev.data.channel === 'mdmedia.prototype-preview-error') {
            window.__evalPreviewErrors = window.__evalPreviewErrors || [];
            window.__evalPreviewErrors.push(String(ev.data.message || 'preview error'));
          }
        });
        document.addEventListener(
          'load',
          (ev) => {
            const target = ev.target;
            if (
              target &&
              target.tagName === 'IFRAME' &&
              target.getAttribute('data-testid') === 'prototype-preview-iframe'
            ) {
              window.__evalPreviewErrors = [];
            }
          },
          true,
        );
      });

      await page.goto(`http://localhost:${studioPort}/prototypes`);
      const signInBtn = page.getByRole('button', { name: 'Continue with Google' });
      const launchpadReady = page.getByTestId('prototype-launchpad-input');
      const authState = await Promise.race([
        launchpadReady.waitFor({ state: 'visible', timeout: 15_000 }).then(() => 'signed_in'),
        signInBtn.waitFor({ state: 'visible', timeout: 15_000 }).then(() => 'needs_auth'),
      ]);
      if (authState === 'needs_auth') {
        await signInBtn.click();
        const authDialog = page.locator('dialog[data-pyric-auth]');
        await authDialog.waitFor({ state: 'visible', timeout: 10_000 });
        await authDialog.locator('input[type="email"]').fill('eval@example.test');
        await authDialog.locator('button.submit').click();
      }

      for (let turnIdx = 0; turnIdx < scenario.turns.length; turnIdx++) {
        const prompt = scenario.turns[turnIdx];
        const prevCompletedCount = completedTurns.length;
        const turnPreviewBridgeErrors = [];
        turnGuestPageErrors = [];
        const wallStart = Date.now();
        await page
          .evaluate(() => {
            window.__evalPreviewErrors = [];
            window.__evalHostErrors = [];
          })
          .catch(() => {});

        if (turnIdx === 0) {
          const launchInput = page.getByTestId('prototype-launchpad-input');
          await launchInput.waitFor({ state: 'visible', timeout: 20_000 });
          await launchInput.fill(prompt);
          await page.getByTestId('prototype-launchpad-submit').click();
          await page.waitForURL(/\/prototypes\/pt[A-Za-z0-9_-]+$/, { timeout: 30_000 });
        } else {
          const threadInput = page.getByTestId('prototype-thread-input');
          await threadInput.waitFor({ state: 'visible', timeout: 20_000 });
          const submitBtn = page.getByTestId('prototype-thread-submit');
          await submitBtn.waitFor({ state: 'visible', timeout: 15_000 });
          await threadInput.fill(prompt);
          await submitBtn.click();
        }

        const deadline = Date.now() + timeoutMs;
        while (completedTurns.length <= prevCompletedCount && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 400));
        }

        const wallDurationMs = Date.now() - wallStart;
        const turnRecord = completedTurns[prevCompletedCount] ?? null;

        if (!turnRecord) {
          const uiSnapshot = (await page.locator('body').innerText().catch(() => ''))
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 600);
          turnPreviewBridgeErrors.push(`Turn timed out (${timeoutMs}ms). UI: ${uiSnapshot}`);
        }

        // Allow final settled preview render / HMR to flush before inspecting DOM
        await new Promise((resolve) => setTimeout(resolve, 400));

        let previewBodyText = '';
        let hasViteOverlay = false;
        try {
          const previewFrame = page.frameLocator('[data-testid="prototype-preview-iframe"]');
          previewBodyText = await previewFrame.locator('body').innerText({ timeout: 10_000 });
          hasViteOverlay =
            (await previewFrame.locator('vite-error-overlay').count()) > 0;
        } catch (err) {
          turnPreviewBridgeErrors.push(
            `Preview frame unreadable: ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        const windowPreviewErrors = await page
          .evaluate(() => window.__evalPreviewErrors || [])
          .catch(() => []);
        const hostPageErrors = await page
          .evaluate(() => window.__evalHostErrors || [])
          .catch(() => []);
        const rawJsonShown = previewBodyText.includes('Pretty-print');
        const trace = turnRecord?.turnTrace ?? null;
        const traceIssues = Array.isArray(trace?.verificationIssues)
          ? trace.verificationIssues
          : [];
        const finalDiag = trace?.previewDiagnostics;
        const finalDiagErrors = [
          ...(Array.isArray(finalDiag?.containerErrors) ? finalDiag.containerErrors : []),
          ...(Array.isArray(finalDiag?.previewErrors) ? finalDiag.previewErrors : []),
        ];
        const unresolvedCompileOrPreviewErrors = [
          ...(turnRecord && turnRecord.status !== 'completed' && turnRecord.errorMessage
            ? [`turn failed: ${turnRecord.errorMessage}`]
            : []),
          ...(hasViteOverlay ? ['vite-error-overlay visible in preview'] : []),
          ...(rawJsonShown ? ['raw JSON Pretty-print rendered in preview'] : []),
          ...(trace && !trace.verificationPassed ? traceIssues : []),
          ...finalDiagErrors,
          ...turnPreviewBridgeErrors,
          ...(trace && trace.repairAttempts > 0 && trace.verificationPassed
            ? []
            : windowPreviewErrors),
          ...hostPageErrors,
          ...turnGuestPageErrors,
        ];

        const passed =
          turnRecord?.status === 'completed' &&
          Boolean(trace?.verificationPassed) &&
          previewBodyText.trim().length > 0 &&
          unresolvedCompileOrPreviewErrors.length === 0;

        const row = {
          scenarioId: scenario.id,
          turnIndex: turnIdx + 1,
          prompt,
          passed,
          status: turnRecord?.status ?? 'timeout',
          llmRoundTrips: Array.isArray(trace?.steps) ? trace.steps.length : 0,
          repairAttempts: trace?.repairAttempts ?? 0,
          agentDurationMs: trace?.totalDurationMs ?? wallDurationMs,
          wallDurationMs,
          toolCalls: Array.isArray(turnRecord?.toolActivities)
            ? turnRecord.toolActivities.map((a) => a.toolName)
            : [],
          compileOrPreviewErrorCount: unresolvedCompileOrPreviewErrors.length,
          errors: unresolvedCompileOrPreviewErrors,
        };
        turnResults.push(row);
        console.log(
          `[eval] ${scenario.id} turn ${row.turnIndex}: passed=${row.passed} status=${row.status} verificationPassed=${Boolean(trace?.verificationPassed)} repairs=${row.repairAttempts} llmRoundTrips=${row.llmRoundTrips} wallMs=${row.wallDurationMs} tools=[${row.toolCalls.join(', ')}]${row.errors.length > 0 ? ` errors=${JSON.stringify(row.errors)}` : ''}`,
        );
        if (row.status === 'timeout') {
          break;
        }
      }

      await page.close();
    }

    const passedCount = turnResults.filter((r) => r.passed).length;
    const totalCount = turnResults.length;
    const completionRate = totalCount > 0 ? passedCount / totalCount : 0;
    const avgRoundTrips =
      totalCount > 0
        ? Number(
            (
              turnResults.reduce((acc, r) => acc + r.llmRoundTrips, 0) / totalCount
            ).toFixed(2),
          )
        : 0;
    const avgWallMs =
      totalCount > 0
        ? Math.round(turnResults.reduce((acc, r) => acc + r.wallDurationMs, 0) / totalCount)
        : 0;
    const totalPreviewErrors = turnResults.reduce(
      (acc, r) => acc + r.compileOrPreviewErrorCount,
      0,
    );

    const summary = {
      model,
      effort,
      completionRate,
      passedTurns: passedCount,
      totalTurns: totalCount,
      avgLlmRoundTrips: avgRoundTrips,
      avgWallClockMs: avgWallMs,
      totalPreviewOrCompileErrors: totalPreviewErrors,
      results: turnResults,
    };

    console.log('\n=== PROTOTYPE BUILD BENCHMARK SUMMARY ===');
    console.log(JSON.stringify(summary, null, 2));

    if (passedCount !== totalCount || totalPreviewErrors > 0) {
      process.exitCode = 1;
    }
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    await terminateProcessGroup(studioProc);
    await terminateProcessGroup(pyricProc);
    await terminateProcessGroup(runtimeProc);
    if (fontServer) {
      await new Promise((resolve) => fontServer.close(() => resolve()));
    }
    fs.rmSync(tempPyricDir, { recursive: true, force: true });
    fs.rmSync(path.join(STUDIO_DIR, distDirName), { recursive: true, force: true });
    if (originalTsconfig !== null) {
      fs.writeFileSync(tsconfigPath, originalTsconfig, 'utf8');
    }
  }
}

main().catch((err) => {
  console.error('[eval:prototypes] Fatal error:', err);
  process.exit(1);
});
