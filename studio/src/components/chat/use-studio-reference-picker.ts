"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { useOptionalWorkspace } from "@/components/shell/workspace-provider";
import {
  extractActiveHashTrigger,
  formatChatEntityUri,
  referenceKindLabel,
  type ActiveHashTrigger,
} from "@/lib/chat/references";
import type { ChatEntityReference, ChatReferenceKind } from "@/lib/chat/types";
import { STUDIO_MUTATION_EVENT, studioJson } from "@/lib/media-client";
import type { WorkspaceSnapshot } from "@/lib/workspace";

const REFERENCE_CACHE_TTL_MS = 20_000;
const referenceQueryCache = new Map<
  string,
  { items: ChatEntityReference[]; fetchedAt: number }
>();

export function collectLocalWorkspaceDraftReferences(
  snapshot: WorkspaceSnapshot | undefined,
  search: string,
  kindFilter: ChatReferenceKind | null,
): ChatEntityReference[] {
  if (!snapshot) return [];
  const candidates: ChatEntityReference[] = [];
  const normalized = search.trim().toLowerCase();

  for (const tab of snapshot.tabs) {
    if (!tab.href.startsWith("/studio")) continue;
    const url = new URL(tab.href, "https://workspace.local");
    const draftId = url.searchParams.get("draft") || "default";
    let kind: ChatReferenceKind = "narration";
    if (url.pathname === "/studio/video") kind = "video";
    else if (url.pathname === "/studio/image") kind = "image";
    else if (url.pathname === "/studio/music") kind = "music";
    else if (url.pathname === "/studio/analysis") kind = "analysis";

    if (kindFilter && kind !== kindFilter) continue;

    const cleanTitle =
      tab.title?.trim() || `${kind[0]!.toUpperCase()}${kind.slice(1)} draft`;
    if (
      /^draft$/i.test(cleanTitle) ||
      /^(image|video|music|analysis) draft$/i.test(cleanTitle)
    ) {
      if (!normalized.includes("draft")) continue;
    }

    if (
      normalized &&
      !`${cleanTitle} ${kind} draft`.toLowerCase().includes(normalized)
    ) {
      continue;
    }

    candidates.push({
      uri: formatChatEntityUri({ kind, id: `draft_${draftId}` }),
      kind,
      id: `draft_${draftId}`,
      title: cleanTitle,
      subtitle: "Unsaved workspace draft",
      metaLabel: "Draft",
      href: tab.href,
      isLocalDraft: true,
      updatedAt: tab.visitedAt ?? 0,
    });
  }

  return candidates.slice(0, 5);
}

export function filterAndRankClientReferences(
  pool: readonly ChatEntityReference[],
  search: string,
  kindFilter: ChatReferenceKind | null,
  activeRoute: string,
): ChatEntityReference[] {
  const normalized = search.trim().toLowerCase();
  const terms = normalized ? normalized.split(/\s+/).filter(Boolean) : [];

  const scored: Array<{ item: ChatEntityReference; score: number }> = [];

  for (const item of pool) {
    if (kindFilter && item.kind !== kindFilter) continue;

    let score = 0;
    if (
      activeRoute &&
      item.href &&
      !item.href.startsWith("#") &&
      activeRoute.startsWith(item.href)
    ) {
      score += 400;
    }

    if (terms.length > 0) {
      const titleLower = item.title.toLowerCase();
      const kindLower = referenceKindLabel(
        item.kind,
        item.characterKind,
      ).toLowerCase();
      const haystack = [
        titleLower,
        item.subtitle?.toLowerCase() ?? "",
        item.id.toLowerCase(),
        item.subId?.toLowerCase() ?? "",
        kindLower,
      ].join(" ");

      if (!terms.every((t) => haystack.includes(t))) continue;

      if (titleLower === normalized) score += 260;
      else if (titleLower.startsWith(normalized)) score += 180;
      else if (titleLower.includes(normalized)) score += 110;
      else score += 45;
    }

    scored.push({ item, score });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score || (b.item.updatedAt ?? 0) - (a.item.updatedAt ?? 0),
  );

  return scored.slice(0, 24).map((entry) => entry.item);
}

export interface UseStudioReferencePickerOptions {
  text: string;
  setText: (next: string) => void;
  cursorOffset: number;
  setCursorOffset: (next: number) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  activeRoute?: string;
  suppressed?: boolean;
}

export interface UseStudioReferencePickerResult {
  selectedReferences: ChatEntityReference[];
  setSelectedReferences: (next: ChatEntityReference[]) => void;
  activeHashTrigger: ActiveHashTrigger | null;
  hashPopoverOpen: boolean;
  combinedReferences: ChatEntityReference[];
  referencesLoading: boolean;
  catalogLoaded: boolean;
  safeHashIndex: number;
  setHashSelectedIndex: (index: number) => void;
  selectReference: (ref: ChatEntityReference) => void;
  removeReference: (uri: string) => void;
  clearReferences: () => void;
  resetOnTextChange: () => void;
  handleHashKeyDown: (
    event: ReactKeyboardEvent<HTMLTextAreaElement>,
  ) => boolean;
  insertHashTrigger: () => void;
}

export function useStudioReferencePicker({
  text,
  setText,
  cursorOffset,
  setCursorOffset,
  textareaRef,
  activeRoute = "",
  suppressed = false,
}: UseStudioReferencePickerOptions): UseStudioReferencePickerResult {
  const workspace = useOptionalWorkspace();

  const [selectedReferences, setSelectedReferences] = useState<
    ChatEntityReference[]
  >([]);
  const [catalogReferences, setCatalogReferences] = useState<
    ChatEntityReference[]
  >(() => referenceQueryCache.get("limit=50")?.items ?? []);
  const [queryResult, setQueryResult] = useState<{
    cacheKey: string;
    items: ChatEntityReference[];
  } | null>(null);
  const [completedQueryKey, setCompletedQueryKey] = useState<string | null>(
    null,
  );
  const [hashSelectedIndex, setHashSelectedIndex] = useState(0);
  const [dismissedHashKey, setDismissedHashKey] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const warmKey = "limit=50";

    const fetchCatalog = () => {
      studioJson<{ items: ChatEntityReference[] }>(
        `/api/v1/chat/references?${warmKey}`,
      )
        .then((res) => {
          if (cancelled) return;
          const items = Array.isArray(res.items) ? res.items : [];
          referenceQueryCache.set(warmKey, { items, fetchedAt: Date.now() });
          setCatalogReferences(items);
        })
        .catch(() => undefined);
    };

    const cached = referenceQueryCache.get(warmKey);
    if (!cached || Date.now() - cached.fetchedAt >= REFERENCE_CACHE_TTL_MS) {
      fetchCatalog();
    }

    const onMutation = () => {
      referenceQueryCache.clear();
      fetchCatalog();
    };
    if (typeof window !== "undefined") {
      window.addEventListener(STUDIO_MUTATION_EVENT, onMutation);
    }
    return () => {
      cancelled = true;
      if (typeof window !== "undefined") {
        window.removeEventListener(STUDIO_MUTATION_EVENT, onMutation);
      }
    };
  }, []);

  const selectedReferenceUris = useMemo(
    () => new Set(selectedReferences.map((ref) => ref.uri)),
    [selectedReferences],
  );

  const activeHashTrigger = useMemo(
    () => extractActiveHashTrigger(text, cursorOffset, []),
    [cursorOffset, text],
  );

  const currentHashKey = activeHashTrigger
    ? `${activeHashTrigger.startOffset}:${activeHashTrigger.rawQuery}`
    : null;

  const hashPopoverOpen =
    !suppressed &&
    activeHashTrigger !== null &&
    dismissedHashKey !== currentHashKey;

  const hashSearch = activeHashTrigger?.search ?? "";
  const hashKindFilter = activeHashTrigger?.kindFilter ?? null;

  const activeQueryCacheKey = useMemo(() => {
    if (!hashPopoverOpen) return null;
    if (!hashSearch && !hashKindFilter && catalogReferences.length > 0) {
      return null;
    }
    const params = new URLSearchParams();
    if (hashSearch) {
      params.set("q", hashSearch);
    }
    if (hashKindFilter) {
      params.set("kind", hashKindFilter);
    }
    if (activeRoute) {
      params.set("activeRoute", activeRoute);
    }
    params.set("limit", "30");
    return params.toString();
  }, [
    activeRoute,
    catalogReferences.length,
    hashKindFilter,
    hashPopoverOpen,
    hashSearch,
  ]);

  useEffect(() => {
    if (!activeQueryCacheKey) {
      return;
    }

    const existing = referenceQueryCache.get(activeQueryCacheKey);
    if (existing && Date.now() - existing.fetchedAt < REFERENCE_CACHE_TTL_MS) {
      return;
    }

    const controller = new AbortController();
    const delayMs = hashSearch.length > 0 ? 60 : 0;
    const timer = setTimeout(() => {
      studioJson<{ items: ChatEntityReference[] }>(
        `/api/v1/chat/references?${activeQueryCacheKey}`,
        { signal: controller.signal },
      )
        .then((res) => {
          if (controller.signal.aborted) return;
          const items = Array.isArray(res.items) ? res.items : [];
          referenceQueryCache.set(activeQueryCacheKey, {
            items,
            fetchedAt: Date.now(),
          });
          setQueryResult({ cacheKey: activeQueryCacheKey, items });
          setCompletedQueryKey(activeQueryCacheKey);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setCompletedQueryKey(activeQueryCacheKey);
        });
    }, delayMs);

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [activeQueryCacheKey, hashSearch.length]);

  const queryReferences = useMemo(() => {
    if (!activeQueryCacheKey) return [];
    if (queryResult?.cacheKey === activeQueryCacheKey) {
      return queryResult.items;
    }
    return referenceQueryCache.get(activeQueryCacheKey)?.items ?? [];
  }, [activeQueryCacheKey, queryResult]);

  const referencesLoading =
    activeQueryCacheKey !== null &&
    !referenceQueryCache.has(activeQueryCacheKey) &&
    completedQueryKey !== activeQueryCacheKey;

  const combinedReferences = useMemo(() => {
    if (!hashPopoverOpen || !activeHashTrigger) return [];

    const mergedPoolMap = new Map<string, ChatEntityReference>();
    for (const item of queryReferences) {
      if (!selectedReferenceUris.has(item.uri)) {
        mergedPoolMap.set(item.uri, item);
      }
    }
    for (const item of catalogReferences) {
      if (
        !selectedReferenceUris.has(item.uri) &&
        !mergedPoolMap.has(item.uri)
      ) {
        mergedPoolMap.set(item.uri, item);
      }
    }

    const localDrafts = collectLocalWorkspaceDraftReferences(
      workspace?.state,
      activeHashTrigger.search,
      activeHashTrigger.kindFilter,
    );
    for (const draft of localDrafts) {
      if (
        !selectedReferenceUris.has(draft.uri) &&
        !mergedPoolMap.has(draft.uri)
      ) {
        mergedPoolMap.set(draft.uri, draft);
      }
    }

    return filterAndRankClientReferences(
      Array.from(mergedPoolMap.values()),
      activeHashTrigger.search,
      activeHashTrigger.kindFilter,
      activeRoute,
    );
  }, [
    activeHashTrigger,
    activeRoute,
    catalogReferences,
    hashPopoverOpen,
    queryReferences,
    selectedReferenceUris,
    workspace?.state,
  ]);

  const safeHashIndex =
    combinedReferences.length > 0
      ? Math.min(hashSelectedIndex, combinedReferences.length - 1)
      : 0;

  const selectReference = useCallback(
    (ref: ChatEntityReference) => {
      if (!activeHashTrigger) return;
      const before = text.slice(0, activeHashTrigger.startOffset);
      const after = text.slice(activeHashTrigger.endOffset);
      let nextText: string;
      let nextCursor: number;

      if (before.length === 0) {
        nextText = after.replace(/^\s+/, "");
        nextCursor = 0;
      } else if (before.endsWith(" ") && after.startsWith(" ")) {
        nextText = `${before}${after.slice(1)}`;
        nextCursor = before.length;
      } else {
        nextText = `${before}${after}`;
        nextCursor = before.length;
      }

      setText(nextText);
      setCursorOffset(nextCursor);
      setHashSelectedIndex(0);
      setDismissedHashKey(null);
      setSelectedReferences((prev) => {
        if (prev.some((item) => item.uri === ref.uri)) return prev;
        return [...prev, ref];
      });

      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      });
    },
    [activeHashTrigger, setCursorOffset, setText, text, textareaRef],
  );

  const removeReference = useCallback(
    (uri: string) => {
      setSelectedReferences((prev) => prev.filter((item) => item.uri !== uri));
      textareaRef.current?.focus();
    },
    [textareaRef],
  );

  const clearReferences = useCallback(() => {
    setSelectedReferences([]);
    setDismissedHashKey(null);
    setHashSelectedIndex(0);
  }, []);

  const resetOnTextChange = useCallback(() => {
    setHashSelectedIndex(0);
    if (dismissedHashKey) {
      setDismissedHashKey(null);
    }
  }, [dismissedHashKey]);

  const handleHashKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (!hashPopoverOpen) return false;
      if (event.key === "ArrowDown" && combinedReferences.length > 0) {
        event.preventDefault();
        setHashSelectedIndex((prev) => (prev + 1) % combinedReferences.length);
        return true;
      }
      if (event.key === "ArrowUp" && combinedReferences.length > 0) {
        event.preventDefault();
        setHashSelectedIndex(
          (prev) =>
            (prev - 1 + combinedReferences.length) % combinedReferences.length,
        );
        return true;
      }
      if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
        event.preventDefault();
        if (combinedReferences.length > 0) {
          const chosen = combinedReferences[safeHashIndex];
          if (chosen) selectReference(chosen);
        }
        return true;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissedHashKey(currentHashKey);
        return true;
      }
      return false;
    },
    [
      combinedReferences,
      currentHashKey,
      hashPopoverOpen,
      safeHashIndex,
      selectReference,
    ],
  );

  const insertHashTrigger = useCallback(() => {
    const el = textareaRef.current;
    const pos = el?.selectionStart ?? text.length;
    const before = text.slice(0, pos);
    const after = text.slice(pos);

    if (activeHashTrigger && !dismissedHashKey) {
      el?.focus();
      return;
    }

    const needsSpaceBefore = before.length > 0 && !/\s$/.test(before);
    const inserted = needsSpaceBefore ? " #" : "#";
    const nextText = `${before}${inserted}${after}`;
    const nextCursor = pos + inserted.length;

    setText(nextText);
    setCursorOffset(nextCursor);
    setHashSelectedIndex(0);
    setDismissedHashKey(null);

    requestAnimationFrame(() => {
      const inputEl = textareaRef.current;
      if (!inputEl) return;
      inputEl.focus();
      inputEl.setSelectionRange(nextCursor, nextCursor);
    });
  }, [
    activeHashTrigger,
    dismissedHashKey,
    setCursorOffset,
    setText,
    text,
    textareaRef,
  ]);

  return {
    selectedReferences,
    setSelectedReferences,
    activeHashTrigger,
    hashPopoverOpen,
    combinedReferences,
    referencesLoading,
    catalogLoaded: catalogReferences.length > 0,
    safeHashIndex,
    setHashSelectedIndex,
    selectReference,
    removeReference,
    clearReferences,
    resetOnTextChange,
    handleHashKeyDown,
    insertHashTrigger,
  };
}
