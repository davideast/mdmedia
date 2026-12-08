import { authorize } from '@/lib/api-auth';
import {
  loadPrototypeSnapshotBinary,
  noStore,
  prototypeApi,
  resetPrototypeToStarter,
  savePrototypeSnapshotBinary,
} from '@/lib/prototype-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

export const GET = (request: Request, { params }: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:read');
    if (caller instanceof Response) return caller;
    const { binaryFrame, revision } = await loadPrototypeSnapshotBinary(
      caller.uid,
      (await params).id,
    );
    return new Response(Buffer.from(binaryFrame), {
      status: 200,
      headers: {
        ...noStore,
        'Content-Type': 'application/octet-stream',
        'X-Prototype-Revision': String(revision),
      },
    });
  });

export const PUT = (request: Request, { params }: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:write');
    if (caller instanceof Response) return caller;
    const headerRev = request.headers.get('x-expected-revision');
    const expectedRevision = headerRev !== null && headerRev !== '' ? Number(headerRev) : undefined;
    const bytes = new Uint8Array(await request.arrayBuffer());
    const updated = await savePrototypeSnapshotBinary(
      caller.uid,
      (await params).id,
      bytes,
      expectedRevision,
    );
    return Response.json(updated, { headers: noStore });
  });

export const POST = (request: Request, { params }: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:write');
    if (caller instanceof Response) return caller;
    const updated = await resetPrototypeToStarter(caller.uid, (await params).id);
    return Response.json(updated, { headers: noStore });
  });
