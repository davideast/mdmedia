'use client';

import { useEffect, useSyncExternalStore, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';

const RELOAD_GUARD_PREFIX = 'mdmedia.prototype-coi-reload.v1:';

export type IsolationGateState = 'checking' | 'isolated' | 'reloading' | 'unisolated';

/**
 * Next.js client-side soft navigations do not apply document-level COOP/COEP
 * headers configured on `/prototypes` routes. When arriving via soft navigation
 * (`!window.crossOriginIsolated`), trigger a single `sessionStorage`-guarded
 * hard reload; if the document still lacks cross-origin isolation after reload,
 * surface a clear error state instead of looping.
 */
export function resolveIsolationGateStep(options: {
  crossOriginIsolated: boolean;
  alreadyAttemptedReload: boolean;
}): 'ready' | 'reload' | 'error' {
  if (options.crossOriginIsolated) return 'ready';
  if (!options.alreadyAttemptedReload) return 'reload';
  return 'error';
}

function subscribeNoop(): () => void {
  return () => {};
}

function readClientGateSnapshot(): IsolationGateState {
  if (typeof window === 'undefined') return 'checking';
  if (window.crossOriginIsolated === true) return 'isolated';
  const storageKey = `${RELOAD_GUARD_PREFIX}${window.location.pathname}`;
  try {
    const attempted = window.sessionStorage.getItem(storageKey) === '1';
    return attempted ? 'unisolated' : 'reloading';
  } catch {
    return 'unisolated';
  }
}

function readServerGateSnapshot(): IsolationGateState {
  return 'checking';
}

export function CrossOriginIsolationGate({ children }: { children: ReactNode }) {
  const status = useSyncExternalStore(
    subscribeNoop,
    readClientGateSnapshot,
    readServerGateSnapshot,
  );

  useEffect(() => {
    const storageKey = `${RELOAD_GUARD_PREFIX}${window.location.pathname}`;
    if (window.crossOriginIsolated === true) {
      try {
        window.sessionStorage.removeItem(storageKey);
      } catch {}
      return;
    }

    let attempted = false;
    try {
      attempted = window.sessionStorage.getItem(storageKey) === '1';
    } catch {
      attempted = true;
    }

    const decision = resolveIsolationGateStep({
      crossOriginIsolated: false,
      alreadyAttemptedReload: attempted,
    });

    if (decision === 'reload') {
      try {
        window.sessionStorage.setItem(storageKey, '1');
        window.location.reload();
      } catch {
        // Blocked sessionStorage stays on 'unisolated' snapshot
      }
    }
  }, []);

  if (status === 'isolated') {
    return <>{children}</>;
  }

  if (status === 'unisolated') {
    return (
      <div
        role="alert"
        className="mx-auto my-8 grid max-w-lg gap-3 rounded-lg border border-border bg-card p-5 text-sm"
      >
        <h3 className="font-semibold text-foreground">
          Cross-origin isolation is unavailable on this page
        </h3>
        <p className="text-ink-muted">
          Prototypes require <code className="font-mono text-xs">Cross-Origin-Opener-Policy: same-origin</code>{' '}
          and <code className="font-mono text-xs">Cross-Origin-Embedder-Policy: credentialless</code>{' '}
          document headers so the runtime host can allocate shared memory safely.
        </p>
        <div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              try {
                window.sessionStorage.removeItem(
                  `${RELOAD_GUARD_PREFIX}${window.location.pathname}`,
                );
              } catch {}
              window.location.reload();
            }}
          >
            Reload with isolation headers
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div role="status" className="p-6 text-sm text-ink-muted">
      Preparing isolated prototype workspace…
    </div>
  );
}
