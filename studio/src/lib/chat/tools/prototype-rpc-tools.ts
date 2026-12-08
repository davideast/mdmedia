/**
 * Studio Contextual Chat tools for inspecting and invoking RPC methods
 * registered on a live, open Studio prototype (`window.studio.rpc`).
 *
 * Both tools require the `prototypes:call` scope and default to the currently
 * open prototype when `ctx.viewContext.surface === 'prototype'`.
 */

import { getPrototype, listPrototypes, PrototypeError } from '../../prototype-server';
import {
  PROTOTYPE_RPC_BUILTIN_LIST,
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
import type { ChatToolDefinition, ChatToolOutcome } from './types';

export interface PrototypeRpcToolDeps {
  getPrototype: typeof getPrototype;
  listPrototypes: typeof listPrototypes;
  getStore: () => PrototypeRpcStorePort;
  getTimeoutMs: () => number;
}

const DEFAULT_DEPS: PrototypeRpcToolDeps = {
  getPrototype,
  listPrototypes,
  getStore: getPrototypeRpcStore,
  getTimeoutMs: getPrototypeRpcCallTimeoutMs,
};

let deps: PrototypeRpcToolDeps = DEFAULT_DEPS;

export function setPrototypeRpcToolsDepsForTests(
  overrides: Partial<PrototypeRpcToolDeps> | null,
): void {
  deps = overrides ? { ...DEFAULT_DEPS, ...overrides } : DEFAULT_DEPS;
}

function errorOutcome(error: string, message: string): ChatToolOutcome<Record<string, unknown>> {
  return { isError: true, modelSummary: { error, message } };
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
      'Pass `prototypeId` (or open a prototype view) to inspect or call its RPC methods.',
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
    'Lists the live RPC methods currently registered on an open Studio prototype (`window.studio.rpc`). Returns an offline error if no browser tab currently has that prototype open.',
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
      const session = await store.getActiveSession(ctx.caller.uid, resolved.id);
      if (!session) {
        return errorOutcome(
          'prototype_offline',
          `Prototype "${resolved.title}" is offline. Open it in a Studio browser tab first.`,
        );
      }
      return {
        modelSummary: {
          prototypeId: resolved.id,
          title: resolved.title,
          online: true,
          activeTabs: session.activeTabs,
          updatedAt: session.updatedAt,
          builtinMethods: [PROTOTYPE_RPC_BUILTIN_LIST],
          methods: session.methods,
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
  { prototypeId?: string; method?: string; params?: Record<string, unknown> },
  Record<string, unknown>
> = {
  name: 'call_prototype_rpc_method',
  runningLabel: 'Calling prototype RPC method…',
  kind: 'action',
  policy: 'immediate-write',
  requiredScopes: ['prototypes:call'],
  description:
    'Invokes a registered RPC method (or built-in `rpc.list`) on an open Studio prototype in a browser tab and returns its JSON result. Call `list_prototype_rpc_methods` first to discover available method names and parameter schemas.',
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
    },
    required: ['method'],
  },
  async execute(input, ctx) {
    const rawMethod = typeof input.method === 'string' ? input.method.trim() : '';
    if (!isValidRpcMethodName(rawMethod)) {
      return errorOutcome('invalid_rpc_request', 'Provide a valid RPC `method` name.');
    }

    const defaultId =
      ctx.viewContext?.surface === 'prototype' ? ctx.viewContext.prototypeId : '';
    const ref = normalizePrototypeRef(input.prototypeId, defaultId);
    const resolved = await resolveOwnedPrototype(ctx.caller.uid, ref);
    if ('modelSummary' in resolved) return resolved;

    const store = deps.getStore();
    try {
      const session = await store.getActiveSession(ctx.caller.uid, resolved.id);
      if (!session) {
        return errorOutcome(
          'prototype_offline',
          `Prototype "${resolved.title}" is offline. Open it in a Studio browser tab first.`,
        );
      }

      const isBuiltinList = rawMethod === PROTOTYPE_RPC_BUILTIN_LIST;
      const descriptor = isBuiltinList
        ? undefined
        : session.methods.find((entry) => entry.name === rawMethod);
      if (!isBuiltinList && !descriptor) {
        return errorOutcome(
          'rpc_method_not_found',
          `RPC method "${rawMethod}" is not registered on "${resolved.title}".`,
        );
      }

      const validatedParams = validateRpcParams(descriptor?.params, input.params);
      const timeoutMs = deps.getTimeoutMs();
      const call = await store.createCall(
        ctx.caller.uid,
        resolved.id,
        rawMethod,
        validatedParams,
        timeoutMs,
      );

      try {
        const outcome = await store.waitForCallOutcome(
          ctx.caller.uid,
          resolved.id,
          call.id,
          timeoutMs,
          ctx.signal,
        );
        if (ctx.signal.aborted) {
          return errorOutcome('rpc_aborted', 'RPC call was aborted.');
        }
        if (!outcome) {
          return errorOutcome(
            'rpc_timeout',
            `Prototype "${resolved.title}" did not respond to "${rawMethod}" before the timeout expired.`,
          );
        }
        if (outcome.status === 'error') {
          return errorOutcome(
            outcome.errorCode || 'rpc_handler_error',
            outcome.errorMessage || 'Prototype RPC handler failed.',
          );
        }
        const safeResult = validateRpcResult(outcome.result);
        return {
          modelSummary: {
            prototypeId: resolved.id,
            title: resolved.title,
            method: rawMethod,
            result: safeResult,
          },
        };
      } finally {
        await store.deleteCall(ctx.caller.uid, resolved.id, call.id).catch(() => {});
      }
    } catch (error) {
      if (error instanceof PrototypeRpcStoreError || error instanceof PrototypeRpcValidationError) {
        return errorOutcome(error.code, error.message);
      }
      throw error;
    }
  },
};

export const PROTOTYPE_RPC_CHAT_TOOLS: readonly ChatToolDefinition<any, any>[] = [
  listPrototypeRpcMethodsTool,
  callPrototypeRpcMethodTool,
];
