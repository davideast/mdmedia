import { apiError, authenticate, readJsonObject, requireUser } from '@/lib/api-auth';
import { getPrototype, noStore, prototypeApi, PrototypeError } from '@/lib/prototype-server';
import {
  PrototypeRpcStoreError,
  getPrototypeRpcStore,
  parseRpcTabId,
} from '@/lib/prototypes/prototype-rpc-store-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string; callId: string }> };

const CLAIM_ALLOWED_KEYS = new Set(['tabId']);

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
      (key) => !CLAIM_ALLOWED_KEYS.has(key) && body[key] !== undefined,
    );
    if (extraKeys.length > 0) {
      return apiError(
        400,
        'invalid_rpc_claim',
        `Unsupported field(s): ${extraKeys.join(', ')}.`,
        noStore,
      );
    }

    const store = getPrototypeRpcStore();
    try {
      const tabId = parseRpcTabId(body.tabId);
      const outcome = await store.claimCall(caller!.uid, prototypeId, callId, tabId);
      if (!outcome.claimed) {
        if (outcome.reason === 'expired') {
          return apiError(410, 'rpc_call_expired', 'This RPC call has expired.', noStore);
        }
        if (outcome.reason === 'completed') {
          return apiError(
            409,
            'rpc_call_already_completed',
            'This RPC call has already completed.',
            noStore,
          );
        }
        return apiError(
          409,
          'rpc_call_already_claimed',
          'Another tab already claimed this RPC call.',
          noStore,
        );
      }
      return Response.json(
        {
          claimed: true,
          call: {
            id: outcome.call.id,
            prototypeId: outcome.call.prototypeId,
            method: outcome.call.method,
            params: outcome.call.params,
            claimedBy: outcome.call.claimedBy,
            claimedAt: outcome.call.claimedAt,
            leaseExpiresAt: outcome.call.leaseExpiresAt ?? null,
            expiresAt: outcome.call.expiresAt,
          },
        },
        { status: 200, headers: noStore },
      );
    } catch (error) {
      if (error instanceof PrototypeRpcStoreError) {
        return apiError(error.status, error.code, error.message, noStore);
      }
      throw error;
    }
  });
