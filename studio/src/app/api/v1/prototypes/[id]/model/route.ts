import { authorize, readJsonObject } from '@/lib/api-auth';
import { apiOrigin } from '@/lib/api-origin';
import { getPrototype, prototypeApi } from '@/lib/prototype-server';
import { createPrototypeModelSseStream } from '@/lib/prototypes/prototype-model-server';
import { loadUserSettings } from '@/lib/user-settings-server';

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

    const userSettings = await loadUserSettings(caller.uid).catch(() => null);

    const stream = createPrototypeModelSseStream({
      requestBody: body,
      caller,
      origin: apiOrigin(request),
      defaultModel: userSettings?.chatModel,
      defaultEffort: userSettings?.chatEffort,
      signal: request.signal,
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  });
