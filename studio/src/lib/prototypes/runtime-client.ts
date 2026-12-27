import type { PreviewCapableContainer } from '@inbrowser/driver';
import {
  BrowserContainer,
  SandboxContainer,
  type BootOptions,
  type ContainerProcess,
  type SandboxConnectOptions,
  type SandboxProcess,
  type TerminalDimensions,
} from '@inbrowser/node';
import {
  PROTOTYPE_RPC_CHANNEL,
  PROTOTYPE_RPC_VERSION,
  parseFilesystemSnapshot,
  parseRpcEvent,
  parseRpcResponse,
  pruneSnapshot,
  sanitizeGuestEnv,
  type FilesystemSnapshot,
  type PrototypeFsChangePayload,
  type PrototypeOutputPayload,
  type PrototypePreviewMode,
  type PrototypeProcessExitPayload,
  type PrototypeRpcMethod,
  type PrototypeRpcRequest,
  type WorkspaceFileEntry,
} from './protocol';

export const DEFAULT_RUNTIME_HOST_URL =
  process.env.NEXT_PUBLIC_PROTOTYPE_RUNTIME_URL || 'http://sandbox.localhost:3102/sandbox.html';

export const DEFAULT_PREVIEW_ORIGIN_TEMPLATE =
  process.env.NEXT_PUBLIC_PROTOTYPE_PREVIEW_ORIGIN ||
  'http://{container}-{port}.localhost:3103';

const IGNORED_WORKSPACE_DIRS = new Set(['node_modules', '.vite', '.git']);

export interface PrototypeRuntimeTopology {
  mode: PrototypePreviewMode;
  hostUrl: string;
  previewOriginTemplate: string | null;
}

function isLocalLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '[::1]' ||
    normalized === '::1' ||
    normalized.endsWith('.localhost')
  );
}

/**
 * Resolves the runtime host URL and guest preview mode for the current browser origin.
 *
 * - On local loopback (`localhost`, `127.0.0.1`, `*.localhost`), uses the cross-origin
 *   sandbox runtime host (`http://sandbox.localhost:3102/sandbox.html`) and per-origin
 *   preview server (`http://{container}-{port}.localhost:3103`).
 * - On single-origin remote reverse proxies, boots in the page with the limits from
 *   `/__prototype_runtime/boot-options.json` and `@inbrowser/node`'s prefix preview (`/__preview__/<container>/<port>/`) so neither
 *   Mixed Content nor wildcard subdomain DNS is required.
 */
export function resolveRuntimeTopology(
  currentLocation?: { origin: string; hostname: string } | null,
  envOverrides: {
    runtimeUrl?: string | undefined;
    previewOrigin?: string | undefined;
    runtimePort?: string | undefined;
    previewPort?: string | undefined;
  } = {
    runtimeUrl: process.env.NEXT_PUBLIC_PROTOTYPE_RUNTIME_URL,
    previewOrigin: process.env.NEXT_PUBLIC_PROTOTYPE_PREVIEW_ORIGIN,
    runtimePort: process.env.NEXT_PUBLIC_PROTOTYPE_RUNTIME_PORT,
    previewPort: process.env.NEXT_PUBLIC_PROTOTYPE_PREVIEW_PORT,
  },
): PrototypeRuntimeTopology {
  const explicitRuntimeUrl = envOverrides.runtimeUrl?.trim();
  const explicitPreviewOrigin = envOverrides.previewOrigin?.trim();
  const runtimePort = envOverrides.runtimePort?.trim() || '3102';
  const previewPort = envOverrides.previewPort?.trim() || '3103';
  const defaultLoopbackPreviewOrigin = `http://{container}-{port}.localhost:${previewPort}`;
  const isRemotePage = Boolean(currentLocation && !isLocalLoopbackHost(currentLocation.hostname));

  if (explicitRuntimeUrl) {
    const resolvedHostUrl = currentLocation?.origin
      ? new URL(explicitRuntimeUrl, currentLocation.origin).href
      : explicitRuntimeUrl;
    const targetHostname = new URL(resolvedHostUrl).hostname;
    // Never connect a non-loopback origin (e.g. a remote reverse proxy) to a loopback
    // sandbox host: doing so triggers Chrome's Local Network Access prompt and targets
    // the viewer's device instead of the remote server's `/__prototype_runtime/` proxy.
    if (isRemotePage && isLocalLoopbackHost(targetHostname)) {
      return {
        mode: 'prefix',
        hostUrl: `${currentLocation!.origin}/__prototype_runtime/boot-options.json`,
        previewOriginTemplate: null,
      };
    }
    if (explicitPreviewOrigin === 'prefix') {
      return { mode: 'prefix', hostUrl: resolvedHostUrl, previewOriginTemplate: null };
    }
    if (explicitPreviewOrigin) {
      return {
        mode: 'origin',
        hostUrl: resolvedHostUrl,
        previewOriginTemplate: explicitPreviewOrigin,
      };
    }
    const sameOriginAsPage =
      Boolean(currentLocation?.origin) &&
      new URL(resolvedHostUrl).origin === currentLocation!.origin;
    return sameOriginAsPage
      ? { mode: 'prefix', hostUrl: resolvedHostUrl, previewOriginTemplate: null }
      : {
          mode: 'origin',
          hostUrl: resolvedHostUrl,
          previewOriginTemplate: defaultLoopbackPreviewOrigin,
        };
  }

  if (!currentLocation || isLocalLoopbackHost(currentLocation.hostname)) {
    const loopbackHostUrl = `http://sandbox.localhost:${runtimePort}/sandbox.html`;
    if (explicitPreviewOrigin === 'prefix') {
      return {
        mode: 'prefix',
        hostUrl: loopbackHostUrl,
        previewOriginTemplate: null,
      };
    }
    return {
      mode: 'origin',
      hostUrl: loopbackHostUrl,
      previewOriginTemplate: explicitPreviewOrigin || defaultLoopbackPreviewOrigin,
    };
  }

  return {
    mode: 'prefix',
    hostUrl: `${currentLocation.origin}/__prototype_runtime/boot-options.json`,
    previewOriginTemplate: null,
  };
}

export class PrototypeRuntimeRpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PrototypeRuntimeRpcError';
  }
}

function toRuntimeRpcError(error: unknown): PrototypeRuntimeRpcError {
  if (error instanceof PrototypeRuntimeRpcError) return error;
  if (error && typeof error === 'object') {
    const rawCode = Reflect.get(error, 'code');
    const code = typeof rawCode === 'string' && rawCode ? rawCode : 'ERUNTIME';
    const rawMessage = Reflect.get(error, 'message');
    const message = typeof rawMessage === 'string' && rawMessage ? rawMessage : String(error);
    return new PrototypeRuntimeRpcError(code, message);
  }
  return new PrototypeRuntimeRpcError('ERUNTIME', String(error));
}

export function isRecoverableContainerClosedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rawMessage = Reflect.get(error, 'message');
  const message = typeof rawMessage === 'string' ? rawMessage : '';
  if (/prototype runtime client (?:is )?disposed/i.test(message)) {
    return false;
  }
  const rawCode = Reflect.get(error, 'code');
  const code = typeof rawCode === 'string' ? rawCode : '';
  if (code === 'ENOTBOOTED') return true;
  if (/\b(?:sandbox )?container closed\b/i.test(message)) return true;
  if (/sandboxcontainer is not booted/i.test(message)) return true;
  if (/reboot the container|service-worker controller changed/i.test(message)) return true;
  if (code === 'EPIPE' && /\bclosed\b/i.test(message)) return true;
  return false;
}

function normalizePosixPath(inputPath: string): string {
  const clean = inputPath.replace(/\/+/g, '/').replace(/\/$/, '');
  return clean || '/';
}

async function ensurePrefixServiceWorker(): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    throw new PrototypeRuntimeRpcError(
      'ENOTSUP',
      'Service Workers are not available in this browser context.',
    );
  }
  const existingRegistration = await navigator.serviceWorker.getRegistration('/');
  const existingWorker =
    navigator.serviceWorker.controller ||
    existingRegistration?.active ||
    existingRegistration?.waiting ||
    existingRegistration?.installing;
  const targetUrl = new URL('/__prototype_runtime_sw.js', window.location.origin).href;
  const expectedUrl = targetUrl;
  let registration = existingRegistration;
  if (!existingWorker || existingWorker.scriptURL !== targetUrl) {
    registration = await navigator.serviceWorker.register(targetUrl, {
      scope: '/',
      updateViaCache: 'none',
    });
  }
  if (
    !navigator.serviceWorker.controller ||
    navigator.serviceWorker.controller.scriptURL !== targetUrl
  ) {
    const promptSkipWaiting = (reg: ServiceWorkerRegistration | undefined) => {
      if (!reg) return;
      if (reg.waiting && reg.waiting.scriptURL === targetUrl) {
        try {
          reg.waiting.postMessage({ type: 'mdmedia:skip-waiting' });
        } catch {}
        return;
      }
      const installing = reg.installing;
      if (installing && installing.scriptURL === targetUrl && navigator.serviceWorker.controller) {
        const onStateChange = () => {
          if (installing.state === 'installed') {
            installing.removeEventListener('statechange', onStateChange);
            try {
              installing.postMessage({ type: 'mdmedia:skip-waiting' });
            } catch {}
          } else if (installing.state === 'activated' || installing.state === 'redundant') {
            installing.removeEventListener('statechange', onStateChange);
          }
        };
        installing.addEventListener('statechange', onStateChange);
      }
    };
    promptSkipWaiting(registration);

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        navigator.serviceWorker.removeEventListener('controllerchange', onClaimed);
        if (navigator.serviceWorker.controller?.scriptURL === targetUrl) {
          resolve();
        } else {
          reject(
            new PrototypeRuntimeRpcError(
              'ESWCLAIM',
              `Prototype service worker (${expectedUrl}) did not claim control within 15s.`,
            ),
          );
        }
      }, 15_000);
      function onClaimed() {
        if (navigator.serviceWorker.controller?.scriptURL === targetUrl) {
          clearTimeout(timer);
          navigator.serviceWorker.removeEventListener('controllerchange', onClaimed);
          resolve();
        }
      }
      navigator.serviceWorker.addEventListener('controllerchange', onClaimed);
      if (navigator.serviceWorker.controller?.scriptURL === targetUrl) {
        onClaimed();
      }
    });
  }
}

export interface RuntimeMessageTransport {
  readonly targetOrigin: string;
  postMessage(message: PrototypeRpcRequest): void;
  subscribe(
    handler: (event: { origin: string; sourceMatched: boolean; data: unknown }) => void,
  ): () => void;
  waitUntilLoaded?: () => Promise<void>;
  destroy?: () => void;
}

export type SandboxBootFactory = (
  iframeOrUrl: string | URL | HTMLIFrameElement,
  options?: SandboxConnectOptions,
) => Promise<PrototypeContainer>;

/** Origin mode runs in the cross-origin sandbox frame; prefix mode runs in the page itself. */
type PrototypeContainer = SandboxContainer | BrowserContainer;
type PrototypeProcess = SandboxProcess | ContainerProcess;

async function closeContainer(container: PrototypeContainer): Promise<void> {
  await ('dispose' in container ? container.dispose() : container.teardown());
}

/**
 * Boots the container in this page for same-origin prefix previews.
 *
 * `@inbrowser/node` serves `SandboxContainer` previews only on their own origins, which a
 * single-origin reverse proxy cannot provide. The runtime server owns the boot limits
 * (egress blocklist, process and filesystem caps), so they are read from it, never defaulted.
 */
export async function bootPrefixContainer(
  hostUrl: string | URL,
  options: SandboxConnectOptions = {},
): Promise<BrowserContainer> {
  const optionsUrl = new URL('boot-options.json', hostUrl);
  const response = await fetch(optionsUrl, {
    cache: 'no-store',
    signal: AbortSignal.timeout(options.connectTimeoutMs ?? 15_000),
  });
  if (!response.ok) {
    throw new PrototypeRuntimeRpcError(
      'EHOSTLOAD',
      `Prototype runtime boot options returned HTTP ${response.status}.`,
    );
  }
  const hostOptions = (await response.json()) as BootOptions;
  return BrowserContainer.boot({ ...options.bootOptions, ...hostOptions });
}

export interface SandboxRuntimeClientOptions {
  hostUrl?: string;
  previewMode?: PrototypePreviewMode;
  previewOriginTemplate?: string | null;
  connectTimeoutMs?: number;
  rpcTimeoutMs?: number;
  allowSameOrigin?: boolean;
  bootOptions?: BootOptions;
  bootSandbox?: SandboxBootFactory;
}

interface SandboxRuntimeDriver {
  readonly hostUrl: string;
  readonly connectTimeoutMs: number;
  readonly rpcTimeoutMs: number;
  readonly allowSameOrigin?: boolean;
  readonly bootOptions?: BootOptions;
  readonly bootSandbox: SandboxBootFactory;
}

export function createIframeRuntimeTransport(
  mountParent: HTMLElement,
  hostUrl = DEFAULT_RUNTIME_HOST_URL,
): { iframe: HTMLIFrameElement; transport: RuntimeMessageTransport } {
  const parsedUrl = new URL(hostUrl);
  const targetOrigin = parsedUrl.origin;

  const iframe = document.createElement('iframe');
  iframe.setAttribute('allow', 'cross-origin-isolated');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.tabIndex = -1;
  iframe.title = 'Prototype runtime host';
  iframe.style.display = 'none';

  let loaded = false;
  const loadPromise = new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      reject(
        new PrototypeRuntimeRpcError(
          'EHOSTLOAD',
          `Runtime host at ${hostUrl} did not respond. Ensure npm --prefix studio run prototypes:runtime is running.`,
        ),
      );
    }, 15_000);
    iframe.addEventListener(
      'load',
      () => {
        loaded = true;
        window.clearTimeout(timeout);
        resolve();
      },
      { once: true },
    );
    iframe.addEventListener(
      'error',
      () => {
        window.clearTimeout(timeout);
        reject(new PrototypeRuntimeRpcError('EHOSTLOAD', `Could not load runtime host ${hostUrl}.`));
      },
      { once: true },
    );
  });

  iframe.src = hostUrl;
  mountParent.appendChild(iframe);

  const transport: RuntimeMessageTransport = {
    targetOrigin,
    postMessage(message) {
      if (!iframe.contentWindow) {
        throw new PrototypeRuntimeRpcError('EPIPE', 'Runtime host frame is detached.');
      }
      iframe.contentWindow.postMessage(message, targetOrigin);
    },
    subscribe(handler) {
      const listener = (event: MessageEvent<unknown>) => {
        handler({
          origin: event.origin,
          sourceMatched: Boolean(iframe.contentWindow) && event.source === iframe.contentWindow,
          data: event.data,
        });
      };
      window.addEventListener('message', listener);
      return () => window.removeEventListener('message', listener);
    },
    waitUntilLoaded: () => (loaded ? Promise.resolve() : loadPromise),
    destroy() {
      iframe.remove();
    },
  };

  return { iframe, transport };
}

export class PrototypeRuntimeClient {
  private readonly pending = new Map<
    string,
    {
      resolve: (result: Record<string, unknown>) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly outputListeners = new Set<(event: PrototypeOutputPayload) => void>();
  private readonly exitListeners = new Set<(event: PrototypeProcessExitPayload) => void>();
  private readonly fsListeners = new Set<(event: PrototypeFsChangePayload) => void>();
  private readonly unsubscribeTransport: () => void;
  private readonly sandboxDriver: SandboxRuntimeDriver | null;
  private sandbox: PrototypeContainer | null = null;
  private readonly activeProcesses = new Map<number, PrototypeProcess>();
  private readonly activeWatchers = new Map<string, () => Promise<void>>();
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private nextRequestSeq = 0;
  readonly previewMode: PrototypePreviewMode;
  private readonly defaultPreviewOriginTemplate: string | null;

  constructor(
    private readonly transport: RuntimeMessageTransport | null,
    private readonly defaultTimeoutMs = 120_000,
    topologyOptions: {
      previewMode?: PrototypePreviewMode;
      previewOriginTemplate?: string | null;
      sandboxDriver?: SandboxRuntimeDriver;
    } = {},
  ) {
    this.sandboxDriver = topologyOptions.sandboxDriver ?? null;
    this.previewMode = topologyOptions.previewMode ?? 'origin';
    this.defaultPreviewOriginTemplate =
      topologyOptions.previewOriginTemplate !== undefined
        ? topologyOptions.previewOriginTemplate
        : this.previewMode === 'prefix'
          ? null
          : DEFAULT_PREVIEW_ORIGIN_TEMPLATE;

    if (this.transport) {
      const activeTransport = this.transport;
      this.unsubscribeTransport = activeTransport.subscribe(({ origin, sourceMatched, data }) => {
        if (this.disposed || !sourceMatched || origin !== activeTransport.targetOrigin) {
          return;
        }

        const response = parseRpcResponse(data);
        if (response) {
          const entry = this.pending.get(response.id);
          if (!entry) return;
          this.pending.delete(response.id);
          clearTimeout(entry.timer);
          if (response.ok) {
            entry.resolve(response.result);
          } else {
            entry.reject(new PrototypeRuntimeRpcError(response.error.code, response.error.message));
          }
          return;
        }

        const rpcEvent = parseRpcEvent(data);
        if (!rpcEvent) return;
        if (rpcEvent.event === 'output') {
          for (const listener of this.outputListeners) listener(rpcEvent.payload);
        } else if (rpcEvent.event === 'process-exit') {
          for (const listener of this.exitListeners) listener(rpcEvent.payload);
        } else if (rpcEvent.event === 'fs-change') {
          for (const listener of this.fsListeners) listener(rpcEvent.payload);
        }
      });
    } else {
      this.unsubscribeTransport = () => {};
    }
  }

  static createSandboxClient(options: SandboxRuntimeClientOptions = {}): PrototypeRuntimeClient {
    const resolvedTopology = resolveRuntimeTopology(
      typeof window !== 'undefined' ? window.location : undefined,
    );
    const hostUrl = options.hostUrl ?? resolvedTopology.hostUrl;
    const previewMode = options.previewMode ?? resolvedTopology.mode;
    const previewOriginTemplate =
      options.previewOriginTemplate !== undefined
        ? options.previewOriginTemplate
        : previewMode === 'prefix'
          ? null
          : resolvedTopology.previewOriginTemplate;

    const sameOriginAsPage =
      options.allowSameOrigin ??
      (typeof window !== 'undefined' &&
        Boolean(window.location?.origin) &&
        new URL(hostUrl, window.location.origin).origin === window.location.origin);

    const rpcTimeoutMs = options.rpcTimeoutMs ?? 60_000;
    return new PrototypeRuntimeClient(null, rpcTimeoutMs, {
      previewMode,
      previewOriginTemplate,
      sandboxDriver: {
        hostUrl,
        connectTimeoutMs: options.connectTimeoutMs ?? 15_000,
        rpcTimeoutMs,
        allowSameOrigin: sameOriginAsPage,
        ...(options.bootOptions ? { bootOptions: options.bootOptions } : {}),
        bootSandbox:
          options.bootSandbox ??
          (previewMode === 'prefix' && sameOriginAsPage
            ? (_url, connectOpts) => bootPrefixContainer(hostUrl, connectOpts)
            : (url, connectOpts) => SandboxContainer.boot(url, connectOpts)),
      },
    });
  }

  static mountIn(
    _mountParent?: HTMLElement | null,
    options: {
      hostUrl?: string;
      previewMode?: PrototypePreviewMode;
      previewOriginTemplate?: string | null;
      defaultTimeoutMs?: number;
      connectTimeoutMs?: number;
      rpcTimeoutMs?: number;
      bootSandbox?: SandboxBootFactory;
    } = {},
  ): PrototypeRuntimeClient {
    return PrototypeRuntimeClient.createSandboxClient({
      ...(options.hostUrl !== undefined ? { hostUrl: options.hostUrl } : {}),
      ...(options.previewMode !== undefined ? { previewMode: options.previewMode } : {}),
      ...(options.previewOriginTemplate !== undefined
        ? { previewOriginTemplate: options.previewOriginTemplate }
        : {}),
      connectTimeoutMs: options.connectTimeoutMs ?? 15_000,
      rpcTimeoutMs: options.rpcTimeoutMs ?? options.defaultTimeoutMs ?? 60_000,
      ...(options.bootSandbox ? { bootSandbox: options.bootSandbox } : {}),
    });
  }

  onOutput(listener: (event: PrototypeOutputPayload) => void): () => void {
    this.outputListeners.add(listener);
    return () => {
      this.outputListeners.delete(listener);
    };
  }

  onProcessExit(listener: (event: PrototypeProcessExitPayload) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  onFsChange(listener: (event: PrototypeFsChangePayload) => void): () => void {
    this.fsListeners.add(listener);
    return () => {
      this.fsListeners.delete(listener);
    };
  }

  private requireSandbox(): PrototypeContainer {
    if (this.disposed) {
      throw new PrototypeRuntimeRpcError('EPIPE', 'Prototype runtime client is disposed.');
    }
    if (!this.sandbox) {
      throw new PrototypeRuntimeRpcError('ENOTBOOTED', 'SandboxContainer is not booted.');
    }
    return this.sandbox;
  }

  private pipeProcessStream(
    pid: number,
    streamName: 'stdout' | 'stderr',
    readable: ReadableStream<Uint8Array>,
  ): Promise<void> {
    const reader = readable.getReader();
    const decoder = new TextDecoder('utf-8');
    return (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            const text = decoder.decode(value, { stream: true });
            if (text && !this.disposed) {
              for (const listener of this.outputListeners) {
                listener({ pid, stream: streamName, text });
              }
            }
          }
        }
        const tail = decoder.decode();
        if (tail && !this.disposed) {
          for (const listener of this.outputListeners) {
            listener({ pid, stream: streamName, text: tail });
          }
        }
      } catch {
        // Stream cancels on process termination or sandbox dispose.
      } finally {
        try {
          reader.releaseLock();
        } catch {}
      }
    })();
  }

  private async stopSandboxWatchers(targetPath?: string): Promise<void> {
    if (targetPath !== undefined) {
      const key = normalizePosixPath(targetPath);
      const cancel = this.activeWatchers.get(key);
      this.activeWatchers.delete(key);
      if (cancel) {
        await cancel().catch(() => undefined);
      }
      return;
    }
    const cancels = [...this.activeWatchers.values()];
    this.activeWatchers.clear();
    await Promise.all(cancels.map((cancel) => cancel().catch(() => undefined)));
  }

  private async killSandboxProcesses(pid?: number): Promise<void> {
    if (pid !== undefined) {
      const proc = this.activeProcesses.get(pid);
      if (!proc) return;
      this.activeProcesses.delete(pid);
      await proc.kill().catch(() => undefined);
      await proc.exit.catch(() => undefined);
      return;
    }
    const running = [...this.activeProcesses.values()];
    this.activeProcesses.clear();
    await Promise.all(
      running.map(async (proc) => {
        await proc.kill().catch(() => undefined);
        await proc.exit.catch(() => undefined);
      }),
    );
  }

  private async teardownSandboxInstance(): Promise<void> {
    await this.stopSandboxWatchers();
    await this.killSandboxProcesses();
    const current = this.sandbox;
    this.sandbox = null;
    if (current) {
      await closeContainer(current).catch(() => undefined);
    }
  }

  private async call(
    method: PrototypeRpcMethod,
    params: Record<string, unknown> = {},
    timeoutMs = this.defaultTimeoutMs,
  ): Promise<Record<string, unknown>> {
    if (this.disposed) {
      throw new PrototypeRuntimeRpcError('EPIPE', 'Prototype runtime client is disposed.');
    }
    if (!this.transport) {
      throw new PrototypeRuntimeRpcError('EINVAL', 'No message transport configured.');
    }
    if (this.transport.waitUntilLoaded) {
      await this.transport.waitUntilLoaded();
    }
    if (this.disposed) {
      throw new PrototypeRuntimeRpcError('EPIPE', 'Prototype runtime client is disposed.');
    }

    const id = `req_${++this.nextRequestSeq}_${Date.now()}`;
    const request: PrototypeRpcRequest = {
      channel: PROTOTYPE_RPC_CHANNEL,
      version: PROTOTYPE_RPC_VERSION,
      kind: 'request',
      id,
      method,
      params,
    };

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new PrototypeRuntimeRpcError(
            'ETIMEDOUT',
            `Prototype runtime RPC "${method}" timed out after ${timeoutMs}ms.`,
          ),
        );
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.transport!.postMessage(request);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async ping(): Promise<{
    ready: boolean;
    crossOriginIsolated: boolean;
    previewOriginTemplate: string;
  }> {
    if (this.sandboxDriver) {
      return {
        ready: true,
        crossOriginIsolated:
          typeof window !== 'undefined' ? window.crossOriginIsolated === true : true,
        previewOriginTemplate: this.defaultPreviewOriginTemplate ?? '',
      };
    }
    const res = await this.call('ping', {}, 10_000);
    return {
      ready: res.ready === true,
      crossOriginIsolated: res.crossOriginIsolated === true,
      previewOriginTemplate: String(res.previewOriginTemplate ?? ''),
    };
  }

  async boot(
    options: {
      previewMode?: PrototypePreviewMode;
      previewOriginTemplate?: string | null;
    } = {},
  ): Promise<{
    containerId: string;
    crossOriginIsolated: boolean;
  }> {
    const mode = options.previewMode ?? this.previewMode;
    const previewOriginTemplate =
      options.previewOriginTemplate !== undefined
        ? options.previewOriginTemplate
        : mode === 'prefix'
          ? null
          : this.defaultPreviewOriginTemplate ?? DEFAULT_PREVIEW_ORIGIN_TEMPLATE;

    if (this.sandboxDriver) {
      if (this.disposed) {
        throw new PrototypeRuntimeRpcError('EPIPE', 'Prototype runtime client is disposed.');
      }
      await this.teardownSandboxInstance();
      if (this.sandboxDriver.allowSameOrigin && mode === 'prefix' && typeof window !== 'undefined') {
        await ensurePrefixServiceWorker();
      }
      // The runtime host sets the preview origin; @inbrowser/node rejects one sent from here.
      const bootOptions = this.sandboxDriver.bootOptions;
      const connectOptions: SandboxConnectOptions = {
        connectTimeoutMs: this.sandboxDriver.connectTimeoutMs,
        rpcTimeoutMs: this.sandboxDriver.rpcTimeoutMs,
        ...(this.sandboxDriver.allowSameOrigin ? { allowSameOrigin: true } : {}),
        ...(bootOptions ? { bootOptions } : {}),
      };

      let bootedSandbox: PrototypeContainer;
      try {
        bootedSandbox = await this.sandboxDriver.bootSandbox(
          this.sandboxDriver.hostUrl,
          connectOptions,
        );
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
      if (this.disposed) {
        await closeContainer(bootedSandbox).catch(() => undefined);
        throw new PrototypeRuntimeRpcError('EPIPE', 'Prototype runtime client is disposed.');
      }
      this.sandbox = bootedSandbox;
      return {
        containerId: bootedSandbox.id,
        crossOriginIsolated: true,
      };
    }

    const res = await this.call('boot', {
      ...(mode === 'prefix' ? { previewMode: 'prefix' } : {}),
      previewOriginTemplate,
    });
    if (typeof res.containerId !== 'string' || !res.containerId) {
      throw new PrototypeRuntimeRpcError('EPROTO', 'Runtime boot did not return a containerId.');
    }
    return {
      containerId: res.containerId,
      crossOriginIsolated: res.crossOriginIsolated === true,
    };
  }

  async mount(files: Record<string, string | Uint8Array>): Promise<void> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      try {
        await sb.mount(files);
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
      return;
    }
    await this.call('mount', { files });
  }

  async install(options: { cwd?: string; omitOptional?: boolean } = {}): Promise<void> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      try {
        await sb.install({
          cwd: options.cwd ?? '/workspace',
          omitOptional: options.omitOptional ?? true,
        });
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
      return;
    }
    await this.call(
      'install',
      {
        cwd: options.cwd ?? '/workspace',
        omitOptional: options.omitOptional ?? true,
      },
      180_000,
    );
  }

  async readFile(path: string): Promise<string> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      try {
        const content = await sb.fs.readFile(normalizePosixPath(path), 'utf8');
        return typeof content === 'string' ? content : new TextDecoder().decode(content);
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
    }
    const res = await this.call('readFile', { path, encoding: 'utf8' });
    if (typeof res.content !== 'string') {
      throw new PrototypeRuntimeRpcError('EPROTO', `readFile(${path}) returned non-string data.`);
    }
    return res.content;
  }

  async readFileBytes(path: string): Promise<Uint8Array> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      try {
        const raw = await sb.fs.readFile(normalizePosixPath(path));
        return typeof raw === 'string' ? new TextEncoder().encode(raw) : raw;
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
    }
    const res = await this.call('readFile', { path, encoding: 'binary' });
    if (!(res.data instanceof Uint8Array)) {
      throw new PrototypeRuntimeRpcError('EPROTO', `readFileBytes(${path}) returned invalid bytes.`);
    }
    return res.data;
  }

  async writeFile(
    path: string,
    data: string | Uint8Array,
    options: { createParents?: boolean } = {},
  ): Promise<void> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      const target = normalizePosixPath(path);
      try {
        if (options.createParents !== false) {
          const parent = target.slice(0, target.lastIndexOf('/')) || '/';
          if (parent !== '/') {
            await sb.fs.mkdir(parent, { recursive: true });
          }
        }
        await sb.fs.writeFile(target, data);
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
      return;
    }
    await this.call('writeFile', {
      path,
      data,
      createParents: options.createParents ?? true,
    });
  }

  async readdir(path: string): Promise<string[]> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      try {
        return await sb.fs.readdir(normalizePosixPath(path));
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
    }
    const res = await this.call('readdir', { path });
    if (!Array.isArray(res.entries) || !res.entries.every((item) => typeof item === 'string')) {
      throw new PrototypeRuntimeRpcError('EPROTO', `readdir(${path}) returned invalid entries.`);
    }
    return res.entries;
  }

  async stat(path: string): Promise<{ type: 'file' | 'directory'; size: number }> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      try {
        const st = await sb.fs.stat(normalizePosixPath(path));
        return {
          type: st.type === 'directory' ? 'directory' : 'file',
          size: st.size,
        };
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
    }
    const res = await this.call('stat', { path });
    const rawType = res.type === 'directory' ? 'directory' : 'file';
    const size = typeof res.size === 'number' ? res.size : 0;
    return { type: rawType, size };
  }

  async lstat(path: string): Promise<{ type: 'file' | 'directory'; size: number }> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      try {
        const st = await sb.fs.lstat(normalizePosixPath(path));
        return {
          type: st.type === 'directory' ? 'directory' : 'file',
          size: st.size,
        };
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
    }
    const res = await this.call('lstat', { path });
    const rawType = res.type === 'directory' ? 'directory' : 'file';
    const size = typeof res.size === 'number' ? res.size : 0;
    return { type: rawType, size };
  }

  async mkdir(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      try {
        await sb.fs.mkdir(normalizePosixPath(path), { recursive: options.recursive ?? true });
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
      return;
    }
    await this.call('mkdir', { path, recursive: options.recursive ?? true });
  }

  async rm(path: string, options: { recursive?: boolean; force?: boolean } = {}): Promise<void> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      try {
        await sb.fs.rm(normalizePosixPath(path), {
          recursive: options.recursive ?? false,
          force: options.force ?? true,
        });
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
      return;
    }
    await this.call('rm', {
      path,
      recursive: options.recursive ?? false,
      force: options.force ?? true,
    });
  }

  async rename(from: string, to: string): Promise<void> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      try {
        await sb.fs.rename(normalizePosixPath(from), normalizePosixPath(to));
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
      return;
    }
    await this.call('rename', { from, to });
  }

  async listFiles(rootDir = '/workspace'): Promise<WorkspaceFileEntry[]> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      const cleanRoot = normalizePosixPath(rootDir);
      const results: WorkspaceFileEntry[] = [];
      const walk = async (currentPath: string): Promise<void> => {
        let names: string[];
        try {
          names = await sb.fs.readdir(currentPath);
        } catch (error) {
          if (isRecoverableContainerClosedError(error)) {
            throw toRuntimeRpcError(error);
          }
          return;
        }
        names.sort((a, b) => a.localeCompare(b));
        for (const name of names) {
          const fullPath = currentPath === '/' ? `/${name}` : `${currentPath}/${name}`;
          let st: { type: 'file' | 'directory' | 'symlink'; size: number };
          try {
            st = await sb.fs.lstat(fullPath);
          } catch (error) {
            if (isRecoverableContainerClosedError(error)) {
              throw toRuntimeRpcError(error);
            }
            continue;
          }
          const relativePath =
            cleanRoot !== '/' && fullPath.startsWith(`${cleanRoot}/`)
              ? fullPath.slice(cleanRoot.length + 1)
              : fullPath;
          if (st.type === 'directory') {
            if (IGNORED_WORKSPACE_DIRS.has(name)) continue;
            results.push({ path: fullPath, relativePath, type: 'directory', size: 0 });
            await walk(fullPath);
          } else if (st.type === 'file') {
            results.push({ path: fullPath, relativePath, type: 'file', size: st.size });
          }
        }
      };
      await walk(cleanRoot);
      return results;
    }

    const res = await this.call('listFiles', { rootDir });
    if (!Array.isArray(res.files)) return [];
    return res.files.filter(
      (item): item is WorkspaceFileEntry =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as WorkspaceFileEntry).path === 'string' &&
        typeof (item as WorkspaceFileEntry).relativePath === 'string' &&
        ((item as WorkspaceFileEntry).type === 'file' ||
          (item as WorkspaceFileEntry).type === 'directory'),
    );
  }

  async watch(path = '/workspace', options: { recursive?: boolean } = {}): Promise<void> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      const target = normalizePosixPath(path);
      await this.stopSandboxWatchers(target);
      let stream: ReadableStream<{ event: 'rename' | 'change'; filename: string | null }>;
      try {
        stream = await sb.fs.watch(target, { recursive: options.recursive ?? true });
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
      const reader = stream.getReader();
      let cancelled = false;
      this.activeWatchers.set(target, async () => {
        cancelled = true;
        try {
          await reader.cancel();
        } catch {}
      });
      void (async () => {
        try {
          while (!cancelled && !this.disposed) {
            const { value, done } = await reader.read();
            if (done || cancelled || this.disposed) break;
            if (value) {
              for (const listener of this.fsListeners) {
                listener({
                  watchPath: target,
                  eventType: value.event,
                  filename: value.filename ?? null,
                });
              }
            }
          }
        } catch {
          // Watcher stream ends on unwatch or sandbox dispose.
        } finally {
          try {
            reader.releaseLock();
          } catch {}
        }
      })();
      return;
    }
    await this.call('watch', { path, recursive: options.recursive ?? true });
  }

  async unwatch(path?: string): Promise<void> {
    if (this.sandboxDriver) {
      await this.stopSandboxWatchers(path);
      return;
    }
    await this.call('unwatch', path ? { path } : {});
  }

  async spawn(
    command: 'node' | 'sh',
    args: string[],
    options: {
      cwd?: string;
      env?: Record<string, string>;
      stdin?: 'pipe' | 'ignore';
      terminal?: TerminalDimensions;
    } = {},
  ): Promise<{ pid: number }> {
    const cleanEnv = sanitizeGuestEnv(options.env);
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      let proc: PrototypeProcess;
      try {
        proc = await sb.spawn(command, args, {
          cwd: options.cwd ?? '/workspace',
          env: cleanEnv,
          stdin: options.stdin ?? 'pipe',
          terminal: options.terminal ?? { columns: 80, rows: 24 },
        });
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
      this.activeProcesses.set(proc.pid, proc);
      const stdoutDone = this.pipeProcessStream(proc.pid, 'stdout', proc.stdoutStream);
      const stderrDone = this.pipeProcessStream(proc.pid, 'stderr', proc.stderrStream);
      void Promise.all([proc.exit, stdoutDone, stderrDone])
        .then(([exitCode]) => {
          this.activeProcesses.delete(proc.pid);
          if (this.disposed) return;
          for (const listener of this.exitListeners) {
            listener({ pid: proc.pid, exitCode });
          }
        })
        .catch(() => {
          this.activeProcesses.delete(proc.pid);
        });
      return { pid: proc.pid };
    }

    const res = await this.call('spawn', {
      command,
      args,
      cwd: options.cwd ?? '/workspace',
      env: cleanEnv,
    });
    if (typeof res.pid !== 'number') {
      throw new PrototypeRuntimeRpcError('EPROTO', 'spawn did not return a numeric pid.');
    }
    return { pid: res.pid };
  }

  async kill(pid?: number): Promise<void> {
    if (this.sandboxDriver) {
      await this.killSandboxProcesses(pid);
      return;
    }
    await this.call('kill', pid === undefined ? {} : { pid }, 15_000);
  }

  async preview(
    port: number,
    options: {
      webSocket?: boolean;
      requestPath?: 'preserve' | 'strip';
      clientScript?: string;
    } = {},
  ): Promise<{ url: string; port: number }> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      try {
        const url = await sb.preview(port, {
          webSocket: options.webSocket ?? true,
          ...(options.requestPath !== undefined ? { requestPath: options.requestPath } : {}),
          ...(options.clientScript !== undefined ? { clientScript: options.clientScript } : {}),
        });
        return { url, port };
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
    }

    const res = await this.call(
      'preview',
      {
        port,
        ...(options.webSocket !== undefined ? { webSocket: options.webSocket } : {}),
        ...(options.requestPath !== undefined ? { requestPath: options.requestPath } : {}),
        ...(options.clientScript !== undefined ? { clientScript: options.clientScript } : {}),
      },
      45_000,
    );
    if (typeof res.url !== 'string' || !res.url) {
      throw new PrototypeRuntimeRpcError('EPROTO', 'preview did not return a URL.');
    }
    return { url: res.url, port };
  }

  onPreviewClient(port: number, listener: (clientPort: MessagePort) => void): () => void {
    const sb = this.requireSandbox();
    return sb.onPreviewClient(port, listener);
  }

  asPreviewContainer(): PreviewCapableContainer {
    return {
      preview: async (port, options) => {
        const resolved = await this.preview(port, options);
        return resolved.url;
      },
      onPreviewClient: (port, listener) => this.onPreviewClient(port, listener),
    };
  }

  async snapshot(options: { pruneTransient?: boolean } = {}): Promise<FilesystemSnapshot> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      let raw: FilesystemSnapshot;
      try {
        raw = await sb.snapshot();
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
      const parsed = parseFilesystemSnapshot(raw, 100_000, 128 * 1024 * 1024);
      return options.pruneTransient ? pruneSnapshot(parsed) : parsed;
    }

    const res = await this.call('snapshot');
    const parsed = parseFilesystemSnapshot(res.snapshot, 100_000, 128 * 1024 * 1024);
    return options.pruneTransient ? pruneSnapshot(parsed) : parsed;
  }

  async restore(snapshot: FilesystemSnapshot): Promise<{ entryCount: number }> {
    const valid = parseFilesystemSnapshot(snapshot, 100_000, 128 * 1024 * 1024);
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      await this.stopSandboxWatchers();
      await this.killSandboxProcesses();
      try {
        await sb.restore(valid);
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
      return { entryCount: valid.entries.length };
    }

    const res = await this.call('restore', { snapshot: valid });
    return { entryCount: typeof res.entryCount === 'number' ? res.entryCount : valid.entries.length };
  }

  async resources(): Promise<{ processes: number; descriptors: number; listeners: number }> {
    if (this.sandboxDriver) {
      const sb = this.requireSandbox();
      try {
        return await sb.resources();
      } catch (error) {
        throw toRuntimeRpcError(error);
      }
    }

    const res = await this.call('resources', {}, 10_000);
    return {
      processes: typeof res.processes === 'number' ? res.processes : 0,
      descriptors: typeof res.descriptors === 'number' ? res.descriptors : 0,
      listeners: typeof res.listeners === 'number' ? res.listeners : 0,
    };
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  async isContainerAlive(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.sandboxDriver && !this.sandbox) return false;
    try {
      await this.resources();
      return true;
    } catch (error) {
      if (isRecoverableContainerClosedError(error)) {
        return false;
      }
      return true;
    }
  }

  async teardown(): Promise<void> {
    if (this.disposed) return;
    if (this.sandboxDriver) {
      await this.teardownSandboxInstance();
      return;
    }
    try {
      await this.call('teardown', {}, 10_000);
    } catch {
      // Best-effort teardown when frame is unloading.
    }
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposePromise = (async () => {
      if (this.disposed) return;
      if (this.sandboxDriver) {
        this.disposed = true;
        await this.teardownSandboxInstance();
      } else {
        await this.teardown();
        this.disposed = true;
      }
      this.unsubscribeTransport();
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new PrototypeRuntimeRpcError('EPIPE', 'Prototype runtime client disposed.'));
      }
      this.pending.clear();
      this.outputListeners.clear();
      this.exitListeners.clear();
      this.fsListeners.clear();
      this.transport?.destroy?.();
    })();
    return this.disposePromise;
  }
}
