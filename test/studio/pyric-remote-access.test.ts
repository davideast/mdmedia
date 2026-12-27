import { describe, expect, it } from 'bun:test';
import { pyricProxyArgs, pyricProxyArgsFromEnv } from '../../studio/scripts/pyric-proxy-args.mjs';
import { redirectWhenUnpaired } from '../../studio/src/pyric-bootstrap/unlock-redirect';

describe('Pyric proxy arguments', () => {
  it('adds nothing when Studio is local only', () => {
    expect(pyricProxyArgsFromEnv({}, '3000')).toEqual([]);
    expect(pyricProxyArgsFromEnv({ MDMEDIA_ALLOWED_DEV_ORIGINS: ' , ' }, '3000')).toEqual([]);
  });

  it('allows the host with the public page port, which differs from the bridge port', () => {
    expect(
      pyricProxyArgsFromEnv(
        {
          MDMEDIA_ALLOWED_DEV_ORIGINS: 'pc.tail.ts.net',
          MDMEDIA_PUBLIC_ORIGIN: 'https://pc.tail.ts.net:3443',
        },
        '3001',
      ),
    ).toEqual(['--proxy', 'pc.tail.ts.net,pc.tail.ts.net:3443']);
  });

  it('falls back to the local page port, and names none for the default HTTPS port', () => {
    expect(pyricProxyArgs({ hosts: 'a.ts.net, *.b.ts.net', pagePort: '3000' })).toEqual([
      '--proxy',
      'a.ts.net,a.ts.net:3000,.b.ts.net,.b.ts.net:3000',
    ]);
    expect(
      pyricProxyArgs({ hosts: 'a.ts.net', pagePort: '3000', publicOrigin: 'https://a.ts.net' }),
    ).toEqual(['--proxy', 'a.ts.net']);
  });
});

describe('unpaired remote browsers', () => {
  async function visit(hostname: string, respond: () => Promise<{ status: number }>) {
    const visited: string[] = [];
    let requests = 0;
    await redirectWhenUnpaired(
      { hostname, pathname: '/prototypes', search: '?q=1', replace: (url) => void visited.push(String(url)) },
      () => {
        requests += 1;
        return respond();
      },
    );
    return { visited, requests };
  }

  it('go to the pairing page and come back to where they were', async () => {
    const { visited } = await visit('pc.tail.ts.net', async () => ({ status: 401 }));
    expect(visited).toEqual(['/__pyric/unlock?next=%2Fprototypes%3Fq%3D1']);
  });

  it('stay put once paired, or while the server is unreachable', async () => {
    expect((await visit('pc.tail.ts.net', async () => ({ status: 200 }))).visited).toEqual([]);
    expect(
      (await visit('pc.tail.ts.net', () => Promise.reject(new Error('offline')))).visited,
    ).toEqual([]);
  });

  it('are never checked on the local machine', async () => {
    expect(await visit('localhost', async () => ({ status: 401 }))).toEqual({ visited: [], requests: 0 });
  });
});
