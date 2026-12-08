const MAX_HEADLINE_CHARS = 96;

/**
 * Extracts a concise `**Bold Headline**` or clean first line (<= 96 chars)
 * from a Gemini thought summary chunk, matching `progressLine` in video analysis.
 */
export function extractThoughtHeadline(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const boldMatch = /^\*\*([^*]+)\*\*/.exec(trimmed);
  const candidate = (boldMatch ? boldMatch[1]! : trimmed.split('\n')[0] ?? '')
    .replace(/[*_`#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!candidate) return null;
  return candidate.length > MAX_HEADLINE_CHARS
    ? `${candidate.slice(0, MAX_HEADLINE_CHARS - 1).trimEnd()}…`
    : candidate;
}
