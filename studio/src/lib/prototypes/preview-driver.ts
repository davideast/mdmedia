/**
 * Hot-swappable `PageDriver` lifecycle manager for Studio Prototypes.
 *
 * Subscribes to `PrototypeRuntimeClient.onPreviewClient(entryPort, ...)` once
 * after container boot, awaits the initial preview `MessagePort` handshake when
 * a driver tool is invoked during early mount, seamlessly rebinds across HMR
 * full reloads, server restarts, and multi-page navigations via `connectPort`'s
 * `onPortReplacement`, and forwards structured `DiagnosticsDelta` entries into
 * Studio's preview verification state.
 */

import {
  DriverError,
  connectPort,
  type ActOptions,
  type ActResult,
  type CaptureOptions,
  type CaptureResult,
  type DiagnosticsDelta,
  type DisplayMediaProvider,
  type DriverCapabilities,
  type EvalOptions,
  type EvalResult,
  type ObservationOptions,
  type ObservationSnapshot,
  type PageDriver,
} from '@inbrowser/driver';

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;
const DEFAULT_ACT_TIMEOUT_MS = 1_500;
const DEFAULT_DRAIN_TIMEOUT_MS = 1_500;

export const PROTOTYPE_UI_DRIVER_TOOLS: ReadonlySet<string> = new Set([
  'ui_observe',
  'ui_act',
  'ui_capture',
  'ui_eval',
  'ui_sense',
  'ui_run_policy',
]);

export function isPrototypeUiDriverTool(toolName: string | null | undefined): boolean {
  return typeof toolName === 'string' && PROTOTYPE_UI_DRIVER_TOOLS.has(toolName);
}

export interface PreviewPortEventSource {
  onPreviewClient(port: number, listener: (clientPort: MessagePort) => void): () => void;
}

export interface ManagedPreviewDriverOptions {
  readonly allowEval?: boolean;
  readonly handshakeTimeoutMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly defaultActTimeoutMs?: number;
  readonly displayMediaProvider?: DisplayMediaProvider;
  readonly onDiagnostics?: (diagnostics: DiagnosticsDelta) => void;
}

export interface ManagedPreviewDriver extends PageDriver {
  attach(source: PreviewPortEventSource, port: number): void;
  isConnected(): boolean;
  drainDiagnostics(signal?: AbortSignal): Promise<string[]>;
}

/**
 * Formats actionable browser-side preview diagnostics from `@inbrowser/driver`
 * (`compileOverlay`, `pageErrors`, `consoleErrors`, and `>= 500` HTTP failures,
 * intentionally ignoring client `4xx` responses like missing `/favicon.ico`).
 */
export function formatDriverDiagnosticsForPreview(diagnostics: DiagnosticsDelta): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string | null | undefined) => {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };

  push(diagnostics.compileOverlay);
  for (const err of diagnostics.pageErrors) {
    push(err);
  }
  for (const err of diagnostics.consoleErrors) {
    push(err);
  }
  for (const net of diagnostics.networkFailures) {
    if (net.status >= 500) {
      const detail = net.statusText ? ` (${net.statusText})` : '';
      push(`HTTP ${net.status} ${net.method} ${net.url}${detail}`);
    }
  }
  return out;
}

interface PendingDriverWaiter {
  resolve: (driver: PageDriver) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

function enrichActErrorMessage(errorMessage: string): string {
  if (
    /target obscured at\s*\(/i.test(errorMessage) &&
    !/do not repeat clicking/i.test(errorMessage)
  ) {
    return `${errorMessage} Hint: Another element, sticky bar, modal, or overflow-hidden container covers this target's hit point. Do NOT repeat clicking this same ref—scroll its container into view, dismiss any covering overlay, or inspect/fix the CSS layout clipping.`;
  }
  return errorMessage;
}

export function createManagedPreviewDriver(
  options: ManagedPreviewDriverOptions = {},
): ManagedPreviewDriver {
  const allowEval = options.allowEval ?? false;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const defaultActTimeoutMs = options.defaultActTimeoutMs ?? DEFAULT_ACT_TIMEOUT_MS;

  const fallbackCapabilities: DriverCapabilities = {
    protocolVersion: 1,
    allowEval,
    captureModes: ['silent'],
    trustedInput: false,
  };

  let disposed = false;
  let unsubscribeSource: (() => void) | null = null;
  let activeDriver: PageDriver | null = null;
  let rebindSink: ((port: MessagePort) => void) | null = null;
  let connectingAbort: AbortController | null = null;
  const waiters = new Set<PendingDriverWaiter>();

  const notifyDiagnostics = (diagnostics: DiagnosticsDelta): void => {
    options.onDiagnostics?.(diagnostics);
  };

  const settleAllWaitersWithDriver = (driver: PageDriver): void => {
    const pending = [...waiters];
    waiters.clear();
    for (const waiter of pending) {
      waiter.cleanup();
      waiter.resolve(driver);
    }
  };

  const rejectAllWaiters = (error: Error): void => {
    const pending = [...waiters];
    waiters.clear();
    for (const waiter of pending) {
      waiter.cleanup();
      waiter.reject(error);
    }
  };

  const startInitialHandshake = (clientPort: MessagePort): void => {
    const abortController = new AbortController();
    connectingAbort = abortController;

    connectPort(clientPort, {
      allowEval,
      handshakeTimeoutMs,
      rpcTimeoutMs,
      ...(options.displayMediaProvider !== undefined
        ? { displayMediaProvider: options.displayMediaProvider }
        : {}),
      signal: abortController.signal,
      onPortReplacement(rebind) {
        rebindSink = rebind;
        return () => {
          if (rebindSink === rebind) {
            rebindSink = null;
          }
        };
      },
    }).then(
      (driver) => {
        if (disposed || connectingAbort !== abortController) {
          driver.dispose();
          return;
        }
        connectingAbort = null;
        activeDriver = driver;
        settleAllWaitersWithDriver(driver);
      },
      (err) => {
        if (connectingAbort !== abortController) {
          return;
        }
        connectingAbort = null;
        const normalized =
          err instanceof Error
            ? err
            : new DriverError('DRIVER_PROTOCOL', String(err));
        rejectAllWaiters(normalized);
      },
    );
  };

  const handleIncomingPort = (clientPort: MessagePort): void => {
    if (disposed) {
      clientPort.close();
      return;
    }
    if (activeDriver !== null && rebindSink !== null) {
      rebindSink(clientPort);
      return;
    }
    if (connectingAbort !== null) {
      connectingAbort.abort();
      connectingAbort = null;
    }
    startInitialHandshake(clientPort);
  };

  const ensureConnected = (signal?: AbortSignal): Promise<PageDriver> => {
    if (disposed) {
      return Promise.reject(
        new DriverError('DRIVER_DISPOSED', 'Preview driver has been disposed.'),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(
        new DriverError('DRIVER_TIMEOUT', 'Preview driver operation aborted by signal.', {
          cause: signal.reason,
        }),
      );
    }
    if (activeDriver !== null) {
      return Promise.resolve(activeDriver);
    }

    return new Promise<PageDriver>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        waiters.delete(waiter);
      };
      const onAbort = () => {
        cleanup();
        reject(
          new DriverError('DRIVER_TIMEOUT', 'Preview driver operation aborted by signal.', {
            cause: signal?.reason,
          }),
        );
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(
          new DriverError(
            'DRIVER_TIMEOUT',
            `Timed out after ${handshakeTimeoutMs}ms waiting for live preview connection.`,
          ),
        );
      }, handshakeTimeoutMs);

      const waiter: PendingDriverWaiter = {
        resolve,
        reject,
        cleanup,
      };
      waiters.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  };

  const detachActive = (): void => {
    if (connectingAbort !== null) {
      connectingAbort.abort();
      connectingAbort = null;
    }
    unsubscribeSource?.();
    unsubscribeSource = null;
    rebindSink = null;
    if (activeDriver !== null) {
      const prev = activeDriver;
      activeDriver = null;
      prev.dispose();
    }
  };

  return {
    get capabilities(): DriverCapabilities {
      return activeDriver?.capabilities ?? fallbackCapabilities;
    },

    attach(source: PreviewPortEventSource, port: number): void {
      if (disposed) {
        throw new DriverError('DRIVER_DISPOSED', 'Preview driver has been disposed.');
      }
      detachActive();
      unsubscribeSource = source.onPreviewClient(port, handleIncomingPort);
    },

    isConnected(): boolean {
      return !disposed && activeDriver !== null;
    },

    async drainDiagnostics(signal?: AbortSignal): Promise<string[]> {
      if (disposed || activeDriver === null || signal?.aborted) {
        return [];
      }
      const drainAbort = new AbortController();
      const onParentAbort = () => drainAbort.abort();
      signal?.addEventListener('abort', onParentAbort, { once: true });
      const timer = setTimeout(() => drainAbort.abort(), DEFAULT_DRAIN_TIMEOUT_MS);
      try {
        const snapshot = await activeDriver.observe({ signal: drainAbort.signal });
        notifyDiagnostics(snapshot.diagnostics);
        return formatDriverDiagnosticsForPreview(snapshot.diagnostics);
      } catch {
        return [];
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onParentAbort);
      }
    },

    async observe(observeOptions?: ObservationOptions): Promise<ObservationSnapshot> {
      const driver = await ensureConnected(observeOptions?.signal);
      const snapshot = await driver.observe(observeOptions);
      notifyDiagnostics(snapshot.diagnostics);
      return snapshot;
    },

    async act(actOptions: ActOptions): Promise<ActResult> {
      const driver = await ensureConnected(actOptions.signal);
      const effectiveOptions: ActOptions =
        actOptions.timeoutMs !== undefined
          ? actOptions
          : { ...actOptions, timeoutMs: defaultActTimeoutMs };
      try {
        const result = await driver.act(effectiveOptions);
        notifyDiagnostics(result.diagnostics);
        if (typeof result.error === 'string' && result.error) {
          const enriched = enrichActErrorMessage(result.error);
          if (enriched !== result.error) {
            return { ...result, error: enriched };
          }
        }
        return result;
      } catch (err) {
        if (err instanceof DriverError) {
          const enriched = enrichActErrorMessage(err.message);
          if (enriched !== err.message) {
            throw new DriverError(err.code, enriched, {
              ...(err.cause !== undefined ? { cause: err.cause } : {}),
              ...(err.candidates !== undefined ? { candidates: err.candidates } : {}),
            });
          }
        }
        throw err;
      }
    },

    async capture(captureOptions: CaptureOptions): Promise<CaptureResult> {
      const driver = await ensureConnected(captureOptions.signal);
      return driver.capture(captureOptions);
    },

    async eval(evalOptions: EvalOptions): Promise<EvalResult> {
      const driver = await ensureConnected(evalOptions.signal);
      const result = await driver.eval(evalOptions);
      notifyDiagnostics(result.diagnostics);
      return result;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      detachActive();
      rejectAllWaiters(
        new DriverError('DRIVER_DISPOSED', 'Preview driver has been disposed.'),
      );
    },
  };
}
