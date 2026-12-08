import { apiError, authorize, readJsonObject } from '@/lib/api-auth';
import { getPrototype, noStore, prototypeApi, PrototypeError } from '@/lib/prototype-server';
import {
  parsePrototypeInferenceRequest,
  PrototypeInferenceValidationError,
} from '@/lib/prototypes/inference';
import {
  consumePrototypeInferenceRateLimit,
  PrototypeInferenceError,
  runPrototypeInference,
} from '@/lib/prototypes/prototype-model-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

function decodePrototypeId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new PrototypeError(404, 'prototype_not_found', 'No prototype of yours with that id.');
  }
}

export const POST = (request: Request, context: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:write');
    if (caller instanceof Response) return caller;

    const { id } = await context.params;
    const prototypeId = decodePrototypeId(id);
    await getPrototype(caller.uid, prototypeId);

    const body = await readJsonObject(request);
    if (body instanceof Response) return body;

    let parsed;
    try {
      parsed = parsePrototypeInferenceRequest(body);
    } catch (error) {
      if (error instanceof PrototypeInferenceValidationError) {
        return apiError(400, error.code, error.message, noStore);
      }
      throw error;
    }

    const retryAfterMs = consumePrototypeInferenceRateLimit(prototypeId);
    if (retryAfterMs > 0) {
      const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
      return apiError(
        429,
        'rate_limited',
        `Prototype inference rate limit exceeded. Try again in ${retryAfterSeconds}s.`,
        { ...noStore, 'Retry-After': String(retryAfterSeconds) },
      );
    }

    try {
      const result = await runPrototypeInference({
        request: parsed,
        signal: request.signal,
      });
      return Response.json(result, { status: 200, headers: noStore });
    } catch (error) {
      if (error instanceof PrototypeInferenceError) {
        return apiError(error.status, error.code, error.message, noStore);
      }
      throw error;
    }
  });
