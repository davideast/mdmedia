import { authorize, readJsonObject } from '@/lib/api-auth';
import { getPrototype, noStore, prototypeApi } from '@/lib/prototype-server';
import { resolvePrototypeLockfile } from '@/lib/prototypes/prototype-lockfile-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

export const POST = (request: Request, context: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:write');
    if (caller instanceof Response) return caller;

    const { id } = await context.params;
    await getPrototype(caller.uid, decodeURIComponent(id));

    const body = await readJsonObject(request);
    if (body instanceof Response) return body;

    const resolved = await resolvePrototypeLockfile(body, request.signal);
    return Response.json(resolved, { status: 200, headers: noStore });
  });
