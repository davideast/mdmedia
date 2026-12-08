import { authorize } from '@/lib/api-auth';
import {
  loadPrototypeTurnCheckpoint,
  noStore,
  prototypeApi,
} from '@/lib/prototype-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string; turnId: string }> };

export const GET = (request: Request, { params }: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:read');
    if (caller instanceof Response) return caller;
    const { id, turnId } = await params;
    return Response.json(await loadPrototypeTurnCheckpoint(caller.uid, id, turnId), {
      headers: noStore,
    });
  });
