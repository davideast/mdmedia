import { apiError, authenticate, readJsonObject, requireUser } from '@/lib/api-auth';
import { getPrototype, noStore, prototypeApi, PrototypeError } from '@/lib/prototype-server';
import {
  MAX_PROTOTYPE_RPC_ERROR_MESSAGE_LENGTH,
  PrototypeRpcValidationError,
  validateRpcResult,
} from '@/lib/prototypes/rpc';
import {
  PrototypeRpcStoreError,
  getPrototypeRpcStore,
  parseRpcTabId,
} from '@/lib/prototypes/prototype-rpc-store-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string; callId: string }> };

const RESULT_ALLOWED_KEYS = new Set(['tabId', 'ok', 'result', 'error']);

function decodeParam(raw: string, code: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new PrototypeError(404, code, 'Resource not found.');
  }
}

export const POST = (request: Request, context: Context) =>
  prototypeApi(async () => {
    const caller = await authenticate(request);
    const rejected = requireUser(caller);
    if (rejected) return rejected;
    if (caller!.kind !== 'user') return apiError(403, 'session_required', 'A signed-in browser session is required.', noStore);

    const params = await context.params;
    const prototypeId = decodeParam(params.id, 'prototype_not_found');
    const callId = decodeParam(params.callId, 'rpc_call_not_found');
    await getPrototype(caller!.uid, prototypeId);

    const body = await readJsonObject(request);
    if (body instanceof Response) return body;

    const extraKeys = Object.keys(body).filter(
      (key) => !RESULT_ALLOWED_KEYS.has(key) && body[key] !== undefined,
    );
    if (extraKeys.length > 0) {
      return apiError(
        400,
        'invalid_rpc_result',
        `Unsupported field(s): ${extraKeys.join(', ')}.`,
        noStore,
      );
    }

    if (typeof body.ok !== 'boolean') {
      return apiError(
        400,
        'invalid_rpc_result',
        '`ok` must be true or false.',
        noStore,
      );
    }

    const store = getPrototypeRpcStore();
    try {
      const tabId = parseRpcTabId(body.tabId);

      if (body.ok) {
        let safeResult: unknown;
        try {
          safeResult = validateRpcResult(body.result);
        } catch (err) {
          if (err instanceof PrototypeRpcValidationError) {
            // Wake any waiting caller instead of leaving it to time out.
            await store
              .completeCall(caller!.uid, prototypeId, callId, {
                ok: false,
                tabId,
                errorCode: err.code,
                errorMessage: err.message,
              })
              .catch(() => {});
            return apiError(err.status, err.code, err.message, noStore);
          }
          throw err;
        }

        const updated = await store.completeCall(caller!.uid, prototypeId, callId, {
          ok: true,
          tabId,
          result: safeResult,
        });
        return Response.json(
          { id: updated.id, status: updated.status },
          { status: 200, headers: noStore },
        );
      }

      const rawError = body.error;
      if (!rawError || typeof rawError !== 'object' || Array.isArray(rawError)) {
        return apiError(
          400,
          'invalid_rpc_result',
          'Provide an `error` object with a `message` string when `ok` is false.',
          noStore,
        );
      }
      const errRec = rawError as Record<string, unknown>;
      const errorCode =
        typeof errRec.code === 'string' && errRec.code.trim()
          ? errRec.code.trim().slice(0, 64)
          : 'rpc_handler_error';
      const errorMessage =
        typeof errRec.message === 'string' && errRec.message.trim()
          ? errRec.message.trim().slice(0, MAX_PROTOTYPE_RPC_ERROR_MESSAGE_LENGTH)
          : 'Prototype RPC handler failed.';

      const updated = await store.completeCall(caller!.uid, prototypeId, callId, {
        ok: false,
        tabId,
        errorCode,
        errorMessage,
      });
      return Response.json(
        { id: updated.id, status: updated.status },
        { status: 200, headers: noStore },
      );
    } catch (error) {
      if (error instanceof PrototypeRpcValidationError || error instanceof PrototypeRpcStoreError) {
        return apiError(error.status, error.code, error.message, noStore);
      }
      throw error;
    }
  });
