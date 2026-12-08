import { apiError, authorize, readJsonObject } from '@/lib/api-auth';
import { getPrototype, noStore, prototypeApi, PrototypeError } from '@/lib/prototype-server';
import {
  PrototypeStateValidationError,
  STUDIO_STATE_SOURCE_HEADER,
  assertValidStateKey,
  parseStatePutBody,
  type PrototypeStateUpdatedBy,
} from '@/lib/prototypes/state';
import {
  PrototypeStateStoreError,
  consumePrototypeStateWriteRateLimit,
  getPrototypeStateStore,
} from '@/lib/prototypes/prototype-state-store-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string; key: string }> };

function decodeSegment(raw: string, onBad: () => never): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    onBad();
  }
}

function handleStateError(error: unknown): Response | null {
  if (error instanceof PrototypeStateValidationError) {
    return apiError(error.status, error.code, error.message, noStore);
  }
  if (error instanceof PrototypeStateStoreError) {
    if (error.code === 'state_version_conflict' && typeof error.currentVersion === 'number') {
      return Response.json(
        {
          error: {
            code: error.code,
            message: error.message,
            currentVersion: error.currentVersion,
          },
        },
        { status: error.status, headers: noStore },
      );
    }
    return apiError(error.status, error.code, error.message, noStore);
  }
  return null;
}

export const GET = (request: Request, context: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:call');
    if (caller instanceof Response) return caller;

    const { id, key: rawKey } = await context.params;
    const prototypeId = decodeSegment(id, () => {
      throw new PrototypeError(404, 'prototype_not_found', 'No prototype of yours with that id.');
    });
    await getPrototype(caller.uid, prototypeId);

    try {
      const key = assertValidStateKey(
        decodeSegment(rawKey, () => {
          throw new PrototypeStateValidationError(400, 'invalid_state_key', 'Invalid state key.');
        }),
      );
      const entry = await getPrototypeStateStore().getEntry(caller.uid, prototypeId, key);
      if (!entry) {
        return apiError(
          404,
          'state_key_not_found',
          `State key "${key}" does not exist on this prototype.`,
          noStore,
        );
      }
      return Response.json(entry, { status: 200, headers: noStore });
    } catch (error) {
      const mapped = handleStateError(error);
      if (mapped) return mapped;
      throw error;
    }
  });

export const PUT = (request: Request, context: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:call');
    if (caller instanceof Response) return caller;

    const { id, key: rawKey } = await context.params;
    const prototypeId = decodeSegment(id, () => {
      throw new PrototypeError(404, 'prototype_not_found', 'No prototype of yours with that id.');
    });
    await getPrototype(caller.uid, prototypeId);

    let key: string;
    try {
      key = assertValidStateKey(
        decodeSegment(rawKey, () => {
          throw new PrototypeStateValidationError(400, 'invalid_state_key', 'Invalid state key.');
        }),
      );
    } catch (error) {
      const mapped = handleStateError(error);
      if (mapped) return mapped;
      throw error;
    }

    const body = await readJsonObject(request);
    if (body instanceof Response) return body;

    let parsed;
    try {
      parsed = parseStatePutBody(body);
    } catch (error) {
      const mapped = handleStateError(error);
      if (mapped) return mapped;
      throw error;
    }

    const retryAfterMs = consumePrototypeStateWriteRateLimit(prototypeId);
    if (retryAfterMs > 0) {
      const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
      return apiError(
        429,
        'rate_limited',
        `Prototype state write rate limit exceeded. Try again in ${retryAfterSeconds}s.`,
        { ...noStore, 'Retry-After': String(retryAfterSeconds) },
      );
    }

    // Only an interactive signed-in Studio tab may tag a write as `'prototype'`.
    const sourceHeader = request.headers.get(STUDIO_STATE_SOURCE_HEADER)?.trim().toLowerCase();
    const updatedBy: PrototypeStateUpdatedBy =
      caller.kind === 'user' && sourceHeader === 'prototype' ? 'prototype' : 'api';

    try {
      const entry = await getPrototypeStateStore().setEntry(caller.uid, prototypeId, key, {
        valueJson: parsed.valueJson,
        updatedBy,
        ...(parsed.ifVersion !== undefined ? { ifVersion: parsed.ifVersion } : {}),
      });
      return Response.json(entry, { status: 200, headers: noStore });
    } catch (error) {
      const mapped = handleStateError(error);
      if (mapped) return mapped;
      throw error;
    }
  });

export const DELETE = (request: Request, context: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:call');
    if (caller instanceof Response) return caller;

    const { id, key: rawKey } = await context.params;
    const prototypeId = decodeSegment(id, () => {
      throw new PrototypeError(404, 'prototype_not_found', 'No prototype of yours with that id.');
    });
    await getPrototype(caller.uid, prototypeId);

    let key: string;
    try {
      key = assertValidStateKey(
        decodeSegment(rawKey, () => {
          throw new PrototypeStateValidationError(400, 'invalid_state_key', 'Invalid state key.');
        }),
      );
    } catch (error) {
      const mapped = handleStateError(error);
      if (mapped) return mapped;
      throw error;
    }

    const retryAfterMs = consumePrototypeStateWriteRateLimit(prototypeId);
    if (retryAfterMs > 0) {
      const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
      return apiError(
        429,
        'rate_limited',
        `Prototype state write rate limit exceeded. Try again in ${retryAfterSeconds}s.`,
        { ...noStore, 'Retry-After': String(retryAfterSeconds) },
      );
    }

    try {
      await getPrototypeStateStore().deleteEntry(caller.uid, prototypeId, key);
      return new Response(null, { status: 204, headers: noStore });
    } catch (error) {
      const mapped = handleStateError(error);
      if (mapped) return mapped;
      throw error;
    }
  });
