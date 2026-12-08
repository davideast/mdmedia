"use client";

import type { JSX } from "react";
import { Check, Copy, Pause, Play } from "lucide-react";
import { cn } from "cn";
import { tokenizeUserTextWithReferences } from "@/lib/chat/references";
import type { ChatEntityReference, SlashCommandId } from "@/lib/chat/types";
import { ChatMarkdown } from "./chat-markdown";
import { ChatReferenceChip } from "./chat-reference-chip";

/** Copy and narrate buttons shown under a message. */
export function ChatMessageActionButtons({
  messageId,
  text,
  isCopied,
  isNarrating,
  onCopy,
  onToggleNarrate,
}: {
  messageId: string;
  text: string;
  isCopied: boolean;
  isNarrating: boolean;
  onCopy: (messageId: string, text: string) => void;
  onToggleNarrate: (messageId: string, text: string) => void;
}): JSX.Element {
  return (
    <>
      <button
        type="button"
        data-chat-action="copy"
        aria-label={isCopied ? "Copied message" : "Copy message"}
        title={isCopied ? "Copied" : "Copy message"}
        onClick={() => onCopy(messageId, text)}
        className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-ink-muted transition-colors hover:bg-[var(--surface-inset)] hover:text-foreground"
      >
        {isCopied ? <Check size={13} className="text-foreground" /> : <Copy size={13} />}
      </button>
      <button
        type="button"
        data-chat-action="narrate"
        aria-label={isNarrating ? "Pause narration" : "Narrate message"}
        aria-pressed={isNarrating}
        title={isNarrating ? "Pause narration" : "Play narration"}
        onClick={() => onToggleNarrate(messageId, text)}
        className={cn(
          "inline-flex size-6 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--surface-inset)] hover:text-foreground",
          isNarrating ? "text-foreground" : "text-ink-muted",
        )}
      >
        {isNarrating ? <Pause size={13} /> : <Play size={13} />}
      </button>
    </>
  );
}

export interface ChatUserMessageActions {
  /** Identifies this message for copy and narration state. */
  messageId: string;
  isCopied: boolean;
  isNarrating: boolean;
  onCopy: (messageId: string, text: string) => void;
  onToggleNarrate: (messageId: string, text: string) => void;
}

/**
 * A person's message: the bubble, and copy and narrate buttons under it.
 *
 * The text renders as markdown, with line breaks kept as typed. A message that
 * mentions Studio items inline keeps its plain layout so the item chips stay in
 * place within the sentence.
 */
export function ChatUserMessage({
  messageKey,
  text,
  references,
  slashCommand,
  onOpenRoute,
  actions,
  bubbleClassName,
}: {
  messageKey: string;
  text: string;
  references?: readonly ChatEntityReference[];
  slashCommand?: SlashCommandId | null;
  onOpenRoute?: (href: string) => void;
  /** Omit to render the bubble alone, for example while the message is still being sent. */
  actions?: ChatUserMessageActions;
  bubbleClassName?: string;
}): JSX.Element {
  const tokenized = tokenizeUserTextWithReferences(text, references);
  const hasInlineReference = tokenized.segments.some((seg) => seg.kind === "reference");
  const slashChip = slashCommand ? (
    <span className="t-mono inline-flex w-fit items-center rounded border border-border bg-[var(--surface-card)] px-1.5 py-0.5 text-xs text-foreground">
      {`/${slashCommand}`}
    </span>
  ) : null;

  return (
    <div className="flex max-w-[88%] min-w-0 flex-col items-end gap-1 self-end">
      <div
        data-chat-user-message=""
        className={cn(
          "flex max-w-full min-w-0 flex-col gap-1.5 rounded-2xl bg-[var(--surface-inset)] px-3.5 py-2 text-[13.5px] leading-relaxed text-foreground",
          bubbleClassName,
        )}
      >
        {tokenized.unmatchedReferences.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {tokenized.unmatchedReferences.map((ref) => (
              <ChatReferenceChip
                key={`${messageKey}_extra_${ref.uri}`}
                reference={ref}
                onOpenRoute={onOpenRoute}
              />
            ))}
          </div>
        ) : null}

        {hasInlineReference ? (
          <div className="flex flex-wrap items-baseline gap-1.5 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {slashChip}
            {tokenized.segments.map((seg, segIdx) =>
              seg.kind === "reference" ? (
                <ChatReferenceChip
                  key={`${messageKey}_ref_${segIdx}_${seg.reference.uri}`}
                  reference={seg.reference}
                  onOpenRoute={onOpenRoute}
                />
              ) : (
                <span key={`${messageKey}_txt_${segIdx}`}>{seg.text}</span>
              ),
            )}
          </div>
        ) : (
          <>
            {slashChip}
            {text.trim() ? (
              <ChatMarkdown markdown={text} onOpenRoute={onOpenRoute} preserveLineBreaks />
            ) : null}
          </>
        )}
      </div>

      {actions && text.trim() ? (
        <div data-chat-actions="" className="flex w-fit items-center gap-1">
          <ChatMessageActionButtons
            messageId={actions.messageId}
            text={text}
            isCopied={actions.isCopied}
            isNarrating={actions.isNarrating}
            onCopy={actions.onCopy}
            onToggleNarrate={actions.onToggleNarrate}
          />
        </div>
      ) : null}
    </div>
  );
}
