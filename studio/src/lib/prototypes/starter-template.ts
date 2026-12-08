import type { FilesystemSnapshot, SnapshotEntry } from '@inbrowser/node';
import type { PrototypeTemplateId } from '../prototype';
import { parseFilesystemSnapshot } from './protocol';
import { VITE_REACT_PACKAGE_LOCK_JSON } from './vite-react-lockfile';

export const NODE_SQLITE_TEMPLATE_ID = 'node-sqlite' as const;
export const VITE_REACT_TEMPLATE_ID = 'vite-react' as const;
export const DEFAULT_PROTOTYPE_TEMPLATE_ID: PrototypeTemplateId = NODE_SQLITE_TEMPLATE_ID;

export const VITE_REACT_ENTRY_PORT = 3000;
export const NODE_SQLITE_DEFAULT_FILE = '/workspace/src/app-config.json';
export const VITE_REACT_DEFAULT_FILE = '/workspace/src/App.tsx';
export const DEFAULT_PROTOTYPE_FILE = NODE_SQLITE_DEFAULT_FILE;
export const VITE_REACT_STARTER_PLACEHOLDER_MARKER =
  'data-studio-starter-placeholder="vite-react"';
export const NODE_SQLITE_STARTER_PLACEHOLDER_MARKER =
  'Boot isolated in-browser Node server';

const VITE_REACT_PROMPT_PATTERN =
  /\b(?:vite|react|shadcn|tailwind|tailwindcss|radix|tsx|jsx)\b/i;

export function inferPrototypeTemplateFromPrompt(
  prompt: string | null | undefined,
): PrototypeTemplateId {
  if (typeof prompt === 'string' && VITE_REACT_PROMPT_PATTERN.test(prompt)) {
    return VITE_REACT_TEMPLATE_ID;
  }
  return DEFAULT_PROTOTYPE_TEMPLATE_ID;
}

export interface WorkspaceServerPlan {
  kind: 'node' | 'vite';
  command: 'node' | 'sh';
  args: string[];
  requiresInstall: boolean;
  defaultFile: string;
  label: string;
}

export function resolveWorkspaceServerPlan(
  packageJsonRaw: string | null,
  filePaths: readonly string[],
): WorkspaceServerPlan {
  let depNames: string[] = [];
  if (packageJsonRaw) {
    try {
      const parsed = JSON.parse(packageJsonRaw) as {
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      };
      depNames = [
        ...Object.keys(parsed.dependencies ?? {}),
        ...Object.keys(parsed.devDependencies ?? {}),
      ];
    } catch {
      depNames = [];
    }
  }

  const requiresInstall = depNames.length > 0;
  if (depNames.includes('vite')) {
    return {
      kind: 'vite',
      command: 'node',
      args: ['/workspace/node_modules/vite/bin/vite.js'],
      requiresInstall: true,
      defaultFile: filePaths.includes(VITE_REACT_DEFAULT_FILE)
        ? VITE_REACT_DEFAULT_FILE
        : (filePaths[0] ?? VITE_REACT_DEFAULT_FILE),
      label: 'Vite dev server',
    };
  }

  const serverEntry = filePaths.includes('/workspace/server.mjs')
    ? 'server.mjs'
    : filePaths.includes('/workspace/server.js')
      ? 'server.js'
      : 'index.js';
  const defaultFile = filePaths.includes(NODE_SQLITE_DEFAULT_FILE)
    ? NODE_SQLITE_DEFAULT_FILE
    : filePaths.includes(`/workspace/${serverEntry}`)
      ? `/workspace/${serverEntry}`
      : (filePaths[0] ?? NODE_SQLITE_DEFAULT_FILE);

  return {
    kind: 'node',
    command: 'node',
    args: [serverEntry],
    requiresInstall,
    defaultFile,
    label: 'Node HTTP server',
  };
}

export function resolvePreviewRequestOptions(
  mode: 'origin' | 'prefix',
  serverKind: WorkspaceServerPlan['kind'],
): { requestPath?: 'preserve'; webSocket: true } {
  if (mode === 'prefix' && serverKind === 'vite') {
    return { requestPath: 'preserve', webSocket: true };
  }
  return { webSocket: true };
}

function escapeHtmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function escapeJsxText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('{', '&#123;')
    .replaceAll('}', '&#125;');
}

export const PREVIEW_ERROR_BRIDGE_INLINE_SCRIPT = `<script>
      (function () {
        var __defProp = Object.defineProperty;
        var __defProps = Object.defineProperties;
        var __getOwnPropDescs = Object.getOwnPropertyDescriptors;
        var __getOwnPropSymbols = Object.getOwnPropertySymbols;
        var __hasOwnProp = Object.prototype.hasOwnProperty;
        var __propIsEnum = Object.prototype.propertyIsEnumerable;
        var __defNormalProp = function (obj, key, value) {
          return key in obj
            ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value: value })
            : (obj[key] = value);
        };
        if (typeof window.__spreadValues !== 'function') {
          window.__spreadValues = function (a, b) {
            for (var prop in (b || (b = {}))) {
              if (__hasOwnProp.call(b, prop)) __defNormalProp(a, prop, b[prop]);
            }
            if (__getOwnPropSymbols) {
              var syms = __getOwnPropSymbols(b);
              for (var i = 0; i < syms.length; i++) {
                if (__propIsEnum.call(b, syms[i])) __defNormalProp(a, syms[i], b[syms[i]]);
              }
            }
            return a;
          };
        }
        if (typeof window.__spreadProps !== 'function') {
          window.__spreadProps = function (a, b) {
            return __defProps(a, __getOwnPropDescs(b));
          };
        }
        if (!window.__mdmediaPreviewErrorBridgeInstalled) {
          window.__mdmediaPreviewErrorBridgeInstalled = true;
          function report(message) {
            if (!message || window.parent === window) return;
            try {
              window.parent.postMessage(
                { channel: 'mdmedia.prototype-preview-error', message: String(message).slice(0, 2000) },
                '*',
              );
            } catch {}
          }
          window.addEventListener('error', function (ev) {
            report(ev && (ev.error && ev.error.stack ? ev.error.stack : ev.message));
          });
          window.addEventListener('unhandledrejection', function (ev) {
            var reason = ev && ev.reason;
            report(reason && reason.stack ? reason.stack : String(reason || 'Unhandled promise rejection'));
          });
          if (typeof MutationObserver === 'function') {
            var observer = new MutationObserver(function () {
              var overlay = document.querySelector('vite-error-overlay');
              if (!overlay) return;
              var text = overlay.shadowRoot ? overlay.shadowRoot.textContent : overlay.textContent;
              if (text && text.trim()) report('[vite-overlay] ' + text.trim());
            });
            observer.observe(document.documentElement, { childList: true, subtree: true });
          }
        }
        if (!window.__mdmediaPreviewProbeInstalled) {
          window.__mdmediaPreviewProbeInstalled = true;
          window.addEventListener('message', function (ev) {
            var data = ev && ev.data;
            if (!data || data.channel !== 'mdmedia.prototype-preview-probe' || !data.requestId) return;
            fetch(String(data.path || './'), { cache: 'no-store' })
              .then(function (res) {
                if (res.status >= 500) {
                  return res.text().then(function (txt) {
                    return { status: res.status, body: String(txt || '').slice(0, 1200) };
                  });
                }
                return { status: res.status, body: '' };
              })
              .catch(function () {
                return { status: 0, body: '' };
              })
              .then(function (out) {
                if (window.parent && window.parent !== window) {
                  window.parent.postMessage(
                    {
                      channel: 'mdmedia.prototype-preview-probe-result',
                      requestId: data.requestId,
                      status: out.status,
                      body: out.body,
                    },
                    '*',
                  );
                }
              });
          });
        }
      })();
    </script>`;

export function ensurePreviewErrorBridgeInHtml(relPath: string, html: string): string {
  const normalized = relPath.replace(/^\/workspace\/+/, '').replace(/^\/+/, '');
  if (normalized !== 'index.html' && normalized !== 'public/index.html') {
    return html;
  }
  if (html.includes('__mdmediaPreviewErrorBridgeInstalled')) {
    return html;
  }
  const headMatch = /<head(?:\s[^>]*)?>/i.exec(html);
  if (headMatch) {
    const insertIdx = headMatch.index + headMatch[0].length;
    return `${html.slice(0, insertIdx)}\n    ${PREVIEW_ERROR_BRIDGE_INLINE_SCRIPT}${html.slice(insertIdx)}`;
  }
  const doctypeMatch = /<!doctype[^>]*>/i.exec(html);
  if (doctypeMatch) {
    const insertIdx = doctypeMatch.index + doctypeMatch[0].length;
    return `${html.slice(0, insertIdx)}\n${PREVIEW_ERROR_BRIDGE_INLINE_SCRIPT}${html.slice(insertIdx)}`;
  }
  return `${PREVIEW_ERROR_BRIDGE_INLINE_SCRIPT}\n${html}`;
}

export function stripPreviewErrorBridgeFromHtml(relPath: string, html: string): string {
  const normalized = relPath.replace(/^\/workspace\/+/, '').replace(/^\/+/, '');
  if (normalized !== 'index.html' && normalized !== 'public/index.html') {
    return html;
  }
  if (!html.includes('__mdmediaPreviewErrorBridgeInstalled')) {
    return html;
  }
  const idx = html.indexOf(PREVIEW_ERROR_BRIDGE_INLINE_SCRIPT);
  if (idx === -1) {
    return html;
  }
  let lineStart = idx;
  while (lineStart > 0 && (html[lineStart - 1] === ' ' || html[lineStart - 1] === '\t')) {
    lineStart -= 1;
  }
  if (lineStart > 0 && html[lineStart - 1] === '\n') {
    let start = lineStart - 1;
    if (start > 0 && html[start - 1] === '\r') {
      start -= 1;
    }
    return html.slice(0, start) + html.slice(idx + PREVIEW_ERROR_BRIDGE_INLINE_SCRIPT.length);
  }
  let end = idx + PREVIEW_ERROR_BRIDGE_INLINE_SCRIPT.length;
  if (html[end] === '\r') end += 1;
  if (html[end] === '\n') end += 1;
  return html.slice(0, idx) + html.slice(end);
}

export function buildNodeSqliteStarterFiles(
  title = 'Untitled prototype',
): Record<string, string> {
  const cleanTitle = title.trim() || 'Untitled prototype';
  const safeHtmlTitle = escapeHtmlText(cleanTitle);

  const packageJson = `${JSON.stringify(
    {
      name: 'studio-prototype',
      private: true,
      type: 'module',
      scripts: {
        start: 'node server.mjs',
      },
      dependencies: {},
      devDependencies: {},
    },
    null,
    2,
  )}\n`;

  const appConfigJson = `${JSON.stringify(
    {
      title: cleanTitle,
      subtitle:
        'Live in-browser Node HTTP server backed by node:sqlite (DatabaseSync) and unbuffered SSE.',
      badge: 'Studio Prototype',
      placeholder: 'Add a live SQLite cue or task…',
    },
    null,
    2,
  )}\n`;

  const storeMjs = `import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(':memory:');

db.exec(\`
  CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    label TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
\`);

const existing = db.prepare('SELECT COUNT(*) AS count FROM items').get();
if (Number(existing?.count ?? 0) === 0) {
  const seed = db.prepare('INSERT INTO items (label, done, created_at) VALUES (?, ?, ?)');
  const now = new Date().toISOString();
  seed.run('${NODE_SQLITE_STARTER_PLACEHOLDER_MARKER}', 1, now);
  seed.run('Query in-memory node:sqlite DatabaseSync table', 0, now);
  seed.run('Stream live updates over unbuffered EventSource SSE', 0, now);
}

export function getSqliteVersion() {
  const row = db.prepare('SELECT sqlite_version() AS version').get();
  return String(row?.version ?? '3.0.0');
}

export function listItems() {
  const rows = db.prepare('SELECT id, label, done, created_at FROM items ORDER BY id ASC').all();
  return rows.map((row) => ({
    id: Number(row.id),
    label: String(row.label),
    done: Boolean(row.done),
    createdAt: String(row.created_at),
  }));
}

export function addItem(label) {
  const cleaned = String(label ?? '').trim().slice(0, 240);
  if (!cleaned) {
    throw new Error('Label is required.');
  }
  const now = new Date().toISOString();
  const result = db
    .prepare('INSERT INTO items (label, done, created_at) VALUES (?, 0, ?)')
    .run(cleaned, now);
  return {
    id: Number(result.lastInsertRowid),
    label: cleaned,
    done: false,
    createdAt: now,
  };
}

export function toggleItem(id) {
  const numericId = Number(id);
  if (!Number.isInteger(numericId) || numericId <= 0) {
    throw new Error('Valid item id is required.');
  }
  db.prepare('UPDATE items SET done = CASE WHEN done = 1 THEN 0 ELSE 1 END WHERE id = ?').run(
    numericId,
  );
  return listItems();
}
`;

  const serverMjs = `import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { addItem, getSqliteVersion, listItems, toggleItem } from './src/store.mjs';

const PORT = Number(process.env.PORT || ${VITE_REACT_ENTRY_PORT});
const HOST = '127.0.0.1';
const ROOT_DIR = process.cwd();
const CONFIG_PATH = path.join(ROOT_DIR, 'src/app-config.json');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const sseClients = new Set();

function readAppConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title : '${cleanTitle.replaceAll("'", "\\'")}',
      subtitle:
        typeof parsed.subtitle === 'string'
          ? parsed.subtitle
          : 'Live in-browser Node HTTP + node:sqlite + SSE workspace.',
      badge: typeof parsed.badge === 'string' ? parsed.badge : 'Studio Prototype',
      placeholder:
        typeof parsed.placeholder === 'string' ? parsed.placeholder : 'Add a live SQLite item…',
    };
  } catch {
    return {
      title: '${cleanTitle.replaceAll("'", "\\'")}',
      subtitle: 'Live in-browser Node HTTP + node:sqlite + SSE workspace.',
      badge: 'Studio Prototype',
      placeholder: 'Add a live SQLite item…',
    };
  }
}

function buildStatePayload() {
  return {
    config: readAppConfig(),
    sqliteVersion: getSqliteVersion(),
    items: listItems(),
  };
}

function sendSseEvent(res, eventName, data) {
  res.write(\`event: \${eventName}\\ndata: \${JSON.stringify(data)}\\n\\n\`);
}

function broadcastSse(eventName, data) {
  for (const client of sseClients) {
    try {
      sendSseEvent(client, eventName, data);
    } catch {
      sseClients.delete(client);
    }
  }
}

let watchDebounce = null;
function scheduleBroadcast() {
  clearTimeout(watchDebounce);
  watchDebounce = setTimeout(() => {
    broadcastSse('state', buildStatePayload());
  }, 40);
}

try {
  fs.watch(path.join(ROOT_DIR, 'src'), () => scheduleBroadcast());
} catch {
  // Optional if directory watcher is unavailable
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const STATIC_MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function tryServePublicAsset(res, pathname) {
  const stripped = pathname.startsWith('/public/')
    ? pathname.slice('/public/'.length)
    : pathname.replace(/^\\/+/, '');
  if (!stripped || stripped === 'index.html') return false;
  const target = path.resolve(PUBLIC_DIR, stripped);
  if (!target.startsWith(PUBLIC_DIR + path.sep)) return false;
  try {
    const stat = fs.statSync(target);
    if (!stat.isFile()) return false;
    const ext = path.extname(target).toLowerCase();
    const contentType = STATIC_MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
    });
    res.end(fs.readFileSync(target));
    return true;
  } catch {
    return false;
  }
}

function normalizeRequestPath(rawPathname) {
  let pathname = rawPathname || '/';
  const configuredBase = (process.env.PREVIEW_BASE || '').replace(/\\/+$/, '');
  if (configuredBase && configuredBase !== '/' && pathname.startsWith(configuredBase)) {
    pathname = pathname.slice(configuredBase.length) || '/';
  }
  pathname = pathname.replace(/^\\/__preview__\\/[^/]+\\/\\d+(?=\\/|$)/, '') || '/';
  return pathname.startsWith('/') ? pathname : \`/\${pathname}\`;
}

function serveIndexHtml(res) {
  try {
    const template = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
    const config = readAppConfig();
    const rendered = template
      .replaceAll('{{APP_TITLE}}', config.title.replaceAll('<', '&lt;').replaceAll('>', '&gt;'))
      .replaceAll('{{APP_SUBTITLE}}', config.subtitle.replaceAll('<', '&lt;').replaceAll('>', '&gt;'))
      .replaceAll('{{APP_BADGE}}', config.badge.replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(rendered);
  } catch (err) {
    res.writeHead(500, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(\`<!doctype html><meta charset="utf-8"><pre>\${String(err?.message || err).replaceAll('<', '&lt;')}</pre>\`);
  }
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', \`http://\${req.headers.host || 'localhost'}\`);
  const pathname = normalizeRequestPath(reqUrl.pathname);

  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    serveIndexHtml(res);
    return;
  }

  if (req.method === 'GET' && !pathname.startsWith('/api/') && pathname !== '/events') {
    if (tryServePublicAsset(res, pathname)) {
      return;
    }
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    sendJson(res, 200, buildStatePayload());
    return;
  }

  if (req.method === 'GET' && pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }
    sseClients.add(res);
    sendSseEvent(res, 'state', buildStatePayload());
    req.on('close', () => {
      sseClients.delete(res);
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/items/toggle') {
    try {
      const body = await readJsonBody(req);
      toggleItem(body.id);
      const nextState = buildStatePayload();
      broadcastSse('state', nextState);
      sendJson(res, 200, nextState);
    } catch (err) {
      sendJson(res, 400, { error: String(err?.message || err) });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/items') {
    try {
      const body = await readJsonBody(req);
      const created = addItem(body.label);
      const nextState = buildStatePayload();
      broadcastSse('state', nextState);
      sendJson(res, 201, { item: created, state: nextState });
    } catch (err) {
      sendJson(res, 400, { error: String(err?.message || err) });
    }
    return;
  }

  if (req.method === 'GET' && !pathname.startsWith('/api/')) {
    if (path.extname(pathname)) {
      res.writeHead(404, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end('Not found');
      return;
    }
    serveIndexHtml(res);
    return;
  }

  sendJson(res, 404, { error: 'Route not found' });
});

server.listen(PORT, HOST, () => {
  console.log(\`[prototype] Node HTTP + SQLite server listening on http://\${HOST}:\${PORT}\`);
});
`;

  const indexHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${safeHtmlTitle}</title>
    <link rel="stylesheet" href="./styles.css" />
    ${PREVIEW_ERROR_BRIDGE_INLINE_SCRIPT}
  </head>
  <body>
    <main class="prototype-shell">
      <header class="prototype-header">
        <div class="badge-row">
          <span id="app-badge" class="pill pill-eyebrow">{{APP_BADGE}}</span>
          <span id="sqlite-badge" class="pill" data-testid="sqlite-version-badge">SQLite loading…</span>
          <span id="sse-badge" class="pill pill-muted" data-testid="sse-status-badge">Connecting SSE…</span>
        </div>
        <h1 id="app-title" data-testid="prototype-app-title">{{APP_TITLE}}</h1>
        <p id="app-subtitle" class="prototype-subtitle">{{APP_SUBTITLE}}</p>
      </header>

      <section class="prototype-card" aria-label="SQLite live checklist" data-driver="checklist.section">
        <form
          id="item-form"
          class="item-form"
          data-driver="checklist.form"
          data-driver-intent="Creates a new SQLite checklist row"
        >
          <input
            id="item-input"
            data-testid="sqlite-item-input"
            data-driver="checklist.input"
            data-driver-intent="Sets the label for the next SQLite checklist row"
            aria-label="New SQLite item label"
            type="text"
            autocomplete="off"
            placeholder="Add a live SQLite cue or task…"
          />
          <button
            id="item-submit"
            data-testid="sqlite-item-submit"
            data-driver="checklist.submit"
            data-driver-intent="Appends the new item to SQLite and broadcasts over SSE"
            type="submit"
          >
            Add row
          </button>
        </form>
        <ul id="item-list" data-testid="sqlite-item-list" data-driver="checklist.list" class="item-list"></ul>
      </section>
    </main>
    <script type="module" src="./client.js"></script>
  </body>
</html>
`;

  const clientJs = `const titleEl = document.getElementById('app-title');
const subtitleEl = document.getElementById('app-subtitle');
const badgeEl = document.getElementById('app-badge');
const sqliteBadgeEl = document.getElementById('sqlite-badge');
const sseBadgeEl = document.getElementById('sse-badge');
const formEl = document.getElementById('item-form');
const inputEl = document.getElementById('item-input');
const listEl = document.getElementById('item-list');

function renderState(state) {
  if (!state || typeof state !== 'object') return;
  if (state.config) {
    if (titleEl && state.config.title) {
      titleEl.textContent = state.config.title;
      document.title = state.config.title;
    }
    if (subtitleEl && typeof state.config.subtitle === 'string') {
      subtitleEl.textContent = state.config.subtitle;
    }
    if (badgeEl && state.config.badge) {
      badgeEl.textContent = state.config.badge;
    }
    if (inputEl && state.config.placeholder) {
      inputEl.placeholder = state.config.placeholder;
    }
  }
  if (sqliteBadgeEl && state.sqliteVersion) {
    sqliteBadgeEl.textContent = \`SQLite \${state.sqliteVersion}\`;
  }
  if (listEl && Array.isArray(state.items)) {
    listEl.replaceChildren(
      ...state.items.map((item) => {
        const li = document.createElement('li');
        li.className = item.done ? 'item-row is-done' : 'item-row';
        li.dataset.driver = 'checklist.row';

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'item-toggle';
        btn.dataset.driver = 'checklist.toggle';
        btn.dataset.driverIntent = 'Toggles completion state for this SQLite checklist row';
        btn.setAttribute('aria-label', \`Toggle \${item.label}\`);
        btn.setAttribute('aria-pressed', item.done ? 'true' : 'false');
        btn.textContent = item.done ? '✓' : '';
        btn.addEventListener('click', () => {
          void fetch('./api/items/toggle', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: item.id }),
          })
            .then((res) => (res.ok ? res.json() : null))
            .then((next) => {
              if (next) renderState(next);
            });
        });

        const span = document.createElement('span');
        span.className = 'item-label';
        span.textContent = item.label;

        li.append(btn, span);
        return li;
      }),
    );
  }
}

fetch('./api/state')
  .then((res) => (res.ok ? res.json() : null))
  .then((initial) => {
    if (initial) renderState(initial);
  })
  .catch(() => {});

const events = new EventSource('./events');
events.addEventListener('open', () => {
  if (sseBadgeEl) {
    sseBadgeEl.textContent = 'SSE live';
    sseBadgeEl.classList.remove('pill-muted');
    sseBadgeEl.classList.add('pill-live');
  }
});
events.addEventListener('state', (ev) => {
  try {
    renderState(JSON.parse(ev.data));
    if (sseBadgeEl) {
      sseBadgeEl.textContent = 'SSE live';
      sseBadgeEl.classList.remove('pill-muted');
      sseBadgeEl.classList.add('pill-live');
    }
  } catch {}
});
events.addEventListener('reload', () => {
  window.location.reload();
});
events.addEventListener('error', () => {
  if (sseBadgeEl) {
    sseBadgeEl.textContent = 'Reconnecting…';
    sseBadgeEl.classList.remove('pill-live');
    sseBadgeEl.classList.add('pill-muted');
  }
});

if (formEl && inputEl) {
  formEl.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const label = inputEl.value.trim();
    if (!label) return;
    inputEl.value = '';
    void fetch('./api/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label }),
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload) => {
        if (payload && payload.state) renderState(payload.state);
      });
  });
}
`;

  const stylesCss = `:root {
  color-scheme: light;
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  background: #fafafa;
  color: #141414;
}

.prototype-shell {
  max-width: 44rem;
  margin: 0 auto;
  padding: 3rem 1.5rem;
  display: grid;
  gap: 1.5rem;
}

.badge-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.75rem;
}

.pill {
  display: inline-flex;
  align-items: center;
  border-radius: 9999px;
  padding: 0.2rem 0.65rem;
  font-size: 0.72rem;
  font-weight: 600;
  letter-spacing: 0.02em;
  border: 1px solid #e2e2e2;
  background: #ffffff;
  color: #262626;
}

.pill-eyebrow {
  text-transform: uppercase;
  letter-spacing: 0.07em;
  color: #525252;
}

.pill-live {
  border-color: #bbf7d0;
  background: #f0fdf4;
  color: #166534;
}

.pill-muted {
  color: #737373;
}

.prototype-header h1 {
  margin: 0;
  font-size: 2rem;
  line-height: 1.15;
  letter-spacing: -0.02em;
}

.prototype-subtitle {
  margin: 0.65rem 0 0;
  font-size: 0.95rem;
  line-height: 1.5;
  color: #525252;
}

.prototype-card {
  padding: 1.25rem;
  border: 1px solid #e5e5e5;
  border-radius: 0.85rem;
  background: #ffffff;
  display: grid;
  gap: 1rem;
}

.item-form {
  display: flex;
  gap: 0.5rem;
}

.item-form input {
  flex: 1;
  border: 1px solid #d4d4d4;
  border-radius: 0.55rem;
  padding: 0.55rem 0.75rem;
  font-size: 0.9rem;
  background: #fafafa;
  color: #141414;
}

.item-form input:focus {
  outline: 2px solid #141414;
  outline-offset: -1px;
  background: #ffffff;
}

.item-form button {
  appearance: none;
  border: 1px solid #141414;
  border-radius: 0.55rem;
  background: #141414;
  color: #ffffff;
  padding: 0.55rem 0.95rem;
  font-size: 0.85rem;
  font-weight: 600;
  cursor: pointer;
}

.item-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 0.45rem;
}

.item-row {
  display: flex;
  align-items: center;
  gap: 0.65rem;
  padding: 0.55rem 0.65rem;
  border: 1px solid #efefef;
  border-radius: 0.55rem;
  background: #fcfcfc;
}

.item-row.is-done .item-label {
  text-decoration: line-through;
  color: #8a8a8a;
}

.item-toggle {
  width: 1.3rem;
  height: 1.3rem;
  border-radius: 0.35rem;
  border: 1px solid #a3a3a3;
  background: #ffffff;
  color: #141414;
  font-size: 0.75rem;
  font-weight: 700;
  display: inline-grid;
  place-items: center;
  cursor: pointer;
  padding: 0;
}

.item-row.is-done .item-toggle {
  border-color: #141414;
  background: #141414;
  color: #ffffff;
}

.item-label {
  font-size: 0.9rem;
  line-height: 1.4;
}
`;

  return {
    '/workspace/package.json': packageJson,
    '/workspace/src/app-config.json': appConfigJson,
    '/workspace/src/store.mjs': storeMjs,
    '/workspace/server.mjs': serverMjs,
    '/workspace/public/index.html': indexHtml,
    '/workspace/public/client.js': clientJs,
    '/workspace/public/styles.css': stylesCss,
  };
}

export function buildViteReactStarterFiles(title = 'Untitled prototype'): Record<string, string> {
  const safeTitle = escapeJsxText(title.trim() || 'Untitled prototype');
  const packageJson = `${JSON.stringify(
    {
      name: 'studio-prototype',
      private: true,
      type: 'module',
      scripts: {
        dev: 'vite',
        build: 'vite build',
      },
      dependencies: {
        '@twind/core': '1.1.3',
        '@twind/preset-tailwind': '1.1.4',
        'class-variance-authority': '0.7.1',
        clsx: '2.1.1',
        'lucide-react': '0.544.0',
        react: '19.3.0',
        'react-dom': '19.3.0',
        'tailwind-merge': '3.0.2',
      },
      devDependencies: {
        '@vitejs/plugin-react': '5.2.0',
        vite: '7.3.6',
      },
      overrides: {
        rollup: 'npm:@rollup/wasm-node@4.63.1',
        esbuild: 'npm:esbuild-wasm@0.28.2',
      },
    },
    null,
    2,
  )}\n`;

  const viteConfig = `import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const rootSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'src');

export default defineConfig({
  base: process.env.PREVIEW_BASE || '/',
  plugins: [react()],
  resolve: {
    alias: {
      '@': rootSrc,
    },
  },
  server: {
    host: '127.0.0.1',
    port: Number(process.env.PORT || ${VITE_REACT_ENTRY_PORT}),
    strictPort: true,
    allowedHosts: true,
  },
});
`;

  const indexHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${safeTitle}</title>
    ${PREVIEW_ERROR_BRIDGE_INLINE_SCRIPT}
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`;

  const utilsTs = `import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
`;

  const studioTs = `/**
 * Typed convenience wrapper around the Studio preview runtime global
 * (\`window.studio\`). The global is injected directly into every preview,
 * so prototypes may also call \`window.studio.ai\`, \`window.studio.rpc\`,
 * and \`window.studio.state\` without importing this file.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export type StudioAiModel =
  | 'gemini-4-hydrogen'
  | 'gemini-3.5-flash-lite'
  | 'gemini-4-neon';

export interface StudioAiGenerateOptions {
  prompt: string;
  system?: string;
  json?: boolean;
  model?: StudioAiModel;
}

export interface StudioAiGenerateResult {
  text: string;
  model: StudioAiModel;
}

export interface StudioRpcParamProperty {
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'null' | 'array' | 'object';
  description?: string;
  enum?: readonly (string | number | boolean | null)[];
}

export interface StudioRpcParamsSchema {
  type: 'object';
  properties?: Record<string, StudioRpcParamProperty>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface StudioRpcMethodMeta {
  description: string;
  params?: StudioRpcParamsSchema;
}

export type StudioRpcHandler<TParams = Record<string, unknown>, TResult = unknown> = (
  params: TParams,
) => TResult | Promise<TResult>;

export interface StudioStateMeta {
  version: number;
  updatedBy: 'prototype' | 'api';
  updatedAt?: number;
  deleted?: boolean;
}

export interface StudioStateSetOptions {
  ifVersion?: number;
}

export interface StudioStateSetResult {
  version: number;
  updatedAt: number;
  updatedBy: 'prototype' | 'api';
}

export interface StudioPreviewGlobal {
  ai?: {
    generate(options: StudioAiGenerateOptions): Promise<StudioAiGenerateResult>;
  };
  rpc?: {
    register<TParams = Record<string, unknown>, TResult = unknown>(
      name: string,
      meta: StudioRpcMethodMeta,
      handler: StudioRpcHandler<TParams, TResult>,
    ): () => void;
    unregister(name: string): boolean;
  };
  state?: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    set(
      key: string,
      value: unknown,
      options?: StudioStateSetOptions,
    ): Promise<StudioStateSetResult>;
    delete(key: string): Promise<void>;
    subscribe<T = unknown>(
      key: string,
      callback: (value: T | undefined, meta: StudioStateMeta) => void,
    ): () => void;
  };
}

declare global {
  interface Window {
    studio?: StudioPreviewGlobal;
  }
}

export function generateText(
  options: StudioAiGenerateOptions,
): Promise<StudioAiGenerateResult> {
  const ai = typeof window !== 'undefined' ? window.studio?.ai : undefined;
  if (!ai || typeof ai.generate !== 'function') {
    return Promise.reject(
      new Error('Inference works only in the Studio preview.'),
    );
  }
  return ai.generate(options);
}

export function registerRpcMethod<TParams = Record<string, unknown>, TResult = unknown>(
  name: string,
  meta: StudioRpcMethodMeta,
  handler: StudioRpcHandler<TParams, TResult>,
): () => void {
  const rpc = typeof window !== 'undefined' ? window.studio?.rpc : undefined;
  if (!rpc || typeof rpc.register !== 'function') {
    return () => {};
  }
  return rpc.register(name, meta, handler);
}

export function unregisterRpcMethod(name: string): boolean {
  const rpc = typeof window !== 'undefined' ? window.studio?.rpc : undefined;
  if (!rpc || typeof rpc.unregister !== 'function') {
    return false;
  }
  return rpc.unregister(name);
}

export function getStudioState<T = unknown>(key: string): Promise<T | undefined> {
  const state = typeof window !== 'undefined' ? window.studio?.state : undefined;
  if (!state || typeof state.get !== 'function') {
    return Promise.reject(new Error('State works only in the Studio preview.'));
  }
  return state.get<T>(key);
}

export function setStudioState(
  key: string,
  value: unknown,
  options?: StudioStateSetOptions,
): Promise<StudioStateSetResult> {
  const state = typeof window !== 'undefined' ? window.studio?.state : undefined;
  if (!state || typeof state.set !== 'function') {
    return Promise.reject(new Error('State works only in the Studio preview.'));
  }
  return state.set(key, value, options);
}

export function deleteStudioState(key: string): Promise<void> {
  const state = typeof window !== 'undefined' ? window.studio?.state : undefined;
  if (!state || typeof state.delete !== 'function') {
    return Promise.reject(new Error('State works only in the Studio preview.'));
  }
  return state.delete(key);
}

export function subscribeStudioState<T = unknown>(
  key: string,
  callback: (value: T | undefined, meta: StudioStateMeta) => void,
): () => void {
  const state = typeof window !== 'undefined' ? window.studio?.state : undefined;
  if (!state || typeof state.subscribe !== 'function') {
    return () => {};
  }
  return state.subscribe<T>(key, callback);
}

/**
 * React hook backed by \`window.studio.state\`. Hydrates from Firestore on mount,
 * keeps external agent edits synced live, and falls back to in-memory state if
 * opened outside Studio.
 */
export function useStudioState<T>(
  key: string,
  initialValue: T,
): readonly [T, (next: T | ((prev: T) => T)) => void, { loaded: boolean; error: string | null }] {
  const [value, setValueState] = useState<T>(initialValue);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valueRef = useRef<T>(initialValue);
  const initialRef = useRef<T>(initialValue);
  valueRef.current = value;

  useEffect(() => {
    let active = true;
    const state = typeof window !== 'undefined' ? window.studio?.state : undefined;
    if (!state) {
      setLoaded(true);
      return;
    }

    const unsubscribe = state.subscribe<T>(key, (incoming, meta) => {
      if (!active) return;
      if (meta.deleted || incoming === undefined) {
        valueRef.current = initialRef.current;
        setValueState(initialRef.current);
        return;
      }
      valueRef.current = incoming;
      setValueState(incoming);
    });

    state
      .get<T>(key)
      .then((stored) => {
        if (!active) return;
        if (stored !== undefined) {
          valueRef.current = stored;
          setValueState(stored);
        }
        setError(null);
        setLoaded(true);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Could not load state.');
        setLoaded(true);
      });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [key]);

  const setValue = useCallback(
    (next: T | ((prev: T) => T)) => {
      const resolved =
        typeof next === 'function' ? (next as (prev: T) => T)(valueRef.current) : next;
      valueRef.current = resolved;
      setValueState(resolved);
      const state = typeof window !== 'undefined' ? window.studio?.state : undefined;
      if (!state) return;
      void state.set(key, resolved).then(
        () => setError(null),
        (err) => setError(err instanceof Error ? err.message : 'Could not save state.'),
      );
    },
    [key],
  );

  return [value, setValue, { loaded, error }] as const;
}
`;

  const mainTsx = `import React from 'react';
import { createRoot } from 'react-dom/client';
import { defineConfig, install } from '@twind/core';
import presetTailwind from '@twind/preset-tailwind';
import './style.css';
import App from './App.tsx';

install(
  defineConfig({
    presets: [presetTailwind()],
    theme: {
      extend: {
        colors: {
          border: 'var(--border)',
          input: 'var(--input)',
          ring: 'var(--ring)',
          background: 'var(--background)',
          foreground: 'var(--foreground)',
          primary: {
            DEFAULT: 'var(--primary)',
            foreground: 'var(--primary-foreground)',
          },
          secondary: {
            DEFAULT: 'var(--secondary)',
            foreground: 'var(--secondary-foreground)',
          },
          destructive: {
            DEFAULT: 'var(--destructive)',
            foreground: 'var(--destructive-foreground, #fafafa)',
          },
          muted: {
            DEFAULT: 'var(--muted)',
            foreground: 'var(--muted-foreground)',
          },
          accent: {
            DEFAULT: 'var(--accent)',
            foreground: 'var(--accent-foreground)',
          },
          popover: {
            DEFAULT: 'var(--popover, #ffffff)',
            foreground: 'var(--popover-foreground, #141414)',
          },
          card: {
            DEFAULT: 'var(--card)',
            foreground: 'var(--card-foreground)',
          },
        },
        borderRadius: {
          lg: 'var(--radius)',
          md: 'calc(var(--radius) - 2px)',
          sm: 'calc(var(--radius) - 4px)',
        },
      },
    },
  }),
);

createRoot(document.getElementById('root')!).render(<App />);
`;

  const appTsx = `import React from 'react';

export default function App() {
  return (
    <main className="prototype-shell" ${VITE_REACT_STARTER_PLACEHOLDER_MARKER}>
      <section
        className="prototype-card"
        data-driver="workspace.card"
        data-driver-intent="Primary starter workspace container"
      >
        <p className="prototype-eyebrow">Live Workspace</p>
        <h1
          data-testid="prototype-app-title"
          data-driver="workspace.title"
          data-driver-intent="Displays the active prototype title"
        >
          ${safeTitle}
        </h1>
        <p className="prototype-subtitle">
          Ready for interactive components, state, and layouts. Describe what to build in the prompt panel.
        </p>
      </section>
    </main>
  );
}
`;

  const styleCss = `:root {
  color-scheme: light dark;
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --background: #fafafa;
  --foreground: #141414;
  --card: #ffffff;
  --card-foreground: #141414;
  --muted: #f4f4f5;
  --muted-foreground: #71717a;
  --border: #e4e4e7;
  --input: #e4e4e7;
  --primary: #18181b;
  --primary-foreground: #fafafa;
  --secondary: #f4f4f5;
  --secondary-foreground: #18181b;
  --accent: #f4f4f5;
  --accent-foreground: #18181b;
  --destructive: #ef4444;
  --ring: #18181b;
  --radius: 0.625rem;
}

@media (prefers-color-scheme: dark) {
  :root {
    --background: #09090b;
    --foreground: #fafafa;
    --card: #121215;
    --card-foreground: #fafafa;
    --muted: #18181b;
    --muted-foreground: #a1a1aa;
    --border: #27272a;
    --input: #27272a;
    --primary: #fafafa;
    --primary-foreground: #09090b;
    --secondary: #18181b;
    --secondary-foreground: #fafafa;
    --accent: #18181b;
    --accent-foreground: #fafafa;
    --popover: #121215;
    --popover-foreground: #fafafa;
    --ring: #d4d4d8;
  }
}

*,
*::before,
*::after {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  background: var(--background);
  color: var(--foreground);
}

.prototype-shell {
  min-height: 100vh;
  max-width: 36rem;
  margin: 0 auto;
  padding: 3.5rem 1.5rem;
  display: grid;
  align-content: center;
}

.prototype-card {
  padding: 1.75rem;
  border: 1px solid var(--border);
  border-radius: 0.875rem;
  background: var(--card);
}

.prototype-eyebrow {
  margin: 0 0 0.5rem;
  font-size: 0.72rem;
  font-weight: 600;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted-foreground);
}

.prototype-card h1 {
  margin: 0;
  font-size: 1.5rem;
  line-height: 1.25;
  letter-spacing: -0.02em;
}

.prototype-subtitle {
  margin: 0.65rem 0 0;
  font-size: 0.9rem;
  line-height: 1.55;
  color: var(--muted-foreground);
}
`;

  return {
    '/workspace/package.json': packageJson,
    '/workspace/package-lock.json': VITE_REACT_PACKAGE_LOCK_JSON,
    '/workspace/vite.config.mjs': viteConfig,
    '/workspace/index.html': indexHtml,
    '/workspace/src/lib/utils.ts': utilsTs,
    '/workspace/src/lib/studio.ts': studioTs,
    '/workspace/src/main.tsx': mainTsx,
    '/workspace/src/App.tsx': appTsx,
    '/workspace/src/style.css': styleCss,
  };
}

/** Converts a map of canonical container file paths into a valid `FilesystemSnapshot`. */
export function buildStarterSnapshot(
  title = 'Untitled prototype',
  template: PrototypeTemplateId = DEFAULT_PROTOTYPE_TEMPLATE_ID,
): FilesystemSnapshot {
  const files =
    template === VITE_REACT_TEMPLATE_ID
      ? buildViteReactStarterFiles(title)
      : buildNodeSqliteStarterFiles(title);
  const directories = new Set<string>(['/']);
  const encoder = new TextEncoder();

  for (const filePath of Object.keys(files)) {
    const segments = filePath.split('/').filter(Boolean);
    let current = '';
    for (let i = 0; i < segments.length - 1; i += 1) {
      current += `/${segments[i]}`;
      directories.add(current);
    }
  }

  const entries: SnapshotEntry[] = [
    ...[...directories]
      .sort((a, b) => a.length - b.length || a.localeCompare(b))
      .map((dir): SnapshotEntry => ({ path: dir, type: 'directory', mode: 0o755 })),
    ...Object.entries(files)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([filePath, content]): SnapshotEntry => ({
          path: filePath,
          type: 'file',
          mode: 0o644,
          data: encoder.encode(content),
        }),
      ),
  ];

  return parseFilesystemSnapshot({ version: 1, entries });
}
