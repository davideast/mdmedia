import { authorize, readJsonObject } from '@/lib/api-auth';
import {
  clearPrototypePracticeJournal,
  loadPrototypePracticeJournal,
  noStore,
  prototypeApi,
  savePrototypePracticeJournal,
} from '@/lib/prototype-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

export const GET = (request: Request, { params }: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:read');
    if (caller instanceof Response) return caller;
    const { id } = await params;
    return Response.json(await loadPrototypePracticeJournal(caller.uid, id), {
      headers: noStore,
    });
  });

export const PUT = (request: Request, { params }: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:write');
    if (caller instanceof Response) return caller;
    const body = await readJsonObject(request);
    if (body instanceof Response) return body;
    const { id } = await params;
    return Response.json(await savePrototypePracticeJournal(caller.uid, id, body), {
      headers: noStore,
    });
  });

export const DELETE = (request: Request, { params }: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:write');
    if (caller instanceof Response) return caller;
    const { id } = await params;
    return Response.json(await clearPrototypePracticeJournal(caller.uid, id), {
      headers: noStore,
    });
  });
