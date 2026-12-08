import {
  apiError,
  authorize,
  forbiddenScope,
  hasScope,
  readJsonObject,
} from '@/lib/api-auth';
import { apiOrigin } from '@/lib/api-origin';
import { validateChatEntityReferences } from '@/lib/chat/references';
import { isPrototypeSlashCommandId } from '@/lib/chat/slash-commands';
import {
  CHAT_EFFORT_LEVELS,
  CHAT_MODELS,
  isChatEffortLevel,
  isChatModelName,
  type ChatEffortLevel,
  type ChatModelName,
  type SlashCommandId,
} from '@/lib/chat/types';
import { validMediaId } from '@/lib/image-request';
import { getPrototype, prototypeApi } from '@/lib/prototype-server';
import {
  createPrototypeStudioTurnSseStream,
  resolvePrototypeStudioTurnCommand,
} from '@/lib/prototypes/prototype-studio-turn-server';
import { loadUserSettings } from '@/lib/user-settings-server';

export const runtime = 'nodejs';

type Context = { params: Promise<{ id: string }> };

const MAX_STUDIO_TURN_CHARS = 16_000;

export const POST = (request: Request, context: Context) =>
  prototypeApi(async () => {
    const caller = await authorize(request, 'prototypes:write');
    if (caller instanceof Response) return caller;
    if (!hasScope(caller, 'chat:use')) return forbiddenScope('chat:use');

    const { id } = await context.params;
    const prototypeId = decodeURIComponent(id).trim();
    await getPrototype(caller.uid, prototypeId);

    const body = await readJsonObject(request);
    if (body instanceof Response) return body;

    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (text.length > MAX_STUDIO_TURN_CHARS) {
      return apiError(
        400,
        'message_too_long',
        `Messages are limited to ${MAX_STUDIO_TURN_CHARS.toLocaleString('en-US')} characters.`,
      );
    }

    let explicitSlashCommand: SlashCommandId | null = null;
    if (body.slashCommand !== undefined && body.slashCommand !== null) {
      if (typeof body.slashCommand !== 'string' || !isPrototypeSlashCommandId(body.slashCommand)) {
        return apiError(
          400,
          'invalid_slash_command',
          'Provide a supported Studio slash command (/image, /video, /music, /narrate, /analyze, /doc, /find, /open).',
        );
      }
      explicitSlashCommand = body.slashCommand.toLowerCase() as SlashCommandId;
    }

    const resolvedCommand = resolvePrototypeStudioTurnCommand(text, explicitSlashCommand);
    const slashCommand = resolvedCommand.slashCommand;

    const references = validateChatEntityReferences(body.references);
    if (references === 'invalid') {
      return apiError(
        400,
        'invalid_references',
        '`references` must be a list of up to 20 valid Studio entity references.',
      );
    }

    let turnId: string | undefined;
    if (body.turnId !== undefined && body.turnId !== null) {
      if (typeof body.turnId !== 'string' || !validMediaId(body.turnId)) {
        return apiError(400, 'invalid_turn_id', 'Invalid `turnId`.');
      }
      turnId = body.turnId;
    }

    let requestedModel: ChatModelName | undefined;
    if (body.model !== undefined && body.model !== null) {
      if (!isChatModelName(body.model)) {
        return apiError(
          400,
          'invalid_chat_model',
          `Model must be one of ${CHAT_MODELS.join(', ')}.`,
        );
      }
      requestedModel = body.model;
    }

    if (body.autoModel !== undefined && typeof body.autoModel !== 'boolean') {
      return apiError(400, 'invalid_chat_model', '`autoModel` must be true or false.');
    }
    const autoModel = body.autoModel === true;

    let requestedEffort: ChatEffortLevel | undefined;
    if (body.effort !== undefined && body.effort !== null) {
      if (!isChatEffortLevel(body.effort)) {
        return apiError(
          400,
          'invalid_chat_effort',
          `Effort must be one of ${CHAT_EFFORT_LEVELS.join(', ')}.`,
        );
      }
      requestedEffort = body.effort;
    }

    if (requestedModel === undefined || requestedEffort === undefined) {
      const saved = await loadUserSettings(caller.uid).catch(() => null);
      if (saved) {
        if (requestedModel === undefined) requestedModel = saved.chatModel;
        if (requestedEffort === undefined) requestedEffort = saved.chatEffort;
      }
    }

    const stream = createPrototypeStudioTurnSseStream({
      caller,
      prototypeId,
      ...(turnId ? { turnId } : {}),
      text,
      slashCommand,
      ...(references ? { references } : {}),
      ...(requestedModel ? { model: requestedModel } : {}),
      ...(autoModel ? { autoModel: true } : {}),
      ...(requestedEffort ? { effort: requestedEffort } : {}),
      origin: apiOrigin(request),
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
