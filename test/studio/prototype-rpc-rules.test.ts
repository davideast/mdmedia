import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
// Pyric evaluates the compiled rules in process, with no sandbox.
import { firestoreRules, type FirestoreCase } from 'pyric/rules';

/**
 * Prototype RPC call records (`prototypes/{id}/rpcCalls/{callId}`) are
 * readable live by the allowlisted owner so open tabs can subscribe and pick
 * up pending work. Every write is denied to clients: the Admin SDK writes,
 * claims, completes, and deletes calls through `/api/v1/prototypes/{id}/rpc*`.
 * Parent prototype docs, turn docs, and `rpcSessions` heartbeats remain locked
 * against every client read and write.
 */

const rules = firestoreRules(
  readFileSync(resolve(import.meta.dir, '../../studio/firestore.rules'), 'utf8'),
);
const alice = { uid: 'alice', token: { email: 'alice@example.test', email_verified: true } };
const aliceUnverified = {
  uid: 'alice',
  token: { email: 'alice@example.test', email_verified: false },
};
const eve = { uid: 'eve', token: { email: 'eve@example.test', email_verified: true } };
const stranger = { uid: 'stranger', token: { email: 'stranger@example.test', email_verified: true } };

const allowlist = (allowed: string[]): FirestoreCase['functionMocks'] =>
  allowed.map((uid) => ({
    function: 'exists',
    path: `allowlist/${uid}@example.test`,
    result: true,
  }));

const callRecord = {
  id: 'call_1',
  prototypeId: 'pt_1',
  ownerUid: 'alice',
  method: 'getTotals',
  params: {},
  status: 'pending',
  claimedBy: null,
  createdAt: 1,
  updatedAt: 1,
  expiresAt: 20_001,
};

const sessionRecord = {
  prototypeId: 'pt_1',
  ownerUid: 'alice',
  tabId: 'tab_1',
  methods: [],
  updatedAt: 1,
  expiresAt: 30_001,
};

const manifestRecord = {
  prototypeId: 'pt_1',
  ownerUid: 'alice',
  methods: [],
  updatedAt: 1,
};

const stateRecord = {
  key: 'bill',
  valueJson: '84.5',
  version: 1,
  updatedAt: 1,
  updatedBy: 'api',
  ownerUid: 'alice',
};

function check(cases: FirestoreCase[]) {
  const summary = rules.simulate(cases);
  const failed = summary.cases
    .filter((c) => !c.passed)
    .map((c) => `${c.description}: ${c.decision}`);
  expect(failed).toEqual([]);
  expect(summary.unsupported).toBe(0);
}

describe('prototype rpc rules', () => {
  const callPath = 'prototypes/pt_1/rpcCalls/call_1';

  it('lets only the allowlisted, verified owner read prototypes/{id}/rpcCalls/{callId}', () => {
    check([
      {
        description: 'owner gets rpcCall',
        expectation: 'ALLOW',
        method: 'get',
        path: callPath,
        auth: alice,
        resource: callRecord,
        functionMocks: allowlist(['alice']),
      },
      {
        description: 'owner lists rpcCall',
        expectation: 'ALLOW',
        method: 'list',
        path: callPath,
        auth: alice,
        resource: callRecord,
        functionMocks: allowlist(['alice']),
      },
      {
        description: "another user can't get rpcCall",
        expectation: 'DENY',
        method: 'get',
        path: callPath,
        auth: eve,
        resource: callRecord,
        functionMocks: allowlist(['eve']),
      },
      {
        description: "another user can't list rpcCall",
        expectation: 'DENY',
        method: 'list',
        path: callPath,
        auth: eve,
        resource: callRecord,
        functionMocks: allowlist(['eve']),
      },
      {
        description: "signed-out reader can't get rpcCall",
        expectation: 'DENY',
        method: 'get',
        path: callPath,
        auth: null,
        resource: callRecord,
      },
      {
        description: "owner off the allowlist can't get rpcCall",
        expectation: 'DENY',
        method: 'get',
        path: callPath,
        auth: { ...stranger, uid: 'alice' },
        resource: callRecord,
        functionMocks: allowlist([]),
      },
      {
        description: "owner with unverified email can't get rpcCall",
        expectation: 'DENY',
        method: 'get',
        path: callPath,
        auth: aliceUnverified,
        resource: callRecord,
        functionMocks: allowlist(['alice']),
      },
    ]);
  });

  it('denies every client write on prototypes/{id}/rpcCalls/{callId}, even by the owner', () => {
    check([
      {
        description: 'owner creates rpcCall',
        expectation: 'DENY',
        method: 'create',
        path: callPath,
        auth: alice,
        data: callRecord,
        functionMocks: allowlist(['alice']),
      },
      {
        description: 'owner updates rpcCall',
        expectation: 'DENY',
        method: 'update',
        path: callPath,
        auth: alice,
        resource: callRecord,
        data: { ...callRecord, status: 'claimed', claimedBy: 'tab_forged' },
        functionMocks: allowlist(['alice']),
      },
      {
        description: 'owner deletes rpcCall',
        expectation: 'DENY',
        method: 'delete',
        path: callPath,
        auth: alice,
        resource: callRecord,
        functionMocks: allowlist(['alice']),
      },
      {
        description: 'another user creates rpcCall',
        expectation: 'DENY',
        method: 'create',
        path: callPath,
        auth: eve,
        data: { ...callRecord, ownerUid: 'eve' },
        functionMocks: allowlist(['eve']),
      },
    ]);
  });

  it('keeps prototype metadata, turns, rpcSessions, and rpcManifest denied to all clients', () => {
    check([
      {
        description: "owner can't read prototype doc",
        expectation: 'DENY',
        method: 'get',
        path: 'prototypes/pt_1',
        auth: alice,
        resource: { ownerUid: 'alice', title: 'Demo' },
        functionMocks: allowlist(['alice']),
      },
      {
        description: "owner can't read prototype turn doc",
        expectation: 'DENY',
        method: 'get',
        path: 'prototypes/pt_1/turns/t1',
        auth: alice,
        resource: { ownerUid: 'alice' },
        functionMocks: allowlist(['alice']),
      },
      {
        description: "owner can't read rpcSessions doc",
        expectation: 'DENY',
        method: 'get',
        path: 'prototypes/pt_1/rpcSessions/tab_1',
        auth: alice,
        resource: sessionRecord,
        functionMocks: allowlist(['alice']),
      },
      {
        description: "owner can't create rpcSessions doc",
        expectation: 'DENY',
        method: 'create',
        path: 'prototypes/pt_1/rpcSessions/tab_1',
        auth: alice,
        data: sessionRecord,
        functionMocks: allowlist(['alice']),
      },
      {
        description: "owner can't read rpcManifest doc",
        expectation: 'DENY',
        method: 'get',
        path: 'prototypes/pt_1/rpcManifest/current',
        auth: alice,
        resource: manifestRecord,
        functionMocks: allowlist(['alice']),
      },
      {
        description: "owner can't list rpcManifest docs",
        expectation: 'DENY',
        method: 'list',
        path: 'prototypes/pt_1/rpcManifest/current',
        auth: alice,
        resource: manifestRecord,
        functionMocks: allowlist(['alice']),
      },
      {
        description: "owner can't write rpcManifest doc",
        expectation: 'DENY',
        method: 'create',
        path: 'prototypes/pt_1/rpcManifest/current',
        auth: alice,
        data: manifestRecord,
        functionMocks: allowlist(['alice']),
      },
    ]);
  });

  it('lets only the allowlisted, verified owner read prototypes/{id}/state/{key} and denies all writes', () => {
    const statePath = 'prototypes/pt_1/state/bill';
    check([
      {
        description: 'owner gets state key',
        expectation: 'ALLOW',
        method: 'get',
        path: statePath,
        auth: alice,
        resource: stateRecord,
        functionMocks: allowlist(['alice']),
      },
      {
        description: 'owner lists state key',
        expectation: 'ALLOW',
        method: 'list',
        path: statePath,
        auth: alice,
        resource: stateRecord,
        functionMocks: allowlist(['alice']),
      },
      {
        description: "another user can't get state key",
        expectation: 'DENY',
        method: 'get',
        path: statePath,
        auth: eve,
        resource: stateRecord,
        functionMocks: allowlist(['eve']),
      },
      {
        description: "another user can't list state key",
        expectation: 'DENY',
        method: 'list',
        path: statePath,
        auth: eve,
        resource: stateRecord,
        functionMocks: allowlist(['eve']),
      },
      {
        description: "signed-out reader can't get state key",
        expectation: 'DENY',
        method: 'get',
        path: statePath,
        auth: null,
        resource: stateRecord,
      },
      {
        description: "owner off allowlist can't get state key",
        expectation: 'DENY',
        method: 'get',
        path: statePath,
        auth: { ...stranger, uid: 'alice' },
        resource: stateRecord,
        functionMocks: allowlist([]),
      },
      {
        description: "owner with unverified email can't get state key",
        expectation: 'DENY',
        method: 'get',
        path: statePath,
        auth: aliceUnverified,
        resource: stateRecord,
        functionMocks: allowlist(['alice']),
      },
      {
        description: "owner can't create state key directly",
        expectation: 'DENY',
        method: 'create',
        path: statePath,
        auth: alice,
        data: stateRecord,
        functionMocks: allowlist(['alice']),
      },
      {
        description: "owner can't update state key directly",
        expectation: 'DENY',
        method: 'update',
        path: statePath,
        auth: alice,
        resource: stateRecord,
        data: { ...stateRecord, valueJson: '999', version: 2 },
        functionMocks: allowlist(['alice']),
      },
      {
        description: "owner can't delete state key directly",
        expectation: 'DENY',
        method: 'delete',
        path: statePath,
        auth: alice,
        resource: stateRecord,
        functionMocks: allowlist(['alice']),
      },
      {
        description: "another user can't create state key",
        expectation: 'DENY',
        method: 'create',
        path: statePath,
        auth: eve,
        data: { ...stateRecord, ownerUid: 'eve' },
        functionMocks: allowlist(['eve']),
      },
    ]);
  });

  it('statically proves list queries for rpcCalls and state listeners (queryProof)', () => {
    const stateListPath = 'prototypes/pt_1/state/__list__';
    const rpcListPath = 'prototypes/pt_1/rpcCalls/__list__';

    const stateOwned = rules.simulate([
      {
        description: 'owner lists state filtered by ownerUid == uid',
        expectation: 'ALLOW',
        method: 'list',
        path: stateListPath,
        auth: alice,
        resource: stateRecord,
        functionMocks: allowlist(['alice']),
        query: { where: [{ field: 'ownerUid', op: '==', value: 'alice' }] },
      },
    ]).cases[0]!;
    expect(stateOwned.decision).toBe('ALLOW');
    expect(stateOwned.queryProof?.verdict).toBe('PROVABLE');

    const stateCrossTenant = rules.simulate([
      {
        description: "other user filtering state by owner's uid is not provable",
        expectation: 'DENY',
        method: 'list',
        path: stateListPath,
        auth: eve,
        resource: stateRecord,
        functionMocks: allowlist(['eve']),
        query: { where: [{ field: 'ownerUid', op: '==', value: 'alice' }] },
      },
    ]).cases[0]!;
    expect(stateCrossTenant.decision).toBe('DENY');
    expect(stateCrossTenant.queryProof?.verdict).toBe('UNPROVABLE');

    const stateUnfiltered = rules.simulate([
      {
        description: 'owner listing state without ownerUid filter is not provable',
        expectation: 'ALLOW',
        method: 'list',
        path: stateListPath,
        auth: alice,
        resource: stateRecord,
        functionMocks: allowlist(['alice']),
        query: { where: [] },
      },
    ]).cases[0]!;
    expect(stateUnfiltered.queryProof?.verdict).toBe('UNPROVABLE');

    const stateSignedOut = rules.simulate([
      {
        description: 'signed-out user listing state is denied',
        expectation: 'DENY',
        method: 'list',
        path: stateListPath,
        auth: null,
        resource: stateRecord,
        query: { where: [{ field: 'ownerUid', op: '==', value: 'alice' }] },
      },
    ]).cases[0]!;
    expect(stateSignedOut.decision).toBe('DENY');

    const stateOffAllowlist = rules.simulate([
      {
        description: 'owner off allowlist listing state is denied',
        expectation: 'DENY',
        method: 'list',
        path: stateListPath,
        auth: { ...stranger, uid: 'alice' },
        resource: stateRecord,
        functionMocks: allowlist([]),
        query: { where: [{ field: 'ownerUid', op: '==', value: 'alice' }] },
      },
    ]).cases[0]!;
    expect(stateOffAllowlist.decision).toBe('DENY');

    const rpcOwnerQuery = rules.simulate([
      {
        description: 'owner lists rpcCalls filtered by ownerUid == uid',
        expectation: 'ALLOW',
        method: 'list',
        path: rpcListPath,
        auth: alice,
        resource: callRecord,
        functionMocks: allowlist(['alice']),
        query: { where: [{ field: 'ownerUid', op: '==', value: 'alice' }] },
      },
    ]).cases[0]!;
    expect(rpcOwnerQuery.decision).toBe('ALLOW');
    expect(rpcOwnerQuery.queryProof?.verdict).toBe('PROVABLE');

    const rpcPendingQuery = rules.simulate([
      {
        description: 'owner lists pending rpcCalls with ownerUid == uid and status == pending',
        expectation: 'ALLOW',
        method: 'list',
        path: rpcListPath,
        auth: alice,
        resource: callRecord,
        functionMocks: allowlist(['alice']),
        query: {
          where: [
            { field: 'ownerUid', op: '==', value: 'alice' },
            { field: 'status', op: '==', value: 'pending' },
          ],
        },
      },
    ]).cases[0]!;
    expect(rpcPendingQuery.decision).toBe('ALLOW');
    expect(rpcPendingQuery.queryProof?.verdict).toBe('PROVABLE');

    const rpcPendingCrossTenant = rules.simulate([
      {
        description: 'another user filtering pending rpcCalls on owner uid is denied',
        expectation: 'DENY',
        method: 'list',
        path: rpcListPath,
        auth: eve,
        resource: callRecord,
        functionMocks: allowlist(['eve']),
        query: {
          where: [
            { field: 'ownerUid', op: '==', value: 'alice' },
            { field: 'status', op: '==', value: 'pending' },
          ],
        },
      },
    ]).cases[0]!;
    expect(rpcPendingCrossTenant.decision).toBe('DENY');
    expect(rpcPendingCrossTenant.queryProof?.verdict).toBe('UNPROVABLE');
  });

  it('keeps the authored modules and compiled rules in step', () => {
    const modules = readFileSync(
      resolve(import.meta.dir, '../../studio/firestore.modules.rules'),
      'utf8',
    );
    const compiled = readFileSync(
      resolve(import.meta.dir, '../../studio/firestore.rules'),
      'utf8',
    );
    for (const match of [
      'match /rpcSessions/{tabId}',
      'match /rpcManifest/{docId}',
      'match /rpcCalls/{callId}',
      'match /state/{key}',
    ]) {
      expect(modules).toContain(match);
      expect(compiled).toContain(match);
    }
  });
});
