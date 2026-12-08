import { authorize, readJsonObject } from '@/lib/api-auth';
import {
  deletePrototype,
  getPrototype,
  noStore,
  prototypeApi,
  updatePrototypeMetadata,
} from '@/lib/prototype-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

export const GET = (request: Request, { params }: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:read');
    if (caller instanceof Response) return caller;
    return Response.json(await getPrototype(caller.uid, (await params).id), {
      headers: noStore,
    });
  });

export const PUT = (request: Request, { params }: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:write');
    if (caller instanceof Response) return caller;
    const body = await readJsonObject(request);
    if (body instanceof Response) return body;
    return Response.json(
      await updatePrototypeMetadata(caller.uid, (await params).id, body),
      { headers: noStore },
    );
  });

export const DELETE = (request: Request, { params }: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:write');
    if (caller instanceof Response) return caller;
    await deletePrototype(caller.uid, (await params).id);
    return new Response(null, { status: 204, headers: noStore });
  });
