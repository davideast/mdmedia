import { apiError, authorize, readJsonObject } from '@/lib/api-auth';
import { getPrototype, noStore, prototypeApi, PrototypeError } from '@/lib/prototype-server';
import {
  PROTOTYPE_RPC_BUILTIN_LIST,
  PrototypeRpcValidationError,
  isValidRpcMethodName,
  validateRpcParams,
  validateRpcResult,
} from '@/lib/prototypes/rpc';
import {
  PrototypeRpcStoreError,
  getPrototypeRpcCallTimeoutMs,
  getPrototypeRpcStore,
} from '@/lib/prototypes/prototype-rpc-store-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

const CALL_BODY_ALLOWED_KEYS = new Set(['method', 'params']);

function decodePrototypeId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new PrototypeError(404, 'prototype_not_found', 'No prototype of yours with that id.');
  }
}

function handleRpcError(error: unknown): Response | null {
  if (error instanceof PrototypeRpcValidationError || error instanceof PrototypeRpcStoreError) {
    return apiError(error.status, error.code, error.message, noStore);
  }
  return null;
}

function mapCallErrorOutcome(errorCode: string | null | undefined, errorMessage: string | null | undefined): Response {
  const code = errorCode?.trim() || 'rpc_handler_error';
  const message = errorMessage?.trim() || 'Prototype RPC handler failed.';
  switch (code) {
    case 'rpc_method_not_found':
      return apiError(404, 'rpc_method_not_found', message, noStore);
    case 'invalid_rpc_params':
      return apiError(400, 'invalid_rpc_params', message, noStore);
    case 'rpc_params_too_large':
      return apiError(413, 'rpc_params_too_large', message, noStore);
    case 'rpc_result_too_large':
      return apiError(422, 'rpc_result_too_large', message, noStore);
    case 'rpc_invalid_result':
      return apiError(422, 'rpc_invalid_result', message, noStore);
    default:
      return apiError(422, 'rpc_handler_error', message, noStore);
  }
}

export const GET = (request: Request, context: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:call');
    if (caller instanceof Response) return caller;

    const { id } = await context.params;
    const prototypeId = decodePrototypeId(id);
    await getPrototype(caller.uid, prototypeId);

    const store = getPrototypeRpcStore();
    try {
      const [session, manifest, queuedCalls] = await Promise.all([
        store.getActiveSession(caller.uid, prototypeId),
        store.getMethodManifest(caller.uid, prototypeId),
        store.countQueuedCalls(caller.uid, prototypeId),
      ]);
      const online = session !== null;
      const methods =
        session && session.methods.length > 0
          ? session.methods
          : manifest
            ? manifest.methods
            : session?.methods ?? [];
      const methodsUpdatedAt = manifest ? manifest.updatedAt : session ? session.updatedAt : null;
      return Response.json(
        {
          prototypeId,
          online,
          activeTabs: session?.activeTabs ?? 0,
          methods,
          builtinMethods: [PROTOTYPE_RPC_BUILTIN_LIST],
          methodsUpdatedAt,
          updatedAt: session?.updatedAt ?? manifest?.updatedAt ?? null,
          queuedCalls,
        },
        { status: 200, headers: noStore },
      );
    } catch (error) {
      const mapped = handleRpcError(error);
      if (mapped) return mapped;
      throw error;
    }
  });

export const POST = (request: Request, context: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:call');
    if (caller instanceof Response) return caller;

    const { id } = await context.params;
    const prototypeId = decodePrototypeId(id);
    await getPrototype(caller.uid, prototypeId);

    const body = await readJsonObject(request);
    if (body instanceof Response) return body;

    const extraKeys = Object.keys(body).filter(
      (key) => !CALL_BODY_ALLOWED_KEYS.has(key) && body[key] !== undefined,
    );
    if (extraKeys.length > 0) {
      return apiError(
        400,
        'invalid_rpc_request',
        `Unsupported field(s): ${extraKeys.join(', ')}. Allowed fields are method and params.`,
        noStore,
      );
    }

    const rawMethod = typeof body.method === 'string' ? body.method.trim() : '';
    if (!isValidRpcMethodName(rawMethod)) {
      return apiError(
        400,
        'invalid_rpc_request',
        'Provide a valid RPC `method` name.',
        noStore,
      );
    }

    const store = getPrototypeRpcStore();
    try {
      const session = await store.getActiveSession(caller.uid, prototypeId);
      if (!session) {
        return apiError(
          409,
          'prototype_offline',
          'This prototype is offline. Open it in a Studio browser tab to accept RPC calls.',
          noStore,
        );
      }

      const isBuiltinList = rawMethod === PROTOTYPE_RPC_BUILTIN_LIST;
      const descriptor = isBuiltinList
        ? undefined
        : session.methods.find((entry) => entry.name === rawMethod);

      if (!isBuiltinList && !descriptor) {
        return apiError(
          404,
          'rpc_method_not_found',
          `RPC method "${rawMethod}" is not registered on this prototype.`,
          noStore,
        );
      }

      const validatedParams = validateRpcParams(descriptor?.params, body.params);
      const timeoutMs = getPrototypeRpcCallTimeoutMs();
      const call = await store.createCall(
        caller.uid,
        prototypeId,
        rawMethod,
        validatedParams,
        timeoutMs,
      );

      try {
        const outcome = await store.waitForCallOutcome(
          caller.uid,
          prototypeId,
          call.id,
          timeoutMs,
          request.signal,
        );

        if (request.signal.aborted) {
          return apiError(499, 'rpc_aborted', 'RPC call was aborted by the caller.', noStore);
        }

        if (!outcome) {
          return apiError(
            504,
            'rpc_timeout',
            `Prototype did not respond to "${rawMethod}" within ${Math.max(1, Math.round(timeoutMs / 1000))} seconds.`,
            noStore,
          );
        }

        if (outcome.status === 'error') {
          return mapCallErrorOutcome(outcome.errorCode, outcome.errorMessage);
        }

        const safeResult = validateRpcResult(outcome.result);
        return Response.json({ result: safeResult }, { status: 200, headers: noStore });
      } finally {
        await store.deleteCall(caller.uid, prototypeId, call.id).catch(() => {});
      }
    } catch (error) {
      const mapped = handleRpcError(error);
      if (mapped) return mapped;
      throw error;
    }
  });
