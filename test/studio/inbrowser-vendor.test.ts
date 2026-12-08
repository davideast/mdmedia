import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const repoDir = path.resolve(import.meta.dir, '../..');
const studioDir = path.resolve(import.meta.dir, '../../studio');
const vendorDir = path.join(studioDir, 'vendor');
const nodeModulesDir = path.join(studioDir, 'node_modules');
const hasStudioNodeModules = fs.existsSync(
  path.join(nodeModulesDir, '@inbrowser/node/package.json'),
);

describe.skipIf(!hasStudioNodeModules)('Studio @inbrowser/* clean browser dependencies', () => {
  it('installs published @inbrowser/node 0.6.0 and @inbrowser/driver 0.5.0 from npm with no vendored tarballs, full exports, and preview-origin assets', async () => {
    const vendored = fs.existsSync(vendorDir) ? fs.readdirSync(vendorDir) : [];
    expect(vendored.some((f) => /^inbrowser-node-.*\.tgz$/.test(f))).toBe(false);
    expect(vendored.some((f) => /^inbrowser-driver-.*\.tgz$/.test(f))).toBe(false);
    expect(fs.existsSync(path.join(vendorDir, 'inbrowser-node-preview-origin'))).toBe(false);

    const rootPkg = JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8'));
    expect(rootPkg.devDependencies['@inbrowser/node']).toBe('0.6.0');

    const studioPkg = JSON.parse(fs.readFileSync(path.join(studioDir, 'package.json'), 'utf8'));
    expect(studioPkg.dependencies['inbrowser-node']).toBeUndefined();
    expect(studioPkg.dependencies['@inbrowser/node']).toBe('0.6.0');
    expect(studioPkg.dependencies['@inbrowser/driver']).toBe('0.5.0');
    expect(fs.existsSync(path.join(nodeModulesDir, 'inbrowser-node'))).toBe(false);
    const depKeys = Object.keys(studioPkg.dependencies);
    expect(depKeys.indexOf('@inbrowser/driver')).toBe(depKeys.indexOf('@inbrowser/agent') + 1);

    const nodePkg = JSON.parse(
      fs.readFileSync(path.join(nodeModulesDir, '@inbrowser/node/package.json'), 'utf8'),
    );
    expect(nodePkg.name).toBe('@inbrowser/node');
    expect(nodePkg.version).toBe('0.6.0');
    expect(Object.keys(nodePkg.exports).sort()).toEqual([
      '.',
      './assets/*',
      './preview-origin/*',
      './sandbox-host',
      './service-worker',
    ]);

    const distDir = path.join(nodeModulesDir, '@inbrowser/node/dist');
    for (const asset of [
      'runtime.js',
      'kernel.js',
      'process.js',
      'sw.js',
      'service-worker.js',
      'preview-socket.js',
      'context-compiler-worker.js',
      'sqlite.wasm',
      'zlib-brotli.wasm',
      'zlib-zstd.wasm',
    ]) {
      expect(fs.existsSync(path.join(distDir, asset))).toBe(true);
    }
    expect(fs.readdirSync(distDir).some((file) => /^chunk-[A-Z0-9]+\.js$/.test(file))).toBe(true);

    const previewOriginDir = path.join(nodeModulesDir, '@inbrowser/node/dist/preview-origin');
    for (const previewAsset of [
      '__inbrowser_preview_sw.js',
      '__inbrowser__/bridge.html',
      '__inbrowser__/unavailable.html',
    ]) {
      expect(fs.existsSync(path.join(previewOriginDir, previewAsset))).toBe(true);
    }
    const previewSwText = fs.readFileSync(
      path.join(previewOriginDir, '__inbrowser_preview_sw.js'),
      'utf8',
    );
    expect(previewSwText).toContain('/__inbrowser__/preview-client.js');

    const runtimeSource = fs.readFileSync(
      path.join(nodeModulesDir, '@inbrowser/node/dist/runtime.js'),
      'utf8',
    );
    expect(runtimeSource).toContain('new URL("./", String(import.meta.url))');

    const runtimeMod = await import(
      pathToFileURL(path.join(nodeModulesDir, '@inbrowser/node/dist/runtime.js')).href
    );
    expect(typeof runtimeMod.SandboxContainer).toBe('function');
    expect(typeof runtimeMod.SandboxContainer.prototype.onPreviewClient).toBe('function');
    expect(typeof runtimeMod.installSandboxHost).toBe('function');
  });

  it('installs published @inbrowser/{model,sandbox,agent} 0.5.0 from npm with no vendored tarballs, clean optional peers, and zero heavy transitive deps', () => {
    const vendored = fs.existsSync(vendorDir) ? fs.readdirSync(vendorDir) : [];
    expect(vendored.some((f) => /^inbrowser-.*\.tgz$/.test(f))).toBe(false);

    const studioPkg = JSON.parse(fs.readFileSync(path.join(studioDir, 'package.json'), 'utf8'));
    for (const pkgName of [
      '@inbrowser/agent',
      '@inbrowser/driver',
      '@inbrowser/model',
      '@inbrowser/sandbox',
    ]) {
      expect(studioPkg.dependencies[pkgName]).toBe('0.5.0');
    }
    expect(studioPkg.dependencies['@inbrowser/node']).toBe('0.6.0');
    expect(studioPkg.scripts['vendor:inbrowser-node']).toBeUndefined();
    expect(studioPkg.scripts['vendor:inbrowser-agent']).toBeUndefined();
    expect(studioPkg.scripts['vendor:inbrowser-driver']).toBeUndefined();

    const modelPkg = JSON.parse(
      fs.readFileSync(path.join(nodeModulesDir, '@inbrowser/model/package.json'), 'utf8'),
    );
    expect(modelPkg.version).toBe('0.5.0');
    expect(modelPkg.dependencies ?? {}).toEqual({});
    expect(Object.keys(modelPkg.exports)).toContain('.');
    expect(modelPkg.peerDependenciesMeta?.['@huggingface/transformers']?.optional).toBe(true);
    expect(modelPkg.peerDependenciesMeta?.['@anthropic-ai/claude-agent-sdk']?.optional).toBe(true);

    const sandboxPkg = JSON.parse(
      fs.readFileSync(path.join(nodeModulesDir, '@inbrowser/sandbox/package.json'), 'utf8'),
    );
    expect(sandboxPkg.version).toBe('0.5.0');
    expect(sandboxPkg.dependencies ?? {}).toEqual({});
    expect(Object.keys(sandboxPkg.exports)).toContain('.');
    expect(Object.keys(sandboxPkg.exports)).toContain('./workspace');
    expect(sandboxPkg.peerDependenciesMeta?.['@inbrowser/workspace']?.optional).toBe(true);
    expect(sandboxPkg.peerDependenciesMeta?.ws?.optional).toBe(true);

    const driverPkg = JSON.parse(
      fs.readFileSync(path.join(nodeModulesDir, '@inbrowser/driver/package.json'), 'utf8'),
    );
    expect(Object.keys(driverPkg.exports).sort()).toEqual([
      '.',
      './preload',
      './puppeteer',
      './tools',
    ]);
    expect(driverPkg.version).toBe('0.5.0');
    expect(driverPkg.dependencies ?? {}).toEqual({});

    const agentPkg = JSON.parse(
      fs.readFileSync(path.join(nodeModulesDir, '@inbrowser/agent/package.json'), 'utf8'),
    );
    expect(agentPkg.version).toBe('0.5.0');
    expect(Object.keys(agentPkg.exports).sort()).toEqual([
      '.',
      './cli',
      './node',
      './sandbox',
      './usage',
    ]);
    expect(agentPkg.dependencies ?? {}).toEqual({
      '@inbrowser/model': '^0.5.0',
      '@inbrowser/sandbox': '^0.5.0',
    });
    for (const peer of ['@modelcontextprotocol/sdk', '@opentui/core', '@opentui/react', 'react']) {
      expect(agentPkg.peerDependenciesMeta?.[peer]?.optional).toBe(true);
    }

    for (const forbidden of [
      '@inbrowser/workspace',
      '@inbrowser/relay',
      '@inbrowser/resumable',
      '@opentui/core',
      '@opentui/react',
      'esbuild-wasm',
      'just-bash',
      '@huggingface/transformers',
      'puppeteer-core',
    ]) {
      expect(fs.existsSync(path.join(nodeModulesDir, forbidden))).toBe(false);
    }
  });

  it('loads and executes browser-pure @inbrowser/{model,sandbox,agent,driver} entrypoints', async () => {
    const modelMod = await import(
      pathToFileURL(path.join(nodeModulesDir, '@inbrowser/model/dist/index.js')).href
    );
    const sandboxMod = await import(
      pathToFileURL(path.join(nodeModulesDir, '@inbrowser/sandbox/dist/index.js')).href
    );
    const agentMod = await import(
      pathToFileURL(path.join(nodeModulesDir, '@inbrowser/agent/dist/index.js')).href
    );
    const agentSandboxMod = await import(
      pathToFileURL(path.join(nodeModulesDir, '@inbrowser/agent/dist/sandbox/index.js')).href
    );
    const driverMod = await import(
      pathToFileURL(path.join(nodeModulesDir, '@inbrowser/driver/dist/index.js')).href
    );
    const driverToolsMod = await import(
      pathToFileURL(path.join(nodeModulesDir, '@inbrowser/driver/dist/tools.js')).href
    );

    expect(typeof modelMod.emptyModelUsage).toBe('function');
    expect(typeof sandboxMod.createSandbox).toBe('function');
    expect(typeof sandboxMod.standardSandboxTools).toBe('function');
    expect(sandboxMod.createWorkspaceSandbox).toBeUndefined();
    expect(typeof agentMod.createAgentSession).toBe('function');
    expect(typeof agentMod.createReactLoopStrategy).toBe('function');
    expect(typeof agentSandboxMod.createSandboxAgentTools).toBe('function');
    expect(typeof driverMod.connectPort).toBe('function');
    expect(typeof driverMod.connectContainerPreview).toBe('function');
    expect(typeof driverMod.buildContainerPreviewClientScript).toBe('function');
    expect(typeof driverToolsMod.createDriverTools).toBe('function');
  });
});
