'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowUp, Blocks, Plus, Sparkles } from 'lucide-react';
import { ChatReferenceChip } from '@/components/chat/chat-reference-chip';
import { ChatReferencePopover } from '@/components/chat/chat-reference-popover';
import { useStudioReferencePicker } from '@/components/chat/use-studio-reference-picker';
import { WorkbenchPanel } from '@/components/shell/workbench-panel';
import { Button } from '@/components/ui/button';
import { studioFetch, studioJson } from '@/lib/media-client';
import {
  prototypeHref,
  type PrototypeResource,
  type PrototypeSummary,
} from '@/lib/prototype';
import { primeStudioResource, useStudioResource } from '@/lib/use-studio-resource';
import { resolvePrototypeTurnModel } from '@/lib/prototypes/auto-model';
import { PrototypeModelPicker, usePrototypeModelPrefs } from './prototype-model-picker';

const STARTER_PROMPTS: ReadonlyArray<{ label: string; prompt: string }> = [
  {
    label: 'Storyboard pacing timer',
    prompt:
      'Build a storyboard scene pacing calculator with adjustable shot cards, running runtime total, and target duration indicator.',
  },
  {
    label: 'Audio cue pad',
    prompt:
      'Build an 8-pad interactive Web Audio cue trigger board with keyboard shortcuts (1-8), synthesized tones, and BPM tap tempo.',
  },
  {
    label: 'Character map',
    prompt:
      'Build an interactive character relationship board where I can add characters, tag alliance or tension links, and filter by scene.',
  },
  {
    label: 'Editorial contrast lab',
    prompt:
      'Build an editorial color palette and WCAG contrast inspector with live typography specimen cards and copyable CSS variables.',
  },
];

const RELATIVE_TIME_DIVISIONS: ReadonlyArray<{
  amount: number;
  unit: Intl.RelativeTimeFormatUnit;
}> = [
  { amount: 60, unit: 'second' },
  { amount: 60, unit: 'minute' },
  { amount: 24, unit: 'hour' },
  { amount: 7, unit: 'day' },
  { amount: 4.34524, unit: 'week' },
  { amount: 12, unit: 'month' },
  { amount: Number.POSITIVE_INFINITY, unit: 'year' },
];

export function formatPrototypeUpdatedTime(updatedAt: number, now = Date.now()): string {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return '';
  let duration = (updatedAt - now) / 1000;
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' });
  for (const division of RELATIVE_TIME_DIVISIONS) {
    if (Math.abs(duration) < division.amount) {
      return rtf.format(Math.round(duration), division.unit);
    }
    duration /= division.amount;
  }
  return '';
}

export function PrototypeListPage() {
  const { data, error, reload } = useStudioResource<{ prototypes: PrototypeSummary[] }>(
    '/api/v1/prototypes',
  );
  const router = useRouter();
  const {
    model,
    effort,
    explicitModel,
    explicitEffort,
    autoModel,
    setModel,
    setEffort,
    setAutoModel,
  } = usePrototypeModelPrefs();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [prompt, setPrompt] = useState('');
  const [cursorOffset, setCursorOffset] = useState(0);
  const [creating, setCreating] = useState(false);
  const [failure, setFailure] = useState('');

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
    text: prompt,
    setText: setPrompt,
    cursorOffset,
    setCursorOffset,
    textareaRef,
    activeRoute: '/prototypes',
    suppressed: creating,
  });

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 72), 180)}px`;
  }, [prompt]);

  function navigateToPrototype(href: string) {
    if (typeof window !== 'undefined' && !window.crossOriginIsolated) {
      window.location.assign(href);
      return;
    }
    router.push(href);
  }

  async function createFromPrompt(promptOverride?: string) {
    const rawTrimmed = (promptOverride ?? prompt).trim();
    const refsToSend =
      promptOverride !== undefined
        ? undefined
        : selectedReferences.length > 0
          ? [...selectedReferences]
          : undefined;
    const effectivePrompt =
      rawTrimmed ||
      (refsToSend && refsToSend.length > 0
        ? `Build an interactive prototype grounded in ${refsToSend.map((ref) => `#${ref.title}`).join(', ')}.`
        : '');
    if (!effectivePrompt || creating) return;

    setCreating(true);
    setFailure('');
    try {
      // With Auto model, pick the model for this first turn before creating.
      const turnModel = await resolvePrototypeTurnModel({
        autoModel,
        fallbackModel: explicitModel ?? model,
        fetchApi: studioFetch,
        text: effectivePrompt,
        referenceKinds: refsToSend?.map((ref) => ref.kind),
      });
      const created = await studioJson<PrototypeResource>('/api/v1/prototypes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: effectivePrompt,
          model: turnModel.model,
          ...(turnModel.routing ? { autoModel: true } : {}),
          effort: explicitEffort ?? effort,
          ...(refsToSend ? { references: refsToSend } : {}),
        }),
      });
      clearReferences();
      primeStudioResource(`/api/v1/prototypes/${created.id}`, created);
      primeStudioResource('/api/v1/prototypes', null);
      navigateToPrototype(prototypeHref(created.id));
    } catch (err) {
      setFailure((err as Error).message);
      setCreating(false);
    }
  }

  async function createBlank() {
    if (creating) return;
    setCreating(true);
    setFailure('');
    try {
      const created = await studioJson<PrototypeResource>('/api/v1/prototypes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Untitled prototype' }),
      });
      primeStudioResource(`/api/v1/prototypes/${created.id}`, created);
      primeStudioResource('/api/v1/prototypes', null);
      navigateToPrototype(prototypeHref(created.id));
    } catch (err) {
      setFailure((err as Error).message);
      setCreating(false);
    }
  }

  const canSubmit = (prompt.trim().length > 0 || selectedReferences.length > 0) && !creating;

  return (
    <WorkbenchPanel
      workspacePage
      title="Prototypes"
      icon={<Blocks size={13} />}
      viewGrid
      gridVariant="wide"
    >
      <div className="flex flex-col gap-8">
        {/* Prompt-First Launchpad Hero */}
        <section
          aria-label="Create prototype from prompt"
          className="flex w-full flex-col gap-4"
        >
          <div className="flex flex-col gap-1">
            <h2 className="font-display text-lg font-semibold text-foreground">
              What do you want to prototype?
            </h2>
            <p className="text-sm text-ink-muted">
              Describe an interactive tool or live app idea, or attach Studio docs, analyses,
              storyboards, and media with <span className="font-mono text-xs">#</span>.
            </p>
          </div>

          <div className="relative flex flex-col gap-3 rounded-2xl border border-border bg-card p-3.5 shadow-xs transition-colors focus-within:border-foreground/40">
            {hashPopoverOpen && activeHashTrigger ? (
              <ChatReferencePopover
                items={combinedReferences}
                loading={referencesLoading && !catalogLoaded}
                kindFilter={activeHashTrigger.kindFilter}
                selectedIndex={safeHashIndex}
                side="bottom"
                onHoverIndex={setHashSelectedIndex}
                onSelect={selectReference}
              />
            ) : null}

            {selectedReferences.length > 0 ? (
              <div
                data-testid="prototype-launchpad-reference-chips"
                className="flex flex-wrap items-center gap-1.5"
              >
                {selectedReferences.map((ref) => (
                  <ChatReferenceChip
                    key={ref.uri}
                    reference={ref}
                    onOpenRoute={(href) =>
                      href.startsWith('/prototypes/') ? navigateToPrototype(href) : router.push(href)
                    }
                    onRemove={() => removeReference(ref.uri)}
                  />
                ))}
              </div>
            ) : null}

            <textarea
              ref={textareaRef}
              aria-label="Prototype prompt"
              data-testid="prototype-launchpad-input"
              rows={3}
              disabled={creating}
              value={prompt}
              placeholder="Describe the app, layout, and interactions — type # to attach Studio context…"
              onChange={(event) => {
                const nextValue = event.target.value;
                const nextPos = event.target.selectionStart ?? nextValue.length;
                setPrompt(nextValue);
                setCursorOffset(nextPos);
                resetOnTextChange();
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
                if (handleHashKeyDown(event)) {
                  return;
                }
                if (
                  event.key === 'Enter' &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  void createFromPrompt();
                }
              }}
              className="min-h-[72px] w-full resize-none bg-transparent text-[14px] leading-relaxed text-foreground placeholder:text-ink-faint focus:outline-hidden disabled:opacity-60"
            />

            <div className="flex items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <PrototypeModelPicker
                  model={model}
                  effort={effort}
                  onModelChange={setModel}
                  onEffortChange={setEffort}
                  autoModel={autoModel}
                  onAutoModelChange={setAutoModel}
                  side="bottom"
                  disabled={creating}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={creating}
                  data-testid="prototype-launchpad-add-context"
                  aria-label="Attach Studio context (#)"
                  onClick={() => insertHashTrigger()}
                  className="h-6 gap-1 px-2 text-[11.5px] text-ink-muted hover:text-foreground"
                >
                  <span className="font-mono text-xs">#</span>
                  <span>Context</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={creating}
                  onClick={() => void createBlank()}
                  className="h-6 gap-1 px-2 text-[11.5px] text-ink-muted hover:text-foreground"
                >
                  <Plus size={12} />
                  <span>Blank canvas</span>
                </Button>
              </div>

              <button
                type="button"
                data-testid="prototype-launchpad-submit"
                aria-label="Build prototype"
                disabled={!canSubmit}
                onClick={() => void createFromPrompt()}
                className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full bg-foreground px-3.5 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:pointer-events-none disabled:opacity-30"
              >
                <span>{creating ? 'Starting…' : 'Build'}</span>
                <ArrowUp size={13} strokeWidth={2.25} />
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {STARTER_PROMPTS.map((starter) => (
              <button
                key={starter.label}
                type="button"
                disabled={creating}
                onClick={() => {
                  setPrompt(starter.prompt);
                  setCursorOffset(starter.prompt.length);
                  textareaRef.current?.focus();
                }}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border bg-[var(--surface-inset)] px-3 py-1 text-xs text-ink-muted transition-colors hover:border-foreground/30 hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
              >
                <Sparkles size={11} className="shrink-0 opacity-70" />
                <span>{starter.label}</span>
              </button>
            ))}
          </div>
        </section>

        {failure || error ? (
          <div role="alert" className="flex w-full items-center gap-3 text-sm">
            <p className="text-destructive">{failure || error}</p>
            {error ? (
              <Button size="sm" variant="ghost" onClick={reload}>
                Try again
              </Button>
            ) : null}
          </div>
        ) : null}

        {/* Recent Prototypes */}
        <section aria-label="Saved prototypes" className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="t-label text-xs text-ink-muted">Recent prototypes</h3>
          </div>

          {!data ? (
            <div aria-label="Loading prototypes" className="h-24 rounded-lg bg-muted/60" />
          ) : data.prototypes.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border p-8 text-center">
              <p className="text-sm text-ink-muted">
                Describe an idea above to launch your first live prototype.
              </p>
            </div>
          ) : (
            <ul className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
              {data.prototypes.map((item) => {
                const href = prototypeHref(item.id);
                return (
                  <li key={item.id} className="min-w-0">
                    <Link
                      href={href}
                      onClick={(event) => {
                        if (
                          !event.defaultPrevented &&
                          event.button === 0 &&
                          !event.metaKey &&
                          !event.ctrlKey &&
                          !event.shiftKey &&
                          !event.altKey &&
                          typeof window !== 'undefined' &&
                          !window.crossOriginIsolated
                        ) {
                          event.preventDefault();
                          window.location.assign(href);
                        }
                      }}
                      className="flex h-full flex-col justify-between gap-3 rounded-xl border border-border bg-card p-4 transition-colors hover:border-foreground focus-visible:outline-2 focus-visible:outline-offset-2"
                    >
                      <div className="flex min-w-0 flex-col gap-1.5">
                        <div className="flex items-center gap-2">
                          <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-[var(--surface-inset)] text-ink-muted">
                            <Blocks size={13} strokeWidth={1.8} />
                          </span>
                          <h4 className="truncate text-sm font-semibold text-foreground">
                            {item.title}
                          </h4>
                        </div>
                        {item.lastPrompt ? (
                          <p className="line-clamp-2 text-xs leading-relaxed text-ink-muted">
                            {item.lastPrompt}
                          </p>
                        ) : (
                          <p className="text-xs text-ink-faint">
                            {item.template === 'vite-react'
                              ? 'Interactive Vite + React app'
                              : 'Interactive Node + SQLite app'}
                          </p>
                        )}
                      </div>

                      <div className="flex flex-col gap-2.5">
                        <div className="h-px w-full bg-border/60" />
                        <div className="flex items-center justify-between gap-2 text-[11px] text-ink-faint">
                          <span className="truncate font-mono">
                            {item.fileCount} {item.fileCount === 1 ? 'file' : 'files'}
                            {item.updatedAt ? ` · ${formatPrototypeUpdatedTime(item.updatedAt)}` : ''}
                          </span>
                          <span className="shrink-0">Open live app</span>
                        </div>
                      </div>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </WorkbenchPanel>
  );
}
