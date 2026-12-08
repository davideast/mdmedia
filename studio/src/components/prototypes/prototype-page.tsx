'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  AlertTriangle,
  Blocks,
  Check,
  Code2,
  ExternalLink,
  Package,
  Play,
  RotateCcw,
  RotateCw,
  Save,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import type { Sandbox } from '@inbrowser/sandbox';
import type { HeaderAction, HeaderActions } from '@/components/shell/header-action';
import { InspectorContent } from '@/components/shell/inspector-slot';
import { KeepSection } from '@/components/shell/keep-section';
import {
  PrototypeChatContent,
  usePrototypeChatMeta,
} from '@/components/shell/prototype-chat-slot';
import { WorkbenchPanel } from '@/components/shell/workbench-panel';
import { useWorkspace } from '@/components/shell/workspace-provider';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { usePublishChatViewContext } from '@/lib/chat-context-bridge';
import { onAuthStateChanged } from 'firebase/auth';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { auth, db } from '@/lib/firebase';
import { retryDeniedListener } from '@/lib/retry-denied-listener';
import {
  MediaClientError,
  STUDIO_MUTATION_EVENT,
  studioFetch,
  studioJson,
} from '@/lib/media-client';
import { useOptionalChat } from '@/components/chat/chat-provider';
import { extractLeadingPrototypeSlashCommand } from '@/lib/chat/slash-commands';
import {
  normalizeEffortForModel,
  parseSseChunkBuffer,
  type ActiveViewContext,
  type CardActionDescriptor,
  type ChatEntityReference,
  type ChatResultPart,
  type ChatSseEvent,
  type ConfirmStagedActionOverrides,
  type SlashCommandId,
} from '@/lib/chat/types';
import {
  collectMergedPrototypeReferences,
  prototypeHref,
  prototypePath,
  prototypeView,
  type PrototypeCheckpointSnapshot,
  type PrototypeResolvedExecutionMode,
  type PrototypeResource,
  type PrototypeTurnExecutionMode,
  type PrototypeTurnRecord,
} from '@/lib/prototype';
import {
  DEFAULT_PROTOTYPE_FILE,
  NODE_SQLITE_DEFAULT_FILE,
  VITE_REACT_DEFAULT_FILE,
  VITE_REACT_STARTER_PLACEHOLDER_MARKER,
  VITE_REACT_TEMPLATE_ID,
  buildNodeSqliteStarterFiles,
  buildStudioPreviewClientScript,
  buildViteReactStarterFiles,
  attachStudioAiHostRelay,
  attachStudioStateHostBridge,
  createManagedPreviewDriver,
  createPracticePreviewBridge,
  createPrototypeAgentController,
  createPrototypeContainerRecovery,
  createPrototypeRpcTabAgent,
  createPrototypeRuntimeSandbox,
  createStudioPrototypeModelClient,
  createStudioRpcHostBridge,
  decodeSnapshotBinary,
  diffApplySandboxSnapshot,
  encodeSnapshotBinary,
  formatDriverDiagnosticsForPreview,
  isPrototypeUiDriverTool,
  isRecoverableContainerClosedError,
  parsePrototypeUrlAgentMode,
  PrototypeRuntimeClient,
  resolvePreviewRequestOptions,
  resolvePrototypeTurnPlan,
  resolveWorkspaceServerPlan,
  shouldPersistPrototypeTurnOutcome,
  turnsToHistoryEntries,
  type ManagedPreviewDriver,
  type ObservedRpcCallDoc,
  type PracticeJournal,
  type PracticeJournalStorePort,
  type PracticePreviewBridge,
  type PreviewDiagnosticsSnapshot,
  type PrototypeAgentController,
  type PrototypeContainerRecovery,
  type PrototypeRpcTabAgent,
  type PrototypeStateEntry,
  type StudioPrototypeModelClient,
  type WorkspaceFileEntry,
} from '@/lib/prototypes';
import { primeStudioResource, useStudioResource } from '@/lib/use-studio-resource';
import { CrossOriginIsolationGate } from './cross-origin-isolation-gate';
import { PrototypeCodeDrawer } from './prototype-code-drawer';
import { resolvePrototypeTurnModel } from '@/lib/prototypes/auto-model';
import { usePrototypeModelPrefs } from './prototype-model-picker';
import {
  PrototypePromptThread,
  type ActivePrototypeRunState,
  type SendPrototypePromptOptions,
} from './prototype-prompt-thread';

type RuntimeStage =
  | 'idle'
  | 'booting'
  | 'restoring'
  | 'installing'
  | 'starting'
  | 'running'
  | 'stopped'
  | 'error';

const MAX_LOG_CHARS = 32_000;
const MAX_DIAGNOSTIC_ITEMS = 12;
const CONTAINER_DIAGNOSTIC_LOG_PATTERN =
  /\[vite\] Internal server error|Pre-transform error|Failed to resolve import|(?:Syntax|Reference|Type|Range|Sqlite|URI|Eval)Error:|Error \[ERR_[A-Z0-9_]+\]|Cannot find (?:module|package)/i;

function shouldRestartWorkspaceServerOnMutation(
  serverKind: 'node' | 'vite',
  mutatedPaths: ReadonlyArray<string> | undefined,
  hasLiveServerPid: boolean,
): boolean {
  if (!hasLiveServerPid) return true;
  if (!mutatedPaths || mutatedPaths.length === 0) {
    return serverKind === 'node';
  }
  if (serverKind === 'node') {
    return mutatedPaths.some((p) => !p.startsWith('public/'));
  }
  return mutatedPaths.some(
    (p) =>
      p === 'vite.config.mjs' ||
      p === 'vite.config.ts' ||
      p === 'vite.config.js' ||
      p === 'package.json',
  );
}

async function reloadPreviewIframeAndWait(
  iframe: HTMLIFrameElement,
  timeoutMs = 2_000,
): Promise<void> {
  if (!iframe.src) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      iframe.removeEventListener('load', done);
      iframe.removeEventListener('error', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    iframe.addEventListener('load', done, { once: true });
    iframe.addEventListener('error', done, { once: true });
    iframe.src = iframe.src;
  });
}

async function probePreviewViaIframeBridge(
  previewWindow: Window,
  relativePath: string,
  signal: AbortSignal,
  timeoutMs = 1_500,
): Promise<{ status: number; body: string } | null> {
  if (signal.aborted) return null;
  const requestId = `probe_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: { status: number; body: string } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onMessage = (event: MessageEvent) => {
      const data = event.data as
        | {
            channel?: string;
            requestId?: string;
            status?: number;
            body?: string;
          }
        | undefined;
      if (
        data?.channel === 'mdmedia.prototype-preview-probe-result' &&
        data.requestId === requestId
      ) {
        finish({
          status: typeof data.status === 'number' ? data.status : 0,
          body: typeof data.body === 'string' ? data.body : '',
        });
      }
    };
    const onAbort = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    window.addEventListener('message', onMessage);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      previewWindow.postMessage(
        {
          channel: 'mdmedia.prototype-preview-probe',
          requestId,
          path: relativePath,
        },
        '*',
      );
    } catch {
      finish(null);
    }
  });
}

async function probeActiveWorkspacePreview(
  client: PrototypeRuntimeClient,
  currentUrl: string | null | undefined,
  previewWindow: Window | null | undefined,
  signal: AbortSignal,
  previewDriver?: ManagedPreviewDriver | null,
): Promise<PreviewDiagnosticsSnapshot | void> {
  if (!currentUrl || signal.aborted) return;
  try {
    const driverPreviewErrors = previewDriver
      ? await previewDriver.drainDiagnostics(signal)
      : [];
    if (signal.aborted) return;

    const parsed = new URL(currentUrl, window.location.origin);
    const sameOrigin = parsed.origin === window.location.origin;
    const hasAppTsx = await client
      .stat('/workspace/src/App.tsx')
      .then(() => true)
      .catch(() => false);
    if (signal.aborted) return;
    const relativeProbePath = hasAppTsx
      ? `./src/App.tsx?t=${Date.now()}`
      : `./?t=${Date.now()}`;

    if (!sameOrigin) {
      if (previewWindow) {
        const bridged = await probePreviewViaIframeBridge(
          previewWindow,
          relativeProbePath,
          signal,
        );
        if (bridged && bridged.status >= 500 && bridged.body.trim()) {
          return {
            containerErrors: [bridged.body.trim().slice(0, 1_200)],
            previewErrors: driverPreviewErrors,
          };
        }
      }
      if (driverPreviewErrors.length > 0) {
        return {
          containerErrors: [],
          previewErrors: driverPreviewErrors,
        };
      }
      return;
    }

    const baseHref = currentUrl.endsWith('/') ? currentUrl : `${currentUrl}/`;
    const probeUrl = hasAppTsx
      ? `${baseHref}src/App.tsx?t=${Date.now()}`
      : `${baseHref}?t=${Date.now()}`;
    const probeRes = await fetch(probeUrl, {
      cache: 'no-store',
      mode: 'cors',
      signal,
    }).catch(() => null);
    if (probeRes && probeRes.status >= 500) {
      const errBody = (await probeRes.text().catch(() => '')).trim();
      if (errBody) {
        return {
          containerErrors: [errBody.slice(0, 1_200)],
          previewErrors: driverPreviewErrors,
        };
      }
    }
    if (driverPreviewErrors.length > 0) {
      return {
        containerErrors: [],
        previewErrors: driverPreviewErrors,
      };
    }
  } catch {
    // Ignore active preview probe errors
  }
}

const STATIC_STAGE_LABELS: Record<Exclude<RuntimeStage, 'running'>, string> = {
  idle: 'Initializing…',
  booting: 'Booting isolated container…',
  restoring: 'Restoring snapshot…',
  installing: 'Installing workspace packages…',
  starting: 'Starting prototype server…',
  stopped: 'Prototype server stopped',
  error: 'Runtime error',
};

function describeRuntimeStage(params: {
  stage: RuntimeStage;
  activeRun: boolean;
  activeRunMode?: PrototypeResolvedExecutionMode | null;
  savingSnapshot: boolean;
  dirtySnapshot: boolean;
  revision: number;
}): string {
  if (params.stage !== 'running') {
    return STATIC_STAGE_LABELS[params.stage];
  }
  if (params.activeRun) {
    if (params.activeRunMode === 'practice') {
      return 'Practicing live…';
    }
    return params.activeRunMode === 'agent'
      ? 'Driving live preview…'
      : 'Building live changes…';
  }
  if (params.savingSnapshot) return 'Saving snapshot…';
  if (params.dirtySnapshot) return 'Unsaved edits';
  return `Live · r${params.revision}`;
}

export function PrototypePage({ id }: { id: string }) {
  const apiPath = `/api/v1/prototypes/${encodeURIComponent(id)}`;
  const { data, error, reload, update } = useStudioResource<PrototypeResource>(apiPath);

  if (data) {
    return (
      <CrossOriginIsolationGate>
        <PrototypeEditor key={id} resource={data} apiPath={apiPath} onResourceSaved={update} />
      </CrossOriginIsolationGate>
    );
  }

  return (
    <WorkbenchPanel workspacePage title="Prototype" icon={<Blocks size={13} />}>
      <div className="grid gap-4 p-6">
        <Link href="/prototypes" className="text-sm underline">
          Back to prototypes
        </Link>
        {error ? (
          <>
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
            <Button className="justify-self-start" variant="outline" onClick={reload}>
              Try again
            </Button>
          </>
        ) : (
          <p role="status" className="text-sm text-ink-muted">
            Loading prototype…
          </p>
        )}
      </div>
    </WorkbenchPanel>
  );
}

function PrototypeEditor({
  resource,
  apiPath,
  onResourceSaved,
}: {
  resource: PrototypeResource;
  apiPath: string;
  onResourceSaved: (next: PrototypeResource) => void;
}) {
  const { store } = useWorkspace();
  const chat = useOptionalChat();
  const protoChat = usePrototypeChatMeta();
  const router = useRouter();
  const search = useSearchParams();

  const id = resource.id;
  const view = prototypeView(search.get('view'));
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

  const [title, setTitle] = useState(resource.title);
  const [titleInput, setTitleInput] = useState(resource.title);
  const [revision, setRevision] = useState(resource.prototype.revision);
  const [fileCount, setFileCount] = useState(resource.prototype.fileCount);
  const [snapshotBytes, setSnapshotBytes] = useState(resource.prototype.snapshotBytes);

  const [runtimeStage, setRuntimeStage] = useState<RuntimeStage>('idle');
  const [runtimeError, setRuntimeError] = useState('');
  const [latestPreviewError, setLatestPreviewError] = useState<string | null>(null);
  const [containerId, setContainerId] = useState<string | null>(null);
  const [previewMode, setPreviewMode] = useState<'origin' | 'prefix'>('origin');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [resourceCounts, setResourceCounts] = useState<{
    processes: number;
    descriptors: number;
    listeners: number;
  } | null>(null);

  const [turns, setTurns] = useState<PrototypeTurnRecord[]>([]);
  const [turnsLoading, setTurnsLoading] = useState(true);
  const [agentReady, setAgentReady] = useState(false);
  const [activeRun, setActiveRun] = useState<ActivePrototypeRunState | null>(null);
  const [entryFlushedInSession, setEntryFlushedInSession] = useState(false);
  const [queuedTurn, setQueuedTurn] = useState<{
    prompt: string;
    references?: ChatEntityReference[];
    executionMode?: PrototypeTurnExecutionMode;
  } | null>(null);
  const queuedPrompt = queuedTurn?.prompt ?? null;
  const [restoringTurnId, setRestoringTurnId] = useState<string | null>(null);

  const [drawerOverride, setDrawerOverride] = useState<{
    baseView: 'preview' | 'code';
    open: boolean;
  } | null>(null);
  const codeDrawerOpen =
    drawerOverride?.baseView === view ? drawerOverride.open : view === 'code';

  const defaultEditorFile =
    resource.template === VITE_REACT_TEMPLATE_ID
      ? VITE_REACT_DEFAULT_FILE
      : DEFAULT_PROTOTYPE_FILE;
  const [files, setFiles] = useState<WorkspaceFileEntry[]>([]);
  const [activeFile, setActiveFile] = useState<string>(
    () => search.get('file') || defaultEditorFile,
  );
  const [editorContent, setEditorContent] = useState('');
  const [loadingFile, setLoadingFile] = useState(false);
  const [dirtySnapshot, setDirtySnapshot] = useState(false);
  const [savingSnapshot, setSavingSnapshot] = useState(false);
  const [savingTitle, setSavingTitle] = useState(false);

  const [logs, setLogs] = useState('');

  const [resetDialogOpen, setResetDialogOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const previewIframeRef = useRef<HTMLIFrameElement | null>(null);
  const clientRef = useRef<PrototypeRuntimeClient | null>(null);
  const containerRecoveryRef = useRef<PrototypeContainerRecovery | null>(null);
  const previewDriverRef = useRef<ManagedPreviewDriver | null>(null);
  const practiceBridgeRef = useRef<PracticePreviewBridge | null>(null);
  const sandboxRef = useRef<Sandbox | null>(null);
  const modelClientRef = useRef<StudioPrototypeModelClient | null>(null);
  const agentControllerRef = useRef<PrototypeAgentController | null>(null);
  const containerIdRef = useRef<string | null>(null);
  const devPidRef = useRef<number | null>(null);
  const writeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const snapshotTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const containerErrorsRef = useRef<string[]>([]);
  const previewErrorsRef = useRef<string[]>([]);
  const autoStartedTurnIdsRef = useRef<Set<string>>(new Set());
  const runningTurnLockRef = useRef(false);
  const initialBootSettledRef = useRef(false);
  const studioTurnAbortRef = useRef<AbortController | null>(null);
  const unmountedRef = useRef(false);

  const activeFileRef = useRef(activeFile);
  const editorContentRef = useRef(editorContent);
  const dirtySnapshotRef = useRef(dirtySnapshot);
  const runtimeStageRef = useRef<RuntimeStage>(runtimeStage);
  const revisionRef = useRef(resource.prototype.revision);
  const previewUrlRef = useRef<string | null>(null);
  const previewOriginRef = useRef<string | null>(null);
  const modelRef = useRef(model);
  const effortRef = useRef(effort);
  const explicitModelRef = useRef(explicitModel);
  const explicitEffortRef = useRef(explicitEffort);
  const autoModelRef = useRef(autoModel);
  const userEditedTitleRef = useRef(false);
  const hasCompletedTurnsRef = useRef(false);
  const turnsRef = useRef<PrototypeTurnRecord[]>([]);

  useEffect(() => {
    turnsRef.current = turns;
    hasCompletedTurnsRef.current = turns.some((item) => item.status === 'completed');
  }, [turns]);

  useEffect(() => {
    activeFileRef.current = activeFile;
  }, [activeFile]);

  useEffect(() => {
    editorContentRef.current = editorContent;
  }, [editorContent]);

  useEffect(() => {
    dirtySnapshotRef.current = dirtySnapshot;
  }, [dirtySnapshot]);

  useEffect(() => {
    runtimeStageRef.current = runtimeStage;
    if (runtimeStage !== 'running') return;
    const healthyTimer = setTimeout(() => {
      containerRecoveryRef.current?.markHealthy();
    }, 5_000);
    return () => clearTimeout(healthyTimer);
  }, [runtimeStage]);

  useEffect(() => {
    revisionRef.current = revision;
  }, [revision]);

  useEffect(() => {
    previewUrlRef.current = previewUrl;
    if (!previewUrl) {
      previewOriginRef.current = null;
      return;
    }
    try {
      previewOriginRef.current = new URL(previewUrl, window.location.origin).origin;
    } catch {
      previewOriginRef.current = null;
    }
  }, [previewUrl]);

  useEffect(() => {
    modelRef.current = model;
    effortRef.current = effort;
    explicitModelRef.current = explicitModel;
    explicitEffortRef.current = explicitEffort;
    autoModelRef.current = autoModel;
    modelClientRef.current?.setModelConfig({
      model: explicitModel ?? model,
      effort: explicitEffort ?? effort,
    });
  }, [model, effort, explicitModel, explicitEffort, autoModel]);

  const publishedViewContext = useMemo<ActiveViewContext>(
    () => ({
      surface: 'prototype',
      route: prototypePath(id),
      prototypeId: id,
      title,
      template: resource.template,
      revision,
    }),
    [id, title, resource.template, revision],
  );
  usePublishChatViewContext(publishedViewContext);

  // Capture uncaught runtime / unhandledrejection errors posted from the preview iframe
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const iframeWindow = previewIframeRef.current?.contentWindow;
      if (!iframeWindow || event.source !== iframeWindow) return;
      if (previewOriginRef.current && event.origin !== previewOriginRef.current) return;
      const data = event.data as
        | { channel?: unknown; kind?: unknown; message?: unknown }
        | null
        | undefined;
      if (!data || data.channel !== 'mdmedia.prototype-preview-error') return;
      const msg = typeof data.message === 'string' ? data.message.trim() : '';
      if (!msg) return;
      previewErrorsRef.current = [
        ...previewErrorsRef.current.slice(-(MAX_DIAGNOSTIC_ITEMS - 1)),
        msg,
      ];
      setLatestPreviewError(msg.split('\n')[0]?.slice(0, 200) ?? msg.slice(0, 200));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // Relay `window.studio.ai.generate` calls from the preview iframe to Studio's inference route
  useEffect(() => {
    const relay = attachStudioAiHostRelay({
      endpoint: `${apiPath}/inference`,
      getContentWindow: () => previewIframeRef.current?.contentWindow ?? null,
      getPreviewOrigin: () => {
        if (previewOriginRef.current) return previewOriginRef.current;
        if (!previewUrlRef.current) return null;
        try {
          return new URL(previewUrlRef.current, window.location.origin).origin;
        } catch {
          return null;
        }
      },
      fetchImpl: async (url, init) => {
        const token = await auth().currentUser?.getIdToken();
        if (!token) {
          return new Response(
            JSON.stringify({
              error: { code: 'unauthenticated', message: 'Please sign in to Studio.' },
            }),
            { status: 401, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return fetch(url, {
          ...init,
          headers: {
            ...(init.headers as Record<string, string> | undefined),
            Authorization: `Bearer ${token}`,
          },
        });
      },
    });
    return () => relay.dispose();
  }, [apiPath]);

  // Tab-side RPC session heartbeat, live `rpcCalls` listener, claim, bridge execution, and cleanup
  useEffect(() => {
    if (!previewUrl) return;

    let activeStop: (() => void) | null = null;
    let activeUid: string | null = null;
    let disposed = false;

    const detachActive = () => {
      if (activeStop) {
        activeStop();
        activeStop = null;
      }
      activeUid = null;
    };

    const attachForUid = (uid: string) => {
      if (disposed || activeUid === uid) return;
      detachActive();
      activeUid = uid;

      let agent: PrototypeRpcTabAgent | null = null;
      const rpcBridge = createStudioRpcHostBridge({
        getContentWindow: () => previewIframeRef.current?.contentWindow ?? null,
        getPreviewOrigin: () => {
          if (previewOriginRef.current) return previewOriginRef.current;
          if (!previewUrlRef.current) return null;
          try {
            return new URL(previewUrlRef.current, window.location.origin).origin;
          } catch {
            return null;
          }
        },
        onMethodsChanged: (methods) => {
          agent?.notifyMethodsChanged(methods);
        },
      });

      agent = createPrototypeRpcTabAgent({
        apiPath,
        bridge: rpcBridge,
        getIdToken: async () => (await auth().currentUser?.getIdToken()) ?? null,
        subscribeCalls: (onCalls) => {
          const callsQuery = query(
            collection(db(), 'prototypes', id, 'rpcCalls'),
            where('ownerUid', '==', uid),
          );
          return retryDeniedListener(
            (onError) =>
              onSnapshot(
                callsQuery,
                (snapshot) => {
                  const calls: ObservedRpcCallDoc[] = snapshot.docs.map((doc) => {
                    const data = doc.data() as Record<string, unknown>;
                    const rawStatus = data.status;
                    const status =
                      rawStatus === 'pending' ||
                      rawStatus === 'claimed' ||
                      rawStatus === 'completed' ||
                      rawStatus === 'error'
                        ? rawStatus
                        : 'error';
                    const rawParams = data.params;
                    const params =
                      rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
                        ? (rawParams as Record<string, unknown>)
                        : {};
                    return {
                      id: doc.id,
                      method: typeof data.method === 'string' ? data.method : '',
                      params,
                      status,
                      expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : 0,
                    };
                  });
                  onCalls(calls);
                },
                onError,
              ),
            () => {},
            { retries: 4, delayMs: 400 },
          );
        },
      });

      const handlePageHide = () => {
        agent?.sendDisconnectKeepalive();
      };
      window.addEventListener('pagehide', handlePageHide);
      window.addEventListener('beforeunload', handlePageHide);

      activeStop = () => {
        window.removeEventListener('pagehide', handlePageHide);
        window.removeEventListener('beforeunload', handlePageHide);
        agent?.dispose();
        rpcBridge.dispose();
      };
    };

    const currentUid = auth().currentUser?.uid;
    if (currentUid) {
      attachForUid(currentUid);
    }
    const stopAuth = onAuthStateChanged(auth(), (nextUser) => {
      if (disposed) return;
      if (nextUser?.uid) {
        attachForUid(nextUser.uid);
      } else {
        detachActive();
      }
    });

    return () => {
      disposed = true;
      stopAuth();
      detachActive();
    };
  }, [apiPath, id, previewUrl]);

  // Live persistent prototype state listener and postMessage bridge (`window.studio.state`)
  useEffect(() => {
    if (!previewUrl) return;

    let activeStop: (() => void) | null = null;
    let activeUid: string | null = null;
    let disposed = false;

    const detachActive = () => {
      if (activeStop) {
        activeStop();
        activeStop = null;
      }
      activeUid = null;
    };

    const attachForUid = (uid: string) => {
      if (disposed || activeUid === uid) return;
      detachActive();
      activeUid = uid;

      const bridge = attachStudioStateHostBridge({
        apiPath,
        getContentWindow: () => previewIframeRef.current?.contentWindow ?? null,
        getPreviewOrigin: () => {
          if (previewOriginRef.current) return previewOriginRef.current;
          if (!previewUrlRef.current) return null;
          try {
            return new URL(previewUrlRef.current, window.location.origin).origin;
          } catch {
            return null;
          }
        },
        fetchImpl: async (url, init) => {
          const token = await auth().currentUser?.getIdToken();
          if (!token) {
            return new Response(
              JSON.stringify({
                error: { code: 'unauthenticated', message: 'Please sign in to Studio.' },
              }),
              { status: 401, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return fetch(url, {
            ...init,
            headers: {
              ...(init.headers as Record<string, string> | undefined),
              Authorization: `Bearer ${token}`,
            },
          });
        },
        subscribeEntries: (onEntries) => {
          const stateQuery = query(
            collection(db(), 'prototypes', id, 'state'),
            where('ownerUid', '==', uid),
          );
          return retryDeniedListener(
            (onError) =>
              onSnapshot(
                stateQuery,
                (snapshot) => {
                  const entries: PrototypeStateEntry[] = [];
                  for (const doc of snapshot.docs) {
                    const data = doc.data() as Record<string, unknown>;
                    if (typeof data.valueJson !== 'string') continue;
                    let parsedValue: unknown;
                    try {
                      parsedValue = JSON.parse(data.valueJson);
                    } catch {
                      continue;
                    }
                    entries.push({
                      key: typeof data.key === 'string' && data.key ? data.key : doc.id,
                      value: parsedValue,
                      version: typeof data.version === 'number' ? data.version : 1,
                      updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : 0,
                      updatedBy: data.updatedBy === 'prototype' ? 'prototype' : 'api',
                    });
                  }
                  onEntries(entries);
                },
                onError,
              ),
            () => {},
            { retries: 4, delayMs: 400 },
          );
        },
      });

      activeStop = () => {
        bridge.dispose();
      };
    };

    const currentUid = auth().currentUser?.uid;
    if (currentUid) {
      attachForUid(currentUid);
    }
    const stopAuth = onAuthStateChanged(auth(), (nextUser) => {
      if (disposed) return;
      if (nextUser?.uid) {
        attachForUid(nextUser.uid);
      } else {
        detachActive();
      }
    });

    return () => {
      disposed = true;
      stopAuth();
      detachActive();
    };
  }, [apiPath, id, previewUrl]);

  const appendLog = useCallback((chunk: string) => {
    setLogs((previous) => {
      const combined = previous + chunk;
      return combined.length > MAX_LOG_CHARS
        ? combined.slice(combined.length - MAX_LOG_CHARS)
        : combined;
    });

    if (CONTAINER_DIAGNOSTIC_LOG_PATTERN.test(chunk)) {
      const trimmed = chunk.trim();
      containerErrorsRef.current = [
        ...containerErrorsRef.current.slice(-(MAX_DIAGNOSTIC_ITEMS - 1)),
        trimmed,
      ];
      const headline = trimmed.split('\n')[0]?.slice(0, 200) ?? 'Runtime error';
      setLatestPreviewError(headline);
    } else if (/\[vite\].*(?:hmr update|page reload)/i.test(chunk)) {
      // Clear server-side compile errors once Vite emits a clean HMR update,
      // without wiping `previewErrorsRef` (browser module evaluation errors fire
      // concurrently and are cleared explicitly right before the next mutation).
      containerErrorsRef.current = [];
      if (previewErrorsRef.current.length === 0) {
        setLatestPreviewError(null);
      }
    }
  }, []);

  const refreshFileTree = useCallback(async (client: PrototypeRuntimeClient) => {
    const entries = await client.listFiles('/workspace');
    setFiles(entries);
    return entries;
  }, []);

  const refreshActiveEditorFile = useCallback(
    async (client: PrototypeRuntimeClient) => {
      const listed = await client.listFiles('/workspace');
      setFiles(listed);
      const fileEntries = listed.filter((item) => item.type === 'file');
      const targetPath = fileEntries.some((item) => item.path === activeFileRef.current)
        ? activeFileRef.current
        : fileEntries.find((item) => item.path === defaultEditorFile)?.path ??
          fileEntries.find((item) => item.path === NODE_SQLITE_DEFAULT_FILE)?.path ??
          fileEntries.find((item) => item.path === VITE_REACT_DEFAULT_FILE)?.path ??
          fileEntries[0]?.path ??
          defaultEditorFile;
      setActiveFile(targetPath);
      const source = await client.readFile(targetPath).catch(() => '');
      editorContentRef.current = source;
      setEditorContent(source);
    },
    [defaultEditorFile],
  );

  const persistSnapshotNow = useCallback(
    async (clientOverride?: PrototypeRuntimeClient | null) => {
      const client = clientOverride ?? clientRef.current;
      if (!client) return;
      clearTimeout(snapshotTimerRef.current);
      setSavingSnapshot(true);
      try {
        const snapshot = await client.snapshot({ pruneTransient: true });
        const encoded = encodeSnapshotBinary(snapshot);
        const response = await studioFetch(`${apiPath}/snapshot`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Expected-Revision': String(revisionRef.current),
          },
          body: new Uint8Array(encoded),
        });
        const updated = (await response.json()) as PrototypeResource;
        revisionRef.current = updated.prototype.revision;
        setRevision(updated.prototype.revision);
        setFileCount(updated.prototype.fileCount);
        setSnapshotBytes(updated.prototype.snapshotBytes);
        setDirtySnapshot(false);
        onResourceSaved(updated);
        primeStudioResource('/api/v1/prototypes', null);
      } catch (err) {
        if (err instanceof MediaClientError && err.status === 409) {
          toast.error(err.message);
        } else {
          setRuntimeError((err as Error).message);
        }
      } finally {
        setSavingSnapshot(false);
      }
    },
    [apiPath, onResourceSaved],
  );

  const inspectServerPlan = useCallback(async (client: PrototypeRuntimeClient) => {
    const [pkgRaw, listed] = await Promise.all([
      client.readFile('/workspace/package.json').catch((err) => {
        if (isRecoverableContainerClosedError(err)) throw err;
        return null;
      }),
      client.listFiles('/workspace').catch((err) => {
        if (isRecoverableContainerClosedError(err)) throw err;
        return [] as WorkspaceFileEntry[];
      }),
    ]);
    const filePaths = listed.filter((item) => item.type === 'file').map((item) => item.path);
    return resolveWorkspaceServerPlan(pkgRaw, filePaths);
  }, []);

  const spawnWorkspaceServer = useCallback(
    async (client: PrototypeRuntimeClient) => {
      setRuntimeStage('starting');
      setRuntimeError('');
      await client.kill();
      devPidRef.current = null;

      const plan = await inspectServerPlan(client);
      const entryPort = resource.entryPort || 3000;
      const mode = client.previewMode;
      const activeContainerId = containerIdRef.current;
      const previewBase =
        mode === 'prefix' && activeContainerId
          ? `/__preview__/${activeContainerId}/${entryPort}/`
          : '/';
      let exitedEarly: { code: number } | null = null;
      const offExit = client.onProcessExit((evt) => {
        if (devPidRef.current === evt.pid) {
          exitedEarly = { code: evt.exitCode };
        }
      });

      try {
        const { pid } = await client.spawn(plan.command, plan.args, {
          cwd: '/workspace',
          env: {
            PORT: String(entryPort),
            PREVIEW_BASE: previewBase,
            PATH: '/workspace/node_modules/.bin:/bin',
            HOME: '/workspace',
            NO_COLOR: '1',
          },
          stdin: 'pipe',
          terminal: { columns: 80, rows: 24 },
        });
        devPidRef.current = pid;

        // Wait briefly for the in-browser server process to bind its TCP listener
        // so the preview iframe's first navigation hits the live server directly.
        const listenDeadline = Date.now() + (plan.kind === 'vite' ? 8_000 : 1_500);
        while (Date.now() < listenDeadline && exitedEarly === null) {
          const counts = await client.resources().catch(() => null);
          if (counts && counts.listeners > 0) {
            setResourceCounts(counts);
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 40));
        }

        let resolvedUrl = '';
        for (let attempt = 0; attempt < 6; attempt += 1) {
          const earlyExit = exitedEarly as { code: number } | null;
          if (earlyExit) {
            throw new Error(`${plan.label} exited unexpectedly (code ${earlyExit.code}).`);
          }
          try {
            const preview = await client.preview(entryPort, {
              ...resolvePreviewRequestOptions(mode, plan.kind),
              clientScript: buildStudioPreviewClientScript(),
            });
            resolvedUrl = preview.url;
            break;
          } catch (err) {
            const code = (err as { code?: string }).code;
            if (
              (code !== 'ETIMEDOUT' && code !== 'ECONNREFUSED') ||
              attempt === 5 ||
              exitedEarly !== null
            ) {
              throw err;
            }
            await new Promise((resolve) => setTimeout(resolve, 120));
          }
        }

        previewUrlRef.current = resolvedUrl;
        try {
          previewOriginRef.current = new URL(resolvedUrl, window.location.origin).origin;
        } catch {
          previewOriginRef.current = null;
        }
        setPreviewUrl(resolvedUrl);
        setRuntimeStage('running');
        const counts = await client.resources().catch(() => null);
        if (counts) setResourceCounts(counts);
      } finally {
        offExit();
      }
    },
    [inspectServerPlan, resource.entryPort],
  );

  const executePromptTurn = useCallback(
    async (
      promptText: string,
      existingPendingTurnId?: string,
      turnReferences?: ChatEntityReference[],
      requestedMode?: PrototypeTurnExecutionMode,
    ) => {
      const controller = agentControllerRef.current;
      const modelClient = modelClientRef.current;
      const client = clientRef.current;
      if (!controller || !modelClient || !client || runningTurnLockRef.current) {
        return;
      }

      runningTurnLockRef.current = true;
      containerErrorsRef.current = [];
      previewErrorsRef.current = [];
      setLatestPreviewError(null);

      // With Auto model, pick once here and keep that model for every step of
      // the turn. A turn that is being resumed keeps the model it started with.
      const { model: chosenModel, routing: turnRouting } = await resolvePrototypeTurnModel({
        autoModel: autoModelRef.current && !existingPendingTurnId,
        fallbackModel: explicitModelRef.current ?? modelRef.current,
        fetchApi: studioFetch,
        text: promptText,
        referenceKinds: turnReferences?.map((reference) => reference.kind),
      });
      const chosenEffort = normalizeEffortForModel(
        chosenModel,
        explicitEffortRef.current ?? effortRef.current,
      );
      // A resumed turn was routed when it was created; keep showing that.
      const autoRouted =
        turnRouting !== null ||
        Boolean(
          existingPendingTurnId &&
            turnsRef.current.find((item) => item.id === existingPendingTurnId)?.autoModel,
        );
      modelClient.setModelConfig({
        model: chosenModel,
        effort: chosenEffort,
      });
      const priorTurns = existingPendingTurnId
        ? turnsRef.current.filter((item) => item.id !== existingPendingTurnId)
        : turnsRef.current;
      modelClient.setActiveReferences(
        collectMergedPrototypeReferences(priorTurns, turnReferences),
      );

      const hasNonStarterViteApp =
        activeFileRef.current === VITE_REACT_DEFAULT_FILE &&
        editorContentRef.current.trim().length > 0 &&
        !editorContentRef.current.includes(VITE_REACT_STARTER_PLACEHOLDER_MARKER);
      const hasBuiltApp =
        priorTurns.some((item) => item.status === 'completed' && !item.slashCommand) ||
        revisionRef.current > 1 ||
        hasNonStarterViteApp ||
        (!existingPendingTurnId && Boolean(previewUrlRef.current));
      const urlAgentMode =
        search.get('agentMode') ??
        (typeof window !== 'undefined'
          ? new URLSearchParams(window.location.search).get('agentMode')
          : null);
      const { mode: resolvedMode, drive: isDriveTurn } = resolvePrototypeTurnPlan({
        prompt: promptText,
        requestedMode,
        hasBuiltApp,
        urlAgentMode,
      });

      let suggestedTitleToPersist: string | null = null;
      const runStartedAt = Date.now();

      setActiveRun({
        existingTurnId: existingPendingTurnId ?? null,
        startedAt: runStartedAt,
        executionMode: resolvedMode,
        autoRoutedModel: autoRouted ? chosenModel : null,
        userPrompt: promptText,
        ...(turnReferences && turnReferences.length > 0
          ? { references: turnReferences }
          : {}),
        thoughtHeadline: null,
        thoughtSteps: [],
        thoughtText: '',
        runningTools: [],
        completedTools: [],
        assistantText: '',
        errorMessage: null,
      });

      try {
        if (!(await client.isContainerAlive()) && containerRecoveryRef.current) {
          await containerRecoveryRef.current.recover();
        }

        const outcome = await controller.runTurn(promptText, {
          mode: resolvedMode,
          drive: isDriveTurn,
          onEvent: (ev) => {
            if (ev.type === 'thinking') {
              setActiveRun((prev) => {
                if (!prev) return prev;
                const steps =
                  ev.headline && !prev.thoughtSteps.includes(ev.headline)
                    ? [...prev.thoughtSteps, ev.headline]
                    : prev.thoughtSteps;
                return {
                  ...prev,
                  thoughtHeadline: ev.headline || prev.thoughtHeadline,
                  thoughtSteps: steps,
                  thoughtText: ev.fullText,
                };
              });
            } else if (ev.type === 'title.suggested') {
              if (!userEditedTitleRef.current && !hasCompletedTurnsRef.current) {
                suggestedTitleToPersist = ev.title;
                setTitle(ev.title);
                setTitleInput(ev.title);
              }
            } else if (ev.type === 'entry.flushed') {
              setEntryFlushedInSession(true);
            } else if (ev.type === 'tool.started') {
              if (isPrototypeUiDriverTool(ev.toolName) || ev.toolName === 'drive_recon') {
                setEntryFlushedInSession(true);
              }
              setActiveRun((prev) =>
                prev
                  ? {
                      ...prev,
                      runningTools: [
                        ...prev.runningTools.filter((item) => item.callId !== ev.callId),
                        { callId: ev.callId, label: ev.label, details: ev.details },
                      ],
                    }
                  : prev,
              );
            } else if (ev.type === 'tool.progress') {
              setActiveRun((prev) => {
                if (!prev) return prev;
                const existingIndex = prev.runningTools.findIndex(
                  (item) => item.callId === ev.callId,
                );
                if (existingIndex === -1) {
                  return {
                    ...prev,
                    runningTools: [
                      ...prev.runningTools,
                      { callId: ev.callId, label: ev.label, details: ev.details },
                    ],
                  };
                }
                const nextRunning = [...prev.runningTools];
                nextRunning[existingIndex] = {
                  callId: ev.callId,
                  label: ev.label,
                  details: ev.details,
                };
                return {
                  ...prev,
                  runningTools: nextRunning,
                };
              });
            } else if (ev.type === 'tool.finished') {
              if (ev.activity.ok && ev.activity.toolName === 'apply_workspace_changes') {
                setEntryFlushedInSession(true);
              }
              setActiveRun((prev) =>
                prev
                  ? {
                      ...prev,
                      runningTools: prev.runningTools.filter(
                        (item) => item.callId !== ev.activity.callId,
                      ),
                      completedTools: [...prev.completedTools, ev.activity],
                    }
                  : prev,
              );
            } else if (ev.type === 'text') {
              setActiveRun((prev) =>
                prev ? { ...prev, assistantText: prev.assistantText + ev.delta } : prev,
              );
            } else if (ev.type === 'error') {
              setActiveRun((prev) => (prev ? { ...prev, errorMessage: ev.message } : prev));
            }
          },
        });

        if (!shouldPersistPrototypeTurnOutcome(outcome, { unmounted: unmountedRef.current })) {
          return;
        }

        await refreshActiveEditorFile(client).catch(() => {});

        const status = outcome.aborted
          ? 'aborted'
          : outcome.errorMessage
            ? 'failed'
            : 'completed';

        const stepMeta = modelClient.getLastStepModelMeta();
        const saved = await studioJson<{ turn: PrototypeTurnRecord }>(`${apiPath}/turns`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...(existingPendingTurnId ? { id: existingPendingTurnId } : {}),
            startedAt: runStartedAt,
            userPrompt: promptText,
            ...(turnReferences && turnReferences.length > 0
              ? { references: turnReferences }
              : {}),
            assistantText: outcome.assistantText,
            status,
            executionMode: resolvedMode,
            model: stepMeta?.resolvedModel ?? chosenModel,
            ...(autoRouted ? { autoModel: true } : {}),
            effort: stepMeta?.resolvedEffort ?? chosenEffort,
            interactionId: modelClient.getLastInteractionId(),
            thoughtSummary: outcome.thoughtSummary,
            toolActivities: outcome.toolActivities,
            turnTrace: outcome.turnTrace ?? null,
            errorMessage: outcome.errorMessage ?? null,
            ...(outcome.checkpoint
              ? { checkpointSnapshot: outcome.checkpoint.snapshot }
              : {}),
          }),
        });

        if (unmountedRef.current) return;

        setTurns((prev) => {
          const exists = prev.some((item) => item.id === saved.turn.id);
          return exists
            ? prev.map((item) => (item.id === saved.turn.id ? saved.turn : item))
            : [...prev, saved.turn];
        });

        const finalSuggestedTitle =
          suggestedTitleToPersist ?? outcome.suggestedTitle ?? null;
        if (finalSuggestedTitle && !userEditedTitleRef.current) {
          try {
            const updatedMeta = await studioJson<PrototypeResource>(apiPath, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ title: finalSuggestedTitle }),
            });
            if (!unmountedRef.current) {
              revisionRef.current = updatedMeta.prototype.revision;
              setTitle(updatedMeta.title);
              setTitleInput(updatedMeta.title);
              setRevision(updatedMeta.prototype.revision);
              onResourceSaved(updatedMeta);
              primeStudioResource('/api/v1/prototypes', null);
            }
          } catch {
            // Non-blocking auto-title update
          }
        }

        if (outcome.mutatedWorkspace) {
          await persistSnapshotNow(client);
        }
      } catch (err) {
        if (!unmountedRef.current) {
          toast.error((err as Error).message || 'Could not complete prototype turn.');
        }
      } finally {
        modelClient.setActiveReferences(undefined);
        runningTurnLockRef.current = false;
        if (!unmountedRef.current) {
          setActiveRun(null);
          void client.isContainerAlive().then((alive) => {
            if (!alive && !unmountedRef.current && !runningTurnLockRef.current) {
              void containerRecoveryRef.current?.recover().catch((recoverErr) => {
                if (!unmountedRef.current) {
                  setRuntimeStage('error');
                  setRuntimeError((recoverErr as Error).message);
                }
              });
            }
          });
        }
      }
    },
    [apiPath, onResourceSaved, persistSnapshotNow, refreshActiveEditorFile, search],
  );

  const executeStudioSlashTurn = useCallback(
    async (
      promptText: string,
      slashCommand: SlashCommandId,
      turnReferences?: ChatEntityReference[],
    ) => {
      if (runningTurnLockRef.current) return;
      runningTurnLockRef.current = true;

      const { model: chosenModel, routing: turnRouting } = await resolvePrototypeTurnModel({
        autoModel: autoModelRef.current,
        fallbackModel: explicitModelRef.current ?? modelRef.current,
        fetchApi: studioFetch,
        text: promptText,
        referenceKinds: turnReferences?.map((reference) => reference.kind),
        slashCommand,
      });
      const chosenEffort = normalizeEffortForModel(
        chosenModel,
        explicitEffortRef.current ?? effortRef.current,
      );
      const controller = new AbortController();
      studioTurnAbortRef.current = controller;

      setActiveRun({
        existingTurnId: null,
        startedAt: Date.now(),
        autoRoutedModel: turnRouting ? chosenModel : null,
        userPrompt: promptText,
        slashCommand,
        ...(turnReferences && turnReferences.length > 0
          ? { references: turnReferences }
          : {}),
        studioToolLabel: null,
        resultParts: [],
        thoughtHeadline: null,
        thoughtSteps: [],
        thoughtText: '',
        runningTools: [],
        completedTools: [],
        assistantText: '',
        errorMessage: null,
      });

      try {
        const res = await studioFetch(`${apiPath}/studio-turn`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: promptText,
            slashCommand,
            ...(turnReferences && turnReferences.length > 0
              ? { references: turnReferences }
              : {}),
            model: chosenModel,
            ...(turnRouting ? { autoModel: true } : {}),
            effort: chosenEffort,
          }),
          signal: controller.signal,
        });

        if (!res.ok || !res.body) {
          const errJson = (await res.json().catch(() => null)) as
            | { error?: { message?: string } }
            | null;
          throw new Error(
            errJson?.error?.message || `Studio tool turn failed (${res.status}).`,
          );
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let sseBuffer = '';

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuffer += decoder.decode(value, { stream: true });
          const { frames, remainder } = parseSseChunkBuffer(sseBuffer);
          sseBuffer = remainder;

          for (const frame of frames) {
            let parsed: ChatSseEvent | null = null;
            try {
              parsed = JSON.parse(frame.data) as ChatSseEvent;
            } catch {
              continue;
            }
            if (!parsed || unmountedRef.current) continue;

            if (parsed.type === 'thought.delta') {
              setActiveRun((prev) => {
                if (!prev) return prev;
                const nextSteps =
                  parsed.headline && !prev.thoughtSteps.includes(parsed.headline)
                    ? [...prev.thoughtSteps, parsed.headline]
                    : prev.thoughtSteps;
                return {
                  ...prev,
                  thoughtHeadline: parsed.headline || prev.thoughtHeadline,
                  thoughtSteps: nextSteps,
                };
              });
            } else if (parsed.type === 'tool.start') {
              setActiveRun((prev) =>
                prev ? { ...prev, studioToolLabel: parsed.label } : prev,
              );
            } else if (parsed.type === 'text.delta') {
              setActiveRun((prev) =>
                prev
                  ? {
                      ...prev,
                      studioToolLabel: null,
                      assistantText: prev.assistantText + parsed.text,
                    }
                  : prev,
              );
            } else if (parsed.type === 'tool.result') {
              setActiveRun((prev) =>
                prev
                  ? {
                      ...prev,
                      resultParts: [...(prev.resultParts ?? []), ...parsed.parts],
                    }
                  : prev,
              );
            } else if (parsed.type === 'client.action') {
              if (chat) {
                chat.executeClientAction(parsed.action);
              } else if (parsed.action.kind === 'open_route') {
                router.push(parsed.action.href);
              }
            } else if (parsed.type === 'turn.error') {
              setActiveRun((prev) =>
                prev ? { ...prev, errorMessage: parsed.message } : prev,
              );
              toast.error(parsed.message || 'Could not run Studio command.');
              const reloaded = await studioJson<{
                turns: PrototypeTurnRecord[];
              }>(`${apiPath}/turns`).catch(() => null);
              if (reloaded && !unmountedRef.current) {
                setTurns(reloaded.turns);
              }
            } else if (parsed.type === 'turn.done') {
              const reloaded = await studioJson<{
                turns: PrototypeTurnRecord[];
              }>(`${apiPath}/turns`).catch(() => null);
              if (reloaded && !unmountedRef.current) {
                setTurns(reloaded.turns);
              }
            }
          }
        }
      } catch (err) {
        if (controller.signal.aborted) {
          const reloaded = await studioJson<{
            turns: PrototypeTurnRecord[];
          }>(`${apiPath}/turns`).catch(() => null);
          if (reloaded && !unmountedRef.current) {
            setTurns(reloaded.turns);
          }
        } else if (!unmountedRef.current) {
          toast.error((err as Error).message || 'Could not run Studio command.');
        }
      } finally {
        studioTurnAbortRef.current = null;
        runningTurnLockRef.current = false;
        if (!unmountedRef.current) {
          setActiveRun(null);
        }
      }
    },
    [apiPath, chat, router],
  );

  // Boot container + load persisted turns in parallel
  useEffect(() => {
    let cancelled = false;
    unmountedRef.current = false;
    const client = PrototypeRuntimeClient.createSandboxClient();
    clientRef.current = client;
    const managedDriver = createManagedPreviewDriver({
      onDiagnostics: (diagnostics) => {
        if (cancelled) return;
        const formatted = formatDriverDiagnosticsForPreview(diagnostics);
        if (formatted.length === 0) return;
        const nextErrors = [...previewErrorsRef.current];
        for (const msg of formatted) {
          if (!nextErrors.includes(msg)) {
            nextErrors.push(msg);
          }
        }
        previewErrorsRef.current = nextErrors.slice(-MAX_DIAGNOSTIC_ITEMS);
        const headline = formatted[0]!.split('\n')[0]?.slice(0, 200) ?? formatted[0]!.slice(0, 200);
        setLatestPreviewError(headline);
      },
    });
    previewDriverRef.current = managedDriver;
    const practiceBridge = createPracticePreviewBridge(
      () => previewIframeRef.current?.contentWindow,
    );
    practiceBridgeRef.current = practiceBridge;
    const practiceJournalStore: PracticeJournalStorePort = {
      async load(signal) {
        const res = await studioJson<{ journal: PracticeJournal }>(
          `${apiPath}/practice-journal`,
          signal ? { signal } : undefined,
        );
        return res.journal;
      },
      async save(input, signal) {
        const res = await studioJson<{ journal: PracticeJournal }>(
          `${apiPath}/practice-journal`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(input),
            ...(signal ? { signal } : {}),
          },
        );
        return res.journal;
      },
    };

    const unsubOutput = client.onOutput(({ text }) => {
      if (!cancelled) appendLog(text);
    });
    const unsubExit = client.onProcessExit(({ pid, exitCode }) => {
      if (!cancelled && devPidRef.current === pid) {
        devPidRef.current = null;
        setRuntimeStage((prev) => (prev === 'running' ? 'stopped' : prev));
        appendLog(`\n[studio] Dev server exited (${exitCode})\n`);
      }
    });
    const unsubFs = client.onFsChange(() => {
      if (!cancelled) {
        void refreshFileTree(client).catch(() => {});
      }
    });

    initialBootSettledRef.current = false;
    const recovery = createPrototypeContainerRecovery({
      client,
      isCancelled: () => cancelled,
      onStage: (stage) => {
        setRuntimeStage(stage);
        setRuntimeError('');
        if (stage === 'booting') {
          appendLog('\n[studio] Container closed — booting fresh isolated container…\n');
        } else if (stage === 'restoring') {
          appendLog('[studio] Restoring saved prototype snapshot…\n');
        } else if (stage === 'installing') {
          appendLog('[studio] Installing workspace packages…\n');
        }
      },
      onBooted: ({ containerId: nextContainerId, previewMode: nextPreviewMode }) => {
        devPidRef.current = null;
        previewUrlRef.current = null;
        setPreviewUrl(null);
        containerErrorsRef.current = [];
        previewErrorsRef.current = [];
        setLatestPreviewError(null);
        containerIdRef.current = nextContainerId;
        managedDriver.attach(client, resource.entryPort || 3000);
        setPreviewMode(nextPreviewMode);
        setContainerId(nextContainerId);
      },
      consumeUnsavedEdit: () => {
        const hasUnsaved = writeTimerRef.current !== undefined || dirtySnapshotRef.current;
        if (writeTimerRef.current !== undefined) {
          clearTimeout(writeTimerRef.current);
          writeTimerRef.current = undefined;
        }
        return hasUnsaved
          ? { path: activeFileRef.current, content: editorContentRef.current }
          : null;
      },
      loadPersistedSnapshot: async () => {
        const snapRes = await studioFetch(`${apiPath}/snapshot`);
        const serverRev = Number(snapRes.headers.get('x-prototype-revision'));
        if (Number.isSafeInteger(serverRev) && serverRev >= 0) {
          revisionRef.current = serverRev;
          setRevision(serverRev);
        }
        const bytes = new Uint8Array(await snapRes.arrayBuffer());
        return decodeSnapshotBinary(bytes);
      },
      buildStarterFiles: () =>
        resource.template === VITE_REACT_TEMPLATE_ID
          ? buildViteReactStarterFiles(resource.title)
          : buildNodeSqliteStarterFiles(resource.title),
      onSyncEditorAfterRestore: async ({ hadUnsavedEdit }) => {
        if (hadUnsavedEdit) {
          await refreshFileTree(client);
        } else {
          await refreshActiveEditorFile(client);
        }
      },
      inspectServerPlan,
      startWorkspaceServer: async (targetClient, plan) => {
        if (plan) {
          appendLog(`[studio] Starting ${plan.label}…\n`);
        }
        await spawnWorkspaceServer(targetClient);
      },
    });
    containerRecoveryRef.current = recovery;

    const turnsPromise = studioJson<{
      turns: PrototypeTurnRecord[];
      lastInteractionId: string | null;
    }>(`${apiPath}/turns`).catch(() => ({
      turns: [] as PrototypeTurnRecord[],
      lastInteractionId: null,
    }));

    (async () => {
      try {
        setRuntimeStage('booting');
        setRuntimeError('');
        appendLog('[studio] Booting isolated browser container…\n');

        const [booted, loadedTurnsPayload] = await Promise.all([client.boot(), turnsPromise]);
        if (cancelled) return;

        containerIdRef.current = booted.containerId;
        managedDriver.attach(client, resource.entryPort || 3000);
        setPreviewMode(client.previewMode);
        setContainerId(booted.containerId);
        setTurns(loadedTurnsPayload.turns);
        setTurnsLoading(false);

        const trailingTurn = loadedTurnsPayload.turns.at(-1);
        if (trailingTurn?.status === 'pending') {
          if (trailingTurn.model) {
            explicitModelRef.current = trailingTurn.model;
            setModel(trailingTurn.model);
          }
          if (trailingTurn.effort) {
            explicitEffortRef.current = trailingTurn.effort;
            setEffort(trailingTurn.effort);
          }
        }

        setRuntimeStage('restoring');
        appendLog('[studio] Restoring saved prototype snapshot…\n');
        try {
          const snapRes = await studioFetch(`${apiPath}/snapshot`);
          const serverRev = Number(snapRes.headers.get('x-prototype-revision'));
          if (Number.isSafeInteger(serverRev) && serverRev >= 0) {
            revisionRef.current = serverRev;
            setRevision(serverRev);
          }
          const bytes = new Uint8Array(await snapRes.arrayBuffer());
          const decoded = decodeSnapshotBinary(bytes);
          await client.restore(decoded);
        } catch {
          const fallbackFiles =
            resource.template === VITE_REACT_TEMPLATE_ID
              ? buildViteReactStarterFiles(resource.title)
              : buildNodeSqliteStarterFiles(resource.title);
          await client.mount(fallbackFiles);
        }
        if (cancelled) return;

        await refreshActiveEditorFile(client);
        if (cancelled) return;

        const bootPlan = await inspectServerPlan(client);
        if (bootPlan.requiresInstall) {
          setRuntimeStage('installing');
          appendLog('[studio] Installing workspace packages…\n');
          await client.install({ cwd: '/workspace', omitOptional: true });
          if (cancelled) return;
        }

        await client.watch('/workspace', { recursive: true });
        appendLog(`[studio] Starting ${bootPlan.label}…\n`);
        await spawnWorkspaceServer(client);
        if (cancelled) return;

        // Wire @inbrowser/sandbox + @inbrowser/agent session against live SandboxContainer
        const sandbox = createPrototypeRuntimeSandbox(client, {
          id,
          diagnosticsSettleMs: 750,
          previewDriver: managedDriver,
          practiceBridge,
          getPreviewDiagnostics: () => ({
            containerErrors: [...containerErrorsRef.current],
            previewErrors: [...previewErrorsRef.current],
          }),
          onBeforeWorkspaceMutate: () => {
            containerErrorsRef.current = [];
            previewErrorsRef.current = [];
            setLatestPreviewError(null);
          },
          resolveLockfile: async ({ packageJson, packageLockJson, signal }) =>
            studioJson<{ packageJson: Record<string, unknown>; packageLockJson: string }>(
              `${apiPath}/lockfile`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ packageJson, packageLockJson }),
                signal,
              },
            ),
          onPackagesInstalled: async () => {
            containerErrorsRef.current = [];
            previewErrorsRef.current = [];
            setLatestPreviewError(null);
            await spawnWorkspaceServer(client);
          },
          onWorkspaceMutated: async (mutatedPaths, meta) => {
            await refreshFileTree(client).catch(() => []);
            if (meta?.serverAlreadyRestarted) {
              if (previewIframeRef.current?.src) {
                await reloadPreviewIframeAndWait(previewIframeRef.current);
              }
              return;
            }
            const plan = await inspectServerPlan(client);
            const needsRestart = shouldRestartWorkspaceServerOnMutation(
              plan.kind,
              mutatedPaths,
              devPidRef.current !== null,
            );
            if (needsRestart) {
              containerErrorsRef.current = [];
              previewErrorsRef.current = [];
              setLatestPreviewError(null);
              try {
                await spawnWorkspaceServer(client);
              } catch (err) {
                const crashMessage =
                  (err as Error).message || 'Workspace server failed to start.';
                setRuntimeStage('error');
                setRuntimeError(crashMessage);
                appendLog(`\n[error] ${crashMessage}\n`);
                if (
                  !containerErrorsRef.current.some((existing) => existing.includes(crashMessage))
                ) {
                  containerErrorsRef.current = [
                    ...containerErrorsRef.current.slice(-(MAX_DIAGNOSTIC_ITEMS - 1)),
                    crashMessage,
                  ];
                }
                setLatestPreviewError(crashMessage.slice(0, 200));
                return;
              }
            }
            if (plan.kind === 'node' && previewIframeRef.current?.src) {
              previewErrorsRef.current = [];
              await reloadPreviewIframeAndWait(previewIframeRef.current);
            }
          },
        });
        sandboxRef.current = sandbox;

        const initialHistory = turnsToHistoryEntries(loadedTurnsPayload.turns);
        const initialAgentQuery =
          search.get('agentMode') ??
          (typeof window !== 'undefined'
            ? new URLSearchParams(window.location.search).get('agentMode')
            : null);

        const initialParsedUrlMode = parsePrototypeUrlAgentMode(initialAgentQuery);
        const modelClient = createStudioPrototypeModelClient({
          prototypeId: id,
          supportsTools: initialParsedUrlMode === 'agent' || initialParsedUrlMode === 'practice',
          model: trailingTurn?.model ?? explicitModelRef.current ?? modelRef.current,
          effort: trailingTurn?.effort ?? explicitEffortRef.current ?? effortRef.current,
          initialInteractionId: null,
        });
        modelClientRef.current = modelClient;

        agentControllerRef.current = createPrototypeAgentController({
          prototypeId: id,
          prototypeTitle: resource.title,
          sandbox,
          modelClient,
          previewDriver: managedDriver,
          practiceBridge,
          practiceJournalStore,
          initialHistory,
          verifyPreview: (signal) =>
            probeActiveWorkspacePreview(
              client,
              previewUrlRef.current,
              previewIframeRef.current?.contentWindow,
              signal,
              previewDriverRef.current,
            ),
          observer: {
            onEvent: () => {
              void refreshFileTree(client).catch(() => {});
            },
          },
        });
        setAgentReady(true);
      } catch (err) {
        if (cancelled) return;
        setTurnsLoading(false);
        const message = (err as Error).message || 'Prototype runtime failed to start.';
        setRuntimeStage('error');
        setRuntimeError(message);
        appendLog(`\n[error] ${message}\n`);
      } finally {
        if (!cancelled) {
          initialBootSettledRef.current = true;
        }
      }
    })();

    const maybeAutoRecover = () => {
      if (
        cancelled ||
        !initialBootSettledRef.current ||
        runningTurnLockRef.current ||
        recovery.isRecovering()
      ) {
        return;
      }
      const currentStage = runtimeStageRef.current;
      if (
        currentStage === 'booting' ||
        currentStage === 'restoring' ||
        currentStage === 'installing' ||
        currentStage === 'starting'
      ) {
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      void client.isContainerAlive().then((alive) => {
        if (
          alive ||
          cancelled ||
          runningTurnLockRef.current ||
          recovery.isRecovering() ||
          (typeof document !== 'undefined' && document.visibilityState === 'hidden')
        ) {
          return;
        }
        void recovery.recoverAuto().catch((err) => {
          if (cancelled) return;
          const message = (err as Error).message || 'Prototype runtime failed to recover.';
          setRuntimeStage('error');
          setRuntimeError(message);
          appendLog(`\n[error] ${message}\n`);
        });
      });
    };

    let swChangeTimer: ReturnType<typeof setTimeout> | undefined;
    const onServiceWorkerControllerChange = () => {
      clearTimeout(swChangeTimer);
      swChangeTimer = setTimeout(maybeAutoRecover, 350);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        maybeAutoRecover();
      }
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        maybeAutoRecover();
      }
    };
    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) {
        void client.teardown();
        return;
      }
      practiceBridge.dispose();
      managedDriver.dispose();
      void client.dispose();
    };
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('controllerchange', onServiceWorkerControllerChange);
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('pagehide', onPageHide);

    return () => {
      clearTimeout(swChangeTimer);
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener(
          'controllerchange',
          onServiceWorkerControllerChange,
        );
      }
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('pagehide', onPageHide);
      cancelled = true;
      unmountedRef.current = true;
      initialBootSettledRef.current = false;
      clearTimeout(writeTimerRef.current);
      clearTimeout(snapshotTimerRef.current);
      studioTurnAbortRef.current?.abort();
      studioTurnAbortRef.current = null;
      agentControllerRef.current?.cancel('dispose');
      agentControllerRef.current = null;
      modelClientRef.current = null;
      sandboxRef.current = null;
      containerRecoveryRef.current = null;
      setAgentReady(false);
      unsubOutput();
      unsubExit();
      unsubFs();
      practiceBridge.dispose();
      practiceBridgeRef.current = null;
      managedDriver.dispose();
      previewDriverRef.current = null;
      clientRef.current = null;
      containerIdRef.current = null;
      devPidRef.current = null;
      void client.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, apiPath]);

  // Listen for cross-Studio action confirmations (e.g. `drive_prototype` confirmed from
  // the right-hand Studio Chat thread while `/prototypes/[id]` is already mounted) so newly
  // queued `pending` turns are picked up immediately and switch the panel to the live run.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    let cancelled = false;
    const handleStudioMutation = (rawEvent: Event) => {
      const detail = (rawEvent as CustomEvent<{
        toolName?: string | null;
        itemId?: string | null;
        targetRoute?: string | null;
      }>).detail;
      if (detail?.toolName === 'drive_prototype' && detail.itemId === id) {
        protoChat.setPanelView('prototype');
        if (window.innerWidth >= 1024) {
          chat?.openChat({ focusComposer: false });
        }
      }
      void studioJson<{
        turns: PrototypeTurnRecord[];
        lastInteractionId: string | null;
      }>(`${apiPath}/turns`)
        .then((payload) => {
          if (cancelled || !Array.isArray(payload.turns)) return;
          let discoveredPendingAgentTurn = false;
          setTurns((prev) => {
            const existingIds = new Set(prev.map((item) => item.id));
            const appended = payload.turns.filter((item) => !existingIds.has(item.id));
            if (appended.length === 0) return prev;
            if (
              appended.some(
                (item) =>
                  item.status === 'pending' &&
                  !item.slashCommand &&
                  (item.executionMode === 'agent' || item.executionMode === 'practice'),
              )
            ) {
              discoveredPendingAgentTurn = true;
            }
            return [...prev, ...appended];
          });
          if (discoveredPendingAgentTurn) {
            protoChat.setPanelView('prototype');
            if (window.innerWidth >= 1024) {
              chat?.openChat({ focusComposer: false });
            }
          }
        })
        .catch(() => {});
    };
    window.addEventListener(STUDIO_MUTATION_EVENT, handleStudioMutation);
    return () => {
      cancelled = true;
      window.removeEventListener(STUDIO_MUTATION_EVENT, handleStudioMutation);
    };
  }, [apiPath, chat, id, protoChat]);

  // Automatically execute any pending initial turn or queued prompt once runtime + agent are live
  useEffect(() => {
    if (!agentReady || runtimeStage !== 'running' || activeRun !== null || turnsLoading) return;
    if (!agentControllerRef.current) return;

    const pendingInitial = turns.find(
      (item) =>
        item.status === 'pending' &&
        !item.slashCommand &&
        !autoStartedTurnIdsRef.current.has(item.id),
    );
    if (pendingInitial) {
      const timer = setTimeout(() => {
        if (autoStartedTurnIdsRef.current.has(pendingInitial.id)) return;
        autoStartedTurnIdsRef.current.add(pendingInitial.id);
        void executePromptTurn(
          pendingInitial.userPrompt,
          pendingInitial.id,
          pendingInitial.references,
          pendingInitial.executionMode ?? undefined,
        );
      }, 0);
      return () => clearTimeout(timer);
    }

    if (queuedTurn) {
      const nextQueued = queuedTurn;
      const timer = setTimeout(() => {
        setQueuedTurn(null);
        void executePromptTurn(
          nextQueued.prompt,
          undefined,
          nextQueued.references,
          nextQueued.executionMode,
        );
      }, 0);
      return () => clearTimeout(timer);
    }
  }, [agentReady, runtimeStage, activeRun, turnsLoading, turns, queuedTurn, executePromptTurn]);

  function handleSendPrompt(promptText: string, options?: SendPrototypePromptOptions) {
    protoChat.setPanelView('prototype');
    if (typeof window !== 'undefined' && window.innerWidth >= 1024) {
      chat?.openChat({ focusComposer: false });
    }

    let effectiveSlash = options?.slashCommand ?? null;
    let effectivePrompt = promptText;

    if (!effectiveSlash && effectivePrompt.trim().startsWith('/')) {
      const extracted = extractLeadingPrototypeSlashCommand(effectivePrompt);
      if (extracted.slashCommand) {
        effectiveSlash = extracted.slashCommand.command;
        effectivePrompt = extracted.remainingText;
      }
    }

    const isLocalDriveSlash = effectiveSlash === 'drive';
    if (effectiveSlash && !isLocalDriveSlash) {
      void executeStudioSlashTurn(effectivePrompt, effectiveSlash, options?.references);
      return;
    }

    const finalPrompt = isLocalDriveSlash
      ? effectivePrompt.trim() || 'Inspect and test the live prototype UI.'
      : effectivePrompt;
    const requestedMode: PrototypeTurnExecutionMode | undefined = isLocalDriveSlash
      ? 'agent'
      : options?.executionMode;

    if (agentReady && runtimeStage === 'running' && agentControllerRef.current) {
      void executePromptTurn(finalPrompt, undefined, options?.references, requestedMode);
    } else {
      setQueuedTurn({
        prompt: finalPrompt,
        ...(options?.references && options.references.length > 0
          ? { references: options.references }
          : {}),
        ...(requestedMode ? { executionMode: requestedMode } : {}),
      });
      if (agentReady && (runtimeStage === 'error' || runtimeStage === 'stopped')) {
        void handleRestart();
      }
    }
  }

  function handleStopRun() {
    studioTurnAbortRef.current?.abort();
    agentControllerRef.current?.cancel('user');
  }

  const handleConfirmPrototypeActionCard = useCallback(
    async (callId: string, overrides?: ConfirmStagedActionOverrides) => {
      try {
        const res = await studioJson<{
          card?: Extract<ChatResultPart, { kind: 'action-card' }> | null;
        }>(`/api/v1/chat/actions/${encodeURIComponent(callId)}/confirm`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(overrides ?? {}),
        });
        const nextCard = res.card;
        if (nextCard) {
          setTurns((prev) =>
            prev.map((turn) => {
              if (!turn.resultParts?.some((p) => p.kind === 'action-card' && p.callId === callId)) {
                return turn;
              }
              return {
                ...turn,
                resultParts: turn.resultParts.map((part) =>
                  part.kind === 'action-card' && part.callId === callId ? nextCard : part,
                ),
              };
            }),
          );
          if (typeof window !== 'undefined') {
            window.dispatchEvent(
              new CustomEvent(STUDIO_MUTATION_EVENT, {
                detail: {
                  toolName: nextCard.toolName,
                  itemId: nextCard.itemId ?? null,
                  targetRoute: nextCard.targetRoute ?? null,
                },
              }),
            );
          }
          if (
            (nextCard.toolName === 'create_prototype' ||
              nextCard.toolName === 'drive_prototype') &&
            nextCard.targetRoute &&
            nextCard.targetRoute !== prototypePath(id)
          ) {
            router.push(nextCard.targetRoute);
          }
        }
      } catch (err) {
        toast.error((err as Error).message || 'Could not confirm action.');
      }
    },
    [id, router],
  );

  const handleCancelPrototypeActionCard = useCallback(async (callId: string) => {
    try {
      const res = await studioJson<{
        card?: Extract<ChatResultPart, { kind: 'action-card' }> | null;
      }>(`/api/v1/chat/actions/${encodeURIComponent(callId)}/cancel`, {
        method: 'POST',
      });
      setTurns((prev) =>
        prev.map((turn) => {
          if (!turn.resultParts?.some((p) => p.kind === 'action-card' && p.callId === callId)) {
            return turn;
          }
          return {
            ...turn,
            resultParts: turn.resultParts.map((part) =>
              part.kind === 'action-card' && part.callId === callId
                ? (res.card ?? {
                    ...part,
                    state: 'canceled',
                    progressMessage: null,
                    errorMessage: null,
                    cardActions: [],
                  })
                : part,
            ),
          };
        }),
      );
    } catch (err) {
      toast.error((err as Error).message || 'Could not cancel action.');
    }
  }, []);

  const handleRunCardClientAction = useCallback(
    (descriptor: CardActionDescriptor) => {
      if (chat) {
        chat.runCardClientAction(descriptor);
        return;
      }
      if ('href' in descriptor && descriptor.href) {
        router.push(descriptor.href);
      }
    },
    [chat, router],
  );

  async function handleRestoreTurn(turn: PrototypeTurnRecord) {
    const client = clientRef.current;
    const sandbox = sandboxRef.current;
    if (!client || activeRun !== null || restoringTurnId !== null) return;

    setRestoringTurnId(turn.id);
    try {
      const inMemoryCp = sandbox?.checkpoints
        .list()
        .find((cp) => cp.id === turn.checkpointId || cp.turnId === turn.id);

      if (inMemoryCp && sandbox) {
        await sandbox.checkpoints.restore(inMemoryCp.id);
      } else {
        const res = await studioJson<{
          checkpointId: string;
          snapshot: PrototypeCheckpointSnapshot;
        }>(`${apiPath}/turns/${encodeURIComponent(turn.id)}/checkpoint`);
        await diffApplySandboxSnapshot(client, res.snapshot);
      }

      const turnIndex = turns.findIndex((item) => item.id === turn.id);
      const keptTurns = turnIndex >= 0 ? turns.slice(0, turnIndex + 1) : turns;
      agentControllerRef.current?.resetHistory(turnsToHistoryEntries(keptTurns));
      modelClientRef.current?.setLastInteractionId(null);
      await refreshActiveEditorFile(client);
      await persistSnapshotNow(client);
      setLatestPreviewError(null);
      toast.success('Restored version in live preview.');
    } catch (err) {
      toast.error((err as Error).message || 'Could not restore version.');
    } finally {
      setRestoringTurnId(null);
    }
  }

  function setDrawerView(open: boolean) {
    setDrawerOverride({ baseView: view, open });
    const nextHref = open ? prototypeHref(id, 'code', activeFile) : prototypeHref(id);
    window.history.replaceState(null, '', nextHref);
    store.visit(nextHref);
  }

  const flushActiveFileWrite = useCallback(
    async (targetPath: string, content: string) => {
      const client = clientRef.current;
      if (!client) return;
      clearTimeout(writeTimerRef.current);
      await client.writeFile(targetPath, content);
    },
    [],
  );

  function handleEditorChange(nextValue: string) {
    const filePath = activeFile;
    setEditorContent(nextValue);
    setDirtySnapshot(true);
    clearTimeout(writeTimerRef.current);
    clearTimeout(snapshotTimerRef.current);

    writeTimerRef.current = setTimeout(() => {
      void (async () => {
        try {
          containerErrorsRef.current = [];
          previewErrorsRef.current = [];
          setLatestPreviewError(null);
          await flushActiveFileWrite(filePath, nextValue);
          if (
            clientRef.current &&
            (filePath === '/workspace/server.mjs' ||
              filePath === '/workspace/server.js' ||
              filePath === '/workspace/src/store.mjs')
          ) {
            await spawnWorkspaceServer(clientRef.current);
            if (previewIframeRef.current?.src) {
              previewIframeRef.current.src = previewIframeRef.current.src;
            }
          } else if (
            filePath.startsWith('/workspace/public/') &&
            previewIframeRef.current?.src
          ) {
            previewIframeRef.current.src = previewIframeRef.current.src;
          }
          snapshotTimerRef.current = setTimeout(() => {
            void persistSnapshotNow();
          }, 500);
        } catch (err) {
          setRuntimeError((err as Error).message);
        }
      })();
    }, 150);
  }

  async function selectFile(nextPath: string) {
    if (nextPath === activeFile) return;
    const client = clientRef.current;
    if (!client) return;
    if (writeTimerRef.current) {
      clearTimeout(writeTimerRef.current);
      writeTimerRef.current = undefined;
      await client.writeFile(activeFile, editorContent).catch(() => {});
    }
    setLoadingFile(true);
    setActiveFile(nextPath);
    if (codeDrawerOpen) {
      const nextHref = prototypeHref(id, 'code', nextPath);
      window.history.replaceState(null, '', nextHref);
      store.visit(nextHref);
    }
    try {
      const text = await client.readFile(nextPath);
      setEditorContent(text);
    } catch (err) {
      if (isRecoverableContainerClosedError(err) && containerRecoveryRef.current) {
        try {
          await containerRecoveryRef.current.recover();
          const recoveredText = await client.readFile(nextPath);
          setEditorContent(recoveredText);
          return;
        } catch (recoverErr) {
          setRuntimeStage('error');
          setRuntimeError((recoverErr as Error).message);
          return;
        }
      }
      setRuntimeError((err as Error).message);
    } finally {
      setLoadingFile(false);
    }
  }

  async function handleCreateFile(rawName: string) {
    const client = clientRef.current;
    const cleaned = rawName.trim().replace(/^\/+/, '');
    if (!client || !cleaned || cleaned.includes('..')) return;
    const fullPath = cleaned.startsWith('workspace/') ? `/${cleaned}` : `/workspace/${cleaned}`;
    try {
      await client.writeFile(fullPath, '', { createParents: true });
      await refreshFileTree(client);
      await selectFile(fullPath);
      setDirtySnapshot(true);
      void persistSnapshotNow(client);
    } catch (err) {
      toast.error((err as Error).message || 'Could not create file.');
    }
  }

  async function handleManualSaveNow() {
    if (writeTimerRef.current) {
      clearTimeout(writeTimerRef.current);
      writeTimerRef.current = undefined;
      await flushActiveFileWrite(activeFile, editorContent);
    }
    await persistSnapshotNow();
  }

  async function handleRestart() {
    const client = clientRef.current;
    const recovery = containerRecoveryRef.current;
    if (!client || !recovery) return;
    try {
      setLatestPreviewError(null);
      appendLog('\n[studio] Restarting prototype server…\n');
      await recovery.restartOrRecover({
        flushPendingWrite: async () => {
          if (writeTimerRef.current) {
            clearTimeout(writeTimerRef.current);
            writeTimerRef.current = undefined;
            await client.writeFile(activeFile, editorContent);
          }
        },
      });
      if (previewIframeRef.current?.src) {
        previewIframeRef.current.src = previewIframeRef.current.src;
      }
    } catch (err) {
      setRuntimeStage('error');
      setRuntimeError((err as Error).message);
    }
  }

  async function handleReinstallPackages() {
    const client = clientRef.current;
    const recovery = containerRecoveryRef.current;
    if (!client) return;
    try {
      if (!(await client.isContainerAlive()) && recovery) {
        await recovery.recover({ forceInstall: true });
        toast.success('Packages installed.');
        return;
      }
      await client.kill();
      devPidRef.current = null;
      setRuntimeStage('installing');
      appendLog('\n[studio] Installing workspace packages…\n');
      await client.install({ cwd: '/workspace', omitOptional: true });
      await spawnWorkspaceServer(client);
      toast.success('Packages installed.');
    } catch (err) {
      if (isRecoverableContainerClosedError(err) && recovery) {
        try {
          await recovery.recover({ forceInstall: true });
          toast.success('Packages installed.');
          return;
        } catch (recoverErr) {
          setRuntimeStage('error');
          setRuntimeError((recoverErr as Error).message);
          return;
        }
      }
      setRuntimeStage('error');
      setRuntimeError((err as Error).message);
    }
  }

  async function handleSaveTitle() {
    const trimmed = titleInput.trim();
    if (!trimmed || trimmed === title) return;
    userEditedTitleRef.current = true;
    setSavingTitle(true);
    try {
      const updated = await studioJson<PrototypeResource>(apiPath, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: trimmed,
          expectedRevision: revisionRef.current,
        }),
      });
      revisionRef.current = updated.prototype.revision;
      setTitle(updated.title);
      setTitleInput(updated.title);
      setRevision(updated.prototype.revision);
      onResourceSaved(updated);
      primeStudioResource('/api/v1/prototypes', null);
      toast.success('Updated prototype title.');
    } catch (err) {
      toast.error((err as Error).message || 'Could not update title.');
    } finally {
      setSavingTitle(false);
    }
  }

  async function handleResetStarter() {
    const client = clientRef.current;
    setResetDialogOpen(false);
    if (!client) return;
    try {
      clearTimeout(writeTimerRef.current);
      clearTimeout(snapshotTimerRef.current);
      setRuntimeStage('restoring');
      const updated = await studioJson<PrototypeResource>(`${apiPath}/snapshot`, {
        method: 'POST',
      });
      const snapRes = await studioFetch(`${apiPath}/snapshot`);
      const decoded = decodeSnapshotBinary(new Uint8Array(await snapRes.arrayBuffer()));
      if (!(await client.isContainerAlive())) {
        const booted = await client.boot();
        containerIdRef.current = booted.containerId;
        previewDriverRef.current?.attach(client, resource.entryPort || 3000);
        setPreviewMode(client.previewMode);
        setContainerId(booted.containerId);
      }
      await client.restore(decoded);
      await refreshActiveEditorFile(client);
      revisionRef.current = updated.prototype.revision;
      setRevision(updated.prototype.revision);
      setFileCount(updated.prototype.fileCount);
      setSnapshotBytes(updated.prototype.snapshotBytes);
      setDirtySnapshot(false);
      setLatestPreviewError(null);
      setEntryFlushedInSession(false);
      setTurns([]);
      agentControllerRef.current?.resetHistory([]);
      modelClientRef.current?.setLastInteractionId(null);
      onResourceSaved(updated);
      primeStudioResource('/api/v1/prototypes', null);

      const resetPlan = await inspectServerPlan(client);
      if (resetPlan.requiresInstall) {
        setRuntimeStage('installing');
        await client.install({ cwd: '/workspace', omitOptional: true });
      }
      await client.watch('/workspace', { recursive: true });
      await spawnWorkspaceServer(client);
      toast.success('Reset prototype to starter.');
    } catch (err) {
      setRuntimeStage('error');
      setRuntimeError((err as Error).message);
    }
  }

  async function handleDeletePrototype() {
    setDeleting(true);
    try {
      await studioFetch(apiPath, { method: 'DELETE' });
      primeStudioResource('/api/v1/prototypes', null);
      const tab = store.getSnapshot().tabs.find((item) => item.key === prototypePath(id));
      if (tab) store.close(tab.id);
      router.push('/prototypes');
    } catch (err) {
      setDeleting(false);
      toast.error((err as Error).message || 'Could not delete prototype.');
    }
  }

  const busyBoot =
    runtimeStage === 'booting' ||
    runtimeStage === 'restoring' ||
    runtimeStage === 'installing' ||
    runtimeStage === 'starting';

  // Strict `studio/AGENTS.md` compliance: only 2 typed `HeaderAction` circle buttons,
  // zero status/spinners/JSX in the header.
  const runAction: HeaderAction = {
    icon: runtimeStage === 'running' ? RotateCw : Play,
    label: runtimeStage === 'running' ? 'Restart dev server' : 'Run prototype',
    emphasis: 'primary',
    disabled: busyBoot,
    onClick: () => void handleRestart(),
  };

  const openPreviewAction: HeaderAction = {
    icon: ExternalLink,
    label: 'Open preview in new tab',
    disabled: !previewUrl,
    onClick: () => {
      if (previewUrl) window.open(previewUrl, '_blank', 'noopener,noreferrer');
    },
  };

  const headerActions: HeaderActions = [openPreviewAction, runAction];

  const stageDescription = describeRuntimeStage({
    stage: runtimeStage,
    activeRun: activeRun !== null,
    activeRunMode: activeRun?.executionMode ?? null,
    savingSnapshot,
    dirtySnapshot,
    revision,
  });

  const pendingTurnBanner =
    turns.find((item) => item.status === 'pending')?.userPrompt ?? queuedPrompt;

  const issueBannerMessage = runtimeError || latestPreviewError;

  const isAgentDrivingLivePreview =
    activeRun?.executionMode === 'agent' ||
    activeRun?.executionMode === 'practice' ||
    queuedTurn?.executionMode === 'agent' ||
    queuedTurn?.executionMode === 'practice' ||
    turns.some(
      (item) =>
        item.status === 'pending' &&
        (item.executionMode === 'agent' || item.executionMode === 'practice'),
    );

  const isBuildingInitialApp =
    !turnsLoading &&
    turns.length > 0 &&
    turns.every((item) => item.status !== 'completed') &&
    revision <= 1 &&
    !isAgentDrivingLivePreview &&
    !entryFlushedInSession &&
    (activeRun !== null ||
      turns.some((item) => item.status === 'pending') ||
      Boolean(queuedPrompt));

  const activeStreamingTool = activeRun?.runningTools.at(-1) ?? null;
  const writtenModuleCount = (activeRun?.completedTools ?? []).filter(
    (item) =>
      item.toolName !== 'verify_preview' &&
      item.toolName !== 'read_preview_diagnostics' &&
      item.toolName !== 'drive_recon' &&
      !isPrototypeUiDriverTool(item.toolName),
  ).length;
  const isVerifyingStage =
    activeStreamingTool?.label.toLowerCase().includes('verifying') ?? false;
  const liveBuildDetailLabel =
    activeStreamingTool?.label ??
    (activeRun?.thoughtHeadline
      ? `Thinking — ${activeRun.thoughtHeadline}`
      : runtimeStage === 'running'
        ? 'Synthesizing application architecture…'
        : stageDescription);

  const handleInspectWorkspacePath = (filePath: string) => {
    const normalized = filePath.startsWith('/workspace/')
      ? filePath
      : `/workspace/${filePath.replace(/^\/+/, '')}`;
    setDrawerView(true);
    void selectFile(normalized);
  };

  const urlAgentParam =
    search.get('agentMode') ??
    (typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('agentMode')
      : null);
  const defaultDriveMode = urlAgentParam?.trim().toLowerCase() === 'agent';

  const promptThreadNode = (
    <PrototypePromptThread
      prototypeId={id}
      prototypeTitle={title}
      turns={turns}
      turnsLoading={turnsLoading}
      activeRun={activeRun}
      queuedPrompt={queuedPrompt}
      restoringTurnId={restoringTurnId}
      runtimeReady={runtimeStage === 'running' && agentReady}
      runtimeStatusLabel={stageDescription}
      model={model}
      effort={effort}
      defaultDriveMode={defaultDriveMode}
      autoModel={autoModel}
      onModelChange={setModel}
      onEffortChange={setEffort}
      onAutoModelChange={setAutoModel}
      onSendPrompt={handleSendPrompt}
      onStopRun={handleStopRun}
      onRestoreTurn={(turn) => void handleRestoreTurn(turn)}
      onOpenRoute={(href) => (chat ? chat.navigateInStudio(href) : router.push(href))}
      onInspectFile={handleInspectWorkspacePath}
      onOpenCodeLogs={() => setDrawerView(!codeDrawerOpen)}
      onConfirmActionCard={handleConfirmPrototypeActionCard}
      onCancelActionCard={handleCancelPrototypeActionCard}
      onRunCardClientAction={handleRunCardClientAction}
    />
  );

  const previewStageNode = (
    <div
      data-testid="prototype-preview-stage"
      className="relative flex h-full min-h-0 w-full flex-col bg-muted/25"
    >
      {previewUrl ? (
        <>
          <iframe
            ref={previewIframeRef}
            data-testid="prototype-preview-iframe"
            allow="cross-origin-isolated"
            src={previewUrl}
            title={`${title} live preview`}
            className={
              isBuildingInitialApp
                ? 'pointer-events-none invisible absolute inset-0 h-full w-full border-0'
                : 'h-full w-full flex-1 border-0 bg-background'
            }
          />
          {isBuildingInitialApp ? (
            <div
              data-testid="prototype-live-build-stage"
              className="grid flex-1 place-items-center p-6"
            >
              <div className="flex w-full max-w-md flex-col gap-4 rounded-2xl border border-border bg-card p-6 shadow-xs">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-inset)] text-foreground">
                      <Blocks size={15} />
                    </span>
                    <div className="min-w-0">
                      <p className="t-label text-[10.5px] text-ink-faint">Building live app</p>
                      <h3 className="truncate font-display text-sm font-semibold text-foreground">
                        {title}
                      </h3>
                    </div>
                  </div>
                  {writtenModuleCount > 0 ? (
                    <span className="shrink-0 rounded-full border border-border bg-[var(--surface-inset)] px-2 py-0.5 font-mono text-[11px] text-ink-muted">
                      {`${writtenModuleCount} ${writtenModuleCount === 1 ? 'file' : 'files'}`}
                    </span>
                  ) : null}
                </div>

                <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-[var(--surface-inset)]/60 px-3 py-2 text-xs text-foreground">
                  <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-foreground" />
                  <span className="truncate font-mono text-[11.5px]">{liveBuildDetailLabel}</span>
                </div>

                <div className="grid grid-cols-3 gap-2 text-[11px]">
                  <div className="flex items-center gap-1.5 text-ink-muted">
                    {runtimeStage === 'running' ? (
                      <Check size={12} className="shrink-0 text-foreground" />
                    ) : (
                      <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-foreground" />
                    )}
                    <span className="truncate">Runtime live</span>
                  </div>
                  <div className="flex items-center gap-1.5 text-ink-muted">
                    {writtenModuleCount > 0 && isVerifyingStage ? (
                      <Check size={12} className="shrink-0 text-foreground" />
                    ) : runtimeStage === 'running' ? (
                      <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-foreground" />
                    ) : (
                      <span className="size-1.5 shrink-0 rounded-full bg-border" />
                    )}
                    <span className="truncate">Streaming files</span>
                  </div>
                  <div className="flex items-center gap-1.5 text-ink-muted">
                    {isVerifyingStage ? (
                      <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-foreground" />
                    ) : (
                      <span className="size-1.5 shrink-0 rounded-full bg-border" />
                    )}
                    <span className="truncate">Live preview</span>
                  </div>
                </div>
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <div className="grid flex-1 place-items-center p-6 text-center">
          <div className="flex max-w-md flex-col items-center gap-3 rounded-2xl border border-border bg-card px-6 py-5 shadow-xs">
            <span className="inline-flex size-8 items-center justify-center rounded-full bg-[var(--surface-inset)] text-foreground">
              <Blocks size={15} />
            </span>
            <p
              data-testid="prototype-runtime-status"
              className="text-sm font-medium text-foreground"
            >
              {stageDescription}
            </p>
            {pendingTurnBanner ? (
              <p className="line-clamp-2 text-xs leading-relaxed text-ink-muted">
                {`Up next: "${pendingTurnBanner}"`}
              </p>
            ) : (
              <p className="text-xs text-ink-muted">
                {previewMode === 'prefix'
                  ? 'Booting isolated browser container preview…'
                  : 'Booting dedicated cross-origin live preview…'}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Subtle floating self-healing issue bar when idle */}
      {!activeRun && issueBannerMessage ? (
        <div
          role="alert"
          className="absolute inset-x-4 bottom-4 z-10 mx-auto flex max-w-2xl flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-card/95 px-3.5 py-2.5 text-xs shadow-lg backdrop-blur-xs"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 text-destructive">
            <AlertTriangle size={14} className="shrink-0" />
            <span className="truncate font-mono text-[11.5px]">{issueBannerMessage}</span>
          </div>
          <div className="flex items-center gap-1.5">
            {runtimeStage === 'running' ? (
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  const fullDiag = [
                    ...containerErrorsRef.current.slice(-2),
                    ...previewErrorsRef.current.slice(-2),
                  ]
                    .join('\n')
                    .slice(0, 1200);
                  handleSendPrompt(
                    `Fix the current preview error and verify clean diagnostics:\n${fullDiag || issueBannerMessage}`,
                  );
                }}
                className="h-7 gap-1 px-2.5 text-xs"
              >
                <Sparkles size={12} />
                <span>Fix with agent</span>
              </Button>
            ) : runtimeStage === 'error' || runtimeStage === 'stopped' ? (
              <Button
                type="button"
                size="sm"
                disabled={busyBoot}
                onClick={() => void handleRestart()}
                className="h-7 gap-1 px-2.5 text-xs"
              >
                <RotateCw size={12} />
                <span>Restart</span>
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setDrawerView(true)}
              className="h-7 px-2.5 text-xs"
            >
              Inspect code &amp; logs
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );

  return (
    <WorkbenchPanel
      workspacePage
      title={title}
      icon={<Blocks size={13} />}
      actions={headerActions}
      bodyClassName="overflow-hidden"
    >
      <InspectorContent>
        <div className="grid gap-6">
          <KeepSection />

          <div className="grid gap-2">
            <Label htmlFor="prototype-title-input" className="t-label">
              Title
            </Label>
            <div className="flex items-center gap-2">
              <Input
                id="prototype-title-input"
                value={titleInput}
                onChange={(event) => setTitleInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void handleSaveTitle();
                  }
                }}
                className="h-8 text-xs"
              />
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={savingTitle || !titleInput.trim() || titleInput.trim() === title}
                onClick={() => void handleSaveTitle()}
              >
                Save
              </Button>
            </div>
          </div>

          <div className="details-meta-container">
            <dl className="grid gap-2.5 text-xs">
              <div className="grid gap-0.5">
                <dt className="t-label">Status</dt>
                <dd className="text-foreground">{stageDescription}</dd>
              </div>
              <div className="grid gap-0.5">
                <dt className="t-label">Snapshot</dt>
                <dd className="font-mono text-ink-muted">
                  r{revision} · {fileCount} files · {Math.max(1, Math.round(snapshotBytes / 1024))} KB
                </dd>
              </div>
              {containerId ? (
                <div className="grid gap-0.5">
                  <dt className="t-label">Container</dt>
                  <dd className="truncate font-mono text-ink-muted" title={containerId}>
                    {containerId.slice(0, 8)}
                    {resourceCounts
                      ? ` · ${resourceCounts.processes} proc · ${resourceCounts.listeners} port`
                      : ''}
                  </dd>
                </div>
              ) : null}
              {previewUrl ? (
                <div className="grid gap-0.5">
                  <dt className="t-label">Preview origin</dt>
                  <dd className="truncate font-mono text-ink-muted" title={previewUrl}>
                    {previewUrl}
                  </dd>
                </div>
              ) : null}
            </dl>
          </div>

          <div className="grid gap-2">
            <Label className="t-label">Developer &amp; workspace</Label>
            <Button
              type="button"
              variant={codeDrawerOpen ? 'secondary' : 'outline'}
              size="sm"
              onClick={() => setDrawerView(!codeDrawerOpen)}
              className="w-full justify-start gap-2 text-xs"
            >
              <Code2 size={13} />
              <span>{codeDrawerOpen ? 'Close code & logs' : 'Inspect code & logs'}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busyBoot || savingSnapshot}
              onClick={() => void persistSnapshotNow()}
              className="w-full justify-start gap-2 text-xs"
            >
              <Save size={13} />
              <span>Save snapshot</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busyBoot || activeRun !== null}
              onClick={() => void handleReinstallPackages()}
              className="w-full justify-start gap-2 text-xs"
            >
              <Package size={13} />
              <span>Reinstall packages</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busyBoot || activeRun !== null}
              onClick={() => setResetDialogOpen(true)}
              className="w-full justify-start gap-2 text-xs"
            >
              <RotateCcw size={13} />
              <span>Reset to starter</span>
            </Button>
          </div>

          <div className="grid gap-2 border-t border-border pt-4">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setDeleteDialogOpen(true)}
              className="w-full justify-center gap-2 text-xs text-destructive hover:border-destructive/30 hover:bg-destructive/10 hover:text-destructive"
            >
              <Trash2 size={13} />
              <span>Delete prototype</span>
            </Button>
          </div>
        </div>
      </InspectorContent>

      {/* Full-width Live Preview Stage (with tertiary Code & Logs drawer overlay);
          PrototypePromptThread renders in the unified right ContextPanel */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div className="flex h-full min-h-0 flex-1 flex-col">
          {previewStageNode}
          <PrototypeChatContent prototypeId={id} title={title}>
            {promptThreadNode}
          </PrototypeChatContent>
        </div>

        <PrototypeCodeDrawer
          open={codeDrawerOpen}
          files={files}
          activeFile={activeFile}
          editorContent={editorContent}
          loadingFile={loadingFile}
          busyBoot={busyBoot}
          savingSnapshot={savingSnapshot}
          logs={logs}
          onClose={() => setDrawerView(false)}
          onSelectFile={(nextPath) => void selectFile(nextPath)}
          onCreateFile={handleCreateFile}
          onEditorChange={handleEditorChange}
          onSaveNow={handleManualSaveNow}
          onClearLogs={() => setLogs('')}
        />
      </div>

      <Dialog open={resetDialogOpen} onOpenChange={setResetDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Reset prototype to starter?</DialogTitle>
            <DialogDescription>
              This replaces all files in &ldquo;{title}&rdquo; with a clean starter snapshot.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setResetDialogOpen(false)}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={() => void handleResetStarter()}>
              Reset files
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete prototype?</DialogTitle>
            <DialogDescription>
              &ldquo;{title}&rdquo;, its prompt history, and its saved snapshots will be permanently
              deleted.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setDeleteDialogOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={deleting}
              onClick={() => void handleDeletePrototype()}
            >
              Delete prototype
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </WorkbenchPanel>
  );
}
