import { authorize, readJsonObject } from '@/lib/api-auth';
import {
  createPrototype,
  listPrototypes,
  noStore,
  prototypeApi,
} from '@/lib/prototype-server';

export const runtime = 'nodejs';

export const GET = (request: Request) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:read');
    if (caller instanceof Response) return caller;
    return Response.json(await listPrototypes(caller.uid), { headers: noStore });
  });

export const POST = (request: Request) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:write');
    if (caller instanceof Response) return caller;
    const body = await readJsonObject(request);
    if (body instanceof Response) return body;
    return Response.json(await createPrototype(caller.uid, body), {
      status: 201,
      headers: noStore,
    });
  });
