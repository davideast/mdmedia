#!/usr/bin/env node
/**
 * Companion HTTP servers for Studio Prototypes (cross-origin sandbox host):
 *
 * 1. Sandbox Runtime Host (`http://sandbox.localhost:3102`):
 *    Serves `@inbrowser/node/dist/*` assets + `/sandbox.html` (`installSandboxHost`)
 *    with `COOP: same-origin`, `COEP: require-corp`, `CORP: cross-origin`,
 *    `Cache-Control: no-store`, and Worker CSP on `/kernel.js` & `/process.js`.
 *
 * 2. Per-Origin Guest Preview (`http://{container}-{port}.localhost:3103`):
 *    Serves `@inbrowser/node/dist/preview-origin/` (or a local vendored
 *    `inbrowser-node-preview-origin/` override when present) on wildcard `*.localhost:3103`
 *    hosts per `@inbrowser/node`'s per-origin preview contract:
 *      - `/__inbrowser_preview_sw.js` -> `200 text/javascript; charset=utf-8`
 *      - `/__inbrowser__/bridge.html` -> `200 text/html; charset=utf-8`
 *      - `*`                          -> `503 text/html; charset=utf-8` (`unavailable.html`)
 */

import fs from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const studioDir = path.resolve(__dirname, '..');
const distRoot = path.join(studioDir, 'node_modules', '@inbrowser', 'node', 'dist');
const vendoredPreviewRoot = path.join(studioDir, 'vendor', 'inbrowser-node-preview-origin');
const distPreviewRoot = path.join(distRoot, 'preview-origin');
function resolvePreviewRoot() {
  return fs.existsSync(path.join(vendoredPreviewRoot, '__inbrowser_preview_sw.js'))
    ? vendoredPreviewRoot
    : distPreviewRoot;
}

const bindHost = process.env.PROTOTYPE_BIND_HOST || '127.0.0.1';
const runtimePort = Number(process.env.PROTOTYPE_RUNTIME_PORT || 3102);
const previewPort = Number(process.env.PROTOTYPE_PREVIEW_PORT || 3103);
const disablePreviewOrigin = process.env.PROTOTYPE_DISABLE_PREVIEW_ORIGIN === '1';

const extraAllowedOrigins = (process.env.MDMEDIA_PROTOTYPE_ALLOWED_ORIGINS || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);

const dynamicPorts = [process.env.PORT, process.env.MDMEDIA_PREVIEW_PORT]
  .map((value) => (value ? value.trim() : ''))
  .filter(Boolean);

const allowedParentOrigins = Array.from(
  new Set([
    'http://localhost:3100',
    'http://127.0.0.1:3100',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    ...dynamicPorts.flatMap((port) => [`http://localhost:${port}`, `http://127.0.0.1:${port}`]),
    ...extraAllowedOrigins,
  ]),
);

const WORKER_CSP = "worker-src 'self' blob:; object-src 'none'; base-uri 'none'";

const REGISTRY_OMIT_HEADERS = {
  'https://registry.npmjs.org': [
    'npm-auth-type',
    'npm-command',
    'pacote-integrity',
    'pacote-pkg-id',
    'pacote-req-type',
    'pacote-version',
    'user-agent',
  ],
};

if (!fs.existsSync(path.join(distRoot, 'runtime.js'))) {
  console.error(
    `[prototype-runtime] Missing ${path.join(distRoot, 'runtime.js')}. Run npm --prefix studio install first.`,
  );
  process.exit(1);
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

const contextCompilerWasmUrl = (process.env.PROTOTYPE_CONTEXT_COMPILER_WASM_URL || '').trim();

function buildAsyncContextBlock() {
  if (contextCompilerWasmUrl) {
    return `
      asyncContext: 'experimental',
      contextCompilerWasmURL: ${JSON.stringify(contextCompilerWasmUrl)},`;
  }
  if (fs.existsSync(path.join(distRoot, 'context-esbuild.wasm'))) {
    return `
      asyncContext: 'experimental',`;
  }
  return '';
}

const SKIP_WAITING_LISTENER =
  'self.addEventListener("message", (event) => { if (event.data && event.data.type === "mdmedia:skip-waiting") self.skipWaiting(); });';

let cachedPrefixSw = { key: '', body: '' };

function rewriteModuleSwImports(source, basePrefix = '/__prototype_runtime/') {
  return source.replace(/\b(from|import)\s*(["'])\.\//g, `$1$2${basePrefix}`);
}

async function loadPrefixServiceWorker() {
  const swPath = path.join(distRoot, 'sw.js');
  const stat = await fs.promises.stat(swPath);
  const cacheKey = `${stat.mtimeMs}:${stat.size}`;
  if (cachedPrefixSw.key === cacheKey && cachedPrefixSw.body) {
    return cachedPrefixSw.body;
  }
  const raw = (await readFile(swPath, 'utf8')).replace(/\/\/# sourceMappingURL=.*$/m, '').trim();
  let swBody = raw;
  if (/^\s*import[\s{"']/m.test(raw)) {
    try {
      const { build } = await import('esbuild');
      const result = await build({
        entryPoints: [swPath],
        bundle: true,
        format: 'iife',
        platform: 'browser',
        target: 'es2022',
        minify: true,
        write: false,
      });
      swBody = result.outputFiles[0].text.trim();
    } catch {
      swBody = rewriteModuleSwImports(raw);
    }
  }
  const body = `${swBody}\n${SKIP_WAITING_LISTENER}\n`;
  cachedPrefixSw = { key: cacheKey, body };
  return body;
}

function buildSandboxHtml() {
  const asyncContextBlock = buildAsyncContextBlock();
  const previewBlock = disablePreviewOrigin
    ? ''
    : `
      preview: {
        origin: ${JSON.stringify(`http://{container}-{port}.localhost:${previewPort}`)},
        embedderPolicy: 'require-corp',
      },`;
  return `<!doctype html>
<meta charset="utf-8" />
<script type="module">
  import { installSandboxHost } from '/runtime.js';

  installSandboxHost({
    allowedParentOrigins: ${JSON.stringify(allowedParentOrigins)},
    bootOptions: {${asyncContextBlock}
      assetBaseURL: '/',
      serviceWorker: 'register',
      httpAgentMode: 'fetch',
      httpOmitHeaders: ${JSON.stringify(REGISTRY_OMIT_HEADERS)},
      resources: {
        child: { maxProcesses: 16 },
        filesystem: {
          maxTotalBytes: 268435456,
          maxInodes: 20000,
          maxOpenDescriptors: 1024,
        },
      },
      // Host-enforced egress blocklist (client bootOptions can only narrow, never widen):
      httpBlockedHosts: ['127.0.0.1', 'localhost', '[::1]', '169.254.169.254'],${previewBlock}
    },
  });
</script>
`;
}

function buildProxySandboxHtml() {
  const asyncContextBlock = buildAsyncContextBlock();
  return `<!doctype html>
<meta charset="utf-8" />
<script type="module">
  import { installSandboxHost } from './runtime.js';

  installSandboxHost({
    allowedParentOrigins: [window.location.origin, ...${JSON.stringify(extraAllowedOrigins)}],
    bootOptions: {${asyncContextBlock}
      assetBaseURL: '/__prototype_runtime/',
      serviceWorker: 'existing',
      httpAgentMode: 'fetch',
      httpOmitHeaders: ${JSON.stringify(REGISTRY_OMIT_HEADERS)},
      resources: {
        child: { maxProcesses: 16 },
        filesystem: {
          maxTotalBytes: 268435456,
          maxInodes: 20000,
          maxOpenDescriptors: 1024,
        },
      },
      httpBlockedHosts: ['127.0.0.1', 'localhost', '[::1]', '169.254.169.254'],
    },
  });
</script>
`;
}

const sandboxHtml = buildSandboxHtml();
const proxySandboxHtml = buildProxySandboxHtml();

const runtimeServer = http.createServer(async (req, res) => {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Service-Worker-Allowed', '/');
  res.setHeader('Cache-Control', 'no-store');

  try {
    const rawPathname = decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname);
    const pathname = rawPathname.startsWith('/__prototype_runtime/')
      ? rawPathname.slice('/__prototype_runtime'.length)
      : rawPathname === '/__prototype_runtime'
        ? '/'
        : rawPathname;

    if (pathname === '/kernel.js' || pathname === '/process.js') {
      res.setHeader('Content-Security-Policy', WORKER_CSP);
    }

    if (pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, runtimePort, previewPort }));
      return;
    }

    if (
      pathname === '/' ||
      pathname === '/sandbox.html' ||
      pathname === '/__inbrowser_sandbox__.html' ||
      pathname === '/host.html'
    ) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(sandboxHtml);
      return;
    }

    if (pathname === '/proxy-sandbox.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(proxySandboxHtml);
      return;
    }

    if (pathname === '/__prototype_runtime_sw.js') {
      const swBody = await loadPrefixServiceWorker();
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(swBody);
      return;
    }

    const filename = path.resolve(distRoot, '.' + pathname);
    if (!filename.startsWith(distRoot + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Forbidden');
      return;
    }

    const stat = await fs.promises.stat(filename);
    if (!stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }

    const data = await readFile(filename);
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[path.extname(filename)] || 'application/octet-stream',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
  }
});

const PREVIEW_ROUTES = {
  '/__inbrowser_preview_sw.js': ['__inbrowser_preview_sw.js', 'text/javascript; charset=utf-8', 200],
  '/__inbrowser__/bridge.html': ['__inbrowser__/bridge.html', 'text/html; charset=utf-8', 200],
};

const previewServer = http.createServer(async (req, res) => {
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'no-store');

  try {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    const [file, contentType, status] = PREVIEW_ROUTES[pathname] ?? [
      '__inbrowser__/unavailable.html',
      'text/html; charset=utf-8',
      503,
    ];
    const data = await readFile(path.join(resolvePreviewRoot(), file));
    res.writeHead(status, { 'Content-Type': contentType });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
  }
});

runtimeServer.on('error', (error) => {
  console.error(`[prototype-runtime] Sandbox runtime server (${runtimePort}): ${error.message}`);
  process.exit(1);
});

previewServer.on('error', (error) => {
  console.error(`[prototype-runtime] Preview origin server (${previewPort}): ${error.message}`);
  process.exit(1);
});

runtimeServer.listen(runtimePort, bindHost, () => {
  console.log(
    `[prototype-runtime] Sandbox host listening on http://sandbox.localhost:${runtimePort}/sandbox.html`,
  );
});

if (!disablePreviewOrigin) {
  previewServer.listen(previewPort, bindHost, () => {
    console.log(
      `[prototype-runtime] Preview origins listening on http://{container}-{port}.localhost:${previewPort}`,
    );
  });
}

function shutdown() {
  runtimeServer.close();
  if (!disablePreviewOrigin) {
    previewServer.close();
  }
  process.exit(0);
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
