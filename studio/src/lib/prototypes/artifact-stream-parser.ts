/**
 * Incremental chunk-by-chunk parser for Studio Prototypes real-time artifact streaming.
 *
 * Parses unescaped streaming blocks emitted by Gemini (`models.generateContentStream`):
 * - `<prototype_title>App Name</prototype_title>`
 * - `<install_packages packages="pkgA,pkgB" dev="pkgC" />`
 * - `<file path="src/components/Card.tsx">...source...</file>`
 * - `<edit path="src/App.tsx"><search>...</search><replace>...</replace></edit>`
 * - `<delete_file path="src/obsolete.ts" />`
 *
 * Prose outside artifact tags streams immediately with a small `<`-prefix holdback
 * so partial opening tags never leak into user-visible markdown.
 */

export type ArtifactStreamEvent =
  | { kind: 'prose'; delta: string }
  | { kind: 'thinking'; delta: string }
  | { kind: 'title'; title: string }
  | {
      kind: 'install_packages';
      callId: string;
      packages: string[];
      devPackages: string[];
    }
  | {
      kind: 'file.started';
      callId: string;
      path: string;
    }
  | {
      kind: 'file.progress';
      callId: string;
      path: string;
      lineCount: number;
      charCount: number;
      codePreview: string;
    }
  | {
      kind: 'file.completed';
      callId: string;
      path: string;
      content: string;
      lineCount: number;
    }
  | {
      kind: 'edit.started';
      callId: string;
      path: string;
    }
  | {
      kind: 'edit.progress';
      callId: string;
      path: string;
      lineCount: number;
      codePreview: string;
    }
  | {
      kind: 'edit.completed';
      callId: string;
      path: string;
      replacements: Array<{ oldText: string; newText: string }>;
      lineCount: number;
      codePreview: string;
    }
  | {
      kind: 'delete_file';
      callId: string;
      path: string;
    }
  | {
      kind: 'unclosed_artifact';
      tagName: string;
      path?: string;
    };

const ARTIFACT_TAG_NAMES = [
  'prototype_title',
  'thinking',
  'install_packages',
  'file',
  'edit',
  'delete_file',
] as const;

type ArtifactTagName = (typeof ARTIFACT_TAG_NAMES)[number];

const MAX_OPEN_TAG_SCAN_CHARS = 512;
const MAX_PREVIEW_CHARS = 8_000;

export function normalizeArtifactRelativePath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, '/').replace(/^\/workspace\/+/, '');
  return trimmed.replace(/^\.\/+/, '').replace(/^\/+/, '');
}

export function countSourceLines(text: string): number {
  if (!text) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  if (text.endsWith('\n') && count > 1) {
    count -= 1;
  }
  return count;
}

const EMPTY_FENCE = /(^|\n)[ \t]*(```|~~~)[A-Za-z0-9_+-]*[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]*\2[ \t]*(?=\r?\n|$)/g;
const TRAILING_OPEN_FENCE = /(^|\n)[ \t]*(```|~~~)[A-Za-z0-9_+-]*[ \t]*(?:\r?\n[ \t]*)*$/;

/**
 * Removes code fences left empty in builder prose. Models sometimes wrap their
 * artifact tags in a fence such as ```xml; once the tags are taken out, only
 * the empty fence remains and would show as a blank code block. A fence that
 * has opened but has no content yet is hidden too, so it does not flash while
 * the reply streams.
 */
export function stripEmptyCodeFences(text: string): string {
  if (!text.includes('```') && !text.includes('~~~')) return text;
  return text
    .replace(EMPTY_FENCE, '$1')
    .replace(TRAILING_OPEN_FENCE, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function stripWrappingCodeFence(rawContent: string): string {
  let content = rawContent;
  if (content.startsWith('\r\n')) {
    content = content.slice(2);
  } else if (content.startsWith('\n')) {
    content = content.slice(1);
  }

  const trimmed = content.trim();
  const fenceMatch = /^```[A-Za-z0-9_+-]*[ \t]*\r?\n([\s\S]*?)\r?\n```$/.exec(trimmed);
  if (fenceMatch) {
    return `${fenceMatch[1]!}\n`;
  }
  return content;
}

function parseAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(attrText)) !== null) {
    const key = match[1]!;
    const val = match[2] ?? match[3] ?? '';
    attrs[key] = val;
  }
  return attrs;
}

function splitPackageList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseInstallBodyOrAttrs(
  attrs: Record<string, string>,
  bodyText: string,
): { packages: string[]; devPackages: string[] } {
  const packages = [...splitPackageList(attrs.packages), ...splitPackageList(attrs.add)];
  const devPackages = [...splitPackageList(attrs.dev), ...splitPackageList(attrs.devPackages)];

  const trimmedBody = bodyText.trim();
  if (trimmedBody) {
    try {
      const parsed = JSON.parse(trimmedBody) as {
        packages?: unknown;
        devPackages?: unknown;
        dev?: unknown;
      };
      if (Array.isArray(parsed.packages)) {
        for (const p of parsed.packages) {
          if (typeof p === 'string' && p.trim()) packages.push(p.trim());
        }
      }
      const rawDev = Array.isArray(parsed.devPackages)
        ? parsed.devPackages
        : Array.isArray(parsed.dev)
          ? parsed.dev
          : [];
      for (const p of rawDev) {
        if (typeof p === 'string' && p.trim()) devPackages.push(p.trim());
      }
    } catch {
      for (const item of splitPackageList(trimmedBody)) {
        packages.push(item);
      }
    }
  }

  return {
    packages: [...new Set(packages)],
    devPackages: [...new Set(devPackages)],
  };
}

export function parseEditReplacements(
  rawBody: string,
): Array<{ oldText: string; newText: string }> {
  const replacements: Array<{ oldText: string; newText: string }> = [];
  const pairRegex = /<search>([\s\S]*?)<\/search>\s*<replace>([\s\S]*?)<\/replace>/g;
  let match: RegExpExecArray | null;
  while ((match = pairRegex.exec(rawBody)) !== null) {
    let oldText = match[1]!;
    let newText = match[2]!;
    if (oldText.startsWith('\r\n')) oldText = oldText.slice(2);
    else if (oldText.startsWith('\n')) oldText = oldText.slice(1);
    if (oldText.endsWith('\r\n')) oldText = oldText.slice(0, -2);
    else if (oldText.endsWith('\n')) oldText = oldText.slice(0, -1);

    if (newText.startsWith('\r\n')) newText = newText.slice(2);
    else if (newText.startsWith('\n')) newText = newText.slice(1);
    if (newText.endsWith('\r\n')) newText = newText.slice(0, -2);
    else if (newText.endsWith('\n')) newText = newText.slice(0, -1);

    if (oldText.length > 0) {
      replacements.push({ oldText, newText });
    }
  }
  return replacements;
}

function couldStartArtifactTag(tail: string): boolean {
  // `tail` begins with `<`
  const lower = tail.toLowerCase();
  if (lower === '<' || lower === '</') return true;
  for (const tag of ARTIFACT_TAG_NAMES) {
    const openPrefix = `<${tag}`;
    if (openPrefix.startsWith(lower)) return true;
    if (
      lower.startsWith(openPrefix) &&
      (lower.length === openPrefix.length ||
        lower[openPrefix.length] === ' ' ||
        lower[openPrefix.length] === '\t' ||
        lower[openPrefix.length] === '\r' ||
        lower[openPrefix.length] === '\n' ||
        lower[openPrefix.length] === '/' ||
        lower[openPrefix.length] === '>')
    ) {
      return lower.length < MAX_OPEN_TAG_SCAN_CHARS && !lower.includes('>');
    }
  }
  return false;
}

interface ParsedOpenTag {
  tagName: ArtifactTagName;
  attrs: Record<string, string>;
  selfClosing: boolean;
  startIndex: number;
  endIndex: number;
}

function findNextArtifactOpenTag(buffer: string): {
  tag: ParsedOpenTag | null;
  holdFromIndex: number | null;
} {
  let searchFrom = 0;
  while (searchFrom < buffer.length) {
    const ltIdx = buffer.indexOf('<', searchFrom);
    if (ltIdx === -1) {
      return { tag: null, holdFromIndex: null };
    }

    const tail = buffer.slice(ltIdx);
    const openMatch =
      /^<(prototype_title|thinking|install_packages|file|edit|delete_file)(?=[\s/>])([\s\S]*?)>/.exec(tail);
    if (openMatch) {
      const fullMatch = openMatch[0]!;
      const tagName = openMatch[1]! as ArtifactTagName;
      const rawInner = openMatch[2]!;
      const selfClosing = rawInner.trimEnd().endsWith('/');
      const attrSource = selfClosing ? rawInner.trimEnd().slice(0, -1) : rawInner;
      return {
        tag: {
          tagName,
          attrs: parseAttributes(attrSource),
          selfClosing,
          startIndex: ltIdx,
          endIndex: ltIdx + fullMatch.length,
        },
        holdFromIndex: null,
      };
    }

    if (couldStartArtifactTag(tail)) {
      return { tag: null, holdFromIndex: ltIdx };
    }

    searchFrom = ltIdx + 1;
  }

  return { tag: null, holdFromIndex: null };
}

type ActiveTagState = {
  tagName: ArtifactTagName;
  callId: string;
  path: string;
  attrs: Record<string, string>;
  lastProgressLines: number;
  lastProgressChars: number;
  emittedThinkingChars: number;
};

export interface ArtifactStreamParser {
  push(chunk: string): ArtifactStreamEvent[];
  finish(): ArtifactStreamEvent[];
}

export function createArtifactStreamParser(idPrefix = 'art'): ArtifactStreamParser {
  let buffer = '';
  let activeTag: ActiveTagState | null = null;
  let seq = 0;

  const nextCallId = (kind: string) => {
    seq += 1;
    return `${idPrefix}_${kind}_${seq}`;
  };

  function emitProse(raw: string, out: ArtifactStreamEvent[]): void {
    if (!raw) return;
    out.push({ kind: 'prose', delta: raw });
  }

  function processBuffer(isFinal: boolean): ArtifactStreamEvent[] {
    const events: ArtifactStreamEvent[] = [];

    while (buffer.length > 0) {
      if (!activeTag) {
        const { tag, holdFromIndex } = findNextArtifactOpenTag(buffer);
        if (tag) {
          if (tag.startIndex > 0) {
            emitProse(buffer.slice(0, tag.startIndex), events);
          }
          buffer = buffer.slice(tag.endIndex);

          if (tag.selfClosing) {
            if (tag.tagName === 'install_packages') {
              const parsedPkg = parseInstallBodyOrAttrs(tag.attrs, '');
              if (parsedPkg.packages.length > 0 || parsedPkg.devPackages.length > 0) {
                events.push({
                  kind: 'install_packages',
                  callId: nextCallId('pkg'),
                  packages: parsedPkg.packages,
                  devPackages: parsedPkg.devPackages,
                });
              }
            } else if (tag.tagName === 'delete_file') {
              const relPath = normalizeArtifactRelativePath(tag.attrs.path ?? '');
              if (relPath) {
                events.push({
                  kind: 'delete_file',
                  callId: nextCallId('del'),
                  path: relPath,
                });
              }
            }
            continue;
          }

          const relPath = normalizeArtifactRelativePath(tag.attrs.path ?? '');
          const callId = nextCallId(tag.tagName);
          activeTag = {
            tagName: tag.tagName,
            callId,
            path: relPath,
            attrs: tag.attrs,
            lastProgressLines: 0,
            lastProgressChars: 0,
            emittedThinkingChars: 0,
          };

          if (tag.tagName === 'file' && relPath) {
            events.push({ kind: 'file.started', callId, path: relPath });
          } else if (tag.tagName === 'edit' && relPath) {
            events.push({ kind: 'edit.started', callId, path: relPath });
          }
          continue;
        }

        if (!isFinal && holdFromIndex !== null) {
          if (holdFromIndex > 0) {
            emitProse(buffer.slice(0, holdFromIndex), events);
            buffer = buffer.slice(holdFromIndex);
          }
          break;
        }

        emitProse(buffer, events);
        buffer = '';
        break;
      }

      // Inside an open artifact tag: look for `</tagName>`
      const closeLiteral = `</${activeTag.tagName}>`;
      const closeIdx = buffer.indexOf(closeLiteral);

      if (closeIdx !== -1) {
        const bodyRaw = buffer.slice(0, closeIdx);
        buffer = buffer.slice(closeIdx + closeLiteral.length);
        const completed = activeTag;
        activeTag = null;

        if (completed.tagName === 'prototype_title') {
          const cleanTitle = bodyRaw.replace(/\s+/g, ' ').trim().slice(0, 120);
          if (cleanTitle) {
            events.push({ kind: 'title', title: cleanTitle });
          }
        } else if (completed.tagName === 'thinking') {
          const remaining = bodyRaw.slice(completed.emittedThinkingChars);
          const cleaned =
            completed.emittedThinkingChars === 0
              ? remaining.replace(/^\r?\n/, '')
              : remaining;
          if (cleaned) {
            events.push({ kind: 'thinking', delta: cleaned });
          }
        } else if (completed.tagName === 'install_packages') {
          const parsedPkg = parseInstallBodyOrAttrs(completed.attrs, bodyRaw);
          if (parsedPkg.packages.length > 0 || parsedPkg.devPackages.length > 0) {
            events.push({
              kind: 'install_packages',
              callId: completed.callId,
              packages: parsedPkg.packages,
              devPackages: parsedPkg.devPackages,
            });
          }
        } else if (completed.tagName === 'delete_file') {
          const relPath =
            completed.path || normalizeArtifactRelativePath(bodyRaw);
          if (relPath) {
            events.push({
              kind: 'delete_file',
              callId: completed.callId,
              path: relPath,
            });
          }
        } else if (completed.tagName === 'file' && completed.path) {
          const cleaned = stripWrappingCodeFence(bodyRaw);
          events.push({
            kind: 'file.completed',
            callId: completed.callId,
            path: completed.path,
            content: cleaned,
            lineCount: countSourceLines(cleaned),
          });
        } else if (completed.tagName === 'edit' && completed.path) {
          const replacements = parseEditReplacements(bodyRaw);
          events.push({
            kind: 'edit.completed',
            callId: completed.callId,
            path: completed.path,
            replacements,
            lineCount: countSourceLines(bodyRaw.trim()),
            codePreview: bodyRaw.trim().slice(0, MAX_PREVIEW_CHARS),
          });
        }
        continue;
      }

      // Closing tag has not arrived yet; emit live deltas for `<thinking>`, `<file>`, and `<edit>`
      if (!isFinal) {
        const safePreviewLen = Math.max(0, buffer.length - closeLiteral.length);
        if (activeTag.tagName === 'thinking' && safePreviewLen > activeTag.emittedThinkingChars) {
          const chunkRaw = buffer.slice(activeTag.emittedThinkingChars, safePreviewLen);
          const cleaned =
            activeTag.emittedThinkingChars === 0
              ? chunkRaw.replace(/^\r?\n/, '')
              : chunkRaw;
          activeTag.emittedThinkingChars = safePreviewLen;
          if (cleaned) {
            events.push({ kind: 'thinking', delta: cleaned });
          }
          break;
        }
        const visibleSoFar = stripWrappingCodeFence(buffer.slice(0, safePreviewLen));
        const lines = countSourceLines(visibleSoFar);
        if (
          (activeTag.tagName === 'file' || activeTag.tagName === 'edit') &&
          activeTag.path &&
          visibleSoFar.length > 0 &&
          (lines > activeTag.lastProgressLines ||
            visibleSoFar.length - activeTag.lastProgressChars >= 180)
        ) {
          activeTag.lastProgressLines = lines;
          activeTag.lastProgressChars = visibleSoFar.length;
          events.push({
            kind: activeTag.tagName === 'file' ? 'file.progress' : 'edit.progress',
            callId: activeTag.callId,
            path: activeTag.path,
            lineCount: lines,
            ...(activeTag.tagName === 'file'
              ? { charCount: visibleSoFar.length }
              : {}),
            codePreview: visibleSoFar.slice(-MAX_PREVIEW_CHARS),
          } as ArtifactStreamEvent);
        }
        break;
      }

      // Stream ended before closing tag arrived
      const dangling = activeTag;
      activeTag = null;
      buffer = '';
      events.push({
        kind: 'unclosed_artifact',
        tagName: dangling.tagName,
        ...(dangling.path ? { path: dangling.path } : {}),
      });
      break;
    }

    return events;
  }

  return {
    push(chunk: string): ArtifactStreamEvent[] {
      if (!chunk) return [];
      buffer += chunk;
      return processBuffer(false);
    },
    finish(): ArtifactStreamEvent[] {
      return processBuffer(true);
    },
  };
}
