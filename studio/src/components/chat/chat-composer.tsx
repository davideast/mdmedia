"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from "react";
import { ArrowUp, Check, ChevronDown, Square, X } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useActiveChatViewContext } from "@/lib/chat-context-bridge";
import {
  extractLeadingSlashCommand,
  filterSlashCommands,
  getSlashCommand,
  type SlashCommandEntry,
} from "@/lib/chat/slash-commands";
import {
  CHAT_EFFORT_OPTIONS,
  AUTO_CHAT_MODEL_OPTION,
  CHAT_MODEL_OPTIONS,
  formatChatSelectionLabel,
  type SlashCommandId,
} from "@/lib/chat/types";
import { ChatAmbientPill } from "./chat-ambient-pill";
import { useChat } from "./chat-provider";
import { ChatReferenceChip } from "./chat-reference-chip";
import { ChatReferencePopover } from "./chat-reference-popover";
import { ChatSlashPopover } from "./chat-slash-popover";
import { useStudioReferencePicker } from "./use-studio-reference-picker";

export function ChatComposer(): JSX.Element {
  const chat = useChat();
  const activeView = useActiveChatViewContext();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastFocusSeqRef = useRef(0);

  const [text, setText] = useState("");
  const [cursorOffset, setCursorOffset] = useState(0);
  const [selectedSlash, setSelectedSlash] = useState<SlashCommandId | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [dismissedQuery, setDismissedQuery] = useState<string | null>(null);

  // Consume external initialSlashCommand requests from openChat({ initialSlashCommand }).
  useEffect(() => {
    if (!chat.pendingSlashCommand) return;
    const cmd = chat.pendingSlashCommand;
    chat.setPendingSlashCommand(null);
    if (cmd === "new") {
      chat.startNewThread();
      return;
    }
    setSelectedSlash(cmd);
    textareaRef.current?.focus();
  }, [chat]);

  // Focus composer whenever composerFocusSeq increments.
  useEffect(() => {
    if (chat.composerFocusSeq === lastFocusSeqRef.current) return;
    lastFocusSeqRef.current = chat.composerFocusSeq;
    textareaRef.current?.focus();
  }, [chat.composerFocusSeq]);

  // Auto-grow textarea up to 160px.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);

  const rawSlashQuery = useMemo(() => {
    if (selectedSlash !== null) return null;
    if (!text.startsWith("/")) return null;
    const afterSlash = text.slice(1);
    if (/\s/.test(afterSlash)) return null;
    return afterSlash;
  }, [selectedSlash, text]);

  const filteredCommands = useMemo(() => {
    if (rawSlashQuery === null) return [];
    return filterSlashCommands(rawSlashQuery);
  }, [rawSlashQuery]);

  const slashPopoverOpen =
    rawSlashQuery !== null &&
    dismissedQuery !== text &&
    filteredCommands.length > 0;

  const safeSelectedIndex =
    filteredCommands.length > 0
      ? Math.min(selectedIndex, filteredCommands.length - 1)
      : 0;

  const {
    selectedReferences,
    activeHashTrigger,
    hashPopoverOpen,
    combinedReferences,
    referencesLoading,
    catalogLoaded,
    safeHashIndex,
    setHashSelectedIndex,
    selectReference: handleSelectReference,
    removeReference: handleRemoveReference,
    clearReferences,
    resetOnTextChange,
    handleHashKeyDown,
  } = useStudioReferencePicker({
    text,
    setText,
    cursorOffset,
    setCursorOffset,
    textareaRef,
    activeRoute: activeView?.route ?? "",
    suppressed: slashPopoverOpen,
  });

  const handleSelectSlashEntry = useCallback(
    (entry: SlashCommandEntry) => {
      if (entry.command === "new") {
        setText("");
        setCursorOffset(0);
        setSelectedSlash(null);
        clearReferences();
        setDismissedQuery(null);
        chat.startNewThread();
        return;
      }
      setSelectedSlash(entry.command);
      setText("");
      setCursorOffset(0);
      setSelectedIndex(0);
      setDismissedQuery(null);
      textareaRef.current?.focus();
    },
    [chat, clearReferences],
  );

  const handleOpenReferenceRoute = useCallback(
    (href: string) => {
      chat.runCardClientAction({
        kind: "open-route",
        label: "Open",
        href,
      });
    },
    [chat],
  );

  const canSubmit =
    !chat.streaming &&
    (text.trim().length > 0 ||
      selectedSlash !== null ||
      selectedReferences.length > 0);

  const handleSubmit = useCallback(async () => {
    if (chat.streaming) return;

    let effectiveSlash = selectedSlash;
    let effectiveText = text.trim();

    if (!effectiveSlash && effectiveText.startsWith("/")) {
      const extracted = extractLeadingSlashCommand(effectiveText);
      if (extracted.slashCommand) {
        effectiveSlash = extracted.slashCommand.command;
        effectiveText = extracted.remainingText;
      }
    }

    if (effectiveSlash === "new") {
      setText("");
      setCursorOffset(0);
      setSelectedSlash(null);
      clearReferences();
      chat.startNewThread();
      return;
    }

    if (
      !effectiveText &&
      !effectiveSlash &&
      selectedReferences.length === 0
    ) {
      return;
    }

    const refsToSend =
      selectedReferences.length > 0 ? [...selectedReferences] : undefined;

    setText("");
    setCursorOffset(0);
    setSelectedSlash(null);
    clearReferences();
    setDismissedQuery(null);
    setSelectedIndex(0);

    await chat.sendMessage({
      text: effectiveText,
      slashCommand: effectiveSlash,
      ...(refsToSend ? { references: refsToSend } : {}),
    });
  }, [chat, clearReferences, selectedReferences, selectedSlash, text]);

  const activeSlashSpec = getSlashCommand(selectedSlash);
  const placeholder = activeSlashSpec
    ? activeSlashSpec.argumentHint
    : "Ask about this view, # to reference, or / for actions…";
  const activeEffortOption =
    CHAT_EFFORT_OPTIONS.find((opt) => opt.value === chat.chatEffort) ??
    CHAT_EFFORT_OPTIONS[0];

  const hasHeaderChips =
    selectedSlash !== null || selectedReferences.length > 0;

  return (
    <div className="relative flex flex-col gap-2 border-t border-border px-3 py-2.5">
      {slashPopoverOpen ? (
        <ChatSlashPopover
          commands={filteredCommands}
          selectedIndex={safeSelectedIndex}
          onHoverIndex={setSelectedIndex}
          onSelect={handleSelectSlashEntry}
        />
      ) : hashPopoverOpen && activeHashTrigger ? (
        <ChatReferencePopover
          items={combinedReferences}
          loading={referencesLoading && !catalogLoaded}
          kindFilter={activeHashTrigger.kindFilter}
          selectedIndex={safeHashIndex}
          onHoverIndex={setHashSelectedIndex}
          onSelect={handleSelectReference}
        />
      ) : null}

      <ChatAmbientPill />

      <div className="flex flex-col gap-2 rounded-xl border border-border bg-[var(--surface-card)] px-3 py-2 transition-colors focus-within:border-border-strong">
        {hasHeaderChips ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {selectedSlash ? (
              <span className="t-mono inline-flex h-6 items-center gap-1 rounded-md border border-border bg-[var(--surface-inset)] px-2 text-xs text-foreground">
                <span>{`/${selectedSlash}`}</span>
                <button
                  type="button"
                  aria-label={`Remove /${selectedSlash} command`}
                  onClick={() => {
                    setSelectedSlash(null);
                    textareaRef.current?.focus();
                  }}
                  className="inline-flex size-4 cursor-pointer items-center justify-center rounded text-ink-faint transition-colors hover:text-foreground"
                >
                  <X size={11} />
                </button>
              </span>
            ) : null}

            {selectedReferences.map((ref) => (
              <ChatReferenceChip
                key={ref.uri}
                reference={ref}
                onOpenRoute={handleOpenReferenceRoute}
                onRemove={() => handleRemoveReference(ref.uri)}
              />
            ))}
          </div>
        ) : null}

        <textarea
          ref={textareaRef}
          rows={1}
          value={text}
          placeholder={placeholder}
          aria-label="Chat message"
          onChange={(event) => {
            const nextValue = event.target.value;
            const nextPos =
              event.target.selectionStart ?? nextValue.length;
            setText(nextValue);
            setCursorOffset(nextPos);
            setSelectedIndex(0);
            resetOnTextChange();
            if (dismissedQuery && dismissedQuery !== nextValue) {
              setDismissedQuery(null);
            }
          }}
          onSelect={(event) => {
            setCursorOffset(event.currentTarget.selectionStart ?? 0);
          }}
          onClick={(event) => {
            setCursorOffset(event.currentTarget.selectionStart ?? 0);
          }}
          onKeyUp={(event) => {
            if (
              event.key === "ArrowLeft" ||
              event.key === "ArrowRight" ||
              event.key === "Home" ||
              event.key === "End"
            ) {
              setCursorOffset(event.currentTarget.selectionStart ?? 0);
            }
          }}
          onKeyDown={(event) => {
            if (slashPopoverOpen && filteredCommands.length > 0) {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setSelectedIndex(
                  (prev) => (prev + 1) % filteredCommands.length,
                );
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setSelectedIndex(
                  (prev) =>
                    (prev - 1 + filteredCommands.length) %
                    filteredCommands.length,
                );
                return;
              }
              if (
                event.key === "Tab" ||
                (event.key === "Enter" && !event.shiftKey)
              ) {
                event.preventDefault();
                const chosen = filteredCommands[safeSelectedIndex];
                if (chosen) handleSelectSlashEntry(chosen);
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setDismissedQuery(text);
                return;
              }
            }

            if (handleHashKeyDown(event)) {
              return;
            }

            if (
              event.key === "Backspace" &&
              selectedSlash !== null &&
              event.currentTarget.selectionStart === 0 &&
              event.currentTarget.selectionEnd === 0
            ) {
              event.preventDefault();
              setSelectedSlash(null);
              return;
            }

            if (event.key === "Escape" && chat.streaming) {
              event.preventDefault();
              chat.cancelStream();
              return;
            }

            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              void handleSubmit();
            }
          }}
          className="max-h-40 min-h-[24px] w-full resize-none bg-transparent text-[13.5px] leading-relaxed text-foreground placeholder:text-ink-faint outline-hidden"
        />

        <div className="flex items-center justify-between gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Chat model and reasoning effort"
                className="t-mono inline-flex h-6 max-w-[240px] cursor-pointer items-center gap-1 rounded-md px-2 text-[11.5px] text-ink-muted transition-colors hover:bg-[var(--surface-inset)] hover:text-foreground"
              >
                <span className="truncate">
                  {formatChatSelectionLabel(chat.chatModelSelection, chat.chatEffort)}
                </span>
                <ChevronDown size={11} className="shrink-0 opacity-70" />
              </button>
            </DropdownMenuTrigger>

            <DropdownMenuContent
              align="start"
              side="top"
              sideOffset={8}
              className="w-72 rounded-xl border border-border bg-[var(--surface-card)] p-1.5 shadow-md"
            >
              <div className="px-2 py-1 text-[11px] font-medium text-ink-faint">
                Model
              </div>
              {[AUTO_CHAT_MODEL_OPTION, ...CHAT_MODEL_OPTIONS].map((opt) => {
                const selected = chat.chatModelSelection === opt.value;
                return (
                  <DropdownMenuItem
                    key={opt.value}
                    onSelect={() => chat.setChatModelSelection(opt.value)}
                    className="flex cursor-pointer items-center justify-between gap-3 rounded-lg px-2 py-1.5"
                  >
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="t-mono truncate text-xs text-foreground">
                        {opt.label}
                      </span>
                      <span className="t-meta text-[11px] leading-snug text-ink-muted">
                        {opt.hint}
                      </span>
                    </div>
                    {selected ? (
                      <Check
                        size={13}
                        className="size-3.5 shrink-0 text-foreground"
                      />
                    ) : null}
                  </DropdownMenuItem>
                );
              })}

              <div className="py-1">
                <div className="h-px bg-border" />
              </div>

              <div className="flex flex-col gap-1.5 px-2 py-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-ink-faint">
                    Effort
                  </span>
                  <span className="t-meta text-[11px] text-ink-muted">
                    {activeEffortOption.label}
                  </span>
                </div>
                <div
                  role="group"
                  aria-label="Reasoning effort"
                  className="grid grid-cols-5 gap-1 rounded-lg bg-[var(--surface-inset)] p-1"
                >
                  {CHAT_EFFORT_OPTIONS.map((opt) => {
                    const selected = chat.chatEffort === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={selected}
                        title={`${opt.label} — ${opt.hint}`}
                        onClick={() => chat.setChatEffort(opt.value)}
                        className={`cursor-pointer rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors ${
                          selected
                            ? "bg-[var(--surface-card)] text-foreground shadow-xs"
                            : "text-ink-muted hover:text-foreground"
                        }`}
                      >
                        {opt.shortLabel}
                      </button>
                    );
                  })}
                </div>
                <p className="t-meta text-[11px] leading-snug text-ink-muted">
                  {activeEffortOption.hint}
                </p>
              </div>
            </DropdownMenuContent>
          </DropdownMenu>

          {chat.streaming ? (
            <button
              type="button"
              aria-label="Stop response"
              onClick={chat.cancelStream}
              className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground text-background transition-opacity hover:opacity-90"
            >
              <Square size={11} className="fill-current" />
            </button>
          ) : (
            <button
              type="button"
              aria-label="Send message"
              disabled={!canSubmit}
              onClick={() => void handleSubmit()}
              className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground text-background transition-opacity hover:opacity-90 disabled:pointer-events-none disabled:opacity-30"
            >
              <ArrowUp size={14} strokeWidth={2.25} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
