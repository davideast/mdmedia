import { describe, expect, it } from 'bun:test';
import {
  MAX_PROTOTYPE_STATE_KEYS,
  MAX_PROTOTYPE_STATE_VALUE_BYTES,
  PrototypeStateValidationError,
  assertValidStateKey,
  isValidStateKey,
  parseStatePutBody,
  validateAndSerializeStateValue,
} from '../../studio/src/lib/prototypes/state';
import {
  PrototypeStateStoreError,
  createInMemoryPrototypeStateStore,
} from '../../studio/src/lib/prototypes/prototype-state-store-server';

describe('Prototype state store validation, port, and routes', () => {
  it('validates keys, JSON values, nested arrays, and size limits', () => {
    expect(isValidStateKey('bill')).toBe(true);
    expect(isValidStateKey('cart.items_v2-active')).toBe(true);
    expect(isValidStateKey('1bad')).toBe(false);
    expect(isValidStateKey('__proto__')).toBe(false);
    expect(isValidStateKey('constructor')).toBe(false);
    expect(isValidStateKey('prototype')).toBe(false);
    expect(isValidStateKey('a/b')).toBe(false);
    expect(isValidStateKey('a'.repeat(65))).toBe(false);
    expect(() => assertValidStateKey('')).toThrow(PrototypeStateValidationError);

    // Nested arrays survive as serialized JSON (Firestore blocks direct nested arrays)
    const nested = validateAndSerializeStateValue([
      [1, 2],
      ['a', null, true],
    ]);
    expect(nested.valueJson).toBe('[[1,2],["a",null,true]]');

    // Reject missing value, undefined, NaN, extra fields, and oversized values
    expect(() => parseStatePutBody({})).toThrow(PrototypeStateValidationError);
    expect(() => parseStatePutBody({ value: 1, extra: true })).toThrow(
      PrototypeStateValidationError,
    );
    expect(() => parseStatePutBody({ value: Number.NaN })).toThrow(PrototypeStateValidationError);
    expect(() => parseStatePutBody({ value: 1, ifVersion: 1.5 })).toThrow(
      PrototypeStateValidationError,
    );
    expect(() =>
      validateAndSerializeStateValue({ blob: 'a'.repeat(MAX_PROTOTYPE_STATE_VALUE_BYTES) }),
    ).toThrow(PrototypeStateValidationError);
  });

  it('tracks versions, optimistic locking, ownership, and key count cap in memory', async () => {
    let clock = 1_000;
    const store = createInMemoryPrototypeStateStore({ maxKeys: 2, now: () => clock });

    const created = await store.setEntry('alice', 'pt_1', 'bill', {
      valueJson: JSON.stringify(42.5),
      updatedBy: 'api',
      ifVersion: 0,
    });
    expect(created).toEqual({
      key: 'bill',
      value: 42.5,
      version: 1,
      updatedAt: 1_000,
      updatedBy: 'api',
    });

    // Different owner sees empty / null
    expect(await store.listEntries('bob', 'pt_1')).toEqual([]);
    expect(await store.getEntry('bob', 'pt_1', 'bill')).toBeNull();

    // Conflict when ifVersion does not match
    await expect(
      store.setEntry('alice', 'pt_1', 'bill', {
        valueJson: '50',
        updatedBy: 'api',
        ifVersion: 0,
      }),
    ).rejects.toBeInstanceOf(PrototypeStateStoreError);

    clock = 2_000;
    const updated = await store.setEntry('alice', 'pt_1', 'bill', {
      valueJson: '120',
      updatedBy: 'prototype',
      ifVersion: 1,
    });
    expect(updated.version).toBe(2);
    expect(updated.updatedBy).toBe('prototype');
    expect(updated.value).toBe(120);

    // Second key reaches maxKeys (2); updating stays permitted, creating 3rd fails
    await store.setEntry('alice', 'pt_1', 'people', { valueJson: '4', updatedBy: 'api' });
    await expect(
      store.setEntry('alice', 'pt_1', 'tip', { valueJson: '20', updatedBy: 'api' }),
    ).rejects.toBeInstanceOf(PrototypeStateStoreError);

    expect(MAX_PROTOTYPE_STATE_KEYS).toBe(128);
    expect(store.keyCount('pt_1')).toBe(2);
    await store.deleteEntry('alice', 'pt_1', 'people');
    expect(store.keyCount('pt_1')).toBe(1);
  });

  it('enforces scope, ownership, versioning, rate limits, and delete cleanup on /state routes', async () => {
    const fixture = new URL('./fixtures/prototype-state-routes-fixture.ts', import.meta.url)
      .pathname;
    const proc = Bun.spawn([process.execPath, fixture], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`Fixture failed (${exitCode}):\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
    }
    expect(stdout).toContain('PROTOTYPE_STATE_ROUTES_FIXTURE_OK');
  });
});
