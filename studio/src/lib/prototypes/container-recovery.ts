import type { FilesystemSnapshot, PrototypePreviewMode } from './protocol';
import {
  isRecoverableContainerClosedError,
  type PrototypeRuntimeClient,
} from './runtime-client';

export type PrototypeContainerRecoveryStage = 'booting' | 'restoring' | 'installing';

export interface PrototypeUnsavedEditorBuffer {
  path: string;
  content: string;
}

export interface PrototypeRecoveryServerPlan {
  kind: 'node' | 'vite';
  command: 'node' | 'sh';
  args: string[];
  label: string;
  requiresInstall: boolean;
}

export interface CreatePrototypeContainerRecoveryOptions {
  client: PrototypeRuntimeClient;
  maxAutoRecoveries?: number;
  isCancelled: () => boolean;
  onStage: (stage: PrototypeContainerRecoveryStage) => void;
  onBooted: (info: { containerId: string; previewMode: PrototypePreviewMode }) => void;
  consumeUnsavedEdit: () => PrototypeUnsavedEditorBuffer | null;
  loadPersistedSnapshot: () => Promise<FilesystemSnapshot>;
  buildStarterFiles: () => Record<string, string | Uint8Array>;
  onSyncEditorAfterRestore: (info: { hadUnsavedEdit: boolean }) => Promise<void>;
  inspectServerPlan: (client: PrototypeRuntimeClient) => Promise<PrototypeRecoveryServerPlan>;
  startWorkspaceServer: (
    client: PrototypeRuntimeClient,
    plan?: PrototypeRecoveryServerPlan,
  ) => Promise<void>;
}

export interface PrototypeContainerRecovery {
  isRecovering(): boolean;
  markHealthy(): void;
  recoverAuto(): Promise<boolean>;
  recover(options?: { forceInstall?: boolean }): Promise<void>;
  restartOrRecover(options?: { flushPendingWrite?: () => Promise<void> }): Promise<void>;
}

const DEFAULT_MAX_AUTO_RECOVERIES = 2;

export function createPrototypeContainerRecovery(
  deps: CreatePrototypeContainerRecoveryOptions,
): PrototypeContainerRecovery {
  const { client } = deps;
  const maxAutoRecoveries = deps.maxAutoRecoveries ?? DEFAULT_MAX_AUTO_RECOVERIES;
  let inFlight: { promise: Promise<void>; didInstall: boolean } | null = null;
  let autoRecoveryAttempts = 0;

  const runRecovery = async (forceInstall: boolean): Promise<boolean> => {
    if (deps.isCancelled() || client.isDisposed()) return false;

    const unsavedEdit = deps.consumeUnsavedEdit();

    deps.onStage('booting');
    const booted = await client.boot();
    if (deps.isCancelled()) return false;

    deps.onBooted({
      containerId: booted.containerId,
      previewMode: client.previewMode,
    });

    deps.onStage('restoring');
    try {
      const snapshot = await deps.loadPersistedSnapshot();
      await client.restore(snapshot);
    } catch {
      await client.mount(deps.buildStarterFiles());
    }
    if (deps.isCancelled()) return false;

    if (unsavedEdit) {
      await client.writeFile(unsavedEdit.path, unsavedEdit.content, { createParents: true });
      await deps.onSyncEditorAfterRestore({ hadUnsavedEdit: true });
    } else {
      await deps.onSyncEditorAfterRestore({ hadUnsavedEdit: false });
    }
    if (deps.isCancelled()) return false;

    const plan = await deps.inspectServerPlan(client);
    let didInstall = false;
    if (plan.requiresInstall || forceInstall) {
      deps.onStage('installing');
      await client.install({ cwd: '/workspace', omitOptional: true });
      didInstall = true;
      if (deps.isCancelled()) return true;
    }

    await client.watch('/workspace', { recursive: true });
    if (deps.isCancelled()) return didInstall;

    await deps.startWorkspaceServer(client, plan);
    return didInstall;
  };

  const executeRecovery = async (forceInstall: boolean): Promise<void> => {
    if (inFlight) {
      const existing = inFlight;
      await existing.promise;
      if (forceInstall && !existing.didInstall && !deps.isCancelled() && !client.isDisposed()) {
        deps.onStage('installing');
        await client.install({ cwd: '/workspace', omitOptional: true });
        if (!deps.isCancelled()) {
          await deps.startWorkspaceServer(client);
        }
      }
      return;
    }

    const entry = {
      didInstall: false,
      promise: Promise.resolve(),
    };
    entry.promise = (async () => {
      try {
        entry.didInstall = await runRecovery(forceInstall);
      } finally {
        if (inFlight === entry) {
          inFlight = null;
        }
      }
    })();
    inFlight = entry;
    await entry.promise;
  };

  const recover = async (options?: { forceInstall?: boolean }): Promise<void> => {
    autoRecoveryAttempts = 0;
    await executeRecovery(options?.forceInstall === true);
  };

  const recoverAuto = async (): Promise<boolean> => {
    if (inFlight) {
      await inFlight.promise;
      return true;
    }
    if (autoRecoveryAttempts >= maxAutoRecoveries) {
      return false;
    }
    autoRecoveryAttempts += 1;
    await executeRecovery(false);
    return true;
  };

  const restartOrRecover = async (options?: {
    flushPendingWrite?: () => Promise<void>;
  }): Promise<void> => {
    autoRecoveryAttempts = 0;
    if (inFlight) {
      await inFlight.promise;
      return;
    }
    if (!(await client.isContainerAlive())) {
      await executeRecovery(false);
      return;
    }
    try {
      if (options?.flushPendingWrite) {
        await options.flushPendingWrite();
      }
      await deps.startWorkspaceServer(client);
    } catch (error) {
      if (isRecoverableContainerClosedError(error)) {
        await executeRecovery(false);
        return;
      }
      throw error;
    }
  };

  return {
    isRecovering: () => inFlight !== null,
    markHealthy: () => {
      autoRecoveryAttempts = 0;
    },
    recoverAuto,
    recover,
    restartOrRecover,
  };
}
