'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  AlertCircle,
  ArrowUp,
  Blocks,
  Check,
  ChevronRight,
  Code2,
  History,
  MousePointerClick,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import { cn } from 'cn';
import { ChatMarkdown } from '@/components/chat/chat-markdown';
import {
  ChatAssistantMessageTextBlock,
  ChatResultPartList,
  visibleStreamingResultParts,
} from '@/components/chat/chat-panel';
import { ChatReferenceChip } from '@/components/chat/chat-reference-chip';
import { ChatReferencePopover } from '@/components/chat/chat-reference-popover';
import { ChatSlashPopover } from '@/components/chat/chat-slash-popover';
import { AutoModelNote } from '@/components/chat/chat-routing-note';
import { ChatThoughtDisclosure } from '@/components/chat/chat-thought-disclosure';
import { useOptionalChat } from '@/components/chat/chat-provider';
import { useChatMessageNarration } from '@/components/chat/use-chat-message-narration';
import { useStudioReferencePicker } from '@/components/chat/use-studio-reference-picker';
import { usePrototypeChatMeta } from '@/components/shell/prototype-chat-slot';
import { tokenizeUserTextWithReferences } from '@/lib/chat/references';
import {
  extractLeadingPrototypeSlashCommand,
  filterPrototypeSlashCommands,
  getSlashCommand,
  type SlashCommandEntry,
} from '@/lib/chat/slash-commands';
import {
  orderChatResultParts,
  type CardActionDescriptor,
  type ChatEffortLevel,
  type ChatEntityReference,
  type ChatModelName,
  type ChatResultPart,
  type ConfirmStagedActionOverrides,
  type SlashCommandId,
} from '@/lib/chat/types';
import { prototypePath } from '@/lib/prototype';
import type {
  PrototypeResolvedExecutionMode,
  PrototypeTurnExecutionMode,
  PrototypeTurnRecord,
  PrototypeTurnToolActivity,
  PrototypeTurnToolActivityDetails,
} from '@/lib/prototype';
import { PrototypeModelPicker } from './prototype-model-picker';

export interface ActivePrototypeRunState {
  existingTurnId?: string | null;
  startedAt?: number;
  executionMode?: PrototypeResolvedExecutionMode;
  /** The model Auto model picked for this run; null when the model was picked by hand. */
  autoRoutedModel?: string | null;
  userPrompt: string;
  references?: ChatEntityReference[];
  slashCommand?: SlashCommandId | null;
  studioToolLabel?: string | null;
  resultParts?: ChatResultPart[];
  thoughtHeadline: string | null;
  thoughtSteps: string[];
  thoughtText?: string;
  runningTools: Array<{
    callId: string;
    label: string;
    details?: PrototypeTurnToolActivityDetails;
  }>;
  completedTools: PrototypeTurnToolActivity[];
  assistantText: string;
  errorMessage: string | null;
}

export interface SendPrototypePromptOptions {
  references?: ChatEntityReference[];
  slashCommand?: SlashCommandId | null;
  executionMode?: PrototypeTurnExecutionMode;
}

export interface PrototypePromptThreadProps {
  prototypeId?: string;
  prototypeTitle?: string;
  turns: readonly PrototypeTurnRecord[];
  turnsLoading: boolean;
  activeRun: ActivePrototypeRunState | null;
  queuedPrompt: string | null;
  restoringTurnId: string | null;
  runtimeReady: boolean;
  runtimeStatusLabel: string;
  model: ChatModelName;
  effort: ChatEffortLevel;
  defaultDriveMode?: boolean;
  autoModel?: boolean;
  onModelChange: (next: ChatModelName) => void;
  onEffortChange: (next: ChatEffortLevel) => void;
  onAutoModelChange?: (next: boolean) => void;
  onSendPrompt: (prompt: string, options?: SendPrototypePromptOptions) => void;
  onStopRun: () => void;
  onRestoreTurn: (turn: PrototypeTurnRecord) => void;
  onOpenRoute?: (href: string) => void;
  onInspectFile?: (filePath: string) => void;
  onOpenCodeLogs?: () => void;
  onConfirmActionCard?: (
    callId: string,
    overrides?: ConfirmStagedActionOverrides,
  ) => Promise<void> | void;
  onCancelActionCard?: (callId: string) => Promise<void> | void;
  onRunCardClientAction?: (descriptor: CardActionDescriptor) => void;
}

const EMPTY_STARTERS: ReadonlyArray<{ label: string; prompt: string }> = [
  {
    label: 'Turn into interactive tool',
    prompt:
      'Replace the starter counter with an interactive multi-card workspace tool with keyboard shortcuts and polished editorial styling.',
  },
  {
    label: 'Add state & filters',
    prompt:
      'Add sample items, live search/tag filtering, and an inspector drawer so I can test the full workflow.',
  },
  {
    label: 'Refine layout & typography',
    prompt:
      'Redesign the layout with a crisp editorial hierarchy, responsive spacing, and tactile controls.',
  },
];

function formatCaptureBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

function hasExpandableToolDetails(
  details: PrototypeTurnToolActivityDetails | undefined,
  summary?: string,
): boolean {
  return Boolean(
    details?.captureDataUrl ||
      details?.captureMimeType ||
      typeof details?.captureBytes === 'number' ||
      details?.codePreview?.trim() ||
      (details?.diagnostics && details.diagnostics.length > 0) ||
      (summary && summary.trim() && summary.trim() !== 'ok'),
  );
}

function ToolActivityDetailsPanel({
  callId,
  details,
  summary,
  ok = true,
  onInspectFile,
}: {
  callId: string;
  details?: PrototypeTurnToolActivityDetails;
  summary?: string;
  ok?: boolean;
  onInspectFile?: (filePath: string) => void;
}): JSX.Element {
  const codePreview = details?.codePreview?.trim() ?? '';
  const diagnostics = details?.diagnostics ?? [];
  const captureDataUrl = details?.captureDataUrl ?? null;
  const inspectablePath =
    details?.path &&
    (details.operation === 'write' ||
      details.operation === 'edit' ||
      details.operation === undefined)
      ? details.path
      : null;

  return (
    <div
      data-testid={`prototype-tool-details-${callId}`}
      className="flex min-w-0 flex-col gap-1.5 pl-4 pt-1 pb-0.5"
    >
      {captureDataUrl ? (
        /* eslint-disable-next-line @next/next/no-img-element -- ephemeral base64 data URL from live preview capture */
        <img
          data-testid={`prototype-tool-capture-${callId}`}
          src={captureDataUrl}
          alt="Captured live prototype preview"
          width={details?.captureWidth}
          height={details?.captureHeight}
          className="max-h-64 w-auto rounded-md border border-border/70 bg-background object-contain"
        />
      ) : details?.captureMimeType || typeof details?.captureBytes === 'number' ? (
        <div
          data-testid={`prototype-tool-capture-meta-${callId}`}
          className="inline-flex w-fit items-center gap-1.5 rounded-md border border-border/70 bg-background/80 px-2.5 py-1 font-mono text-[11px] text-ink-muted"
        >
          <span>{`Captured ${details?.captureMimeType ?? 'media'}`}</span>
          {details?.captureWidth && details?.captureHeight ? (
            <span>{`· ${details.captureWidth}×${details.captureHeight}`}</span>
          ) : null}
          {typeof details?.captureBytes === 'number' ? (
            <span>{`· ${formatCaptureBytes(details.captureBytes)}`}</span>
          ) : null}
        </div>
      ) : null}

      {diagnostics.length > 0 ? (
        <div
          className={cn(
            'rounded-md border px-2.5 py-1.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-words',
            ok
              ? 'border-border/70 bg-background/80 text-ink-muted'
              : 'border-destructive/30 bg-destructive/5 text-destructive',
          )}
        >
          {diagnostics.join('\n')}
        </div>
      ) : null}

      {codePreview ? (
        <pre className="max-h-56 overflow-auto rounded-md border border-border/70 bg-background/90 p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre text-ink-muted">
          {codePreview}
        </pre>
      ) : !diagnostics.length && summary ? (
        <p className="rounded-md border border-border/60 bg-background/70 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed break-words text-ink-muted">
          {summary}
        </p>
      ) : null}

      {inspectablePath && onInspectFile ? (
        <button
          type="button"
          onClick={() => onInspectFile(inspectablePath)}
          className="inline-flex w-fit cursor-pointer items-center gap-1 text-[11px] text-ink-faint transition-colors hover:text-foreground"
        >
          <Code2 size={11} className="shrink-0" />
          <span>Open in Code &amp; Logs</span>
        </button>
      ) : null}
    </div>
  );
}

function ToolActivityList({
  activities,
  runningTools = [],
  onInspectFile,
}: {
  activities: readonly PrototypeTurnToolActivity[];
  runningTools?: ReadonlyArray<{
    callId: string;
    label: string;
    details?: PrototypeTurnToolActivityDetails;
  }>;
  onInspectFile?: (filePath: string) => void;
}): JSX.Element | null {
  const [expandedAll, setExpandedAll] = useState(false);
  const [openCallIds, setOpenCallIds] = useState<Record<string, boolean>>({});
  const total = activities.length + runningTools.length;
  if (total === 0) return null;

  const shouldCollapse =
    runningTools.length === 0 && activities.length > 6 && !expandedAll;
  const visibleCompleted = shouldCollapse ? activities.slice(-4) : activities;
  const hiddenCount = activities.length - visibleCompleted.length;

  const toggleCallId = (callId: string, defaultOpen = false) => {
    setOpenCallIds((prev) => ({ ...prev, [callId]: !(prev[callId] ?? defaultOpen) }));
  };

  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-lg border border-border/70 bg-[var(--surface-inset)]/60 px-2.5 py-2">
      {hiddenCount > 0 ? (
        <button
          type="button"
          onClick={() => setExpandedAll(true)}
          className="inline-flex w-fit cursor-pointer items-center gap-1 text-[11px] text-ink-faint transition-colors hover:text-ink-muted"
        >
          <ChevronRight size={11} className="shrink-0" />
          <span>{`${hiddenCount} earlier build step${hiddenCount === 1 ? '' : 's'}`}</span>
        </button>
      ) : null}

      {visibleCompleted.map((item) => {
        const expandable = hasExpandableToolDetails(item.details, item.summary);
        const defaultOpen = Boolean(
          item.details?.captureDataUrl || item.details?.captureMimeType,
        );
        const isOpen = openCallIds[item.callId] ?? defaultOpen;

        return (
          <div key={item.callId} className="flex min-w-0 flex-col">
            {expandable ? (
              <button
                type="button"
                data-testid={`prototype-tool-row-${item.callId}`}
                aria-expanded={isOpen}
                onClick={() => toggleCallId(item.callId, defaultOpen)}
                className="group flex min-w-0 w-full cursor-pointer items-center gap-1.5 rounded-sm py-0.5 text-left text-xs text-ink-muted transition-colors hover:text-foreground"
              >
                {item.ok ? (
                  <Check size={12} className="shrink-0 text-foreground/70" />
                ) : (
                  <AlertCircle size={12} className="shrink-0 text-destructive" />
                )}
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">
                  {item.label}
                </span>
                <ChevronRight
                  size={12}
                  className={cn(
                    'shrink-0 text-ink-faint transition-transform duration-150 group-hover:text-ink-muted',
                    isOpen && 'rotate-90',
                  )}
                />
              </button>
            ) : (
              <div className="flex min-w-0 items-center gap-1.5 py-0.5 text-xs text-ink-muted">
                {item.ok ? (
                  <Check size={12} className="shrink-0 text-foreground/70" />
                ) : (
                  <AlertCircle size={12} className="shrink-0 text-destructive" />
                )}
                <span className="truncate font-mono text-[11.5px]">{item.label}</span>
              </div>
            )}

            {expandable && isOpen ? (
              <ToolActivityDetailsPanel
                callId={item.callId}
                details={item.details}
                summary={item.summary}
                ok={item.ok}
                onInspectFile={onInspectFile}
              />
            ) : null}
          </div>
        );
      })}

      {runningTools.map((tool) => {
        const expandable = hasExpandableToolDetails(tool.details);
        const isOpen = Boolean(openCallIds[tool.callId]);

        return (
          <div key={tool.callId} className="flex min-w-0 flex-col">
            {expandable ? (
              <button
                type="button"
                data-testid={`prototype-tool-row-${tool.callId}`}
                aria-expanded={isOpen}
                onClick={() => toggleCallId(tool.callId)}
                className="group flex min-w-0 w-full cursor-pointer items-center gap-2 rounded-sm py-0.5 text-left text-xs text-foreground"
              >
                <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-foreground" />
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">
                  {tool.label}
                </span>
                <ChevronRight
                  size={12}
                  className={cn(
                    'shrink-0 text-ink-faint transition-transform duration-150 group-hover:text-ink-muted',
                    isOpen && 'rotate-90',
                  )}
                />
              </button>
            ) : (
              <div className="flex min-w-0 items-center gap-2 py-0.5 text-xs text-foreground">
                <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-foreground" />
                <span className="truncate font-mono text-[11.5px]">{tool.label}</span>
              </div>
            )}

            {expandable && isOpen ? (
              <ToolActivityDetailsPanel
                callId={tool.callId}
                details={tool.details}
                onInspectFile={onInspectFile}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function PrototypeUserBubble({
  turnKey,
  text,
  references,
  slashCommand,
  onOpenRoute,
}: {
  turnKey: string;
  text: string;
  references?: readonly ChatEntityReference[];
  slashCommand?: SlashCommandId | null;
  onOpenRoute?: (href: string) => void;
}): JSX.Element {
  const tokenizedUser = tokenizeUserTextWithReferences(text, references);

  return (
    <div className="flex max-w-[88%] flex-col gap-1.5 self-end rounded-2xl bg-[var(--surface-inset)] px-3.5 py-2 text-[13.5px] leading-relaxed text-foreground">
      {tokenizedUser.unmatchedReferences.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {tokenizedUser.unmatchedReferences.map((ref) => (
            <ChatReferenceChip
              key={`${turnKey}_extra_${ref.uri}`}
              reference={ref}
              onOpenRoute={onOpenRoute}
            />
          ))}
        </div>
      ) : null}

      {slashCommand || tokenizedUser.segments.length > 0 ? (
        <div className="flex flex-wrap items-baseline gap-1.5 whitespace-pre-wrap [overflow-wrap:anywhere]">
          {slashCommand ? (
            <span className="t-mono inline-flex items-center rounded border border-border bg-[var(--surface-card)] px-1.5 py-0.5 text-xs text-foreground">
              {`/${slashCommand}`}
            </span>
          ) : null}
          {tokenizedUser.segments.map((seg, segIdx) =>
            seg.kind === 'reference' ? (
              <ChatReferenceChip
                key={`${turnKey}_ref_${segIdx}_${seg.reference.uri}`}
                reference={seg.reference}
                onOpenRoute={onOpenRoute}
              />
            ) : (
              <span key={`${turnKey}_txt_${segIdx}`}>{seg.text}</span>
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

function ActiveRunBody({
  run,
  onOpenRoute,
  onInspectFile,
  onConfirmActionCard,
  onCancelActionCard,
  onRunCardClientAction,
}: {
  run: ActivePrototypeRunState;
  onOpenRoute?: (href: string) => void;
  onInspectFile?: (filePath: string) => void;
  onConfirmActionCard?: (
    callId: string,
    overrides?: ConfirmStagedActionOverrides,
  ) => Promise<void> | void;
  onCancelActionCard?: (callId: string) => Promise<void> | void;
  onRunCardClientAction?: (descriptor: CardActionDescriptor) => void;
}): JSX.Element {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  useEffect(() => {
    const origin = run.startedAt;
    if (!origin) return;
    const timer = setInterval(() => {
      setElapsedSeconds(Math.max(0, Math.floor((Date.now() - origin) / 1000)));
    }, 1_000);
    return () => clearInterval(timer);
  }, [run.startedAt]);

  const hasThought = Boolean(run.thoughtHeadline || run.thoughtText?.trim());
  const isStudioSlashRun = Boolean(run.slashCommand);
  const awaitingModelStep =
    !run.assistantText &&
    !run.errorMessage &&
    run.runningTools.length === 0 &&
    !run.studioToolLabel;

  const interimStatusLabel = awaitingModelStep
    ? run.completedTools.length > 0
      ? run.executionMode === 'practice'
        ? 'Refining policy from telemetry…'
        : run.executionMode === 'agent'
          ? 'Planning next action…'
          : 'Generating next changes…'
      : !hasThought
        ? isStudioSlashRun
          ? `Running /${run.slashCommand}…`
          : run.executionMode === 'practice'
            ? elapsedSeconds > 0
              ? `Starting practice · ${elapsedSeconds}s…`
              : 'Starting practice…'
            : run.executionMode === 'agent'
              ? elapsedSeconds > 0
                ? `Starting agent · ${elapsedSeconds}s…`
                : 'Starting agent…'
              : elapsedSeconds > 0
                ? `Starting builder · ${elapsedSeconds}s…`
                : 'Starting builder…'
        : null
    : null;

  const liveParts = run.resultParts
    ? visibleStreamingResultParts(run.resultParts, run.assistantText)
    : [];

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <ChatThoughtDisclosure
        streaming
        expandableWhileStreaming
        headline={run.thoughtHeadline}
        steps={run.thoughtSteps}
        fullText={run.thoughtText ?? null}
        elapsedSeconds={elapsedSeconds}
      />

      {run.studioToolLabel ? (
        <div className="flex h-6 min-w-0 items-center">
          <span className="t-meta truncate text-ink-muted">{run.studioToolLabel}</span>
        </div>
      ) : null}

      <ToolActivityList
        activities={run.completedTools}
        runningTools={run.runningTools}
        onInspectFile={onInspectFile}
      />

      {run.assistantText ? (
        <ChatMarkdown markdown={run.assistantText} onOpenRoute={onOpenRoute} />
      ) : interimStatusLabel ? (
        <div role="status" className="flex items-center gap-2 text-xs text-ink-muted">
          <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-foreground/70" />
          <span>{interimStatusLabel}</span>
        </div>
      ) : null}

      {liveParts.length > 0 ? (
        <ChatResultPartList
          parts={liveParts}
          onOpenRoute={(href) => onOpenRoute?.(href)}
          onConfirmAction={onConfirmActionCard}
          onCancelAction={onCancelActionCard}
          onRunClientAction={onRunCardClientAction}
        />
      ) : null}

      {run.errorMessage ? (
        <p role="alert" className="text-xs text-destructive">
          {run.errorMessage}
        </p>
      ) : null}

      <AutoModelNote autoModel={Boolean(run.autoRoutedModel)} model={run.autoRoutedModel} />
    </div>
  );
}

export function PrototypePromptThread({
  prototypeId,
  prototypeTitle = 'Prototype',
  turns,
  turnsLoading,
  activeRun,
  queuedPrompt,
  restoringTurnId,
  runtimeReady,
  runtimeStatusLabel,
  model,
  effort,
  defaultDriveMode = false,
  autoModel,
  onAutoModelChange,
  onModelChange,
  onEffortChange,
  onSendPrompt,
  onStopRun,
  onRestoreTurn,
  onOpenRoute,
  onInspectFile,
  onOpenCodeLogs,
  onConfirmActionCard,
  onCancelActionCard,
  onRunCardClientAction,
}: PrototypePromptThreadProps): JSX.Element {
  const [draft, setDraft] = useState('');
  const [cursorOffset, setCursorOffset] = useState(0);
  const [selectedSlash, setSelectedSlash] = useState<SlashCommandId | null>(null);
  const [selectedSlashIndex, setSelectedSlashIndex] = useState(0);
  const [dismissedSlashQuery, setDismissedSlashQuery] = useState<string | null>(null);
  const [driveModePinned, setDriveModePinned] = useState(defaultDriveMode);
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chat = useOptionalChat();
  const protoChat = usePrototypeChatMeta();
  const prevComposerFocusSeqRef = useRef(chat?.composerFocusSeq ?? 0);

  const narrationScope = prototypeId ? `prototype:${prototypeId}` : 'prototype:active';
  const messageNarration = useChatMessageNarration(narrationScope);

  useEffect(() => {
    const seq = chat?.composerFocusSeq ?? 0;
    if (seq === prevComposerFocusSeqRef.current) return;
    prevComposerFocusSeqRef.current = seq;
    if (!protoChat.hasProvider || (protoChat.active && protoChat.panelView === 'prototype')) {
      textareaRef.current?.focus();
    }
  }, [chat?.composerFocusSeq, protoChat.hasProvider, protoChat.active, protoChat.panelView]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyMessage = useCallback((turnId: string, text: string) => {
    if (!text) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => undefined);
    }
    setCopiedTurnId(turnId);
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = setTimeout(() => {
      setCopiedTurnId((prev) => (prev === turnId ? null : prev));
    }, 1500);
  }, []);

  const isRunning = activeRun !== null;

  const rawSlashQuery = useMemo(() => {
    if (selectedSlash !== null) return null;
    if (!draft.startsWith('/')) return null;
    const afterSlash = draft.slice(1);
    if (/\s/.test(afterSlash)) return null;
    return afterSlash;
  }, [draft, selectedSlash]);

  const filteredSlashCommands = useMemo(() => {
    if (rawSlashQuery === null) return [];
    return filterPrototypeSlashCommands(rawSlashQuery);
  }, [rawSlashQuery]);

  const slashPopoverOpen =
    !isRunning &&
    rawSlashQuery !== null &&
    dismissedSlashQuery !== draft &&
    filteredSlashCommands.length > 0;

  const safeSelectedSlashIndex =
    filteredSlashCommands.length > 0
      ? Math.min(selectedSlashIndex, filteredSlashCommands.length - 1)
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
    selectReference,
    removeReference,
    clearReferences,
    resetOnTextChange,
    handleHashKeyDown,
    insertHashTrigger,
  } = useStudioReferencePicker({
    text: draft,
    setText: setDraft,
    cursorOffset,
    setCursorOffset,
    textareaRef,
    activeRoute: prototypeId ? prototypePath(prototypeId) : '/prototypes',
    suppressed: slashPopoverOpen || isRunning,
  });

  const handleSelectSlashEntry = useCallback((entry: SlashCommandEntry) => {
    setSelectedSlash(entry.command);
    setDraft('');
    setCursorOffset(0);
    setSelectedSlashIndex(0);
    setDismissedSlashQuery(null);
    textareaRef.current?.focus();
  }, []);

  const canSubmit =
    !isRunning &&
    (draft.trim().length > 0 ||
      selectedSlash !== null ||
      selectedReferences.length > 0);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 26), 144)}px`;
  }, [draft]);

  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    if (distanceFromBottom < 200 || isRunning) {
      container.scrollTop = container.scrollHeight;
    }
  }, [turns.length, activeRun, isRunning, queuedPrompt]);

  function handleSubmit() {
    if (isRunning) return;

    let effectiveSlash = selectedSlash;
    let effectiveText = draft.trim();

    if (!effectiveSlash && effectiveText.startsWith('/')) {
      const extracted = extractLeadingPrototypeSlashCommand(effectiveText);
      if (extracted.slashCommand) {
        effectiveSlash = extracted.slashCommand.command;
        effectiveText = extracted.remainingText;
      }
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
    const executionMode: PrototypeTurnExecutionMode | undefined =
      effectiveSlash === 'drive' || driveModePinned ? 'agent' : undefined;
    const promptForTurn =
      effectiveText ||
      (effectiveSlash
        ? ''
        : refsToSend && refsToSend.length > 0
          ? `Incorporate context from ${refsToSend.map((ref) => `#${ref.title}`).join(', ')}.`
          : '');

    setDraft('');
    setCursorOffset(0);
    setSelectedSlash(null);
    setSelectedSlashIndex(0);
    setDismissedSlashQuery(null);
    clearReferences();

    onSendPrompt(promptForTurn, {
      ...(refsToSend ? { references: refsToSend } : {}),
      ...(effectiveSlash ? { slashCommand: effectiveSlash } : {}),
      ...(executionMode ? { executionMode } : {}),
    });
  }

  const standaloneActiveRun =
    activeRun && !turns.some((t) => t.id === activeRun.existingTurnId) ? activeRun : null;

  const hasAnyTurns = turns.length > 0 || standaloneActiveRun !== null || Boolean(queuedPrompt);

  const driveModeActive = driveModePinned || selectedSlash === 'drive';
  const activeSlashSpec = getSlashCommand(selectedSlash);
  const composerPlaceholder = activeSlashSpec
    ? activeSlashSpec.argumentHint
    : driveModeActive
      ? 'Describe what the agent should click, fill, test, or capture in the live app…'
      : runtimeReady
        ? 'Describe changes, # to reference Studio items, or / for tools…'
        : 'Describe changes (will run once container boots)…';

  const hasHeaderChips =
    selectedSlash !== null || selectedReferences.length > 0;

  return (
    <section
      aria-label="Prototype builder prompt thread"
      data-testid="prototype-prompt-thread"
      className="flex h-full min-h-0 min-w-0 flex-col bg-background"
    >
      {/* Scrollable conversation history */}
      <div
        ref={scrollRef}
        className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4"
      >
        {turnsLoading && !hasAnyTurns ? (
          <p className="text-xs text-ink-faint">Loading build history…</p>
        ) : !hasAnyTurns ? (
          <div className="flex flex-1 flex-col justify-center gap-4 py-6">
            <div className="flex flex-col gap-1.5">
              <h3 className="font-display text-sm font-semibold text-foreground">
                Build from a prompt
              </h3>
              <p className="text-xs leading-relaxed text-ink-muted">
                Describe what this prototype should do, attach Studio items with{' '}
                <span className="font-mono">#</span>, or run Studio tools with{' '}
                <span className="font-mono">/</span>.
              </p>
            </div>
            <div className="flex flex-col items-start gap-1.5">
              {EMPTY_STARTERS.map((starter) => (
                <button
                  key={starter.label}
                  type="button"
                  disabled={isRunning}
                  onClick={() => onSendPrompt(starter.prompt)}
                  className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-border bg-[var(--surface-inset)] px-2.5 py-1 text-left text-xs text-ink-muted transition-colors hover:border-foreground/30 hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
                >
                  <Sparkles size={11} className="shrink-0 opacity-70" />
                  <span className="truncate">{starter.label}</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <>
            {turns.map((turn) => {
              const streamingThisTurn =
                activeRun !== null && activeRun.existingTurnId === turn.id;
              const isRestoring = restoringTurnId === turn.id;
              const orderedParts =
                turn.resultParts && turn.resultParts.length > 0
                  ? orderChatResultParts(turn.resultParts)
                  : [];

              return (
                <article key={turn.id} className="flex min-w-0 flex-col gap-2.5">
                  <PrototypeUserBubble
                    turnKey={turn.id}
                    text={turn.userPrompt}
                    references={turn.references}
                    slashCommand={turn.slashCommand}
                    onOpenRoute={onOpenRoute}
                  />

                  {streamingThisTurn && activeRun ? (
                    <ActiveRunBody
                      run={activeRun}
                      onOpenRoute={onOpenRoute}
                      onInspectFile={onInspectFile}
                      onConfirmActionCard={onConfirmActionCard}
                      onCancelActionCard={onCancelActionCard}
                      onRunCardClientAction={onRunCardClientAction}
                    />
                  ) : turn.status === 'pending' ? (
                    <div className="flex items-center gap-2 text-xs text-ink-muted">
                      <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-foreground/60" />
                      <span>
                        {runtimeReady
                          ? turn.executionMode === 'practice'
                            ? 'Starting practice…'
                            : turn.executionMode === 'agent'
                              ? 'Starting agent…'
                              : 'Starting build…'
                          : `Waiting for container (${runtimeStatusLabel})…`}
                      </span>
                    </div>
                  ) : (
                    <div className="flex min-w-0 flex-col gap-2">
                      {turn.thoughtSummary ? (
                        <ChatThoughtDisclosure
                          streaming={false}
                          expandableWhileStreaming
                          headline={null}
                          steps={turn.thoughtSummary.steps}
                          fullText={turn.thoughtSummary.text ?? null}
                          durationMs={turn.thoughtSummary.durationMs}
                        />
                      ) : null}

                      <ToolActivityList
                        activities={turn.toolActivities}
                        onInspectFile={onInspectFile}
                      />

                      {turn.assistantText ? (
                        <ChatAssistantMessageTextBlock
                          messageId={turn.id}
                          text={turn.assistantText}
                          isCopied={copiedTurnId === turn.id}
                          isNarrating={messageNarration.isMessagePlaying(turn.id)}
                          narration={messageNarration.getNarrationForMessage(
                            turn.id,
                            turn.assistantText,
                          )}
                          onCopy={handleCopyMessage}
                          onToggleNarrate={messageNarration.toggleMessage}
                          onOpenRoute={onOpenRoute}
                        />
                      ) : null}

                      {orderedParts.length > 0 ? (
                        <ChatResultPartList
                          parts={orderedParts}
                          onOpenRoute={(href) => onOpenRoute?.(href)}
                          onConfirmAction={onConfirmActionCard}
                          onCancelAction={onCancelActionCard}
                          onRunClientAction={onRunCardClientAction}
                        />
                      ) : null}

                      {turn.status === 'aborted' && !turn.assistantText ? (
                        <p className="text-xs text-ink-faint">Stopped before completion.</p>
                      ) : null}

                      {turn.errorMessage ? (
                        <p role="alert" className="text-xs text-destructive">
                          {turn.errorMessage}
                        </p>
                      ) : null}

                      <AutoModelNote autoModel={turn.autoModel} model={turn.model} />

                      {turn.checkpointId ? (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={isRunning || restoringTurnId !== null}
                            onClick={() => onRestoreTurn(turn)}
                            className={cn(
                              'inline-flex cursor-pointer items-center gap-1 rounded-md border border-border px-2 py-0.5 text-[11px] text-ink-muted transition-colors hover:border-foreground/30 hover:text-foreground disabled:pointer-events-none disabled:opacity-45',
                              isRestoring && 'text-foreground',
                            )}
                          >
                            <History size={11} className="shrink-0" />
                            <span>{isRestoring ? 'Restoring…' : 'Restore version'}</span>
                          </button>
                        </div>
                      ) : null}
                    </div>
                  )}
                </article>
              );
            })}

            {standaloneActiveRun ? (
              <article className="flex min-w-0 flex-col gap-2.5">
                <PrototypeUserBubble
                  turnKey="active_run"
                  text={standaloneActiveRun.userPrompt}
                  references={standaloneActiveRun.references}
                  slashCommand={standaloneActiveRun.slashCommand}
                  onOpenRoute={onOpenRoute}
                />

                <ActiveRunBody
                  run={standaloneActiveRun}
                  onOpenRoute={onOpenRoute}
                  onInspectFile={onInspectFile}
                  onConfirmActionCard={onConfirmActionCard}
                  onCancelActionCard={onCancelActionCard}
                  onRunCardClientAction={onRunCardClientAction}
                />
              </article>
            ) : null}

            {queuedPrompt && !isRunning ? (
              <article className="flex min-w-0 flex-col gap-2">
                <div className="self-end rounded-2xl bg-[var(--surface-inset)] px-3.5 py-2 text-[13.5px] leading-relaxed text-foreground">
                  <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{queuedPrompt}</p>
                </div>
                <p className="text-xs text-ink-faint">
                  {`Queued — starts once runtime is ready (${runtimeStatusLabel})`}
                </p>
              </article>
            ) : null}

            {messageNarration.errorMessage ? (
              <p
                role="alert"
                className="rounded-lg border border-border bg-[var(--surface-inset)] px-3 py-2 text-xs text-destructive"
              >
                {messageNarration.errorMessage}
              </p>
            ) : null}
          </>
        )}
      </div>

      {/* Composer + Pinned Non-Dismissible Prototype Stage Bar */}
      <div className="relative flex flex-none flex-col gap-2 border-t border-border p-3">
        {slashPopoverOpen ? (
          <ChatSlashPopover
            commands={filteredSlashCommands}
            selectedIndex={safeSelectedSlashIndex}
            onHoverIndex={setSelectedSlashIndex}
            onSelect={handleSelectSlashEntry}
          />
        ) : hashPopoverOpen && activeHashTrigger ? (
          <ChatReferencePopover
            items={combinedReferences}
            loading={referencesLoading && !catalogLoaded}
            kindFilter={activeHashTrigger.kindFilter}
            selectedIndex={safeHashIndex}
            onHoverIndex={setHashSelectedIndex}
            onSelect={selectReference}
          />
        ) : null}

        {/* Pinned Non-Dismissible Prototype Stage Bar — NEVER detachable */}
        <div
          data-testid="prototype-stage-bar"
          className="flex min-w-0 items-center justify-between gap-2 rounded-lg border border-border/80 bg-[var(--surface-inset)] px-2.5 py-1 text-xs"
        >
          <div className="flex min-w-0 items-center gap-1.5 text-ink-muted">
            <Blocks size={11.5} className="shrink-0 text-foreground/80" />
            <span className="truncate font-medium text-foreground">{prototypeTitle}</span>
            <span className="shrink-0 text-ink-faint">·</span>
            <span className="truncate font-mono text-[11px]">{runtimeStatusLabel}</span>
          </div>

          <button
            type="button"
            data-testid="prototype-stage-code-button"
            onClick={() => onOpenCodeLogs?.()}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-ink-muted transition-colors hover:bg-background/80 hover:text-foreground"
          >
            <Code2 size={11} className="shrink-0" />
            <span>Inspect code &amp; logs</span>
          </button>
        </div>

        <div className="flex flex-col gap-2 rounded-xl border border-border bg-card p-2.5 transition-colors focus-within:border-foreground/40">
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
                  onOpenRoute={onOpenRoute}
                  onRemove={() => removeReference(ref.uri)}
                />
              ))}
            </div>
          ) : null}

          <textarea
            ref={textareaRef}
            aria-label="Prompt prototype builder"
            data-testid="prototype-thread-input"
            rows={1}
            value={draft}
            placeholder={composerPlaceholder}
            onChange={(event) => {
              const nextValue = event.target.value;
              const nextPos = event.target.selectionStart ?? nextValue.length;
              setDraft(nextValue);
              setCursorOffset(nextPos);
              setSelectedSlashIndex(0);
              resetOnTextChange();
              if (dismissedSlashQuery && dismissedSlashQuery !== nextValue) {
                setDismissedSlashQuery(null);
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
                event.key === 'ArrowLeft' ||
                event.key === 'ArrowRight' ||
                event.key === 'Home' ||
                event.key === 'End'
              ) {
                setCursorOffset(event.currentTarget.selectionStart ?? 0);
              }
            }}
            onKeyDown={(event) => {
              if (slashPopoverOpen && filteredSlashCommands.length > 0) {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  setSelectedSlashIndex(
                    (prev) => (prev + 1) % filteredSlashCommands.length,
                  );
                  return;
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault();
                  setSelectedSlashIndex(
                    (prev) =>
                      (prev - 1 + filteredSlashCommands.length) %
                      filteredSlashCommands.length,
                  );
                  return;
                }
                if (
                  event.key === 'Tab' ||
                  (event.key === 'Enter' && !event.shiftKey)
                ) {
                  event.preventDefault();
                  const chosen = filteredSlashCommands[safeSelectedSlashIndex];
                  if (chosen) handleSelectSlashEntry(chosen);
                  return;
                }
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setDismissedSlashQuery(draft);
                  return;
                }
              }

              if (handleHashKeyDown(event)) {
                return;
              }

              if (
                event.key === 'Backspace' &&
                selectedSlash !== null &&
                event.currentTarget.selectionStart === 0 &&
                event.currentTarget.selectionEnd === 0
              ) {
                event.preventDefault();
                setSelectedSlash(null);
                return;
              }

              if (event.key === 'Escape' && isRunning) {
                event.preventDefault();
                onStopRun();
                return;
              }
              if (
                event.key === 'Enter' &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                handleSubmit();
              }
            }}
            className="max-h-36 min-h-[26px] w-full resize-none bg-transparent text-[13.5px] leading-relaxed text-foreground placeholder:text-ink-faint focus:outline-hidden"
          />

          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1">
              <PrototypeModelPicker
                model={model}
                effort={effort}
                onModelChange={onModelChange}
                onEffortChange={onEffortChange}
                autoModel={autoModel}
                onAutoModelChange={onAutoModelChange}
                side="top"
                disabled={isRunning}
              />

              <button
                type="button"
                disabled={isRunning}
                data-testid="prototype-thread-add-context"
                aria-label="Attach Studio context (#)"
                onClick={() => insertHashTrigger()}
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-[11.5px] text-ink-muted transition-colors hover:bg-[var(--surface-inset)] hover:text-foreground disabled:pointer-events-none disabled:opacity-45"
              >
                <span className="font-mono text-xs">#</span>
                <span>Context</span>
              </button>

              <button
                type="button"
                disabled={isRunning}
                data-testid="prototype-thread-agent-toggle"
                aria-pressed={driveModeActive}
                aria-label="Drive live preview with agent"
                onClick={() => setDriveModePinned((prev) => !prev)}
                className={cn(
                  'inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-[11.5px] transition-colors disabled:pointer-events-none disabled:opacity-45',
                  driveModeActive
                    ? 'border border-foreground/25 bg-[var(--surface-inset)] font-medium text-foreground'
                    : 'text-ink-muted hover:bg-[var(--surface-inset)] hover:text-foreground',
                )}
              >
                <MousePointerClick size={11.5} className="shrink-0" />
                <span>Drive</span>
              </button>
            </div>

            {isRunning ? (
              <button
                type="button"
                aria-label="Stop prototype build"
                data-testid="prototype-thread-stop"
                onClick={onStopRun}
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground text-background transition-opacity hover:opacity-90"
              >
                <Square size={11} className="fill-current" />
              </button>
            ) : (
              <button
                type="button"
                aria-label="Send prompt"
                data-testid="prototype-thread-submit"
                disabled={!canSubmit}
                onClick={handleSubmit}
                className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full bg-foreground text-background transition-opacity hover:opacity-90 disabled:pointer-events-none disabled:opacity-30"
              >
                <ArrowUp size={14} strokeWidth={2.25} />
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
