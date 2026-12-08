import { apiError, authorize } from '@/lib/api-auth';
import { getPrototype, noStore, prototypeApi, PrototypeError } from '@/lib/prototype-server';
import {
  PrototypeRpcStoreError,
  getPrototypeRpcStore,
  serializeRpcCallSummary,
} from '@/lib/prototypes/prototype-rpc-store-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

const VALID_STATUSES = new Set(['pending', 'claimed', 'completed', 'error', 'expired']);
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

function decodePrototypeId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new PrototypeError(404, 'prototype_not_found', 'No prototype of yours with that id.');
  }
}

export const GET = (request: Request, context: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:call');
    if (caller instanceof Response) return caller;

    const { id } = await context.params;
    const prototypeId = decodePrototypeId(id);
    await getPrototype(caller.uid, prototypeId);

    const url = new URL(request.url);
    const statusParam = url.searchParams.get('status')?.trim();
    if (statusParam && !VALID_STATUSES.has(statusParam)) {
      return apiError(
        400,
        'invalid_rpc_request',
        'Invalid `status` filter. Allowed values: pending, claimed, completed, error, expired.',
        noStore,
      );
    }

    const rawLimit = url.searchParams.get('limit')?.trim();
    let limit = DEFAULT_LIMIT;
    if (rawLimit !== undefined && rawLimit !== '') {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
        return apiError(
          400,
          'invalid_rpc_request',
          `Invalid \`limit\`. Provide an integer between 1 and ${MAX_LIMIT}.`,
          noStore,
        );
      }
      limit = parsed;
    }

    try {
      const calls = await getPrototypeRpcStore().listCalls(caller.uid, prototypeId);
      const filtered = statusParam ? calls.filter((c) => c.status === statusParam) : calls;
      return Response.json(
        {
          prototypeId,
          calls: filtered.slice(0, limit).map(serializeRpcCallSummary),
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
