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

const STUDIO_PORT = Number(process.env.PORT || 4750);
const RUNTIME_PORT = Number(process.env.PROTOTYPE_RUNTIME_PORT || 4752);
const PREVIEW_PORT = Number(process.env.PROTOTYPE_PREVIEW_PORT || 4753);
const DIST_DIR = process.env.MDMEDIA_DIST_DIR || '.next-driver-e2e';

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

interface CapturedModelMessage {
  role: string;
  text?: string;
  name?: string;
  toolCallId?: string;
  resultJson?: string;
}

interface CapturedToolSpec {
  type?: string;
  function?: {
    name?: string;
  };
}

interface CapturedModelRequestBody {
  driveRecon?: boolean;
  driveMode?: boolean;
  model?: string;
  effort?: string;
  messages?: CapturedModelMessage[];
  deltaMessages?: CapturedModelMessage[];
  tools?: CapturedToolSpec[];
  toolUseEnabled?: boolean;
}

test.describe('Studio Prototypes Chat-Driven @inbrowser/agent + @inbrowser/driver 3-Origin E2E', () => {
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
      fs.mkdtempSync(path.join(os.tmpdir(), 'studio-prototypes-driver-e2e-')),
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

  test('drives live 3-origin preview from chat via Drive pill & /drive command, renders inline captured screenshot, self-heals cross-origin console.error over hot-swapped MessagePort, and disposes cleanly', async ({
    page,
  }) => {
    // 1. Verify preview-origin Service Worker & preview-socket.js are served unmodified (zero string-replace hacks)
    const swRes = await fetch(`http://127.0.0.1:${PREVIEW_PORT}/__inbrowser_preview_sw.js`);
    expect(swRes.status).toBe(200);
    const swBody = await swRes.text();
    expect(swBody).toContain('/__inbrowser__/preview-client.js');
    expect(swBody).not.toContain('__mdmediaPreviewErrorBridgeInstalled');

    const socketRes = await fetch(`http://127.0.0.1:${RUNTIME_PORT}/preview-socket.js`);
    expect(socketRes.status).toBe(200);
    const socketBody = await socketRes.text();
    expect(socketBody).not.toContain('__mdmediaPreviewErrorBridgeInstalled');

    // Track host console & uncaught page errors across the entire lifecycle
    const consoleErrors: string[] = [];
    const intentionalPreviewConsoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        if (msg.text().includes('driver-only-cross-origin-console-diagnostic')) {
          intentionalPreviewConsoleErrors.push(msg.text());
        } else {
          consoleErrors.push(msg.text());
        }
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
        createdAt?: number;
        updatedAt?: number;
        toolActivities?: Array<{
          toolName?: string;
          label?: string;
          ok?: boolean;
          details?: { captureDataUrl?: string };
        }>;
        turnTrace?: {
          strategyId?: string;
          verificationPassed?: boolean;
          repairAttempts?: number;
        } | null;
      };
    };
    const persistedTurnResponses: PersistedTurnPayload[] = [];
    const postedTurnBodies: Array<Record<string, unknown>> = [];
    page.on('response', async (res) => {
      if (
        res.url().includes('/api/v1/prototypes/') &&
        res.url().endsWith('/turns') &&
        res.request().method() === 'POST' &&
        res.status() === 200
      ) {
        const reqBody = JSON.parse(res.request().postData() ?? '{}') as Record<string, unknown>;
        const body = (await res.json().catch(() => null)) as PersistedTurnPayload | null;
        if (body?.turn && body.turn.status !== 'pending') {
          postedTurnBodies.push(reqBody);
          persistedTurnResponses.push(body);
        }
      }
    });

    const capturedReconRequests: CapturedModelRequestBody[] = [];
    const capturedModelRequests: CapturedModelRequestBody[] = [];
    let turn1Step = 0;
    let turn2Step = 0;
    let activeScenario: 'drive-ui' | 'diag-self-heal' = 'drive-ui';

    const sseFrame = (envelope: Record<string, unknown>) =>
      `event: model\ndata: ${JSON.stringify(envelope)}\n\n`;

    await page.route('**/api/v1/prototypes/*/model', async (route) => {
      const body = JSON.parse(route.request().postData() ?? '{}') as CapturedModelRequestBody;
      if (body.driveRecon === true) {
        capturedReconRequests.push(body);
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream; charset=utf-8',
          body: [
            sseFrame({
              event: {
                kind: 'text',
                text: '- Batch fill { driver: "checklist.input" } with "Driven by Studio Agent" and click { driver: "checklist.submit" } on rev 1.',
              },
            }),
            sseFrame({
              event: { kind: 'usage', usage: { promptTokens: 120, outputTokens: 24 } },
              interactionId: null,
            }),
          ].join(''),
        });
        return;
      }

      capturedModelRequests.push(body);
      const msgs = body.messages ?? [];

      if (activeScenario === 'drive-ui') {
        turn1Step += 1;
        if (turn1Step === 1) {
          const sysText = msgs.find((m) => m.role === 'system')?.text ?? '';
          const reconRevMatch = /<drive_recon\s+rev="(\d+)">/.exec(sysText);
          const rev = reconRevMatch ? Number(reconRevMatch[1]) : 1;

          await route.fulfill({
            status: 200,
            contentType: 'text/event-stream; charset=utf-8',
            body: [
              sseFrame({
                event: {
                  kind: 'thinking',
                  text: '**Executing Pre-Mapped UI Batch**\nDriving checklist.input and checklist.submit directly from pre-Drive recon.',
                },
              }),
              sseFrame({
                event: {
                  kind: 'tool_call',
                  id: 'call_ui_act_1',
                  name: 'ui_act',
                  args: {
                    rev,
                    steps: [
                      {
                        kind: 'fill',
                        target: { driver: 'checklist.input' },
                        value: 'Driven by Studio Agent',
                      },
                      {
                        kind: 'click',
                        target: { driver: 'checklist.submit' },
                      },
                      {
                        kind: 'waitFor',
                        text: 'Driven by Studio Agent',
                        timeoutMs: 4_000,
                      },
                    ],
                  },
                },
              }),
              sseFrame({
                event: { kind: 'usage', usage: { promptTokens: 240, outputTokens: 42 } },
                interactionId: null,
              }),
            ].join(''),
          });
          return;
        }

        if (turn1Step === 2) {
          await route.fulfill({
            status: 200,
            contentType: 'text/event-stream; charset=utf-8',
            body: [
              sseFrame({
                event: {
                  kind: 'tool_call',
                  id: 'call_ui_cap_1',
                  name: 'ui_capture',
                  args: { mode: 'screenshot', format: 'webp' },
                },
              }),
              sseFrame({
                event: { kind: 'usage', usage: { promptTokens: 310, outputTokens: 22 } },
                interactionId: null,
              }),
            ].join(''),
          });
          return;
        }

        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream; charset=utf-8',
          body: [
            sseFrame({
              event: {
                kind: 'text',
                text: 'Added Driven by Studio Agent to the SQLite checklist and captured the live preview.',
              },
            }),
            sseFrame({
              event: { kind: 'usage', usage: { promptTokens: 340, outputTokens: 28 } },
              interactionId: null,
            }),
          ].join(''),
        });
        return;
      }

      // Turn 2: Diagnostics self-healing via hot-swapped MessagePort (`console.error` is ONLY hooked by @inbrowser/driver!)
      turn2Step += 1;
      if (turn2Step === 1) {
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream; charset=utf-8',
          body: [
            sseFrame({
              event: {
                kind: 'tool_call',
                id: 'call_inject_console_err',
                name: 'apply_workspace_changes',
                args: {
                  edits: [
                    {
                      path: 'public/client.js',
                      oldText: "fetch('./api/state')",
                      newText:
                        "console.error('driver-only-cross-origin-console-diagnostic');\nfetch('./api/state')",
                    },
                  ],
                },
              },
            }),
            sseFrame({
              event: { kind: 'usage', usage: { promptTokens: 360, outputTokens: 45 } },
              interactionId: null,
            }),
          ].join(''),
        });
        return;
      }

      if (turn2Step === 2) {
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream; charset=utf-8',
          body: [
            sseFrame({
              event: {
                kind: 'tool_call',
                id: 'call_repair_console_err',
                name: 'apply_workspace_changes',
                args: {
                  edits: [
                    {
                      path: 'public/client.js',
                      oldText:
                        "console.error('driver-only-cross-origin-console-diagnostic');\nfetch('./api/state')",
                      newText: "fetch('./api/state')",
                    },
                    {
                      path: 'src/store.mjs',
                      oldText: 'Boot isolated in-browser Node server',
                      newText: 'Verified isolated in-browser Node server',
                    },
                  ],
                },
              },
            }),
            sseFrame({
              event: { kind: 'usage', usage: { promptTokens: 410, outputTokens: 45 } },
              interactionId: null,
            }),
          ].join(''),
        });
        return;
      }

      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream; charset=utf-8',
        body: [
          sseFrame({
            event: {
              kind: 'text',
              text: 'Detected and repaired the cross-origin console error cleanly.',
            },
          }),
          sseFrame({
            event: { kind: 'usage', usage: { promptTokens: 440, outputTokens: 20 } },
            interactionId: null,
          }),
        ].join(''),
      });
    });

    // 2. Sign in on unisolated /prototypes and create a prototype via Blank canvas (standard URL — NO ?agentMode=tools!)
    await page.goto(`http://localhost:${STUDIO_PORT}/prototypes`);
    expect(await page.evaluate(() => window.crossOriginIsolated)).toBe(false);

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
    expect(page.url()).not.toContain('agentMode=');
    expect(await page.evaluate(() => window.crossOriginIsolated)).toBe(true);

    // 3. Verify 3 distinct origins: Studio (:4750), Sandbox (:4752), and Preview (<container>-3000.localhost:4753)
    const sandboxHostIframe = page.locator(
      `iframe[src="http://sandbox.localhost:${RUNTIME_PORT}/sandbox.html"]`,
    );
    await expect(sandboxHostIframe).toHaveCount(1);

    const previewIframeEl = page.getByTestId('prototype-preview-iframe');
    await expect(previewIframeEl).toBeVisible({ timeout: 25_000 });
    const previewSrc = (await previewIframeEl.getAttribute('src')) ?? '';
    const studioOrigin = new URL(page.url()).origin;
    const sandboxOrigin = `http://sandbox.localhost:${RUNTIME_PORT}`;
    const previewOrigin = new URL(previewSrc).origin;

    expect(studioOrigin).toBe(`http://localhost:${STUDIO_PORT}`);
    expect(previewOrigin).toMatch(
      new RegExp(`^http://[a-z0-9-]+-3000\\.localhost:${PREVIEW_PORT}$`, 'i'),
    );
    expect(new Set([studioOrigin, sandboxOrigin, previewOrigin]).size).toBe(3);

    const previewFrame = page.frameLocator('[data-testid="prototype-preview-iframe"]');
    await expect(previewFrame.getByTestId('prototype-app-title')).toHaveText('Untitled prototype');
    await expect(previewFrame.getByTestId('sqlite-version-badge')).toHaveText(/^SQLite 3\./);
    await expect(previewFrame.getByTestId('sse-status-badge')).toHaveText('SSE live');
    await expect(previewFrame.getByTestId('sqlite-item-list').locator('li')).toHaveCount(3);

    // 4. Toggle the Drive pill in the right-panel composer and send Turn 1 to execute ui_observe -> ui_act -> ui_capture
    const driveToggle = page.getByTestId('prototype-thread-agent-toggle');
    await expect(driveToggle).toBeVisible();
    await expect(driveToggle).toHaveAttribute('aria-pressed', 'false');
    await driveToggle.click();
    await expect(driveToggle).toHaveAttribute('aria-pressed', 'true');

    const threadInput = page.getByTestId('prototype-thread-input');
    await expect(threadInput).toBeVisible();
    await threadInput.fill(
      'Inspect the SQLite checklist, add Driven by Studio Agent, and capture a screenshot',
    );
    await threadInput.press('Enter');

    await expect(
      page.getByText(
        'Added Driven by Studio Agent to the SQLite checklist and captured the live preview.',
      ),
    ).toBeVisible({ timeout: 25_000 });

    // Confirm the live cross-origin SQLite + SSE preview genuinely updated to 4 items
    await expect(previewFrame.getByTestId('sqlite-item-list').locator('li')).toHaveCount(4);
    await expect(previewFrame.getByTestId('sqlite-item-list')).toContainText(
      'Driven by Studio Agent',
    );

    // Confirm pre-Drive recon ran on gemini-3.5-flash-lite (minimal) with [driver=...] snapshot, and Iteration 0 strictly scoped Drive tools
    expect(capturedReconRequests.length).toBe(1);
    expect(capturedReconRequests[0]?.model).toBe('gemini-3.5-flash-lite');
    expect(capturedReconRequests[0]?.effort).toBe('minimal');
    expect(capturedReconRequests[0]?.toolUseEnabled).toBe(false);
    const reconUserPrompt =
      capturedReconRequests[0]?.messages?.find((m) => m.role === 'user')?.text ?? '';
    expect(reconUserPrompt).toContain('Untitled prototype');
    expect(reconUserPrompt).toContain('SQLite 3.');
    expect(reconUserPrompt).toContain('[driver=checklist.input]');
    expect(reconUserPrompt).toContain('[driver=checklist.submit]');

    expect(turn1Step).toBe(3);
    expect(capturedModelRequests[0]?.toolUseEnabled).toBe(true);
    expect(capturedModelRequests[0]?.driveMode).toBe(true);
    const exposedToolNames = (capturedModelRequests[0]?.tools ?? []).map(
      (t) => t.function?.name,
    );
    expect(exposedToolNames).toContain('ui_observe');
    expect(exposedToolNames).toContain('ui_act');
    expect(exposedToolNames).toContain('ui_capture');
    expect(exposedToolNames).toContain('read');
    expect(exposedToolNames).toContain('read_preview_diagnostics');
    expect(exposedToolNames).not.toContain('apply_workspace_changes');
    expect(exposedToolNames).not.toContain('write');
    expect(exposedToolNames).not.toContain('edit');
    expect(exposedToolNames).not.toContain('bash');
    expect(exposedToolNames).not.toContain('install_packages');

    const iter0Sys =
      capturedModelRequests[0]?.messages?.find((m) => m.role === 'system')?.text ?? '';
    const iter0User =
      capturedModelRequests[0]?.messages?.filter((m) => m.role === 'user').at(-1)?.text ?? '';
    expect(iter0Sys).not.toContain('<live_snapshot>');
    expect(iter0User).toContain('<drive_recon rev="');
    expect(iter0User).toContain('<tactical_plan>');

    // Verify Step 2 received compact localized diff from batched ui_act using semantic `{ driver: ... }` targets
    const step2ActMsg = capturedModelRequests[1]?.messages?.find(
      (m) => m.role === 'tool' && m.name === 'ui_act',
    );
    expect(step2ActMsg?.resultJson).toBeDefined();
    const actPayload = JSON.parse(step2ActMsg!.resultJson!) as { ok: boolean; summary: string };
    expect(actPayload.ok).toBe(true);
    expect(actPayload.summary).toContain('status: ok');
    expect(actPayload.summary).toContain('steps: 3/3');
    expect(actPayload.summary).toContain('diff:');
    expect(actPayload.summary).toContain('added:');
    expect(actPayload.summary).toMatch(/button.*\[ref=e\d+\]/);

    // Verify Step 3 received compact binary-safe WebP screenshot summary
    const step3CapMsg = capturedModelRequests[2]?.messages?.find(
      (m) => m.role === 'tool' && m.name === 'ui_capture',
    );
    expect(step3CapMsg?.resultJson).toBeDefined();
    expect(step3CapMsg!.resultJson!.length).toBeLessThan(2_000);
    const capPayload = JSON.parse(step3CapMsg!.resultJson!) as { ok: boolean; summary: string };
    expect(capPayload.ok).toBe(true);
    expect(capPayload.summary).toContain('image/webp');
    expect(capPayload.summary).not.toContain('"0":');

    // Verify PrototypePromptThread rendered Mapped live UI + step-aware tool labels AND auto-expanded the captured WebP screenshot inline!
    await expect(page.getByRole('button', { name: /Mapped live UI/ })).toBeVisible();
    await expect(
      page.getByRole('button', { name: /Interacted with live preview \(fill → click → waitFor\)/ }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /Captured live preview/ })).toBeVisible();

    const inlineCaptureImg = page.getByTestId('prototype-tool-capture-call_ui_cap_1');
    await expect(inlineCaptureImg).toBeVisible();
    await expect(inlineCaptureImg).toHaveAttribute('src', /^data:image\/webp;base64,/);

    await expect
      .poll(() => persistedTurnResponses.length, { timeout: 10_000 })
      .toBe(1);
    expect(typeof postedTurnBodies[0]?.startedAt).toBe('number');
    expect(persistedTurnResponses[0]?.turn?.status).toBe('completed');
    expect(persistedTurnResponses[0]?.turn?.executionMode).toBe('agent');
    expect(persistedTurnResponses[0]?.turn?.createdAt).toBe(postedTurnBodies[0]?.startedAt);
    expect(persistedTurnResponses[0]?.turn?.turnTrace?.verificationPassed).toBe(true);

    // 5. Turn 2: Navigate with `?agentMode=tools` (Build mode with tools) to verify `apply_workspace_changes` cross-origin console.error self-healing over hot-swapped MessagePort
    activeScenario = 'diag-self-heal';
    await page.goto(`${page.url()}?agentMode=tools`);
    await expect(previewIframeEl).toBeVisible({ timeout: 25_000 });
    await expect(previewFrame.getByTestId('sse-status-badge')).toHaveText('SSE live', {
      timeout: 20_000,
    });
    await threadInput.fill('Update client.js and verify cross-origin runtime console diagnostics');
    await threadInput.press('Enter');

    // The live run row and the persisted turn row briefly coexist while the post-turn
    // workspace snapshot uploads, so wait for the thread to settle on a single copy.
    const repairSummary = page.getByText(
      'Detected and repaired the cross-origin console error cleanly.',
    );
    await expect(repairSummary).toHaveCount(1, { timeout: 25_000 });
    await expect(repairSummary).toBeVisible();
    expect(turn2Step).toBe(3);

    // Step 2 of Turn 2 must have received the driver-captured console.error from the reloaded preview iframe!
    const turn2Step2Req = capturedModelRequests[4];
    const injectToolMsg = turn2Step2Req?.messages?.find(
      (m) => m.toolCallId === 'call_inject_console_err',
    );
    expect(injectToolMsg?.resultJson).toContain('1 preview diagnostic issue(s) detected');
    expect(injectToolMsg?.resultJson).toContain('driver-only-cross-origin-console-diagnostic');

    await expect
      .poll(() => persistedTurnResponses.length, { timeout: 10_000 })
      .toBe(2);
    expect(persistedTurnResponses[1]?.turn?.status).toBe('completed');
    expect(persistedTurnResponses[1]?.turn?.executionMode).toBe('agent');
    expect(persistedTurnResponses[1]?.turn?.turnTrace?.verificationPassed).toBe(true);

    // 6. Navigate back to /prototypes and verify SandboxContainer iframe & PageDriver dispose with 0 host errors
    await page
      .getByRole('navigation', { name: 'Primary' })
      .getByRole('link', { name: 'Prototypes' })
      .click();
    await page.waitForURL(new RegExp(`http://localhost:${STUDIO_PORT}/prototypes$`));
    await expect(sandboxHostIframe).toHaveCount(0);

    expect(intentionalPreviewConsoleErrors.length).toBeGreaterThanOrEqual(1);
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
