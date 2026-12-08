import { authorize, readJsonObject } from '@/lib/api-auth';
import {
  listPrototypeTurns,
  noStore,
  prototypeApi,
  savePrototypeTurn,
} from '@/lib/prototype-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

export const GET = (request: Request, { params }: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:read');
    if (caller instanceof Response) return caller;
    const { id } = await params;
    return Response.json(await listPrototypeTurns(caller.uid, id), {
      headers: noStore,
    });
  });

export const POST = (request: Request, { params }: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:write');
    if (caller instanceof Response) return caller;
    const body = await readJsonObject(request);
    if (body instanceof Response) return body;
    const { id } = await params;
    return Response.json(await savePrototypeTurn(caller.uid, id, body), {
      headers: noStore,
    });
  });
