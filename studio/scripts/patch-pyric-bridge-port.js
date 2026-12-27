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

// 2. Patch storage.js to uncap MAX_STORAGE_OP_BYTES for Node hosted SQLite storage (up to 512 MiB)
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

// 3. Patch bridge/protocol.js to uncap MAX_BRIDGE_FRAME_BYTES and MAX_QUEUED_OPERATION_BYTES (up to 768 MiB)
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

// 4. Prevent Next.js Turbopack/Webpack from statically resolving `new URL("./", import.meta.url)`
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

// 5. Enable permessage-deflate on the `/__pyric/sandbox` WebSocket server. It shrinks large
// observation-history replays about 5x over reverse proxies.
const bridgeMountPath = path.join(cliDist, 'serve', 'bridge-mount.js');
if (fs.existsSync(bridgeMountPath)) {
  const content = fs.readFileSync(bridgeMountPath, 'utf8');
  const target = 'const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BRIDGE_FRAME_BYTES });';
  const replacement = 'const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_BRIDGE_FRAME_BYTES, perMessageDeflate: { threshold: 1024 } });';
  if (content.includes(target)) {
    fs.writeFileSync(bridgeMountPath, content.replace(target, replacement), 'utf8');
    console.log('[patch] Enabled WebSocket perMessageDeflate in bridge-mount.js');
  }
}
