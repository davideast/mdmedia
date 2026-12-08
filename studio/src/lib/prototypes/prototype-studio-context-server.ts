/**
 * Server-side `#` Studio reference resolver for Prototype builder turns.
 *
 * `AppBuilderStrategy` streams workspace artifacts in a single fast pass
 * (`toolUseEnabled: false`). When the user attaches `#` Studio references
 * (`#doc`, `#storyboard`, `#narration`, `#analysis`, `#character`, `#prototype`,
 * etc.) in the `/prototypes` launchpad or inside `PrototypePromptThread`, this
 * module resolves their content in parallel via Studio's scope-checked Context
 * Tools and formats a bounded `<studio_references>` system prompt block.
 */

import type { Caller } from '../api-auth';
import { validateChatEntityReferences } from '../chat/references';
import { executeChatToolCall, type ChatToolContext } from '../chat/tools';
import type { ChatEntityReference } from '../chat/types';

const MAX_RESOLVED_REFERENCES = 12;
const MAX_PER_REFERENCE_CHARS = 8_000;
const MAX_TOTAL_REFERENCE_CHARS = 28_000;

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function formatSummaryForPrompt(
  ref: ChatEntityReference,
  modelSummary: Record<string, unknown>,
): string {
  switch (ref.kind) {
    case 'tree-doc': {
      const content = typeof modelSummary.content === 'string' ? modelSummary.content.trim() : '';
      const path = typeof modelSummary.path === 'string' ? modelSummary.path : ref.subId ?? '';
      return [path ? `Path: ${path}` : null, content].filter(Boolean).join('\n\n');
    }
    case 'narration':
    case 'analysis':
    case 'video':
    case 'image':
    case 'music':
    case 'sfx': {
      const lines: string[] = [];
      if (typeof modelSummary.voice === 'string') lines.push(`Voice: ${modelSummary.voice}`);
      if (typeof modelSummary.prompt === 'string' && modelSummary.prompt.trim()) {
        lines.push(`Prompt: ${modelSummary.prompt.trim()}`);
      }
      if (typeof modelSummary.lyrics === 'string' && modelSummary.lyrics.trim()) {
        lines.push(`Lyrics:\n${modelSummary.lyrics.trim()}`);
      }
      if (typeof modelSummary.content === 'string' && modelSummary.content.trim()) {
        lines.push(modelSummary.content.trim());
      } else if (typeof modelSummary.transcript === 'string' && modelSummary.transcript.trim()) {
        lines.push(modelSummary.transcript.trim());
      } else if (typeof modelSummary.answer === 'string' && modelSummary.answer.trim()) {
        lines.push(modelSummary.answer.trim());
      }
      return lines.length > 0 ? lines.join('\n\n') : JSON.stringify(modelSummary, null, 2);
    }
    case 'prototype': {
      const proto = (modelSummary.prototype ?? modelSummary) as Record<string, unknown>;
      const content = typeof proto.content === 'string' ? proto.content.trim() : '';
      const template = typeof proto.template === 'string' ? proto.template : '';
      return [template ? `Template: ${template}` : null, content]
        .filter(Boolean)
        .join('\n\n');
    }
    default:
      return JSON.stringify(modelSummary, null, 2);
  }
}

async function resolveSingleReference(
  ref: ChatEntityReference,
  baseCtx: Omit<ChatToolContext, 'callId'>,
): Promise<string | null> {
  if (ref.isLocalDraft) {
    const draftLabel = [ref.subtitle, ref.metaLabel].filter(Boolean).join(' · ');
    return `<studio_reference kind="${escapeXmlAttr(ref.kind)}" title="${escapeXmlAttr(ref.title)}" uri="${escapeXmlAttr(ref.uri)}">\nUnsaved workspace draft${draftLabel ? ` (${draftLabel})` : ''}.\n</studio_reference>`;
  }

  const ctx: ChatToolContext = {
    ...baseCtx,
    callId: `proto_ref_${ref.kind}_${ref.id}`.slice(0, 96),
  };

  let toolName: string;
  let args: Record<string, unknown>;

  switch (ref.kind) {
    case 'narration':
    case 'video':
    case 'image':
    case 'music':
    case 'sfx':
    case 'analysis':
      toolName = 'read_media_item';
      args = {
        mediaType: ref.kind,
        itemId: ref.id,
        ...(ref.subId ? { generationId: ref.subId } : {}),
        limit: MAX_PER_REFERENCE_CHARS,
      };
      break;
    case 'tree':
      toolName = 'read_tree';
      args = { treeId: ref.id };
      break;
    case 'tree-doc':
      toolName = 'read_tree_document';
      args = {
        treeId: ref.id,
        path: ref.subId ?? '',
        limit: MAX_PER_REFERENCE_CHARS,
      };
      break;
    case 'production':
      toolName = 'read_production';
      args = { productionId: ref.id };
      break;
    case 'cut':
      toolName = 'read_production_cut';
      args = {
        productionId: ref.id,
        ...(ref.subId ? { cutId: ref.subId } : {}),
      };
      break;
    case 'storyboard':
      toolName = 'read_storyboard';
      args = { storyboardId: ref.id };
      break;
    case 'character':
      toolName = 'read_character';
      args = {
        characterId: ref.subId ? `${ref.id}@${ref.subId}` : ref.id,
      };
      break;
    case 'playlist':
      toolName = 'read_playlist';
      args = { playlistId: ref.id };
      break;
    case 'prototype':
      toolName = 'read_prototype';
      args = {
        prototypeId: ref.id,
        limit: MAX_PER_REFERENCE_CHARS,
      };
      break;
  }

  const outcome = await executeChatToolCall(toolName, args, ctx);
  if (outcome.isError) {
    return null;
  }

  const formatted = truncateText(
    formatSummaryForPrompt(ref, outcome.modelSummary),
    MAX_PER_REFERENCE_CHARS,
  );
  if (!formatted.trim()) {
    return null;
  }

  return `<studio_reference kind="${escapeXmlAttr(ref.kind)}" title="${escapeXmlAttr(ref.title)}" uri="${escapeXmlAttr(ref.uri)}" href="${escapeXmlAttr(ref.href)}">\n${formatted}\n</studio_reference>`;
}

export interface ResolvePrototypeStudioReferencesOptions {
  caller: Caller;
  references: unknown;
  origin: string;
  signal: AbortSignal;
}

export async function resolvePrototypeStudioReferencesBlock(
  options: ResolvePrototypeStudioReferencesOptions,
): Promise<string | null> {
  const validated = validateChatEntityReferences(options.references);
  if (validated === 'invalid' || !validated || validated.length === 0) {
    return null;
  }

  const deduped: ChatEntityReference[] = [];
  const seenUris = new Set<string>();
  for (const ref of validated) {
    if (seenUris.has(ref.uri)) continue;
    seenUris.add(ref.uri);
    deduped.push(ref);
    if (deduped.length >= MAX_RESOLVED_REFERENCES) break;
  }

  const baseCtx: Omit<ChatToolContext, 'callId'> = {
    caller: options.caller,
    origin: options.origin,
    threadId: 'prototype_context',
    messageId: 'prototype_context',
    viewContext: null,
    confirmedByUser: false,
    signal: options.signal,
  };

  const settled = await Promise.allSettled(
    deduped.map((ref) => resolveSingleReference(ref, baseCtx)),
  );

  const blocks: string[] = [];
  let totalChars = 0;

  for (const entry of settled) {
    if (entry.status !== 'fulfilled' || !entry.value) continue;
    if (totalChars + entry.value.length > MAX_TOTAL_REFERENCE_CHARS) {
      const remaining = MAX_TOTAL_REFERENCE_CHARS - totalChars;
      if (remaining > 256) {
        blocks.push(truncateText(entry.value, remaining));
      }
      break;
    }
    blocks.push(entry.value);
    totalChars += entry.value.length;
  }

  if (blocks.length === 0) {
    return null;
  }

  return [
    '<studio_references>',
    'The user attached the following Studio items via `#` references. Ground the prototype’s structure, copy, data model, and visual/editorial choices directly in this material:',
    ...blocks,
    '</studio_references>',
  ].join('\n\n');
}
