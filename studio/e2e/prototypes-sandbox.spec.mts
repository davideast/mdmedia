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

const STUDIO_PORT = Number(process.env.PORT || 3100);
const RUNTIME_PORT = Number(process.env.PROTOTYPE_RUNTIME_PORT || 3102);
const PREVIEW_PORT = Number(process.env.PROTOTYPE_PREVIEW_PORT || 3103);
const DIST_DIR = process.env.MDMEDIA_DIST_DIR || '.next-e2e';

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

test.describe('Studio Prototypes Checkpoint 4 SandboxContainer E2E (:3100 + :3102 + :3103)', () => {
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
      fs.mkdtempSync(path.join(os.tmpdir(), 'studio-prototypes-e2e-')),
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

  test('preserves :3100 embed headers, isolates :3102, boots Node+SQLite+SSE starter, updates live on file edit, and disposes cleanly', async ({
    browser,
    page,
  }) => {
    // 1. Verify :3100 main Studio routes have NO COOP/COEP headers while :3102 has crossOriginIsolated === true
    for (const studioPath of ['/', '/prototypes']) {
      const res = await fetch(`http://localhost:${STUDIO_PORT}${studioPath}`, {
        redirect: 'manual',
      });
      expect(res.headers.get('cross-origin-opener-policy')).toBeNull();
      expect(res.headers.get('cross-origin-embedder-policy')).toBeNull();
    }

    for (const assetPath of ['/sandbox.html', '/runtime.js', '/kernel.js', '/process.js']) {
      const res = await fetch(`http://127.0.0.1:${RUNTIME_PORT}${assetPath}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin');
      expect(res.headers.get('cross-origin-embedder-policy')).toBe('require-corp');
      expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
      if (assetPath === '/kernel.js' || assetPath === '/process.js') {
        expect(res.headers.get('content-security-policy')).toBe(
          "worker-src 'self' blob:; object-src 'none'; base-uri 'none'",
        );
      }
    }

    const sandboxCheckPage = await browser.newPage();
    await sandboxCheckPage.goto(`http://sandbox.localhost:${RUNTIME_PORT}/sandbox.html`);
    expect(await sandboxCheckPage.evaluate(() => window.crossOriginIsolated)).toBe(true);
    await sandboxCheckPage.close();

    // Track console & uncaught page errors across the entire Prototypes lifecycle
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

    // 2. Open /prototypes on :3100 (unisolated), sign into Pyric sandbox, and launch starter prototype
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
    await expect(page.getByTestId('prototype-launchpad-add-context')).toBeVisible();
    await blankCanvasButton.click();

    await page.waitForURL(/\/prototypes\/pt[A-Za-z0-9_-]+$/);
    expect(await page.evaluate(() => window.crossOriginIsolated)).toBe(true);

    // Verify single unified right-panel Prototype Chat (zero left split pane; full-width MAIN preview)
    await expect(page.locator('#prototype-prompt-pane')).toHaveCount(0);
    await expect(page.getByTestId('prototype-prompt-thread')).toHaveCount(1);
    await expect(page.getByTestId('prototype-prompt-thread')).toBeVisible();
    await expect(page.getByTestId('prototype-stage-bar')).toBeVisible();
    await expect(page.getByTestId('prototype-chat-switcher')).toBeVisible();

    // Verify hidden SandboxContainer iframe booted on http://sandbox.localhost:3102/sandbox.html
    const sandboxHostIframe = page.locator(
      `iframe[src="http://sandbox.localhost:${RUNTIME_PORT}/sandbox.html"]`,
    );
    await expect(sandboxHostIframe).toHaveCount(1);
    await expect(sandboxHostIframe).toHaveAttribute('allow', 'cross-origin-isolated');

    // Verify live preview iframe mounts with allow="cross-origin-isolated" and renders in-browser Node + node:sqlite + SSE output
    const previewIframeEl = page.getByTestId('prototype-preview-iframe');
    await expect(previewIframeEl).toBeVisible({ timeout: 20_000 });
    await expect(previewIframeEl).toHaveAttribute('allow', 'cross-origin-isolated');

    const previewStageBox = await page.getByTestId('prototype-preview-stage').boundingBox();
    const promptThreadBox = await page.getByTestId('prototype-prompt-thread').boundingBox();
    expect(previewStageBox).not.toBeNull();
    expect(promptThreadBox).not.toBeNull();
    expect(previewStageBox!.x).toBeLessThan(promptThreadBox!.x);

    const previewFrame = page.frameLocator('[data-testid="prototype-preview-iframe"]');
    await expect(previewFrame.getByTestId('prototype-app-title')).toHaveText('Untitled prototype');
    await expect(previewFrame.locator('body')).not.toContainText('Pretty-print');
    await expect(previewFrame.locator('body')).not.toContainText('Route not found');
    await expect(previewFrame.getByTestId('sqlite-version-badge')).toHaveText(/^SQLite 3\./);
    await expect(previewFrame.getByTestId('sse-status-badge')).toHaveText('SSE live');
    await expect(previewFrame.getByTestId('sqlite-item-list').locator('li')).toHaveCount(3);

    // Verify interactive node:sqlite INSERT + SSE broadcast inside the preview iframe
    await previewFrame.getByTestId('sqlite-item-input').fill('Verified via Playwright SQLite');
    await previewFrame.getByTestId('sqlite-item-submit').click();
    await expect(previewFrame.getByTestId('sqlite-item-list')).toContainText(
      'Verified via Playwright SQLite',
    );
    await expect(previewFrame.getByTestId('sqlite-item-list').locator('li')).toHaveCount(4);

    // 3. Edit /workspace/src/app-config.json from Studio and confirm live preview updates automatically
    await page.getByRole('button', { name: 'Inspect code & logs' }).click();
    const drawer = page.getByTestId('prototype-code-drawer');
    await expect(drawer).toBeVisible();

    const editor = drawer.getByLabel('Source code editor');
    await expect(editor).toContainText('"Untitled prototype"');
    const currentJson = await editor.inputValue();
    const updatedJson = JSON.stringify(
      {
        ...JSON.parse(currentJson),
        title: 'Edited Live From Studio',
      },
      null,
      2,
    );
    await editor.fill(`${updatedJson}\n`);

    await expect(previewFrame.getByTestId('prototype-app-title')).toHaveText(
      'Edited Live From Studio',
    );
    await expect(page.getByTestId('prototype-stage-bar')).toContainText('Live · r2', {
      timeout: 10_000,
    });

    // 3b. Simulate BrowserContainer self-teardown (Service Worker controllerchange) and verify
    // clicking Restart/Run recovers in place on a fresh container ID with the saved r2 snapshot
    await drawer.getByRole('button', { name: 'Close code and logs drawer' }).click();
    const initialPreviewSrc = await previewIframeEl.getAttribute('src');
    expect(initialPreviewSrc).toBeTruthy();

    const sandboxFrame = page
      .frames()
      .find((frame) => frame.url() === `http://sandbox.localhost:${RUNTIME_PORT}/sandbox.html`);
    expect(sandboxFrame).toBeDefined();
    await sandboxFrame!.evaluate(() => {
      Object.defineProperty(navigator.serviceWorker, 'controller', {
        configurable: true,
        get: () => null,
      });
      navigator.serviceWorker.dispatchEvent(new Event('controllerchange'));
      delete (navigator.serviceWorker as unknown as Record<string, unknown>).controller;
    });

    await page.getByRole('button', { name: /Restart dev server|Run prototype/ }).click();

    await expect
      .poll(async () => previewIframeEl.getAttribute('src'), { timeout: 20_000 })
      .not.toBe(initialPreviewSrc);
    await expect(page.locator('[role="alert"]')).not.toContainText('Container closed');
    await expect(previewFrame.getByTestId('prototype-app-title')).toHaveText(
      'Edited Live From Studio',
      { timeout: 15_000 },
    );
    await expect(previewFrame.getByTestId('sse-status-badge')).toHaveText('SSE live');

    // 4. Navigate away via client-side routing and verify sandbox.dispose() tears down cleanly
    await page
      .getByRole('navigation', { name: 'Primary' })
      .getByRole('link', { name: 'Prototypes' })
      .click();
    await page.waitForURL(new RegExp(`http://localhost:${STUDIO_PORT}/prototypes$`));
    await expect(sandboxHostIframe).toHaveCount(0);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('builds "Build a todo app that uses shadcn and Vite" end-to-end in 1 streaming pass with collapsible thoughts, expandable per-file cards, auto-title, and persisted turnTrace', async ({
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

    const capturedModelRequests: Array<Record<string, unknown>> = [];
    type PersistedTurnPayload = {
      turn?: {
        status?: string;
        model?: string | null;
        thoughtSummary?: {
          durationMs?: number | null;
          steps?: string[];
          text?: string;
        } | null;
        turnTrace?: {
          strategyId?: string;
          verificationPassed?: boolean;
          repairAttempts?: number;
        } | null;
      };
    };
    const persistedTurnResponses: PersistedTurnPayload[] = [];
    let modelStep = 0;

    page.on('response', async (res) => {
      if (
        res.url().includes('/api/v1/prototypes/') &&
        res.url().endsWith('/turns') &&
        res.request().method() === 'POST' &&
        res.status() === 200
      ) {
        const body = (await res.json().catch(() => null)) as PersistedTurnPayload | null;
        if (body?.turn && body.turn.status !== 'pending') {
          persistedTurnResponses.push(body);
        }
      }
    });

    await page.route('**/api/v1/prototypes/*/model', async (route) => {
      modelStep += 1;
      const body = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
      capturedModelRequests.push(body);

      const sseFrame = (envelope: Record<string, unknown>) =>
        `event: model\ndata: ${JSON.stringify(envelope)}\n\n`;

      const fullStreamText = `<prototype_title>Shadcn Task Studio</prototype_title>
Creating modular shadcn Button, Card, and Input primitives with interactive task state.

<file path="src/components/ui/button.tsx">
import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 rounded-md text-sm font-medium transition-colors cursor-pointer disabled:opacity-50',
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground px-4 py-2',
        outline: 'border border-border bg-card text-card-foreground px-3 py-1.5',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, ...props }, ref) => (
    <button ref={ref} className={cn(buttonVariants({ variant }), className)} {...props} />
  ),
);
Button.displayName = 'Button';
</file>

<file path="src/components/ui/card.tsx">
import React from 'react';
import { cn } from '@/lib/utils';

export function Card({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('rounded-xl border border-border bg-card text-card-foreground shadow-sm', className)}
      {...props}
    />
  );
}
</file>

<file path="src/components/ui/input.tsx">
import React from 'react';
import { cn } from '@/lib/utils';

export function Input({ className, ...props }: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={cn(
        'flex h-10 w-full rounded-md border border-input bg-card px-3 py-2 text-sm text-foreground',
        className,
      )}
      {...props}
    />
  );
}
</file>

<file path="src/App.tsx">
import React, { useState } from 'react';
import { CheckCircle2, Circle, Plus, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';

interface TodoItem {
  id: number;
  title: string;
  done: boolean;
}

export default function App() {
  const [todos, setTodos] = useState<TodoItem[]>([
    { id: 1, title: 'Review storyboard cuts', done: true },
    { id: 2, title: 'Balance dialogue stems', done: false },
  ]);
  const [draft, setDraft] = useState('');

  const addTodo = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = draft.trim();
    if (!clean) return;
    setTodos((prev) => [...prev, { id: Date.now(), title: clean, done: false }]);
    setDraft('');
  };

  const toggleTodo = (id: number) => {
    setTodos((prev) =>
      prev.map((item) => (item.id === id ? { ...item, done: !item.done } : item)),
    );
  };

  const completedCount = todos.filter((t) => t.done).length;

  return (
    <main className="min-h-screen bg-background text-foreground p-8">
      <div className="mx-auto max-w-xl space-y-6">
        <header className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Sparkles className="h-5 w-5 text-foreground" data-testid="lucide-sparkles" />
            <h1 data-testid="todo-heading" className="text-2xl font-semibold tracking-tight">
              Shadcn Task Studio
            </h1>
          </div>
          <span data-testid="todo-progress" className="text-sm text-muted-foreground">
            {completedCount}/{todos.length} done
          </span>
        </header>

        <Card className="p-5 space-y-4">
          <form onSubmit={addTodo} className="flex gap-2">
            <Input
              data-testid="todo-input"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Add a new task…"
            />
            <Button type="submit" data-testid="todo-add-btn">
              <Plus className="h-4 w-4" />
              Add
            </Button>
          </form>

          <ul data-testid="todo-list" className="space-y-2">
            {todos.map((todo) => (
              <li key={todo.id}>
                <button
                  type="button"
                  data-testid={\`todo-toggle-\${todo.id}\`}
                  onClick={() => toggleTodo(todo.id)}
                  className="flex w-full items-center gap-3 rounded-lg border border-border px-3 py-2.5 text-left"
                >
                  {todo.done ? (
                    <CheckCircle2 className="h-4 w-4" />
                  ) : (
                    <Circle className="h-4 w-4 text-muted-foreground" />
                  )}
                  <span className={todo.done ? 'line-through text-muted-foreground' : ''}>
                    {todo.title}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </main>
  );
}
</file>

Built Shadcn Task Studio with Vite, Tailwind theme tokens, and interactive task state.`;

      const textFrames: string[] = [];
      for (let i = 0; i < fullStreamText.length; i += 140) {
        textFrames.push(
          sseFrame({
            event: {
              kind: 'text',
              text: fullStreamText.slice(i, i + 140),
            },
          }),
        );
      }

      const ssePayload = [
        sseFrame({
          event: {
            kind: 'thinking',
            text: '**Synthesizing Shadcn Todo**\nDesigning accessible Button, Card, and Input primitives with interactive task state.',
          },
        }),
        ...textFrames,
        sseFrame({
          event: {
            kind: 'usage',
            usage: { promptTokens: 510, outputTokens: 240, reasoningTokens: 48 },
          },
          interactionId: null,
        }),
      ].join('');

      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream; charset=utf-8',
        body: ssePayload,
      });
    });

    await page.goto(`http://localhost:${STUDIO_PORT}/prototypes`);

    const signInButton = page.getByRole('button', { name: 'Continue with Google' });
    await expect(signInButton).toBeVisible();
    const authedRequestPromise = page.waitForRequest(
      (req) =>
        req.url().includes('/api/v1/prototypes') && Boolean(req.headers()['authorization']),
    );
    await signInButton.click();

    const pyricAuthDialog = page.locator('dialog[data-pyric-auth]');
    await expect(pyricAuthDialog).toBeVisible();
    await pyricAuthDialog.locator('input[type="email"]').fill('e2e@example.test');
    await pyricAuthDialog.locator('button.submit').click();

    const authedReq = await authedRequestPromise;
    const authHeader = authedReq.headers()['authorization']!;

    // Seed an active Studio Chat "Thread X" before opening Chat so we verify zero-clobber preservation
    const seedThreadRes = await fetch(`http://localhost:${STUDIO_PORT}/api/v1/chat/threads`, {
      method: 'POST',
      headers: {
        authorization: authHeader,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        id: 'thr_launch_x',
        title: 'Thread X — Launch Strategy',
      }),
    });
    expect(seedThreadRes.status).toBe(201);

    await page.keyboard.press('Control+j');
    const switchThreadBtn = page.getByRole('button', { name: 'Switch chat thread' });
    await expect(switchThreadBtn).toBeVisible();
    await switchThreadBtn.click();
    await page.getByRole('menuitem', { name: /Thread X — Launch Strategy/ }).click();
    await expect(switchThreadBtn).toContainText('Thread X — Launch Strategy');

    // Attach a # Studio reference from the /prototypes Hero Launchpad Box
    const promptInput = page.getByTestId('prototype-launchpad-input');
    await expect(promptInput).toBeVisible();
    await page.getByTestId('prototype-launchpad-add-context').click();
    const refOption = page.getByRole('option', { name: /Untitled prototype/ });
    await expect(refOption).toBeVisible();
    await refOption.click();

    await promptInput.fill('Build a todo app that uses shadcn and Vite');
    await page.getByTestId('prototype-launchpad-submit').click();

    await page.waitForURL(/\/prototypes\/pt[A-Za-z0-9_-]+$/);

    // Wait for Vite + Twind + shadcn Todo app to build and render inside the live preview iframe
    const previewIframeEl = page.getByTestId('prototype-preview-iframe');
    await expect(previewIframeEl).toBeVisible({ timeout: 45_000 });

    const previewFrame = page.frameLocator('[data-testid="prototype-preview-iframe"]');
    await expect(previewFrame.getByTestId('todo-heading')).toHaveText('Shadcn Task Studio', {
      timeout: 45_000,
    });
    await expect(previewFrame.locator('body')).not.toContainText('Pretty-print');
    await expect(previewFrame.locator('body')).not.toContainText('Count: 0');
    await expect(previewFrame.locator('svg[data-testid="lucide-sparkles"]')).toBeVisible();

    // Confirm Twind compiled semantic shadcn Tailwind classes (`bg-primary`) into real computed CSS
    const addBtnBg = await previewFrame
      .getByTestId('todo-add-btn')
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(addBtnBg).toBe('rgb(24, 24, 27)');

    // Interact with the live Todo app inside the Vite preview iframe
    await expect(previewFrame.getByTestId('todo-progress')).toHaveText('1/2 done');
    await previewFrame.getByTestId('todo-input').fill('Ship streaming artifact engine');
    await previewFrame.getByTestId('todo-add-btn').click();
    await expect(previewFrame.getByTestId('todo-list')).toContainText(
      'Ship streaming artifact engine',
    );
    await expect(previewFrame.getByTestId('todo-progress')).toHaveText('1/3 done');
    await previewFrame.getByTestId('todo-toggle-2').click();
    await expect(previewFrame.getByTestId('todo-progress')).toHaveText('2/3 done');

    // Verify single-pass direct streaming (`toolUseEnabled === false` and `modelStep === 1`) + forwarded # reference
    expect(modelStep).toBe(1);
    expect(capturedModelRequests[0]?.toolUseEnabled).toBe(false);
    expect(capturedModelRequests[0]?.model).toBe('gemini-3.8-flash');
    const forwardedRefs = (capturedModelRequests[0]?.references ?? []) as Array<{
      kind?: string;
      title?: string;
    }>;
    expect(forwardedRefs).toHaveLength(1);
    expect(forwardedRefs[0]).toMatchObject({
      kind: 'prototype',
      title: 'Untitled prototype',
    });
    const step0Messages = (capturedModelRequests[0]?.messages ?? []) as Array<{
      role: string;
      text?: string;
    }>;
    const step0System = step0Messages.find((m) => m.role === 'system')?.text ?? '';
    expect(step0System).toContain('<workspace_context>');
    expect(step0System).toContain('<prototype_title>');
    expect(step0System).toContain('@twind/core');
    expect(step0System).toContain('src/lib/utils.ts');

    // Wait for assistant summary & persisted turnTrace on POST /api/v1/prototypes/[id]/turns
    await expect(
      page.getByText(
        'Built Shadcn Task Studio with Vite, Tailwind theme tokens, and interactive task state.',
      ),
    ).toBeVisible({ timeout: 15_000 });

    await expect
      .poll(() => persistedTurnResponses.at(-1)?.turn?.status, { timeout: 10_000 })
      .toBe('completed');
    const savedTurn = persistedTurnResponses.at(-1)?.turn;
    expect(savedTurn?.model).toBe('gemini-3.8-flash');
    expect(savedTurn?.turnTrace?.strategyId).toBe('app-builder');
    expect(savedTurn?.turnTrace?.verificationPassed).toBe(true);
    expect(savedTurn?.turnTrace?.repairAttempts).toBe(0);
    expect(savedTurn?.thoughtSummary?.text).toContain(
      'Designing accessible Button, Card, and Input primitives',
    );

    // Verify collapsible complete thoughts + collapsible per-file source details
    const thoughtToggle = page.getByTestId('prototype-thought-toggle');
    await expect(thoughtToggle).toBeVisible();
    await thoughtToggle.click();
    await expect(page.getByTestId('prototype-thought-content')).toContainText(
      'Designing accessible Button, Card, and Input primitives with interactive task state.',
    );

    const appFileRow = page.getByRole('button', { name: /Wrote src\/App\.tsx/ });
    await expect(appFileRow).toBeVisible();
    await appFileRow.click();
    await expect(page.getByTestId('prototype-prompt-thread')).toContainText(
      'export default function App()',
    );

    // Verify # reference chip rendered in Turn 1 user bubble inside unified right-panel Prototype Chat
    await expect(
      page
        .getByTestId('prototype-prompt-thread')
        .locator('[data-reference-kind="prototype"]')
        .first(),
    ).toContainText('Untitled prototype');

    // Type an unsent draft into the prototype composer to verify portal persistence across Peek & Inspector switches
    const protoComposerInput = page.getByTestId('prototype-thread-input');
    await protoComposerInput.fill('Unsent draft survives peek and inspector transitions');

    // Verify right-panel dropdown preserves Studio "Thread X", supports 1-click peek banner, and switches back
    const protoSwitcher = page.getByTestId('prototype-chat-switcher');
    await expect(protoSwitcher).toContainText('Shadcn Task Studio');
    await protoSwitcher.click();
    const activeThreadOption = page.getByTestId('prototype-chat-option-active-thread');
    await expect(activeThreadOption).toContainText('Thread X — Launch Strategy');
    await activeThreadOption.click();

    const peekBanner = page.getByTestId('prototype-peek-banner');
    await expect(peekBanner).toBeVisible();
    await expect(peekBanner).toContainText('Viewing Studio thread');
    await page.getByTestId('prototype-peek-return').click();
    await expect(peekBanner).toHaveCount(0);
    await expect(page.getByTestId('prototype-prompt-thread')).toBeVisible();
    await expect(protoComposerInput).toHaveValue(
      'Unsent draft survives peek and inspector transitions',
    );

    // Verify switching to Prototype details inspector reveals updated #prototype-title-input, then return to Chat without unmounting state
    await page.getByRole('button', { name: 'Switch to inspector' }).click();
    await expect(page.locator('#prototype-title-input')).toHaveValue('Shadcn Task Studio');
    await page.getByRole('button', { name: 'Open chat (⌘J)' }).click();
    await expect(page.getByTestId('prototype-prompt-thread')).toBeVisible();
    await expect(protoComposerInput).toHaveValue(
      'Unsent draft survives peek and inspector transitions',
    );
    await expect(page.getByTestId('prototype-prompt-thread')).toContainText(
      'export default function App()',
    );

    // Navigate away and verify clean disposal + automatic restoration of Studio "Thread X" in the right panel
    await page
      .getByRole('navigation', { name: 'Primary' })
      .getByRole('link', { name: 'Prototypes' })
      .click();
    await page.waitForURL(new RegExp(`http://localhost:${STUDIO_PORT}/prototypes$`));
    await expect(
      page.locator(`iframe[src="http://sandbox.localhost:${RUNTIME_PORT}/sandbox.html"]`),
    ).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Switch chat thread' })).toContainText(
      'Thread X — Launch Strategy',
    );

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
