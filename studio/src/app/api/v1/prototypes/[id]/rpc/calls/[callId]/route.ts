import { apiError, authorize } from '@/lib/api-auth';
import { getPrototype, noStore, prototypeApi, PrototypeError } from '@/lib/prototype-server';
import { MAX_PROTOTYPE_RPC_POLL_WAIT_SECONDS } from '@/lib/prototypes/rpc';
import {
  PrototypeRpcStoreError,
  getPrototypeRpcStore,
  isTerminalCallStatus,
  serializeRpcCallDetail,
} from '@/lib/prototypes/prototype-rpc-store-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string; callId: string }> };

function decodeParam(raw: string, code: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new PrototypeError(404, code, 'Resource not found.');
  }
}

export const GET = (request: Request, context: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:call');
    if (caller instanceof Response) return caller;

    const params = await context.params;
    const prototypeId = decodeParam(params.id, 'prototype_not_found');
    const callId = decodeParam(params.callId, 'rpc_call_not_found');
    await getPrototype(caller.uid, prototypeId);

    const url = new URL(request.url);
    const rawWait = url.searchParams.get('wait')?.trim();
    let waitSeconds = 0;
    if (rawWait !== undefined && rawWait !== '') {
      const parsed = Number(rawWait);
      if (
        !Number.isFinite(parsed) ||
        parsed < 0 ||
        parsed > MAX_PROTOTYPE_RPC_POLL_WAIT_SECONDS
      ) {
        return apiError(
          400,
          'invalid_rpc_request',
          `Query parameter \`wait\` must be a number between 0 and ${MAX_PROTOTYPE_RPC_POLL_WAIT_SECONDS} seconds.`,
          noStore,
        );
      }
      waitSeconds = parsed;
    }

    const store = getPrototypeRpcStore();
    try {
      let record = await store.getCall(caller.uid, prototypeId, callId);
      if (!record) {
        return apiError(404, 'rpc_call_not_found', 'RPC call not found.', noStore);
      }

      if (waitSeconds > 0 && !isTerminalCallStatus(record.status)) {
        const settled = await store.waitForCallOutcome(
          caller.uid,
          prototypeId,
          callId,
          Math.round(waitSeconds * 1_000),
          request.signal,
        );
        if (request.signal.aborted) {
          return apiError(499, 'rpc_aborted', 'RPC call poll aborted by caller.', noStore);
        }
        if (settled) {
          record = settled;
        } else {
          const latest = await store.getCall(caller.uid, prototypeId, callId);
          if (latest) record = latest;
        }
      }

      return Response.json(serializeRpcCallDetail(record), { status: 200, headers: noStore });
    } catch (error) {
      if (error instanceof PrototypeRpcStoreError) {
        return apiError(error.status, error.code, error.message, noStore);
      }
      throw error;
    }
  });

export const DELETE = (request: Request, context: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:call');
    if (caller instanceof Response) return caller;

    const params = await context.params;
    const prototypeId = decodeParam(params.id, 'prototype_not_found');
    const callId = decodeParam(params.callId, 'rpc_call_not_found');
    await getPrototype(caller.uid, prototypeId);

    try {
      await getPrototypeRpcStore().removeCall(caller.uid, prototypeId, callId);
      return new Response(null, { status: 204, headers: noStore });
    } catch (error) {
      if (error instanceof PrototypeRpcStoreError) {
        return apiError(error.status, error.code, error.message, noStore);
      }
      throw error;
    }
  });
