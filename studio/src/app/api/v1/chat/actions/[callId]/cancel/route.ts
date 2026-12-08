import { apiError, authorize } from '../../../../../../../lib/api-auth';
import {
  cancelStagedChatAction,
  ChatConfirmError,
} from '../../../../../../../lib/chat/chat-confirm-server';
import { validMediaId } from '../../../../../../../lib/image-request';

export const runtime = 'nodejs';

type Context = { params: Promise<{ callId: string }> };

function decodeId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * POST /api/v1/chat/actions/[callId]/cancel
 *
 * Cancels a staged chat action idempotently without executing it, returning
 * `{ ok: true, action, card, replayed }`.
 */
export async function POST(request: Request, context: Context): Promise<Response> {
  const caller = await authorize(request, 'chat:use');
  if (caller instanceof Response) return caller;

  const callId = decodeId((await context.params).callId).trim();
  if (!validMediaId(callId)) {
    return apiError(400, 'invalid_call_id', 'Invalid staged action callId.');
  }

  try {
    const result = await cancelStagedChatAction({
      caller,
      callId,
    });
    return Response.json(
      {
        ok: true,
        action: result.action,
        card: result.card,
        replayed: result.replayed,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    if (error instanceof ChatConfirmError) {
      return apiError(error.status, error.code, error.message);
    }
    console.error('[chat/actions/:callId/cancel] unexpected error:', error);
    return apiError(500, 'internal_error', 'Could not cancel that staged action.');
  }
}
