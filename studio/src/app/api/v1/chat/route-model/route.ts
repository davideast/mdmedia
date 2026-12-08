import { apiError, authorize, readJsonObject } from '../../../../../lib/api-auth';
import { resolveChatDecisionsClient } from '../../../../../lib/chat/chat-agent-server';
import { routeChatModel, type ChatRoutingSurface } from '../../../../../lib/chat/model-router';
import { getSlashCommand } from '../../../../../lib/chat/slash-commands';
import { configuredChatModel } from '../../../../../lib/chat/interactions-stream';
import { CHAT_REFERENCE_KINDS } from '../../../../../lib/chat/types';

export const runtime = 'nodejs';

const MAX_MESSAGE_CHARS = 32_000;
const SURFACES: readonly ChatRoutingSurface[] = ['chat', 'prototype'];
const REFERENCE_KINDS: readonly string[] = CHAT_REFERENCE_KINDS;

/**
 * POST /api/v1/chat/route-model
 *
 * Picks the model for one message when the caller has chosen "Auto model" on a
 * surface that runs its own model steps. Always answers with a model: routing
 * problems resolve to the configured default and are named in `routing`.
 */
export async function POST(request: Request): Promise<Response> {
  const caller = await authorize(request, 'chat:use');
  if (caller instanceof Response) return caller;

  const body = await readJsonObject(request);
  if (body instanceof Response) return body;

  if (body.text !== undefined && typeof body.text !== 'string') {
    return apiError(400, 'invalid_text', '`text` must be a string.');
  }
  const text = (body.text ?? '').trim();
  if (text.length > MAX_MESSAGE_CHARS) {
    return apiError(400, 'message_too_long', 'The message is too long to route.');
  }

  let surface: ChatRoutingSurface = 'chat';
  if (body.surface !== undefined) {
    if (!SURFACES.includes(body.surface as ChatRoutingSurface)) {
      return apiError(400, 'invalid_surface', `\`surface\` must be one of ${SURFACES.join(', ')}.`);
    }
    surface = body.surface as ChatRoutingSurface;
  }

  let referenceKinds: string[] = [];
  if (body.referenceKinds !== undefined) {
    const kinds = body.referenceKinds;
    if (
      !Array.isArray(kinds) ||
      kinds.length > 20 ||
      kinds.some((kind) => typeof kind !== 'string' || !REFERENCE_KINDS.includes(kind))
    ) {
      return apiError(
        400,
        'invalid_reference_kinds',
        '`referenceKinds` must be a list of up to 20 Studio reference kinds.',
      );
    }
    referenceKinds = kinds as string[];
  }

  let slashCommand: string | null = null;
  if (body.slashCommand !== undefined && body.slashCommand !== null) {
    const entry = typeof body.slashCommand === 'string' ? getSlashCommand(body.slashCommand) : null;
    if (!entry) {
      return apiError(400, 'invalid_slash_command', '`slashCommand` must be a valid command name.');
    }
    slashCommand = entry.command;
  }

  const outcome = await routeChatModel({
    client: resolveChatDecisionsClient(),
    input: { text, referenceKinds, slashCommand, surface },
    defaultModel: configuredChatModel(),
    signal: request.signal,
  });
  return Response.json(outcome, { headers: { 'Cache-Control': 'no-store' } });
}
