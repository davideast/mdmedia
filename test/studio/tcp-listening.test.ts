import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { isTcpListening } from '../../studio/scripts/tcp-listening.mjs';

describe('isTcpListening', () => {
  test('reports a port that accepts connections', async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('No TCP address.');
    try {
      expect(await isTcpListening(address.port)).toBe(true);
    } finally {
      server.close();
    }
  });

  test('treats a port that never answers as unused', async () => {
    let destroyed = false;
    const silent = Object.assign(new EventEmitter(), { destroy: () => { destroyed = true; } });
    expect(await isTcpListening(3102, { timeoutMs: 20, connect: () => silent })).toBe(false);
    expect(destroyed).toBe(true);
  });
});
