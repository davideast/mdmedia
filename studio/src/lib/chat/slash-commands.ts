/**
 * Browser-and-server-safe `/slash` command catalog and input matching helpers.
 */

import type { SlashCommandId } from './types';

export interface SlashCommandEntry {
  command: SlashCommandId;
  /** Bound server tool name, or `null` for client-only commands (`/new`). */
  toolName: string | null;
  /** Short verb phrase displayed in `ChatSlashPopover`. */
  summary: string;
  /** Placeholder shown in `<textarea>` while the command chip is bound. */
  argumentHint: string;
  /**
   * Tool choice pinning behavior on Step 0 of the Gemini Interactions turn:
   * - `'single'`: force `allowed_tools: { mode: 'any', tools: [toolName] }`
   * - `'context-then-tool'`: allow context readers + target tool on Step 0
   * - `'auto'`: keep `tool_choice: 'auto'` with system prompt hint
   */
  pinMode: 'single' | 'context-then-tool' | 'auto' | 'client-only';
}

export const CHAT_SLASH_COMMANDS: readonly SlashCommandEntry[] = [
  {
    command: 'analyze',
    toolName: 'analyze_video',
    summary: 'Analyze a video, clip, or YouTube link',
    argumentHint: 'What should Studio look for in this video?',
    pinMode: 'single',
  },
  {
    command: 'narrate',
    toolName: 'create_narration',
    summary: 'Synthesize audio narration from text or active doc',
    argumentHint: 'Describe what to narrate, or say "narrate this doc"…',
    pinMode: 'context-then-tool',
  },
  {
    command: 'image',
    toolName: 'generate_image',
    summary: 'Generate an image in Studio',
    argumentHint: 'Describe the image to generate…',
    pinMode: 'single',
  },
  {
    command: 'video',
    toolName: 'generate_video',
    summary: 'Generate a video clip in Studio',
    argumentHint: 'Describe the shot or motion…',
    pinMode: 'single',
  },
  {
    command: 'music',
    toolName: 'generate_music',
    summary: 'Generate music or an instrumental cue',
    argumentHint: 'Describe mood, tempo, instruments, or lyrics…',
    pinMode: 'single',
  },
  {
    command: 'doc',
    toolName: 'upsert_tree_document',
    summary: 'Create or update a Markdown tree document',
    argumentHint: 'Create or update a tree document…',
    pinMode: 'context-then-tool',
  },
  {
    command: 'prototype',
    toolName: 'create_prototype',
    summary: 'Build an interactive prototype app from context',
    argumentHint: 'Describe the interactive app or prototype to build…',
    pinMode: 'context-then-tool',
  },
  {
    command: 'drive',
    toolName: 'drive_prototype',
    summary: 'Drive and interact with a live prototype app',
    argumentHint: 'Describe what the agent should click, fill, test, or capture…',
    pinMode: 'context-then-tool',
  },
  {
    command: 'find',
    toolName: 'search_library',
    summary: 'Search videos, narrations, images, music, and analyses',
    argumentHint: 'Search videos, narrations, images, music, analyses…',
    pinMode: 'single',
  },
  {
    command: 'context',
    toolName: 'get_active_view_context',
    summary: 'Inspect what is currently open on screen',
    argumentHint: 'Ask about what is currently open on screen…',
    pinMode: 'single',
  },
  {
    command: 'open',
    toolName: 'open_in_studio',
    summary: 'Open a Library item, route, or tree document',
    argumentHint: 'Item name, media type, or tree document to open…',
    pinMode: 'context-then-tool',
  },
  {
    command: 'new',
    toolName: null,
    summary: 'Start a fresh chat thread',
    argumentHint: 'Press Enter to start a new chat',
    pinMode: 'client-only',
  },
] as const;

const BY_COMMAND = new Map<string, SlashCommandEntry>(
  CHAT_SLASH_COMMANDS.map((entry) => [entry.command, entry]),
);

export function getSlashCommand(command: string | null | undefined): SlashCommandEntry | null {
  if (!command) return null;
  return BY_COMMAND.get(command.toLowerCase()) ?? null;
}

/**
 * Filters `CHAT_SLASH_COMMANDS` when the user types `/<query>` at the start of
 * the composer. Command prefix matches rank ahead of summary keyword matches.
 */
export function filterSlashCommands(
  query: string,
  commands: readonly SlashCommandEntry[] = CHAT_SLASH_COMMANDS,
): SlashCommandEntry[] {
  const normalized = query.trim().toLowerCase().replace(/^\//, '');
  if (!normalized) return [...commands];
  const prefixMatches: SlashCommandEntry[] = [];
  const keywordMatches: SlashCommandEntry[] = [];
  for (const entry of commands) {
    if (entry.command.startsWith(normalized)) {
      prefixMatches.push(entry);
    } else if (entry.summary.toLowerCase().includes(normalized)) {
      keywordMatches.push(entry);
    }
  }
  return [...prefixMatches, ...keywordMatches];
}

/**
 * Extracts a leading `/command` token if the user typed `/analyze what happens`
 * directly and pressed Enter without explicitly clicking the popover.
 */
export function extractLeadingSlashCommand(rawText: string): {
  slashCommand: SlashCommandEntry | null;
  remainingText: string;
} {
  const match = /^\/([a-zA-Z-]+)(?:\s+([\s\S]*))?$/.exec(rawText.trim());
  if (!match) return { slashCommand: null, remainingText: rawText };
  const entry = getSlashCommand(match[1]);
  if (!entry) return { slashCommand: null, remainingText: rawText };
  return {
    slashCommand: entry,
    remainingText: (match[2] ?? '').trim(),
  };
}

/**
 * Studio slash commands executed server-side via `/api/v1/prototypes/[id]/studio-turn`.
 * Client-local `/drive` is intentionally excluded here so `isPrototypeSlashCommandId`
 * rejects `/drive` on the server endpoint while the prototype composer `/` menu exposes it.
 */
export const PROTOTYPE_SLASH_COMMAND_IDS: readonly SlashCommandId[] = [
  'image',
  'video',
  'music',
  'narrate',
  'analyze',
  'doc',
  'find',
  'open',
] as const;

const PROTOTYPE_SLASH_COMMAND_SET = new Set<SlashCommandId>(PROTOTYPE_SLASH_COMMAND_IDS);

export const PROTOTYPE_COMPOSER_SLASH_COMMAND_IDS: readonly SlashCommandId[] = [
  'drive',
  ...PROTOTYPE_SLASH_COMMAND_IDS,
] as const;

const PROTOTYPE_COMPOSER_SLASH_COMMAND_SET = new Set<SlashCommandId>(
  PROTOTYPE_COMPOSER_SLASH_COMMAND_IDS,
);

export const PROTOTYPE_SLASH_COMMANDS: readonly SlashCommandEntry[] = CHAT_SLASH_COMMANDS.filter(
  (entry) => PROTOTYPE_COMPOSER_SLASH_COMMAND_SET.has(entry.command),
);

export function isPrototypeSlashCommandId(value: string | null | undefined): value is SlashCommandId {
  return Boolean(value && PROTOTYPE_SLASH_COMMAND_SET.has(value.toLowerCase() as SlashCommandId));
}

export function filterPrototypeSlashCommands(query: string): SlashCommandEntry[] {
  return filterSlashCommands(query, PROTOTYPE_SLASH_COMMANDS);
}

export function extractLeadingPrototypeSlashCommand(rawText: string): {
  slashCommand: SlashCommandEntry | null;
  remainingText: string;
} {
  const parsed = extractLeadingSlashCommand(rawText);
  if (!parsed.slashCommand || !PROTOTYPE_COMPOSER_SLASH_COMMAND_SET.has(parsed.slashCommand.command)) {
    return { slashCommand: null, remainingText: rawText };
  }
  return parsed;
}
