'use client';

import { useCallback, useState, type JSX } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  AUTO_CHAT_MODEL,
  AUTO_CHAT_MODEL_OPTION,
  CHAT_EFFORT_OPTIONS,
  CHAT_MODEL_OPTIONS,
  DEFAULT_CHAT_MODEL,
  formatChatSelectionLabel,
  formatChatSelectorLabel,
  isChatEffortLevel,
  isChatModelName,
  isEffortSupportedForModel,
  normalizeEffortForModel,
  type ChatEffortLevel,
  type ChatModelName,
} from '@/lib/chat/types';

export const DEFAULT_PROTOTYPE_MODEL: ChatModelName = DEFAULT_CHAT_MODEL;
export const DEFAULT_PROTOTYPE_EFFORT: ChatEffortLevel = 'low';

export const PROTOTYPE_MODEL_STORAGE_KEY = 'mdmedia.prototype.model.v1';
export const PROTOTYPE_EFFORT_STORAGE_KEY = 'mdmedia.prototype.effort.v1';
/** Holds `1` while "Auto model" is selected. The model key keeps the last model picked by hand. */
export const PROTOTYPE_AUTO_MODEL_STORAGE_KEY = 'mdmedia.prototype.model-auto.v1';

export function usePrototypeModelPrefs(
  initialModel?: ChatModelName | null,
  initialEffort?: ChatEffortLevel | null,
): {
  model: ChatModelName;
  effort: ChatEffortLevel;
  explicitModel: ChatModelName | undefined;
  explicitEffort: ChatEffortLevel | undefined;
  /** True while "Auto model" is selected; `model` is then the fallback. */
  autoModel: boolean;
  setModel: (next: ChatModelName) => void;
  setEffort: (next: ChatEffortLevel) => void;
  setAutoModel: (next: boolean) => void;
} {
  const [modelPref, setModelPref] = useState<{ value: ChatModelName; explicit: boolean }>(() => {
    if (initialModel) return { value: initialModel, explicit: true };
    if (typeof window !== 'undefined') {
      try {
        const storedModel = window.localStorage.getItem(PROTOTYPE_MODEL_STORAGE_KEY);
        if (isChatModelName(storedModel)) return { value: storedModel, explicit: true };
      } catch {
        // Ignore storage read errors
      }
    }
    return { value: DEFAULT_PROTOTYPE_MODEL, explicit: false };
  });

  const [effortPref, setEffortPref] = useState<{ value: ChatEffortLevel; explicit: boolean }>(() => {
    if (initialEffort) return { value: initialEffort, explicit: true };
    if (typeof window !== 'undefined') {
      try {
        const storedEffort = window.localStorage.getItem(PROTOTYPE_EFFORT_STORAGE_KEY);
        if (isChatEffortLevel(storedEffort)) return { value: storedEffort, explicit: true };
      } catch {
        // Ignore storage read errors
      }
    }
    return { value: DEFAULT_PROTOTYPE_EFFORT, explicit: false };
  });

  const [autoModel, setAutoModelState] = useState<boolean>(() => {
    if (initialModel || typeof window === 'undefined') return false;
    try {
      return window.localStorage.getItem(PROTOTYPE_AUTO_MODEL_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });

  const setAutoModel = useCallback((next: boolean) => {
    setAutoModelState(next);
    if (typeof window !== 'undefined') {
      try {
        if (next) window.localStorage.setItem(PROTOTYPE_AUTO_MODEL_STORAGE_KEY, '1');
        else window.localStorage.removeItem(PROTOTYPE_AUTO_MODEL_STORAGE_KEY);
      } catch {
        // Ignore storage quota / private mode errors
      }
    }
  }, []);

  const setModel = useCallback((next: ChatModelName) => {
    setModelPref({ value: next, explicit: true });
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(PROTOTYPE_MODEL_STORAGE_KEY, next);
      } catch {
        // Ignore storage quota / private mode errors
      }
    }
  }, []);

  const setEffort = useCallback((next: ChatEffortLevel) => {
    setEffortPref({ value: next, explicit: true });
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(PROTOTYPE_EFFORT_STORAGE_KEY, next);
      } catch {
        // Ignore storage quota / private mode errors
      }
    }
  }, []);

  const effectiveEffort = normalizeEffortForModel(modelPref.value, effortPref.value);

  return {
    model: modelPref.value,
    effort: effectiveEffort,
    explicitModel: modelPref.explicit ? modelPref.value : undefined,
    explicitEffort: effortPref.explicit ? effectiveEffort : undefined,
    autoModel,
    setModel,
    setEffort,
    setAutoModel,
  };
}

export interface PrototypeModelPickerProps {
  model: ChatModelName;
  effort: ChatEffortLevel;
  onModelChange: (next: ChatModelName) => void;
  onEffortChange: (next: ChatEffortLevel) => void;
  /** Whether "Auto model" is selected. The item is offered when `onAutoModelChange` is given. */
  autoModel?: boolean;
  onAutoModelChange?: (next: boolean) => void;
  side?: 'top' | 'bottom';
  disabled?: boolean;
}

export function PrototypeModelPicker({
  model,
  effort,
  onModelChange,
  onEffortChange,
  autoModel = false,
  onAutoModelChange,
  side = 'top',
  disabled = false,
}: PrototypeModelPickerProps): JSX.Element {
  const effectiveEffort = normalizeEffortForModel(model, effort);
  const activeEffortOption =
    CHAT_EFFORT_OPTIONS.find((item) => item.value === effectiveEffort) ?? CHAT_EFFORT_OPTIONS[0]!;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label="Prototype builder model and reasoning effort"
          className="t-mono inline-flex h-6 max-w-[240px] cursor-pointer items-center gap-1 rounded-md px-2 text-[11.5px] text-ink-muted transition-colors hover:bg-[var(--surface-inset)] hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
        >
          <span className="truncate">
            {autoModel
              ? formatChatSelectionLabel(AUTO_CHAT_MODEL, effectiveEffort)
              : formatChatSelectorLabel(model, effort)}
          </span>
          <ChevronDown size={11} className="shrink-0 opacity-70" />
        </button>
      </DropdownMenuTrigger>

      <DropdownMenuContent
        align="start"
        side={side}
        sideOffset={8}
        className="w-72 rounded-xl border border-border bg-[var(--surface-card)] p-1.5 shadow-md"
      >
        <div className="px-2 py-1 text-[11px] font-medium text-ink-faint">Model</div>
        {onAutoModelChange ? (
          <DropdownMenuItem
            onSelect={() => onAutoModelChange(true)}
            className="flex cursor-pointer items-center justify-between gap-3 rounded-lg px-2 py-1.5"
          >
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="t-mono truncate text-xs text-foreground">
                {AUTO_CHAT_MODEL_OPTION.label}
              </span>
              <span className="t-meta text-[11px] leading-snug text-ink-muted">
                {AUTO_CHAT_MODEL_OPTION.hint}
              </span>
            </div>
            {autoModel ? <Check size={13} className="size-3.5 shrink-0 text-foreground" /> : null}
          </DropdownMenuItem>
        ) : null}
        {CHAT_MODEL_OPTIONS.map((opt) => {
          const selected = !autoModel && model === opt.value;
          return (
            <DropdownMenuItem
              key={opt.value}
              onSelect={() => {
                onModelChange(opt.value);
                onAutoModelChange?.(false);
              }}
              className="flex cursor-pointer items-center justify-between gap-3 rounded-lg px-2 py-1.5"
            >
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="t-mono truncate text-xs text-foreground">{opt.label}</span>
                <span className="t-meta text-[11px] leading-snug text-ink-muted">{opt.hint}</span>
              </div>
              {selected ? (
                <Check size={13} className="size-3.5 shrink-0 text-foreground" />
              ) : null}
            </DropdownMenuItem>
          );
        })}

        <div className="py-1">
          <div className="h-px bg-border" />
        </div>

        <div className="flex flex-col gap-1.5 px-2 py-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-ink-faint">Effort</span>
            <span className="t-meta text-[11px] text-ink-muted">{activeEffortOption.label}</span>
          </div>
          <div
            role="group"
            aria-label="Reasoning effort"
            className="grid grid-cols-5 gap-1 rounded-lg bg-[var(--surface-inset)] p-1"
          >
            {CHAT_EFFORT_OPTIONS.map((opt) => {
              const unsupportedForModel = !isEffortSupportedForModel(model, opt.value);
              const selected = effectiveEffort === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  disabled={unsupportedForModel}
                  aria-pressed={selected}
                  title={
                    unsupportedForModel
                      ? `${model} uses Low as its minimum reasoning effort`
                      : `${opt.label} — ${opt.hint}`
                  }
                  onClick={() => onEffortChange(opt.value)}
                  className={`rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors ${
                    unsupportedForModel
                      ? 'cursor-not-allowed opacity-40'
                      : selected
                        ? 'cursor-pointer bg-[var(--surface-card)] text-foreground shadow-xs'
                        : 'cursor-pointer text-ink-muted hover:text-foreground'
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
  );
}
