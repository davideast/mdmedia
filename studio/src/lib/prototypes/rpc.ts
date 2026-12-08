/**
 * Shared protocol types, limits, schema validation, and JSON size helpers for
 * Studio Prototype RPC (`window.studio.rpc` and `/api/v1/prototypes/[id]/rpc`).
 *
 * Pure TypeScript with no Node, Firebase, or React imports so both browser
 * bundles and API routes share the exact validation contract.
 */

export const PROTOTYPE_RPC_BUILTIN_LIST = 'rpc.list' as const;

export const MAX_PROTOTYPE_RPC_PARAMS_BYTES = 64 * 1024;
export const MAX_PROTOTYPE_RPC_RESULT_BYTES = 256 * 1024;
export const MAX_PROTOTYPE_RPC_METHODS = 64;
export const MAX_PROTOTYPE_RPC_METHOD_NAME_LENGTH = 64;
export const MAX_PROTOTYPE_RPC_DESCRIPTION_LENGTH = 500;
export const MAX_PROTOTYPE_RPC_SCHEMA_PROPERTIES = 32;
export const MAX_PROTOTYPE_RPC_ERROR_MESSAGE_LENGTH = 1_000;

/** Live tab heartbeat freshness window (30 seconds). */
export const PROTOTYPE_RPC_SESSION_TTL_MS = 30_000;

/** Interval at which an open Studio prototype tab refreshes its RPC heartbeat. */
export const PROTOTYPE_RPC_HEARTBEAT_INTERVAL_MS = 10_000;

/** Maximum time `POST /api/v1/prototypes/[id]/rpc` waits for an inline reply before returning `202`. */
export const PROTOTYPE_RPC_CALL_TIMEOUT_MS = 20_000;

/** Default guest bridge invocation timeout slightly below the server's 20s wait window. */
export const PROTOTYPE_RPC_BRIDGE_TIMEOUT_MS = 18_000;

/** Default queued call lifetime (`ttlSeconds`: 24 hours). */
export const PROTOTYPE_RPC_DEFAULT_QUEUE_TTL_SECONDS = 24 * 60 * 60;
export const PROTOTYPE_RPC_DEFAULT_QUEUE_TTL_MS =
  PROTOTYPE_RPC_DEFAULT_QUEUE_TTL_SECONDS * 1_000;
export const PROTOTYPE_RPC_MIN_QUEUE_TTL_SECONDS = 1;
export const PROTOTYPE_RPC_MAX_QUEUE_TTL_SECONDS = 7 * 24 * 60 * 60;

/** How long finished (`completed`, `error`, `expired`) call records are retained (24 hours). */
export const PROTOTYPE_RPC_RESULT_RETENTION_MS = 24 * 60 * 60 * 1_000;

/**
 * Lease duration for a claimed call (60 seconds). If a tab dies before posting
 * a result within the lease, the call transitions to `error` (`rpc_tab_lost`)
 * for at-most-once delivery and is NOT re-queued.
 */
export const PROTOTYPE_RPC_CLAIM_LEASE_MS = 60_000;

/** Maximum unfinished (`pending` + `claimed`) calls queued per prototype. */
export const MAX_PROTOTYPE_RPC_QUEUED_CALLS = 100;

/** Maximum long-poll duration accepted by `GET /rpc/calls/[callId]?wait=`. */
export const MAX_PROTOTYPE_RPC_POLL_WAIT_SECONDS = 20;

export const PROTOTYPE_RPC_METHOD_NAME_RE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;

export const PROTOTYPE_RPC_PARAM_TYPES = [
  'string',
  'number',
  'integer',
  'boolean',
  'null',
  'array',
  'object',
] as const;

export type PrototypeRpcParamType = (typeof PROTOTYPE_RPC_PARAM_TYPES)[number];

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PARAM_TYPE_SET: ReadonlySet<string> = new Set(PROTOTYPE_RPC_PARAM_TYPES);
const textEncoder = new TextEncoder();

export interface PrototypeRpcParamPropertySchema {
  type?: PrototypeRpcParamType;
  description?: string;
  enum?: readonly (string | number | boolean | null)[];
}

export interface PrototypeRpcParamsSchema {
  type: 'object';
  properties?: Record<string, PrototypeRpcParamPropertySchema>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface PrototypeRpcMethodDescriptor {
  name: string;
  description: string;
  params: PrototypeRpcParamsSchema;
}

export type PrototypeRpcCallStatus =
  | 'pending'
  | 'claimed'
  | 'completed'
  | 'error'
  | 'expired';

export interface PrototypeRpcSessionRecord {
  prototypeId: string;
  ownerUid: string;
  tabId: string;
  methods: PrototypeRpcMethodDescriptor[];
  updatedAt: number;
  expiresAt: number;
}

/** Last known probed method list persisted across sessions at `rpcManifest/current`. */
export interface PrototypeRpcManifestRecord {
  prototypeId: string;
  ownerUid: string;
  methods: PrototypeRpcMethodDescriptor[];
  updatedAt: number;
}

export interface PrototypeRpcCallRecord {
  id: string;
  prototypeId: string;
  ownerUid: string;
  method: string;
  params: Record<string, unknown>;
  status: PrototypeRpcCallStatus;
  claimedBy: string | null;
  claimedAt: number | null;
  leaseExpiresAt?: number | null;
  result?: unknown;
  errorCode?: string | null;
  errorMessage?: string | null;
  createdAt: number;
  updatedAt: number;
  completedAt?: number | null;
  expiresAt: number;
}

export class PrototypeRpcValidationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PrototypeRpcValidationError';
  }
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function utf8JsonByteLength(value: unknown): number {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) return 0;
  return textEncoder.encode(serialized).byteLength;
}

/**
 * Verifies a value is strictly JSON-serializable without non-finite numbers,
 * functions, symbols, circular references, or prototype-pollution keys, and
 * returns a sanitized plain clone alongside its UTF-8 JSON byte length.
 */
export function cloneJsonValueWithByteLimit(
  value: unknown,
  maxBytes: number,
  tooLargeCode: string,
  invalidCode: string,
  label: string,
): { value: unknown; bytes: number } {
  const seen = new Set<unknown>();
  const validateNode = (node: unknown, depth: number): unknown => {
    if (depth > 32) {
      throw new PrototypeRpcValidationError(
        400,
        invalidCode,
        `${label} exceeds maximum nesting depth.`,
      );
    }
    if (node === null || typeof node === 'string' || typeof node === 'boolean') {
      return node;
    }
    if (typeof node === 'number') {
      if (!Number.isFinite(node)) {
        throw new PrototypeRpcValidationError(
          400,
          invalidCode,
          `${label} must not contain NaN or Infinity.`,
        );
      }
      return node;
    }
    if (typeof node === 'undefined') {
      return null;
    }
    if (typeof node === 'bigint' || typeof node === 'function' || typeof node === 'symbol') {
      throw new PrototypeRpcValidationError(
        400,
        invalidCode,
        `${label} must be JSON-serializable.`,
      );
    }
    if (typeof node === 'object') {
      if (seen.has(node)) {
        throw new PrototypeRpcValidationError(
          400,
          invalidCode,
          `${label} contains a circular reference.`,
        );
      }
      seen.add(node);
      try {
        if (Array.isArray(node)) {
          return node.map((item) => (item === undefined ? null : validateNode(item, depth + 1)));
        }
        const proto = Object.getPrototypeOf(node);
        if (proto !== Object.prototype && proto !== null) {
          throw new PrototypeRpcValidationError(
            400,
            invalidCode,
            `${label} must contain plain JSON objects only.`,
          );
        }
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(node as Record<string, unknown>)) {
          if (FORBIDDEN_OBJECT_KEYS.has(key)) {
            throw new PrototypeRpcValidationError(
              400,
              invalidCode,
              `${label} contains forbidden property name "${key}".`,
            );
          }
          const child = (node as Record<string, unknown>)[key];
          if (child === undefined) continue;
          out[key] = validateNode(child, depth + 1);
        }
        return out;
      } finally {
        seen.delete(node);
      }
    }
    throw new PrototypeRpcValidationError(400, invalidCode, `${label} must be JSON-serializable.`);
  };

  const sanitized = validateNode(value, 0);
  const bytes = textEncoder.encode(JSON.stringify(sanitized)).byteLength;
  if (bytes > maxBytes) {
    throw new PrototypeRpcValidationError(
      413,
      tooLargeCode,
      `${label} exceeds the ${Math.round(maxBytes / 1024)} KB limit (${bytes} bytes).`,
    );
  }
  return { value: sanitized, bytes };
}

export function isValidRpcMethodName(name: unknown): name is string {
  if (typeof name !== 'string') return false;
  if (name.length === 0 || name.length > MAX_PROTOTYPE_RPC_METHOD_NAME_LENGTH) return false;
  return PROTOTYPE_RPC_METHOD_NAME_RE.test(name);
}

export function isReservedRpcMethodName(name: string): boolean {
  return name === PROTOTYPE_RPC_BUILTIN_LIST || name.startsWith('rpc.');
}

/**
 * Normalizes a raw `params` schema registered by a prototype. Rejects
 * malformed schemas and bounds property counts so heartbeats stay compact.
 */
export function normalizeRpcParamsSchema(raw: unknown): PrototypeRpcParamsSchema {
  if (raw === undefined || raw === null) {
    return { type: 'object', properties: {}, required: [] };
  }
  if (!isPlainObject(raw)) {
    throw new PrototypeRpcValidationError(
      400,
      'invalid_rpc_schema',
      'Method params schema must be an object.',
    );
  }
  if (raw.type !== undefined && raw.type !== 'object') {
    throw new PrototypeRpcValidationError(
      400,
      'invalid_rpc_schema',
      'Method params schema must have type "object".',
    );
  }

  const properties: Record<string, PrototypeRpcParamPropertySchema> = {};
  if (raw.properties !== undefined) {
    if (!isPlainObject(raw.properties)) {
      throw new PrototypeRpcValidationError(
        400,
        'invalid_rpc_schema',
        'Method params.properties must be an object.',
      );
    }
    const entries = Object.entries(raw.properties);
    if (entries.length > MAX_PROTOTYPE_RPC_SCHEMA_PROPERTIES) {
      throw new PrototypeRpcValidationError(
        400,
        'invalid_rpc_schema',
        `Method params schema allows at most ${MAX_PROTOTYPE_RPC_SCHEMA_PROPERTIES} properties.`,
      );
    }
    for (const [propName, propSpec] of entries) {
      if (!propName || propName.length > 64 || FORBIDDEN_OBJECT_KEYS.has(propName)) {
        throw new PrototypeRpcValidationError(
          400,
          'invalid_rpc_schema',
          `Invalid parameter property name "${propName}".`,
        );
      }
      if (!isPlainObject(propSpec)) {
        throw new PrototypeRpcValidationError(
          400,
          'invalid_rpc_schema',
          `Property "${propName}" schema must be an object.`,
        );
      }
      const next: PrototypeRpcParamPropertySchema = {};
      if (propSpec.type !== undefined) {
        if (typeof propSpec.type !== 'string' || !PARAM_TYPE_SET.has(propSpec.type)) {
          throw new PrototypeRpcValidationError(
            400,
            'invalid_rpc_schema',
            `Property "${propName}" has unsupported type "${String(propSpec.type)}".`,
          );
        }
        next.type = propSpec.type as PrototypeRpcParamType;
      }
      if (typeof propSpec.description === 'string' && propSpec.description.trim()) {
        next.description = propSpec.description.trim().slice(0, 200);
      }
      if (propSpec.enum !== undefined) {
        if (
          !Array.isArray(propSpec.enum) ||
          propSpec.enum.length === 0 ||
          propSpec.enum.length > 32 ||
          propSpec.enum.some(
            (v) =>
              v !== null &&
              typeof v !== 'string' &&
              typeof v !== 'boolean' &&
              !(typeof v === 'number' && Number.isFinite(v)),
          )
        ) {
          throw new PrototypeRpcValidationError(
            400,
            'invalid_rpc_schema',
            `Property "${propName}".enum must be a non-empty list of up to 32 JSON primitives.`,
          );
        }
        next.enum = [...propSpec.enum] as (string | number | boolean | null)[];
      }
      properties[propName] = next;
    }
  }

  const required: string[] = [];
  if (raw.required !== undefined) {
    if (!Array.isArray(raw.required)) {
      throw new PrototypeRpcValidationError(
        400,
        'invalid_rpc_schema',
        'Method params.required must be an array of strings.',
      );
    }
    const seenReq = new Set<string>();
    for (const key of raw.required) {
      if (typeof key !== 'string' || !key || key.length > 64 || FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new PrototypeRpcValidationError(
          400,
          'invalid_rpc_schema',
          'Method params.required entries must be valid property names.',
        );
      }
      if (!seenReq.has(key)) {
        seenReq.add(key);
        required.push(key);
      }
    }
  }

  const normalized: PrototypeRpcParamsSchema = {
    type: 'object',
    properties,
    required,
    ...(typeof raw.additionalProperties === 'boolean'
      ? { additionalProperties: raw.additionalProperties }
      : {}),
  };
  return normalized;
}

export function normalizeRpcMethodDescriptor(raw: unknown): PrototypeRpcMethodDescriptor {
  if (!isPlainObject(raw)) {
    throw new PrototypeRpcValidationError(
      400,
      'invalid_rpc_method',
      'Method descriptor must be an object.',
    );
  }
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!isValidRpcMethodName(name) || isReservedRpcMethodName(name)) {
    throw new PrototypeRpcValidationError(
      400,
      'invalid_rpc_method',
      `Invalid RPC method name "${String(raw.name ?? '')}".`,
    );
  }
  const description =
    typeof raw.description === 'string' ? raw.description.trim() : '';
  if (!description || description.length > MAX_PROTOTYPE_RPC_DESCRIPTION_LENGTH) {
    throw new PrototypeRpcValidationError(
      400,
      'invalid_rpc_method',
      `Method "${name}" requires a description (1–${MAX_PROTOTYPE_RPC_DESCRIPTION_LENGTH} characters).`,
    );
  }
  const params = normalizeRpcParamsSchema(raw.params);
  return { name, description, params };
}

export function normalizeRpcMethodList(raw: unknown): PrototypeRpcMethodDescriptor[] {
  if (!Array.isArray(raw)) {
    throw new PrototypeRpcValidationError(
      400,
      'invalid_rpc_session',
      '`methods` must be an array of method descriptors.',
    );
  }
  if (raw.length > MAX_PROTOTYPE_RPC_METHODS) {
    throw new PrototypeRpcValidationError(
      400,
      'invalid_rpc_session',
      `At most ${MAX_PROTOTYPE_RPC_METHODS} RPC methods may be registered per prototype.`,
    );
  }
  const out: PrototypeRpcMethodDescriptor[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const desc = normalizeRpcMethodDescriptor(item);
    if (seen.has(desc.name)) {
      throw new PrototypeRpcValidationError(
        400,
        'invalid_rpc_session',
        `Duplicate RPC method "${desc.name}".`,
      );
    }
    seen.add(desc.name);
    out.push(desc);
  }
  return out;
}

function matchesSchemaType(value: unknown, expected: PrototypeRpcParamType): boolean {
  switch (expected) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
  }
}

/**
 * Validates and sanitizes an incoming RPC `params` object against the
 * registered method's `params` schema (`required` keys and primitive types)
 * and the 64 KB JSON payload limit.
 */
export function validateRpcParams(
  schema: PrototypeRpcParamsSchema | undefined,
  rawParams: unknown,
): Record<string, unknown> {
  const input = rawParams === undefined || rawParams === null ? {} : rawParams;
  if (!isPlainObject(input)) {
    throw new PrototypeRpcValidationError(
      400,
      'invalid_rpc_params',
      'RPC params must be a JSON object.',
    );
  }

  const { value: cloned } = cloneJsonValueWithByteLimit(
    input,
    MAX_PROTOTYPE_RPC_PARAMS_BYTES,
    'rpc_params_too_large',
    'invalid_rpc_params',
    'RPC params',
  );
  const params = cloned as Record<string, unknown>;

  if (!schema) {
    return params;
  }

  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const key of required) {
    if (!hasOwn(params, key) || params[key] === undefined) {
      throw new PrototypeRpcValidationError(
        400,
        'invalid_rpc_params',
        `Missing required parameter "${key}".`,
      );
    }
  }

  const properties = schema.properties ?? {};
  for (const [key, val] of Object.entries(params)) {
    if (!hasOwn(properties, key)) {
      if (schema.additionalProperties === false) {
        throw new PrototypeRpcValidationError(
          400,
          'invalid_rpc_params',
          `Unexpected parameter "${key}".`,
        );
      }
      continue;
    }
    const propSpec = properties[key]!;
    if (propSpec.type && !matchesSchemaType(val, propSpec.type)) {
      throw new PrototypeRpcValidationError(
        400,
        'invalid_rpc_params',
        `Parameter "${key}" must be of type ${propSpec.type}.`,
      );
    }
    if (propSpec.enum && !propSpec.enum.some((allowed) => Object.is(allowed, val))) {
      throw new PrototypeRpcValidationError(
        400,
        'invalid_rpc_params',
        `Parameter "${key}" must be one of: ${propSpec.enum.map((v) => JSON.stringify(v)).join(', ')}.`,
      );
    }
  }

  return params;
}

/**
 * Validates and clones an RPC result value, enforcing strict JSON
 * serializability and the 256 KB UTF-8 byte cap.
 */
export function validateRpcResult(rawResult: unknown): unknown {
  const { value } = cloneJsonValueWithByteLimit(
    rawResult === undefined ? null : rawResult,
    MAX_PROTOTYPE_RPC_RESULT_BYTES,
    'rpc_result_too_large',
    'rpc_invalid_result',
    'RPC result',
  );
  return value;
}
