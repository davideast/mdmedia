import { apiError, authorize } from '@/lib/api-auth';
import { getPrototype, noStore, prototypeApi, PrototypeError } from '@/lib/prototype-server';
import { PrototypeStateValidationError } from '@/lib/prototypes/state';
import {
  PrototypeStateStoreError,
  getPrototypeStateStore,
} from '@/lib/prototypes/prototype-state-store-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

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

    try {
      const entries = await getPrototypeStateStore().listEntries(caller.uid, prototypeId);
      return Response.json({ entries }, { status: 200, headers: noStore });
    } catch (error) {
      if (
        error instanceof PrototypeStateValidationError ||
        error instanceof PrototypeStateStoreError
      ) {
        return apiError(error.status, error.code, error.message, noStore);
      }
      throw error;
    }
  });
