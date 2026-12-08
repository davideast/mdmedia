import { describe, expect, it } from 'bun:test';
import { API_KEY_SCOPES } from '../../studio/src/lib/api-key-token';
import {
  MAX_PROTOTYPE_RPC_RESULT_BYTES,
  PROTOTYPE_RPC_SESSION_TTL_MS,
  PrototypeRpcValidationError,
} from '../../studio/src/lib/prototypes/rpc';
import {
  PrototypeRpcStoreError,
  createInMemoryPrototypeRpcStore,
} from '../../studio/src/lib/prototypes/prototype-rpc-store-server';

describe('Prototype RPC scope, storage port, and caller routes', () => {
  it('registers prototypes:call in API_KEY_SCOPES', () => {
    expect(API_KEY_SCOPES).toContain('prototypes:call');
  });

  it('tracks multi-tab session heartbeats, TTL expiry, and atomic single-winner claims in memory', async () => {
    let clock = 50_000;
    const store = createInMemoryPrototypeRpcStore({ now: () => clock });
    const methodList = [
      {
        name: 'getTotals',
        description: 'Return bill totals',
        params: { type: 'object' as const, properties: {}, required: [] },
      },
    ];

    expect(await store.getActiveSession('alice', 'pt_1')).toBeNull();

    await store.upsertSession('alice', 'pt_1', 'tab_a', methodList);
    clock += 1_000;
    await store.upsertSession('alice', 'pt_1', 'tab_b', methodList);

    const both = await store.getActiveSession('alice', 'pt_1');
    expect(both?.activeTabs).toBe(2);
    expect(both?.tabId).toBe('tab_b');
    // Different owner sees offline
    expect(await store.getActiveSession('bob', 'pt_1')).toBeNull();

    // Closing one tab leaves the other alive
    await store.removeSession('alice', 'pt_1', 'tab_b');
    const oneLeft = await store.getActiveSession('alice', 'pt_1');
    expect(oneLeft?.activeTabs).toBe(1);
    expect(oneLeft?.tabId).toBe('tab_a');

    // Advancing past the 30s TTL expires tab_a
    clock += PROTOTYPE_RPC_SESSION_TTL_MS;
    expect(await store.getActiveSession('alice', 'pt_1')).toBeNull();
    expect(store.sessionCount('pt_1')).toBe(0);

    // Concurrent claims race: exactly one winner
    const call = await store.createCall('alice', 'pt_1', 'getTotals', {}, 20_000);
    const [claimA, claimB] = await Promise.all([
      store.claimCall('alice', 'pt_1', call.id, 'tab_a'),
      store.claimCall('alice', 'pt_1', call.id, 'tab_b'),
    ]);
    const winners = [claimA, claimB].filter((c) => c.claimed);
    const losers = [claimA, claimB].filter((c) => !c.claimed);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]).toMatchObject({ claimed: false, reason: 'already_claimed' });

    const winnerTab = claimA.claimed ? 'tab_a' : 'tab_b';
    const loserTab = winnerTab === 'tab_a' ? 'tab_b' : 'tab_a';

    // Non-winning tab cannot post a result
    await expect(
      store.completeCall('alice', 'pt_1', call.id, {
        ok: true,
        tabId: loserTab,
        result: { hijack: true },
      }),
    ).rejects.toBeInstanceOf(PrototypeRpcStoreError);

    // Oversized result (> 256 KB) rejected
    await expect(
      store.completeCall('alice', 'pt_1', call.id, {
        ok: true,
        tabId: winnerTab,
        result: { blob: 'x'.repeat(MAX_PROTOTYPE_RPC_RESULT_BYTES + 16) },
      }),
    ).rejects.toBeInstanceOf(PrototypeRpcValidationError);

    // Valid completion succeeds and wakes waiter
    const completed = await store.completeCall('alice', 'pt_1', call.id, {
      ok: true,
      tabId: winnerTab,
      result: { total: 99.71 },
    });
    expect(completed.status).toBe('completed');
    expect(completed.result).toEqual({ total: 99.71 });

    // Double-completing rejected
    await expect(
      store.completeCall('alice', 'pt_1', call.id, {
        ok: true,
        tabId: winnerTab,
        result: { total: 1 },
      }),
    ).rejects.toMatchObject({ code: 'rpc_call_already_completed' });

    await store.deleteCall('alice', 'pt_1', call.id);
    expect(store.callCount('pt_1')).toBe(0);

    // Persisted method manifest updates only when probed and changed
    expect(await store.getMethodManifest('alice', 'pt_1')).toBeNull();
    await store.upsertSession('alice', 'pt_1', 'tab_a', methodList, { probed: true });
    expect(store.manifestWriteCount('pt_1')).toBe(1);
    await store.upsertSession('alice', 'pt_1', 'tab_a', methodList, { probed: true });
    expect(store.manifestWriteCount('pt_1')).toBe(1);
    await store.upsertSession('alice', 'pt_1', 'tab_a', [], { probed: false });
    expect((await store.getMethodManifest('alice', 'pt_1'))?.methods).toHaveLength(1);
    await store.upsertSession('alice', 'pt_1', 'tab_a', [], { probed: true });
    expect(store.manifestWriteCount('pt_1')).toBe(2);
    expect((await store.getMethodManifest('alice', 'pt_1'))?.methods).toEqual([]);
  });

  it('enforces prototypes:call scope, ownership, schema validation, size limits, offline/timeout/error mapping on GET & POST /api/v1/prototypes/[id]/rpc', () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        'run',
        '--tsconfig-override',
        './studio/tsconfig.json',
        'test/studio/fixtures/prototype-rpc-caller-route-fixture.ts',
      ],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString() || result.stdout.toString());
    }
    expect(result.stdout.toString()).toContain('PASS:');
  });

  it('enforces session-only auth, single-winner claim race, disconnect, and oversized result handling on session/claim/result routes', () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        'run',
        '--tsconfig-override',
        './studio/tsconfig.json',
        'test/studio/fixtures/prototype-rpc-tab-routes-fixture.ts',
      ],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString() || result.stdout.toString());
    }
    expect(result.stdout.toString()).toContain('PASS:');
  });
});
