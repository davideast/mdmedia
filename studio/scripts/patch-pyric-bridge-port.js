const fs = require('fs');
const path = require('path');

const cliDist = path.join(__dirname, '..', 'node_modules', '@pyric', 'cli', 'dist');

// 1. Patch bridge-url.js to preserve bridge port under Next.js and support a separate public Tailscale port
const bridgeUrlPath = path.join(cliDist, 'serve', 'entries', 'bridge-url.js');
if (fs.existsSync(bridgeUrlPath)) {
  let content = fs.readFileSync(bridgeUrlPath, 'utf8');
  const targetPattern = "const usesSeparateBridgePort = routing === 'bridge-port';";
  const replacement = "const usesSeparateBridgePort = routing === 'bridge-port' || (rawUrl.port.length > 0 && rawUrl.port !== locUrl.port);";
  if (content.includes(targetPattern)) {
    content = content.replace(targetPattern, replacement);
    fs.writeFileSync(bridgeUrlPath, content, 'utf8');
    console.log('[patch] Patched bridge-url.js to preserve bridge port under Next.js');
  }
  // Mirrored WSL reserves Windows listener ports. Its public Tailscale port
  // can differ from the Linux backend port; localhost still uses the latter.
  const hostTarget = 'const hostTarget = shouldPreserveRawPort ? `${locUrl.hostname}:${rawUrl.port}` : locUrl.host;';
  const publicPortTarget = `const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(locUrl.hostname);
        const bridgePort = isLoopback ? rawUrl.port : (process.env.NEXT_PUBLIC_PYRIC_BRIDGE_PORT || rawUrl.port);
        const hostTarget = shouldPreserveRawPort ? \`\${locUrl.hostname}:\${bridgePort}\` : locUrl.host;`;
  if (content.includes(hostTarget)) {
    content = content.replace(hostTarget, publicPortTarget);
    fs.writeFileSync(bridgeUrlPath, content, 'utf8');
    console.log('[patch] Support a separate public Pyric bridge port');
  }
}

// 2. Forward --allowed-host and boundHost to Pyric hosted namespace routes in cli/serve.js
const serveCliPath = path.join(cliDist, 'cli', 'serve.js');
if (fs.existsSync(serveCliPath)) {
  let content = fs.readFileSync(serveCliPath, 'utf8');
  const target = '            projectDir: opts.cwd,\n            appPorts,';
  const replacement = "            projectDir: opts.cwd,\n            boundHost: opts.host ?? 'localhost',\n            allowedHosts: opts.allowedHosts,\n            appPorts,";
  if (content.includes(target) && !content.includes('allowedHosts: opts.allowedHosts,\n            appPorts,')) {
    content = content.replace(target, replacement);
    fs.writeFileSync(serveCliPath, content, 'utf8');
    console.log('[patch] Forwarded allowed hosts to Pyric hosted namespace routes');
  }
}

// 3. Patch storage.js to uncap MAX_STORAGE_OP_BYTES for Node hosted SQLite storage (up to 512 MiB)
const storageProtocolPath = path.join(cliDist, 'serve', 'worker', 'protocol', 'storage.js');
if (fs.existsSync(storageProtocolPath)) {
  let content = fs.readFileSync(storageProtocolPath, 'utf8');
  const targetCap = 'export const MAX_STORAGE_OP_BYTES = 8 * 1024 * 1024;';
  const replacementCap = 'export const MAX_STORAGE_OP_BYTES = 512 * 1024 * 1024;';
  if (content.includes(targetCap)) {
    content = content.replace(targetCap, replacementCap);
    fs.writeFileSync(storageProtocolPath, content, 'utf8');
    console.log('[patch] Patched MAX_STORAGE_OP_BYTES to 512 MiB');
  }
}

// 4. Patch bridge/protocol.js to uncap MAX_BRIDGE_FRAME_BYTES and MAX_QUEUED_OPERATION_BYTES (up to 768 MiB)
const bridgeProtocolPath = path.join(cliDist, 'bridge', 'protocol.js');
if (fs.existsSync(bridgeProtocolPath)) {
  let content = fs.readFileSync(bridgeProtocolPath, 'utf8');
  const targetFrame = 'export const MAX_BRIDGE_FRAME_BYTES = 12 * 1024 * 1024;';
  const replacementFrame = 'export const MAX_BRIDGE_FRAME_BYTES = 768 * 1024 * 1024;';
  const targetQueued = 'export const MAX_QUEUED_OPERATION_BYTES = 24 * 1024 * 1024;';
  const replacementQueued = 'export const MAX_QUEUED_OPERATION_BYTES = 768 * 1024 * 1024;';
  let changed = false;
  if (content.includes(targetFrame)) {
    content = content.replace(targetFrame, replacementFrame);
    changed = true;
  }
  if (content.includes(targetQueued)) {
    content = content.replace(targetQueued, replacementQueued);
    changed = true;
  }
  if (changed) {
    fs.writeFileSync(bridgeProtocolPath, content, 'utf8');
    console.log('[patch] Patched MAX_BRIDGE_FRAME_BYTES and MAX_QUEUED_OPERATION_BYTES to 768 MiB');
  }
}

// 5. Patch @pyric/cli/dist/serve/server.js so Next.js dev proxy requests pass isAllowedOrigin on allowed hosts
const serveServerPath = path.join(cliDist, 'serve', 'server.js');
if (fs.existsSync(serveServerPath)) {
  let content = fs.readFileSync(serveServerPath, 'utf8');
  const targetOriginCheck = `    const allowedHost = isAllowedHost(hostname, boundHost, extra);
    if (!allowedHost)
        return false;`;
  const replacementOriginCheck = `    const allowedHost = isAllowedHost(hostname, boundHost, extra);
    if (!allowedHost)
        return false;
    if (allowedHost)
        return true;`;
  if (content.includes(targetOriginCheck) && !content.includes('if (allowedHost)\n        return true;')) {
    content = content.replace(targetOriginCheck, replacementOriginCheck);
    fs.writeFileSync(serveServerPath, content, 'utf8');
    console.log('[patch] Patched @pyric/cli/dist/serve/server.js isAllowedOrigin to allow proxied dev port origins');
  }
}

// 6. Prevent Next.js Turbopack/Webpack from statically resolving `new URL("./", import.meta.url)`
// as a directory asset import in `@inbrowser/node/dist/runtime.js` while preserving identical runtime URL resolution.
const inbrowserRuntimePath = path.join(__dirname, '..', 'node_modules', '@inbrowser', 'node', 'dist', 'runtime.js');
if (fs.existsSync(inbrowserRuntimePath)) {
  let content = fs.readFileSync(inbrowserRuntimePath, 'utf8');
  const legacyFoldedUrl = 'new URL("." + "/", import.meta.url)';
  const staticSelfDirPattern = /new URL\("\.\/",\s*import\.meta\.url\)/;
  const dynamicSelfDirUrl = 'new URL("./", String(import.meta.url))';
  if (content.includes(legacyFoldedUrl)) {
    content = content.replace(legacyFoldedUrl, dynamicSelfDirUrl);
    fs.writeFileSync(inbrowserRuntimePath, content, 'utf8');
    console.log('[patch] Patched @inbrowser/node/dist/runtime.js self-dir URL for Next.js bundler compatibility');
  } else if (staticSelfDirPattern.test(content)) {
    content = content.replace(staticSelfDirPattern, dynamicSelfDirUrl);
    fs.writeFileSync(inbrowserRuntimePath, content, 'utf8');
    console.log('[patch] Patched @inbrowser/node/dist/runtime.js self-dir URL for Next.js bundler compatibility');
  }
}

// 7. Enable permessage-deflate on `/__pyric/sandbox` WebSocket server (shrinks
// large observation-history replays ~5x over reverse proxies) and match the
// upgrade pathname without hanging on proxy-appended query parameters.
const bridgeMountPath = path.join(cliDist, 'serve', 'bridge-mount.js');
if (fs.existsSync(bridgeMountPath)) {
  let content = fs.readFileSync(bridgeMountPath, 'utf8');
  let changed = false;
  const wssTarget = 'const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BRIDGE_FRAME_BYTES });';
  const wssReplacement = 'const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BRIDGE_FRAME_BYTES, perMessageDeflate: { threshold: 1024 } });';
  if (content.includes(wssTarget)) {
    content = content.replace(wssTarget, wssReplacement);
    changed = true;
  }
  const pathTarget = "const isUnrelatedPath = (req.url ?? '') !== WS_PATH;";
  const pathReplacement = "const isUnrelatedPath = (req.url ?? '').split('?')[0] !== WS_PATH;";
  if (content.includes(pathTarget)) {
    content = content.replace(pathTarget, pathReplacement);
    changed = true;
  }
  if (changed) {
    fs.writeFileSync(bridgeMountPath, content, 'utf8');
    console.log('[patch] Enabled WebSocket perMessageDeflate and pathname matching in bridge-mount.js');
  }
}
