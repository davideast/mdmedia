import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import type {} from './prefix-runtime-page';

const STUDIO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/**
 * A browser on another device reaches Studio through one origin (Tailscale), so there is no
 * preview origin and the container runs in the page. This serves the real runtime client and
 * runtime server that way, without the rest of Studio.
 */
test.describe('Prototype runtime behind a single-origin proxy', () => {
  let runtime: ChildProcess;
  let proxy: http.Server;
  let origin: string;

  test.beforeAll(async () => {
    const [runtimePort, previewPort] = [await freePort(), await freePort()];
    const script = execFileSync(
      'bun',
      ['build', 'e2e/prefix-runtime-page.ts', '--target=browser', '--define', 'process.env={}'],
      { cwd: STUDIO_DIR, maxBuffer: 32 * 1024 * 1024 },
    );

    runtime = spawn(process.execPath, ['scripts/prototype-runtime-server.mjs'], {
      cwd: STUDIO_DIR,
      stdio: 'ignore',
      env: {
        ...process.env,
        PROTOTYPE_RUNTIME_PORT: String(runtimePort),
        PROTOTYPE_PREVIEW_PORT: String(previewPort),
      },
    });
    await expect
      .poll(() =>
        fetch(`http://127.0.0.1:${runtimePort}/healthz`).then(
          (response) => response.ok,
          () => false,
        ),
      )
      .toBe(true);

    proxy = http.createServer((request, response) => {
      const url = request.url ?? '/';
      if (url.startsWith('/__prototype_runtime')) {
        const upstream = http.request(
          { host: '127.0.0.1', port: runtimePort, path: url, method: request.method },
          (result) => {
            response.writeHead(result.statusCode ?? 502, result.headers);
            result.pipe(response);
          },
        );
        upstream.once('error', () => response.writeHead(502).end());
        request.pipe(upstream);
        return;
      }
      response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      response.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
      if (url === '/page.js') {
        response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script);
      } else if (url === '/') {
        response
          .writeHead(200, { 'Content-Type': 'text/html' })
          .end('<!doctype html><body><script type="module" src="/page.js"></script></body>');
      } else {
        response.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    origin = `http://localhost:${(proxy.address() as net.AddressInfo).port}`;
  });

  test.afterAll(async () => {
    runtime?.kill('SIGTERM');
    proxy?.closeAllConnections();
    await new Promise<void>((resolve) => (proxy ? proxy.close(() => resolve()) : resolve()));
  });

  test('boots, serves the starter app, enforces the host limits, and shuts down', async ({ page }) => {
    await page.goto(origin);
    await page.waitForFunction(() => window.prefixRuntimeTest !== undefined);
    const booted = await page.evaluate(() => window.prefixRuntimeTest!.start());
    expect(new URL(booted.url, origin).origin).toBe(origin);
    expect(booted.url).toContain(`/__preview__/${booted.containerId}/3000/`);

    const preview = page.frameLocator('iframe');
    await expect(preview.getByTestId('prototype-app-title')).toHaveText('Untitled prototype');
    await expect(preview.getByTestId('sse-status-badge')).toHaveText('SSE live');
    await preview.getByTestId('sqlite-item-input').fill('Saved over one origin');
    await preview.getByTestId('sqlite-item-submit').click();
    await expect(preview.getByTestId('sqlite-item-list')).toContainText('Saved over one origin');

    // The egress blocklist comes from the runtime server, not from the page.
    const egress = await page.evaluate(
      (url) => window.prefixRuntimeTest!.requestFromGuest(url),
      `${origin.replace('localhost', '127.0.0.1')}/`,
    );
    expect(egress).toMatch(/EACCES|EPERM|blocked/i);

    expect(await page.evaluate(() => window.prefixRuntimeTest!.stop())).toBe(false);
  });
});
