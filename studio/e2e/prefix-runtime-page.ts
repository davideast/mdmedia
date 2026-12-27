/** Browser entry for prototypes-prefix.spec.mts: Studio's runtime client on one origin. */
import { PrototypeRuntimeClient } from '../src/lib/prototypes/runtime-client';
import { buildNodeSqliteStarterFiles } from '../src/lib/prototypes/starter-template';

const client = PrototypeRuntimeClient.createSandboxClient({
  hostUrl: `${location.origin}/__prototype_runtime/boot-options.json`,
  previewMode: 'prefix',
});

/** Runs a script in the container and resolves with the first match in its output. */
async function runUntil(script: string, pattern: RegExp, env: Record<string, string> = {}) {
  const match = new Promise<string>((resolve) => {
    client.onOutput(({ text }) => {
      const found = pattern.exec(text);
      if (found) resolve(found[1] ?? found[0]);
    });
  });
  await client.spawn('node', [script], { cwd: '/workspace', env });
  return match;
}

const prefixRuntimeTest = {
  async start() {
    const { containerId } = await client.boot();
    await client.mount(buildNodeSqliteStarterFiles('Untitled prototype'));
    await runUntil('server.mjs', /listening/i, {
      PORT: '3000',
      PREVIEW_BASE: `/__preview__/${containerId}/3000/`,
    });
    const { url } = await client.preview(3000);
    const frame = document.createElement('iframe');
    frame.allow = 'cross-origin-isolated';
    frame.src = url;
    document.body.append(frame);
    return { containerId, url };
  },
  async requestFromGuest(url: string) {
    await client.writeFile(
      '/workspace/egress.mjs',
      `import http from 'node:http';
http.get(${JSON.stringify(url)}, () => console.log('egress:open;'))
  .on('error', (error) => console.log('egress:' + (error.code || error.message) + ';'));`,
    );
    return runUntil('egress.mjs', /egress:([^;]+);/);
  },
  async stop() {
    await client.dispose();
    return client.isContainerAlive();
  },
};

declare global {
  interface Window {
    prefixRuntimeTest?: typeof prefixRuntimeTest;
  }
}

window.prefixRuntimeTest = prefixRuntimeTest;
