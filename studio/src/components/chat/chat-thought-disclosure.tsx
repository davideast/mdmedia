"use client";

import { useState, type JSX } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "cn";
import { ChatMarkdown } from "./chat-markdown";

export interface ChatThoughtDisclosureProps {
  streaming: boolean;
  headline: string | null;
  steps: readonly string[];
  durationMs?: number | null;
  fullText?: string | null;
  expandableWhileStreaming?: boolean;
  elapsedSeconds?: number | null;
}

/**
 * Thought text as the model wrote it. Thought summaries are markdown (a bold
 * headline, paragraphs, sometimes lists or code), so they render as markdown in
 * the same quiet type as the rest of the disclosure.
 */
export function ChatThoughtText({ text }: { text: string }): JSX.Element {
  return (
    <ChatMarkdown
      markdown={text}
      className="gap-2 text-xs leading-relaxed text-ink-muted"
    />
  );
}

export function ChatThoughtDisclosure({
  streaming,
  headline,
  steps,
  durationMs = null,
  fullText = null,
  expandableWhileStreaming = false,
  elapsedSeconds = null,
}: ChatThoughtDisclosureProps): JSX.Element | null {
  const [expanded, setExpanded] = useState(false);

  const normalizedFullText = fullText?.trim() || "";
  const hasThoughtContent =
    Boolean(headline) || steps.length > 0 || normalizedFullText.length > 0;
  const isCompleted = !streaming || durationMs !== null;

  if (!hasThoughtContent && (durationMs === null || durationMs === undefined)) {
    return null;
  }

  if (!isCompleted && !expandableWhileStreaming) {
    const activeLine = headline || steps[steps.length - 1] || "";
    if (!activeLine) return null;
    return (
      <div className="flex h-6 min-w-0 items-center">
        <span className="t-meta truncate text-ink-muted transition-opacity duration-150">
          {`Thinking — ${activeLine}`}
        </span>
      </div>
    );
  }

  const activeLine = headline || steps[steps.length - 1] || "";
  const streamingPrefix =
    elapsedSeconds !== null && elapsedSeconds > 0
      ? `Thinking · ${elapsedSeconds}s`
      : "Thinking";
  const label = !isCompleted
    ? activeLine
      ? `${streamingPrefix} — ${activeLine}`
      : `${streamingPrefix}…`
    : durationMs !== null && durationMs >= 1000
      ? `Thought for ${Math.max(1, Math.round(durationMs / 1000))}s`
      : `Thought · ${Math.max(1, steps.length)} step${steps.length === 1 ? "" : "s"}`;

  const canRenderDetails = normalizedFullText.length > 0 || steps.length > 0;

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <button
        type="button"
        data-testid={expandableWhileStreaming ? "prototype-thought-toggle" : undefined}
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="inline-flex h-6 max-w-full w-fit cursor-pointer items-center gap-1.5 text-xs text-ink-faint transition-colors hover:text-ink-muted"
      >
        <ChevronRight
          size={13}
          className={cn(
            "shrink-0 transition-transform duration-150",
            expanded && "rotate-90",
          )}
        />
        <span className="truncate">{label}</span>
      </button>
      {expanded && canRenderDetails ? (
        normalizedFullText.length > 0 ? (
          <div
            data-testid="prototype-thought-content"
            className="max-h-60 overflow-y-auto border-l border-border px-3 py-1.5"
          >
            <ChatThoughtText text={normalizedFullText} />
          </div>
        ) : (
          <div className="flex flex-col gap-1.5 border-l border-border px-3 py-1.5">
            {steps.map((step, index) => (
              <ChatThoughtText key={index} text={step} />
            ))}
          </div>
        )
      ) : null}
    </div>
  );
}
