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

  it('keeps prototype metadata, turns, and rpcSessions denied to all clients', () => {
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
    ]);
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
    for (const match of ['match /rpcSessions/{tabId}', 'match /rpcCalls/{callId}']) {
      expect(modules).toContain(match);
      expect(compiled).toContain(match);
    }
  });
});
