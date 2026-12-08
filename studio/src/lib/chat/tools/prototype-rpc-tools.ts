/**
 * Studio Contextual Chat tools for inspecting and invoking RPC methods
 * (`window.studio.rpc`) and reading/writing persistent prototype state
 * (`window.studio.state`).
 *
 * Every tool requires the `prototypes:call` scope and defaults to the currently
 * open prototype when `ctx.viewContext.surface === 'prototype'`.
 */

import { getPrototype, listPrototypes, PrototypeError } from '../../prototype-server';
import {
  PROTOTYPE_RPC_BUILTIN_LIST,
  PROTOTYPE_RPC_DEFAULT_QUEUE_TTL_MS,
  PROTOTYPE_RPC_MAX_QUEUE_TTL_SECONDS,
  PROTOTYPE_RPC_MIN_QUEUE_TTL_SECONDS,
  PrototypeRpcValidationError,
  isValidRpcMethodName,
  validateRpcParams,
  validateRpcResult,
} from '../../prototypes/rpc';
import {
  PrototypeRpcStoreError,
  getPrototypeRpcCallTimeoutMs,
  getPrototypeRpcStore,
  type PrototypeRpcStorePort,
} from '../../prototypes/prototype-rpc-store-server';
import {
  PrototypeStateValidationError,
  assertValidStateKey,
  validateAndSerializeStateValue,
} from '../../prototypes/state';
import {
  PrototypeStateStoreError,
  consumePrototypeStateWriteRateLimit,
  getPrototypeStateStore,
  type PrototypeStateStorePort,
} from '../../prototypes/prototype-state-store-server';
import type { ChatToolDefinition, ChatToolOutcome } from './types';

export interface PrototypeRpcToolDeps {
  getPrototype: typeof getPrototype;
  listPrototypes: typeof listPrototypes;
  getStore: () => PrototypeRpcStorePort;
  getStateStore: () => PrototypeStateStorePort;
  consumeStateWriteRateLimit: (prototypeId: string) => number;
  getTimeoutMs: () => number;
}

const DEFAULT_DEPS: PrototypeRpcToolDeps = {
  getPrototype,
  listPrototypes,
  getStore: getPrototypeRpcStore,
  getStateStore: getPrototypeStateStore,
  consumeStateWriteRateLimit: consumePrototypeStateWriteRateLimit,
  getTimeoutMs: getPrototypeRpcCallTimeoutMs,
};

let deps: PrototypeRpcToolDeps = DEFAULT_DEPS;

export function setPrototypeRpcToolsDepsForTests(
  overrides: Partial<PrototypeRpcToolDeps> | null,
): void {
  deps = overrides ? { ...DEFAULT_DEPS, ...overrides } : DEFAULT_DEPS;
}

function errorOutcome(
  error: string,
  message: string,
  extra?: Record<string, unknown>,
): ChatToolOutcome<Record<string, unknown>> {
  return { isError: true, modelSummary: { error, message, ...extra } };
}

function normalizePrototypeRef(raw: unknown, defaultId: string): string {
  const input = typeof raw === 'string' && raw.trim() ? raw.trim() : defaultId;
  return input
    .trim()
    .replace(/^mdmedia:\/\/prototype\//i, '')
    .replace(/^\/prototypes\//i, '')
    .split(/[?#]/)[0]
    ?.trim() ?? '';
}

async function resolveOwnedPrototype(
  uid: string,
  ref: string,
): Promise<{ id: string; title: string } | ChatToolOutcome<Record<string, unknown>>> {
  if (!ref) {
    return errorOutcome(
      'prototype_id_required',
      'Pass `prototypeId` (or open a prototype view) to inspect or update a prototype.',
    );
  }
  try {
    const resource = await deps.getPrototype(uid, ref);
    return { id: resource.id, title: resource.title };
  } catch (err) {
    if (err instanceof PrototypeError && err.code === 'prototype_not_found') {
      const { prototypes } = await deps.listPrototypes(uid);
      const match = prototypes.find((pt) => pt.title.toLowerCase() === ref.toLowerCase());
      if (match) {
        return { id: match.id, title: match.title };
      }
      return errorOutcome('prototype_not_found', err.message);
    }
    throw err;
  }
}

export const listPrototypeRpcMethodsTool: ChatToolDefinition<
  { prototypeId?: string },
  Record<string, unknown>
> = {
  name: 'list_prototype_rpc_methods',
  runningLabel: 'Listing prototype RPC methods…',
  kind: 'context',
  policy: 'auto-read',
  requiredScopes: ['prototypes:call'],
  description:
    'Lists the RPC methods registered on a Studio prototype (`window.studio.rpc`). Works whether a tab is open or closed: when offline, returns the last saved method list with `online: false` and the count of queued calls.',
  parameters: {
    type: 'object',
    properties: {
      prototypeId: {
        type: 'string',
        description:
          'Prototype ID, exact title, `/prototypes/<id>` path, or `mdmedia://prototype/<id>` URI. Defaults to the currently open prototype.',
      },
    },
  },
  async execute(input, ctx) {
    const defaultId =
      ctx.viewContext?.surface === 'prototype' ? ctx.viewContext.prototypeId : '';
    const ref = normalizePrototypeRef(input.prototypeId, defaultId);
    const resolved = await resolveOwnedPrototype(ctx.caller.uid, ref);
    if ('modelSummary' in resolved) return resolved;

    const store = deps.getStore();
    try {
      const [session, manifest, queuedCalls] = await Promise.all([
        store.getActiveSession(ctx.caller.uid, resolved.id),
        store.getMethodManifest(ctx.caller.uid, resolved.id),
        store.countQueuedCalls(ctx.caller.uid, resolved.id),
      ]);
      const online = session !== null;
      const methods =
        session && session.methods.length > 0
          ? session.methods
          : manifest
            ? manifest.methods
            : session?.methods ?? [];
      return {
        modelSummary: {
          prototypeId: resolved.id,
          title: resolved.title,
          online,
          activeTabs: session?.activeTabs ?? 0,
          methodsUpdatedAt: manifest ? manifest.updatedAt : session ? session.updatedAt : null,
          queuedCalls,
          builtinMethods: [PROTOTYPE_RPC_BUILTIN_LIST],
          methods,
        },
      };
    } catch (error) {
      if (error instanceof PrototypeRpcStoreError || error instanceof PrototypeRpcValidationError) {
        return errorOutcome(error.code, error.message);
      }
      throw error;
    }
  },
};

export const callPrototypeRpcMethodTool: ChatToolDefinition<
  {
    prototypeId?: string;
    method?: string;
    params?: Record<string, unknown>;
    wait?: boolean;
    ttlSeconds?: number;
  },
  Record<string, unknown>
> = {
  name: 'call_prototype_rpc_method',
  runningLabel: 'Calling prototype RPC method…',
  kind: 'action',
  policy: 'immediate-write',
  requiredScopes: ['prototypes:call'],
  description:
    'Invokes a registered RPC method (or built-in `rpc.list`) on a Studio prototype. If a browser tab is open, runs it and returns `{ result, callId }`. If no tab is open (or `wait: false`, or the call is slow), queues it durably and returns `{ callId, status: "queued" | "running" }` so the next open tab drains it.',
  parameters: {
    type: 'object',
    properties: {
      prototypeId: {
        type: 'string',
        description:
          'Prototype ID, exact title, `/prototypes/<id>` path, or `mdmedia://prototype/<id>` URI. Defaults to the currently open prototype.',
      },
      method: {
        type: 'string',
        description: 'Name of the registered RPC method to invoke (e.g. `setBill`, `getTotals`, or `rpc.list`).',
      },
      params: {
        type: 'object',
        description: 'JSON object matching the method’s `params` schema (max 64 KB).',
      },
      wait: {
        type: 'boolean',
        description: 'When false, return immediately with `{ callId, status: "queued" }`. Defaults to true.',
      },
      ttlSeconds: {
        type: 'number',
        description: 'Optional queue lifetime in seconds (1 to 604800; default 86400 = 24h).',
      },
    },
    required: ['method'],
  },
  async execute(input, ctx) {
    const rawMethod = typeof input.method === 'string' ? input.method.trim() : '';
    if (!isValidRpcMethodName(rawMethod)) {
      return errorOutcome('invalid_rpc_request', 'Provide a valid RPC `method` name.');
    }

    const shouldWait = input.wait !== false;
    let ttlMs = PROTOTYPE_RPC_DEFAULT_QUEUE_TTL_MS;
    if (input.ttlSeconds !== undefined) {
      if (
        typeof input.ttlSeconds !== 'number' ||
        !Number.isFinite(input.ttlSeconds) ||
        input.ttlSeconds < PROTOTYPE_RPC_MIN_QUEUE_TTL_SECONDS ||
        input.ttlSeconds > PROTOTYPE_RPC_MAX_QUEUE_TTL_SECONDS
      ) {
        return errorOutcome(
          'invalid_rpc_request',
          `ttlSeconds must be between ${PROTOTYPE_RPC_MIN_QUEUE_TTL_SECONDS} and ${PROTOTYPE_RPC_MAX_QUEUE_TTL_SECONDS}.`,
        );
      }
      ttlMs = Math.round(input.ttlSeconds * 1_000);
    }

    const defaultId =
      ctx.viewContext?.surface === 'prototype' ? ctx.viewContext.prototypeId : '';
    const ref = normalizePrototypeRef(input.prototypeId, defaultId);
    const resolved = await resolveOwnedPrototype(ctx.caller.uid, ref);
    if ('modelSummary' in resolved) return resolved;

    const store = deps.getStore();
    try {
      const [session, manifest] = await Promise.all([
        store.getActiveSession(ctx.caller.uid, resolved.id),
        store.getMethodManifest(ctx.caller.uid, resolved.id),
      ]);

      const isBuiltinList = rawMethod === PROTOTYPE_RPC_BUILTIN_LIST;
      const knownMethods =
        session && session.methods.length > 0
          ? session.methods
          : manifest
            ? manifest.methods
            : session
              ? session.methods
              : null;

      if (!isBuiltinList && knownMethods === null) {
        return errorOutcome(
          'rpc_methods_unknown',
          `Prototype "${resolved.title}" has no saved RPC method list yet. Open it in a Studio tab once first.`,
        );
      }

      const descriptor = isBuiltinList
        ? undefined
        : knownMethods!.find((entry) => entry.name === rawMethod);
      if (!isBuiltinList && !descriptor) {
        return errorOutcome(
          'rpc_method_not_found',
          `RPC method "${rawMethod}" is not registered on "${resolved.title}".`,
        );
      }

      const validatedParams = validateRpcParams(descriptor?.params, input.params);
      const call = await store.createCall(
        ctx.caller.uid,
        resolved.id,
        rawMethod,
        validatedParams,
        ttlMs,
      );

      if (!session || !shouldWait) {
        return {
          modelSummary: {
            prototypeId: resolved.id,
            title: resolved.title,
            method: rawMethod,
            callId: call.id,
            status: 'queued',
            expiresAt: call.expiresAt,
            online: session !== null,
          },
        };
      }

      const waitMs = Math.min(deps.getTimeoutMs(), ttlMs);
      const outcome = await store.waitForCallOutcome(
        ctx.caller.uid,
        resolved.id,
        call.id,
        waitMs,
        ctx.signal,
      );
      if (ctx.signal.aborted) {
        return errorOutcome('rpc_aborted', 'RPC call was aborted.', { callId: call.id });
      }
      if (!outcome) {
        return {
          modelSummary: {
            prototypeId: resolved.id,
            title: resolved.title,
            method: rawMethod,
            callId: call.id,
            status: 'running',
            expiresAt: call.expiresAt,
          },
        };
      }
      if (outcome.status === 'expired') {
        return errorOutcome(
          'rpc_call_expired',
          `Queued RPC call "${rawMethod}" expired before finishing.`,
          { callId: call.id },
        );
      }
      if (outcome.status === 'error') {
        return errorOutcome(
          outcome.errorCode || 'rpc_handler_error',
          outcome.errorMessage || 'Prototype RPC handler failed.',
          { callId: call.id },
        );
      }
      const safeResult = validateRpcResult(outcome.result);
      return {
        modelSummary: {
          prototypeId: resolved.id,
          title: resolved.title,
          method: rawMethod,
          callId: call.id,
          status: 'completed',
          result: safeResult,
        },
      };
    } catch (error) {
      if (error instanceof PrototypeRpcStoreError || error instanceof PrototypeRpcValidationError) {
        return errorOutcome(error.code, error.message);
      }
      throw error;
    }
  },
};

export const readPrototypeStateTool: ChatToolDefinition<
  { prototypeId?: string; key?: string },
  Record<string, unknown>
> = {
  name: 'read_prototype_state',
  runningLabel: 'Reading prototype state…',
  kind: 'context',
  policy: 'auto-read',
  requiredScopes: ['prototypes:call'],
  description:
    'Reads persistent key/value state stored on a Studio prototype (`window.studio.state`), whether or not a browser tab is currently open. Omit `key` to list every saved entry.',
  parameters: {
    type: 'object',
    properties: {
      prototypeId: {
        type: 'string',
        description:
          'Prototype ID, exact title, `/prototypes/<id>` path, or `mdmedia://prototype/<id>` URI. Defaults to the currently open prototype.',
      },
      key: {
        type: 'string',
        description: 'Optional state key to fetch. If omitted, returns all state entries.',
      },
    },
  },
  async execute(input, ctx) {
    const defaultId =
      ctx.viewContext?.surface === 'prototype' ? ctx.viewContext.prototypeId : '';
    const ref = normalizePrototypeRef(input.prototypeId, defaultId);
    const resolved = await resolveOwnedPrototype(ctx.caller.uid, ref);
    if ('modelSummary' in resolved) return resolved;

    const stateStore = deps.getStateStore();
    try {
      const hasKey = typeof input.key === 'string' && input.key.trim().length > 0;
      if (hasKey) {
        const cleanKey = assertValidStateKey(input.key!.trim());
        const entry = await stateStore.getEntry(ctx.caller.uid, resolved.id, cleanKey);
        if (!entry) {
          return errorOutcome(
            'state_key_not_found',
            `State key "${cleanKey}" does not exist on "${resolved.title}".`,
          );
        }
        return {
          modelSummary: {
            prototypeId: resolved.id,
            title: resolved.title,
            entry,
          },
        };
      }

      const entries = await stateStore.listEntries(ctx.caller.uid, resolved.id);
      return {
        modelSummary: {
          prototypeId: resolved.id,
          title: resolved.title,
          entries,
        },
      };
    } catch (error) {
      if (
        error instanceof PrototypeStateValidationError ||
        error instanceof PrototypeStateStoreError
      ) {
        return errorOutcome(error.code, error.message);
      }
      throw error;
    }
  },
};

export const writePrototypeStateTool: ChatToolDefinition<
  { prototypeId?: string; key?: string; value?: unknown; ifVersion?: number; delete?: boolean },
  Record<string, unknown>
> = {
  name: 'write_prototype_state',
  runningLabel: 'Updating prototype state…',
  kind: 'action',
  policy: 'immediate-write',
  requiredScopes: ['prototypes:call'],
  description:
    'Writes or deletes a persistent state key on a Studio prototype (`window.studio.state`), syncing live to any open tab and persisting across reloads. Works offline with no browser tab open.',
  parameters: {
    type: 'object',
    properties: {
      prototypeId: {
        type: 'string',
        description:
          'Prototype ID, exact title, `/prototypes/<id>` path, or `mdmedia://prototype/<id>` URI. Defaults to the currently open prototype.',
      },
      key: {
        type: 'string',
        description: 'State key matching `/^[A-Za-z][A-Za-z0-9._-]{0,63}$/`.',
      },
      value: {
        description: 'JSON-serializable value to write (max 64 KB). Omit when `delete: true`.',
      },
      ifVersion: {
        type: 'integer',
        description: 'Optional optimistic-locking version check (0 requires key not to exist yet).',
      },
      delete: {
        type: 'boolean',
        description: 'Set to `true` to remove the key instead of writing `value`.',
      },
    },
    required: ['key'],
  },
  async execute(input, ctx) {
    const defaultId =
      ctx.viewContext?.surface === 'prototype' ? ctx.viewContext.prototypeId : '';
    const ref = normalizePrototypeRef(input.prototypeId, defaultId);
    const resolved = await resolveOwnedPrototype(ctx.caller.uid, ref);
    if ('modelSummary' in resolved) return resolved;

    const stateStore = deps.getStateStore();
    try {
      const cleanKey = assertValidStateKey(
        typeof input.key === 'string' ? input.key.trim() : input.key,
      );
      const retryAfterMs = deps.consumeStateWriteRateLimit(resolved.id);
      if (retryAfterMs > 0) {
        return errorOutcome(
          'rate_limited',
          `Prototype state write rate limit exceeded. Try again in ${Math.max(1, Math.ceil(retryAfterMs / 1_000))}s.`,
        );
      }

      if (input.delete === true) {
        await stateStore.deleteEntry(ctx.caller.uid, resolved.id, cleanKey);
        return {
          modelSummary: {
            prototypeId: resolved.id,
            title: resolved.title,
            key: cleanKey,
            deleted: true,
          },
        };
      }

      if (input.ifVersion !== undefined) {
        if (
          typeof input.ifVersion !== 'number' ||
          !Number.isInteger(input.ifVersion) ||
          input.ifVersion < 0
        ) {
          return errorOutcome(
            'invalid_state_request',
            'ifVersion must be a non-negative integer.',
          );
        }
      }
      const serialized = validateAndSerializeStateValue(input.value);
      const entry = await stateStore.setEntry(ctx.caller.uid, resolved.id, cleanKey, {
        valueJson: serialized.valueJson,
        updatedBy: 'api',
        ...(input.ifVersion !== undefined ? { ifVersion: input.ifVersion } : {}),
      });
      return {
        modelSummary: {
          prototypeId: resolved.id,
          title: resolved.title,
          entry,
        },
      };
    } catch (error) {
      if (error instanceof PrototypeStateValidationError) {
        return errorOutcome(error.code, error.message);
      }
      if (error instanceof PrototypeStateStoreError) {
        return errorOutcome(
          error.code,
          error.message,
          typeof error.currentVersion === 'number'
            ? { currentVersion: error.currentVersion }
            : undefined,
        );
      }
      throw error;
    }
  },
};

export const PROTOTYPE_RPC_CHAT_TOOLS: readonly ChatToolDefinition<any, any>[] = [
  listPrototypeRpcMethodsTool,
  callPrototypeRpcMethodTool,
  readPrototypeStateTool,
  writePrototypeStateTool,
];
