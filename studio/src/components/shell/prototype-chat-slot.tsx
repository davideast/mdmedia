"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "cn";

export interface PrototypeChatRegistration {
  prototypeId: string;
  title: string;
}

export type PrototypePanelView = "prototype" | "studio-thread";

interface PrototypeChatContextValue {
  portalHost: HTMLDivElement | null;
  registration: PrototypeChatRegistration | null;
  registerPrototype: (entry: PrototypeChatRegistration) => void;
  unregisterPrototype: (prototypeId: string) => void;
  panelView: PrototypePanelView;
  setPanelView: (view: PrototypePanelView) => void;
}

const PrototypeChatContext = createContext<PrototypeChatContextValue | null>(
  null,
);

export function PrototypeChatProvider({
  children,
  initialPrototype = null,
  initialPanelView = "prototype",
}: {
  children: ReactNode;
  initialPrototype?: PrototypeChatRegistration | null;
  initialPanelView?: PrototypePanelView;
}) {
  const [portalHost] = useState<HTMLDivElement | null>(() => {
    if (typeof document === "undefined") return null;
    const host = document.createElement("div");
    host.className = "flex h-full min-h-0 flex-1 flex-col overflow-hidden";
    return host;
  });

  const [state, setState] = useState<{
    registration: PrototypeChatRegistration | null;
    panelView: PrototypePanelView;
  }>({
    registration: initialPrototype,
    panelView: initialPanelView,
  });

  const registerPrototype = useCallback((entry: PrototypeChatRegistration) => {
    setState((prev) => {
      const samePrototype = prev.registration?.prototypeId === entry.prototypeId;
      if (samePrototype && prev.registration?.title === entry.title) {
        return prev;
      }
      return {
        registration: entry,
        panelView: samePrototype ? prev.panelView : "prototype",
      };
    });
  }, []);

  const unregisterPrototype = useCallback((prototypeId: string) => {
    setState((prev) => {
      if (!prev.registration || prev.registration.prototypeId !== prototypeId) {
        return prev;
      }
      return {
        registration: null,
        panelView: "prototype",
      };
    });
  }, []);

  const setPanelView = useCallback((nextView: PrototypePanelView) => {
    setState((prev) =>
      prev.panelView === nextView ? prev : { ...prev, panelView: nextView },
    );
  }, []);

  const value = useMemo<PrototypeChatContextValue>(
    () => ({
      portalHost,
      registration: state.registration,
      registerPrototype,
      unregisterPrototype,
      panelView: state.panelView,
      setPanelView,
    }),
    [
      portalHost,
      state.registration,
      state.panelView,
      registerPrototype,
      unregisterPrototype,
      setPanelView,
    ],
  );

  return (
    <PrototypeChatContext.Provider value={value}>
      {children}
    </PrototypeChatContext.Provider>
  );
}

export function usePrototypeChatMeta(): {
  hasProvider: boolean;
  active: boolean;
  prototypeId: string | null;
  title: string;
  panelView: PrototypePanelView;
  setPanelView: (view: PrototypePanelView) => void;
} {
  const context = useContext(PrototypeChatContext);
  return useMemo(
    () => ({
      hasProvider: context !== null,
      active: Boolean(context?.registration),
      prototypeId: context?.registration?.prototypeId ?? null,
      title: context?.registration?.title ?? "Prototype",
      panelView: context?.panelView ?? "prototype",
      setPanelView: context?.setPanelView ?? (() => {}),
    }),
    [context],
  );
}

export function PrototypeChatSlot({ className }: { className?: string }) {
  const context = useContext(PrototypeChatContext);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const portalHost = context?.portalHost ?? null;

  useLayoutEffect(() => {
    const container = slotRef.current;
    if (!container || !portalHost) return;
    container.appendChild(portalHost);
    return () => {
      if (portalHost.parentNode === container) {
        container.removeChild(portalHost);
      }
    };
  }, [portalHost]);

  return (
    <div
      ref={slotRef}
      className={cn("flex h-full min-h-0 flex-1 flex-col overflow-hidden", className)}
    />
  );
}

export function PrototypeChatContent({
  prototypeId,
  title,
  children,
}: {
  prototypeId: string;
  title: string;
  children: ReactNode;
}) {
  const context = useContext(PrototypeChatContext);
  const registerPrototype = context?.registerPrototype;
  const unregisterPrototype = context?.unregisterPrototype;

  useEffect(() => {
    registerPrototype?.({ prototypeId, title });
  }, [registerPrototype, prototypeId, title]);

  useEffect(() => {
    return () => {
      unregisterPrototype?.(prototypeId);
    };
  }, [unregisterPrototype, prototypeId]);

  if (!context) {
    return <>{children}</>;
  }

  return context.portalHost ? createPortal(children, context.portalHost) : null;
}
