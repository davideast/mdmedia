import { apiError, authenticate, readJsonObject, requireUser } from '@/lib/api-auth';
import { getPrototype, noStore, prototypeApi, PrototypeError } from '@/lib/prototype-server';
import { PrototypeRpcValidationError, normalizeRpcMethodList } from '@/lib/prototypes/rpc';
import {
  PrototypeRpcStoreError,
  getPrototypeRpcStore,
  parseRpcTabId,
} from '@/lib/prototypes/prototype-rpc-store-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

const SESSION_ALLOWED_KEYS = new Set(['tabId', 'methods', 'disconnect', 'probed']);

function decodePrototypeId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new PrototypeError(404, 'prototype_not_found', 'No prototype of yours with that id.');
  }
}

export const POST = (request: Request, context: Context) =>
  prototypeApi(async () => {
    const caller = await authenticate(request);
    const rejected = requireUser(caller);
    if (rejected) return rejected;
    if (caller!.kind !== 'user') return apiError(403, 'session_required', 'A signed-in browser session is required.', noStore);

    const { id } = await context.params;
    const prototypeId = decodePrototypeId(id);
    await getPrototype(caller!.uid, prototypeId);

    const body = await readJsonObject(request);
    if (body instanceof Response) return body;

    const extraKeys = Object.keys(body).filter(
      (key) => !SESSION_ALLOWED_KEYS.has(key) && body[key] !== undefined,
    );
    if (extraKeys.length > 0) {
      return apiError(
        400,
        'invalid_rpc_session',
        `Unsupported field(s): ${extraKeys.join(', ')}.`,
        noStore,
      );
    }

    const store = getPrototypeRpcStore();
    try {
      const tabId = parseRpcTabId(body.tabId);
      if (body.disconnect !== undefined && typeof body.disconnect !== 'boolean') {
        return apiError(400, 'invalid_rpc_session', '`disconnect` must be true or false.', noStore);
      }
      if (body.disconnect === true) {
        await store.removeSession(caller!.uid, prototypeId, tabId);
        return Response.json(
          { prototypeId, tabId, disconnected: true },
          { status: 200, headers: noStore },
        );
      }
      if (body.probed !== undefined && typeof body.probed !== 'boolean') {
        return apiError(400, 'invalid_rpc_session', '`probed` must be true or false.', noStore);
      }
      const methods = normalizeRpcMethodList(body.methods ?? []);
      const saved = await store.upsertSession(caller!.uid, prototypeId, tabId, methods, {
        probed: body.probed === true,
      });
      return Response.json(
        {
          prototypeId: saved.prototypeId,
          tabId: saved.tabId,
          methods: saved.methods,
          updatedAt: saved.updatedAt,
          expiresAt: saved.expiresAt,
        },
        { status: 200, headers: noStore },
      );
    } catch (error) {
      if (error instanceof PrototypeRpcValidationError || error instanceof PrototypeRpcStoreError) {
        return apiError(error.status, error.code, error.message, noStore);
      }
      throw error;
    }
  });
