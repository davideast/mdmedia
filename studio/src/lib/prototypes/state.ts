/**
 * Shared protocol types, limits, and JSON validation helpers for persistent
 * Studio Prototype state (`window.studio.state` and `/api/v1/prototypes/[id]/state`).
 *
 * Pure TypeScript with no Node, Firebase, or React imports so both browser
 * bundles and API routes share the exact validation contract.
 */

import { PrototypeRpcValidationError, cloneJsonValueWithByteLimit } from './rpc';

export const PROTOTYPE_STATE_KEY_RE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
export const MAX_PROTOTYPE_STATE_KEY_LENGTH = 64;
export const MAX_PROTOTYPE_STATE_VALUE_BYTES = 64 * 1024;
export const MAX_PROTOTYPE_STATE_KEYS = 128;

/** Write rate limit: 120 mutations per minute per prototype (per server process). */
export const PROTOTYPE_STATE_WRITE_RATE_LIMIT_PER_MINUTE = 120;
export const PROTOTYPE_STATE_WRITE_RATE_WINDOW_MS = 60_000;

/** Optional request header used by the host Studio tab to tag prototype-originated writes. */
export const STUDIO_STATE_SOURCE_HEADER = 'x-studio-state-source';

const FORBIDDEN_STATE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PUT_BODY_ALLOWED_KEYS = new Set(['value', 'ifVersion']);

export type PrototypeStateUpdatedBy = 'prototype' | 'api';

/** Firestore document layout stored at `prototypes/{id}/state/{key}`. */
export interface PrototypeStateDocument {
  key: string;
  /** JSON-serialized value string so arbitrary JSON (including nested arrays) stays valid in Firestore. */
  valueJson: string;
  /** Monotonic version starting at 1 and incrementing by 1 on every write. */
  version: number;
  updatedAt: number;
  updatedBy: PrototypeStateUpdatedBy;
  ownerUid: string;
}

/** Public JSON shape returned by `/api/v1/prototypes/[id]/state*`. */
export interface PrototypeStateEntry {
  key: string;
  value: unknown;
  version: number;
  updatedAt: number;
  updatedBy: PrototypeStateUpdatedBy;
}

/** Rate limiter port for prototype state mutations (held in memory per server process). */
export interface PrototypeStateRateLimiter {
  /** Consume one write slot for `prototypeId`. Returns retry-after ms (`0` if allowed). */
  take(prototypeId: string): number;
}

export class PrototypeStateValidationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PrototypeStateValidationError';
  }
}

export function isValidStateKey(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  if (raw.length === 0 || raw.length > MAX_PROTOTYPE_STATE_KEY_LENGTH) return false;
  if (FORBIDDEN_STATE_KEYS.has(raw)) return false;
  return PROTOTYPE_STATE_KEY_RE.test(raw);
}

export function assertValidStateKey(raw: unknown): string {
  if (!isValidStateKey(raw)) {
    throw new PrototypeStateValidationError(
      400,
      'invalid_state_key',
      'State key must start with a letter and contain 1–64 letters, digits, ".", "_", or "-".',
    );
  }
  return raw;
}

export function validateAndSerializeStateValue(rawValue: unknown): {
  value: unknown;
  valueJson: string;
  bytes: number;
} {
  if (rawValue === undefined) {
    throw new PrototypeStateValidationError(
      400,
      'invalid_state_request',
      'State write body must include a `value` field.',
    );
  }
  try {
    const cloned = cloneJsonValueWithByteLimit(
      rawValue,
      MAX_PROTOTYPE_STATE_VALUE_BYTES,
      'state_value_too_large',
      'invalid_state_value',
      'State value',
    );
    const valueJson = JSON.stringify(cloned.value);
    if (valueJson === undefined) {
      throw new PrototypeStateValidationError(
        400,
        'invalid_state_value',
        'State value must be JSON-serializable.',
      );
    }
    return {
      value: cloned.value,
      valueJson,
      bytes: cloned.bytes,
    };
  } catch (error) {
    if (error instanceof PrototypeRpcValidationError) {
      throw new PrototypeStateValidationError(error.status, error.code, error.message);
    }
    throw error;
  }
}

export function deserializeStateValue(valueJson: string, key: string): unknown {
  try {
    return JSON.parse(valueJson);
  } catch {
    throw new PrototypeStateValidationError(
      500,
      'corrupt_state_entry',
      `Stored state entry "${key}" could not be parsed as JSON.`,
    );
  }
}

export function toStateEntry(doc: PrototypeStateDocument): PrototypeStateEntry {
  return {
    key: doc.key,
    value: deserializeStateValue(doc.valueJson, doc.key),
    version: doc.version,
    updatedAt: doc.updatedAt,
    updatedBy: doc.updatedBy === 'prototype' ? 'prototype' : 'api',
  };
}

export interface ParsedStatePutBody {
  value: unknown;
  valueJson: string;
  bytes: number;
  ifVersion?: number;
}

export function parseStatePutBody(rawBody: Record<string, unknown>): ParsedStatePutBody {
  const extraKeys = Object.keys(rawBody).filter(
    (k) => !PUT_BODY_ALLOWED_KEYS.has(k) && rawBody[k] !== undefined,
  );
  if (extraKeys.length > 0) {
    throw new PrototypeStateValidationError(
      400,
      'invalid_state_request',
      `Unsupported field(s): ${extraKeys.join(', ')}. Allowed fields are value and ifVersion.`,
    );
  }
  if (!Object.prototype.hasOwnProperty.call(rawBody, 'value') || rawBody.value === undefined) {
    throw new PrototypeStateValidationError(
      400,
      'invalid_state_request',
      'State write body must include a `value` field.',
    );
  }
  let ifVersion: number | undefined;
  if (rawBody.ifVersion !== undefined) {
    if (
      typeof rawBody.ifVersion !== 'number' ||
      !Number.isInteger(rawBody.ifVersion) ||
      rawBody.ifVersion < 0
    ) {
      throw new PrototypeStateValidationError(
        400,
        'invalid_state_request',
        'ifVersion must be a non-negative integer.',
      );
    }
    ifVersion = rawBody.ifVersion;
  }
  const serialized = validateAndSerializeStateValue(rawBody.value);
  return {
    ...serialized,
    ...(ifVersion !== undefined ? { ifVersion } : {}),
  };
}
