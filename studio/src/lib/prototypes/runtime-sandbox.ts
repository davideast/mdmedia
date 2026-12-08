/**
 * Host-side `@inbrowser/sandbox` adapter wrapping `PrototypeRuntimeClient`
 * (`@inbrowser/node` `BrowserContainer`).
 *
 * Provides:
 * - Standard sandbox tools (`read`, `write`, `edit`, `ls`, `grep`, `find`, `bash`)
 *   automatically skipping `node_modules/`, `.vite/`, and `.git/` during walks
 * - Lossless UTF-8 + binary diff-applied `/workspace` checkpoints (`snapshot` / `restore`)
 *   so restoring any version triggers instant Vite Fast Refresh without killing
 *   the running dev server or corrupting binary assets
 * - `install_packages` (add + remove + failure rollback) and `read_preview_diagnostics`
 *   (with HMR settle window) for self-healing in-browser React builds
 */

import type { PageDriver } from '@inbrowser/driver';
import { createDriverTools } from '@inbrowser/driver/tools';
import {
  createSandbox,
  standardSandboxTools,
  type Sandbox,
  type SandboxDirent,
  type SandboxFileEvent,
  type SandboxFileSystem,
  type SandboxFileSystemPromises,
  type SandboxRunResult,
  type SandboxRuntime,
  type SandboxSnapshot,
  type SandboxSnapshotEntry,
  type SandboxStats,
  type SandboxTool,
} from '@inbrowser/sandbox';
import { formatDriverDiagnosticsForPreview } from './preview-driver';
import { createPracticeTools, type PracticePreviewBridge } from './practice-bridge';
import type {
  PrototypeFsChangePayload,
  PrototypeOutputPayload,
  PrototypeProcessExitPayload,
  WorkspaceFileEntry,
} from './protocol';
import {
  ensurePreviewErrorBridgeInHtml,
  stripPreviewErrorBridgeFromHtml,
} from './starter-template';

const IGNORED_ROOT_ENTRIES = new Set(['node_modules', '.vite', '.git']);
const MAX_CAPTURE_CHARS = 32_000;
const BINARY_CONTENT_PREFIX = '__base64__:';
const ESCAPED_TEXT_PREFIX = '__utf8__:';
const DEFAULT_DIAGNOSTICS_SETTLE_MS = 350;
export const SHELL_COMMAND_NOT_FOUND_EXIT_CODE = 127;

export interface PrototypeRuntimeSandboxPort {
  readFile(path: string): Promise<string>;
  readFileBytes(path: string): Promise<Uint8Array>;
  writeFile(
    path: string,
    data: string | Uint8Array,
    options?: { createParents?: boolean },
  ): Promise<void>;
  readdir(path: string): Promise<string[]>;
  stat(path: string): Promise<{ type: 'file' | 'directory'; size: number }>;
  lstat(path: string): Promise<{ type: 'file' | 'directory'; size: number }>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  listFiles(rootDir?: string): Promise<WorkspaceFileEntry[]>;
  install(options?: { cwd?: string; omitOptional?: boolean }): Promise<void>;
  spawn(
    command: 'node' | 'sh',
    args: string[],
    options?: { cwd?: string; env?: Record<string, string> },
  ): Promise<{ pid: number }>;
  kill(pid?: number): Promise<void>;
  onOutput(listener: (event: PrototypeOutputPayload) => void): () => void;
  onProcessExit(listener: (event: PrototypeProcessExitPayload) => void): () => void;
  onFsChange?: (listener: (event: PrototypeFsChangePayload) => void) => () => void;
}

export interface PreviewDiagnosticsSnapshot {
  containerErrors: string[];
  previewErrors: string[];
}

export interface ResolvedWorkspaceLockfile {
  packageJson: Record<string, unknown>;
  packageLockJson: string;
}

export interface WorkspaceMutationMeta {
  serverAlreadyRestarted?: boolean;
}

export interface CreatePrototypeRuntimeSandboxOptions {
  id?: string;
  cwd?: string;
  diagnosticsSettleMs?: number;
  previewDriver?: PageDriver;
  practiceBridge?: PracticePreviewBridge;
  allowDriverEval?: boolean;
  getPreviewDiagnostics?: () => PreviewDiagnosticsSnapshot;
  resolveLockfile?: (input: {
    packageJson: Record<string, unknown>;
    packageLockJson: string | null;
    signal?: AbortSignal;
  }) => Promise<ResolvedWorkspaceLockfile>;
  onBeforeWorkspaceMutate?: () => void;
  onPackagesInstalled?: () => Promise<void> | void;
  onWorkspaceMutated?: (
    mutatedPaths?: ReadonlyArray<string>,
    meta?: WorkspaceMutationMeta,
  ) => Promise<void> | void;
}

async function drainActiveDriverDiagnostics(
  driver: PageDriver | undefined,
  signal?: AbortSignal,
): Promise<string[]> {
  if (!driver || signal?.aborted) return [];
  const candidate = driver as {
    isConnected?: () => boolean;
    drainDiagnostics?: (s?: AbortSignal) => Promise<string[]>;
  };
  if (typeof candidate.drainDiagnostics === 'function') {
    return candidate.drainDiagnostics(signal);
  }
  if (typeof candidate.isConnected === 'function' && !candidate.isConnected()) {
    return [];
  }
  try {
    const snap = await driver.observe(signal ? { signal } : undefined);
    return formatDriverDiagnosticsForPreview(snap.diagnostics);
  } catch {
    return [];
  }
}

function mergePreviewDiagnosticStrings(
  base: PreviewDiagnosticsSnapshot,
  extraPreviewErrors: readonly string[],
): PreviewDiagnosticsSnapshot {
  if (extraPreviewErrors.length === 0) return base;
  const merged = [...base.previewErrors];
  for (const item of extraPreviewErrors) {
    if (!merged.includes(item)) {
      merged.push(item);
    }
  }
  return {
    containerErrors: [...base.containerErrors],
    previewErrors: merged,
  };
}

function toSandboxStats(raw: { type: 'file' | 'directory'; size: number }): SandboxStats {
  return {
    type: raw.type,
    size: raw.size,
    mtimeMs: 0,
    ctimeMs: 0,
    isFile: () => raw.type === 'file',
    isDirectory: () => raw.type === 'directory',
  };
}

function normalizePosix(p: string): string {
  const clean = p.replace(/\/+/g, '/').replace(/\/$/, '');
  return clean || '/';
}

function joinPosix(dir: string, name: string): string {
  const cleanDir = normalizePosix(dir);
  return cleanDir === '/' ? `/${name}` : `${cleanDir}/${name}`;
}

function toWorkspaceRelative(root: string, targetPath: string): string {
  const norm = normalizePosix(targetPath);
  const prefix = root === '/' ? '/' : `${root}/`;
  return norm.startsWith(prefix) ? norm.slice(prefix.length) : norm.replace(/^\/+/, '');
}

function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function base64ToUint8(encoded: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(encoded, 'base64'));
  }
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function encodeSnapshotFileBytes(bytes: Uint8Array): string {
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (decoded.startsWith(BINARY_CONTENT_PREFIX) || decoded.startsWith(ESCAPED_TEXT_PREFIX)) {
      return `${ESCAPED_TEXT_PREFIX}${decoded}`;
    }
    return decoded;
  } catch {
    return `${BINARY_CONTENT_PREFIX}${uint8ToBase64(bytes)}`;
  }
}

function decodeSnapshotFileContent(content: string): { kind: 'text'; text: string } | { kind: 'bytes'; bytes: Uint8Array } {
  if (content.startsWith(BINARY_CONTENT_PREFIX)) {
    return {
      kind: 'bytes',
      bytes: base64ToUint8(content.slice(BINARY_CONTENT_PREFIX.length)),
    };
  }
  if (content.startsWith(ESCAPED_TEXT_PREFIX)) {
    return {
      kind: 'text',
      text: content.slice(ESCAPED_TEXT_PREFIX.length),
    };
  }
  return { kind: 'text', text: content };
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function parsePackageSpecifier(raw: string): { name: string; version: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('@')) {
    const secondAt = trimmed.indexOf('@', 1);
    if (secondAt === -1) {
      return { name: trimmed, version: 'latest' };
    }
    return {
      name: trimmed.slice(0, secondAt),
      version: trimmed.slice(secondAt + 1) || 'latest',
    };
  }
  const at = trimmed.indexOf('@');
  if (at === -1) {
    return { name: trimmed, version: 'latest' };
  }
  return {
    name: trimmed.slice(0, at),
    version: trimmed.slice(at + 1) || 'latest',
  };
}

function parsePackageNameOnly(raw: string): string | null {
  const spec = parsePackageSpecifier(raw);
  return spec ? spec.name : null;
}

function findEditTargetSpan(
  source: string,
  oldText: string,
): { start: number; end: number } | null {
  const exactIdx = source.indexOf(oldText);
  if (exactIdx !== -1) {
    return { start: exactIdx, end: exactIdx + oldText.length };
  }

  // Fallback: match line-by-line ignoring `\r` and trailing horizontal whitespace when unique
  const needleLines = oldText.replace(/\r\n/g, '\n').split('\n').map((l) => l.trimEnd());
  if (needleLines.length === 0) return null;

  const sourceLineSpans: Array<{ rawStart: number; rawEnd: number; trimmedEnd: string }> = [];
  let cursor = 0;
  while (cursor <= source.length) {
    const nl = source.indexOf('\n', cursor);
    const lineEnd = nl === -1 ? source.length : nl;
    const rawLine = source.slice(cursor, lineEnd).replace(/\r$/, '');
    sourceLineSpans.push({
      rawStart: cursor,
      rawEnd: lineEnd,
      trimmedEnd: rawLine.trimEnd(),
    });
    if (nl === -1) break;
    cursor = nl + 1;
  }

  let matchSpan: { start: number; end: number } | null = null;
  for (let i = 0; i + needleLines.length <= sourceLineSpans.length; i++) {
    let allMatch = true;
    for (let j = 0; j < needleLines.length; j++) {
      if (sourceLineSpans[i + j]!.trimmedEnd !== needleLines[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      if (matchSpan !== null) {
        // Ambiguous multiple matches -> refuse fallback
        return null;
      }
      matchSpan = {
        start: sourceLineSpans[i]!.rawStart,
        end: sourceLineSpans[i + needleLines.length - 1]!.rawEnd,
      };
    }
  }
  return matchSpan;
}

function resolveWorkspaceTargetPath(root: string, rawPath: string): {
  absPath: string;
  relPath: string;
} {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('Target path must be a non-empty string.');
  }
  const combined = trimmed.startsWith('/') ? trimmed : `${root}/${trimmed}`;
  const segments = combined.split('/');
  const resolvedSegments: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      resolvedSegments.pop();
    } else {
      resolvedSegments.push(seg);
    }
  }
  const absPath = `/${resolvedSegments.join('/')}`;
  const rootPrefix = root === '/' ? '/' : `${root}/`;
  if (absPath !== root && !absPath.startsWith(rootPrefix)) {
    throw new Error(`Path "${rawPath}" escapes workspace root (${root}).`);
  }
  if (absPath === root) {
    throw new Error(`Path "${rawPath}" points to the workspace root directory.`);
  }
  const relPath = absPath.slice(rootPrefix.length);
  const topSegment = relPath.split('/')[0] ?? '';
  if (IGNORED_ROOT_ENTRIES.has(topSegment)) {
    throw new Error(`Path "${relPath}" is managed by the runtime and cannot be modified directly.`);
  }
  if (relPath === 'package-lock.json') {
    throw new Error('package-lock.json is synchronized automatically via package tools.');
  }
  return { absPath, relPath };
}

function versionsMatchInstalled(
  requestedVersion: string,
  manifestRange: string | undefined,
  installedVersion: string | undefined,
): boolean {
  if (!manifestRange) return false;
  if (
    requestedVersion === 'latest' ||
    requestedVersion === '*' ||
    requestedVersion === manifestRange ||
    (installedVersion !== undefined && requestedVersion === installedVersion)
  ) {
    return true;
  }
  const cleanRequested = requestedVersion.replace(/^[\^~]/, '');
  const cleanManifest = manifestRange.replace(/^[\^~]/, '');
  if (cleanRequested === cleanManifest) return true;
  if (installedVersion && cleanRequested === installedVersion) return true;
  return false;
}

async function areRequestedPackagesAlreadyInstalled(
  port: PrototypeRuntimeSandboxPort,
  root: string,
  pkgJson: Record<string, unknown>,
  addDeps: ReadonlyArray<{ name: string; version: string }>,
  addDevDeps: ReadonlyArray<{ name: string; version: string }>,
  removeNames: ReadonlyArray<string>,
): Promise<boolean> {
  if (removeNames.length > 0) return false;
  const allRequested = [...addDeps, ...addDevDeps];
  if (allRequested.length === 0) return true;

  const deps =
    pkgJson.dependencies && typeof pkgJson.dependencies === 'object'
      ? (pkgJson.dependencies as Record<string, string>)
      : {};
  const devDeps =
    pkgJson.devDependencies && typeof pkgJson.devDependencies === 'object'
      ? (pkgJson.devDependencies as Record<string, string>)
      : {};

  for (const spec of allRequested) {
    const manifestRange = deps[spec.name] ?? devDeps[spec.name];
    if (!manifestRange) return false;
    try {
      const installedPkgRaw = await port.readFile(
        `${root}/node_modules/${spec.name}/package.json`,
      );
      const installedPkg = JSON.parse(installedPkgRaw) as { version?: string };
      if (!versionsMatchInstalled(spec.version, manifestRange, installedPkg.version)) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function cleanBinSymlinksBeforeInstall(
  port: PrototypeRuntimeSandboxPort,
  root: string,
  lockRaw: string | null,
): Promise<void> {
  const binDirs = new Set<string>([`${root}/node_modules/.bin`]);
  if (lockRaw) {
    try {
      const parsed = JSON.parse(lockRaw) as {
        packages?: Record<string, { bin?: unknown }>;
      };
      for (const [pkgKey, entry] of Object.entries(parsed.packages ?? {})) {
        if (!pkgKey || !entry?.bin) continue;
        const marker = 'node_modules/';
        const lastIdx = pkgKey.lastIndexOf(marker);
        if (lastIdx !== -1) {
          const modulesPrefix = pkgKey.slice(0, lastIdx + marker.length);
          binDirs.add(`${root}/${modulesPrefix}.bin`);
        }
      }
    } catch {
      // Ignore malformed lockfile; port.install will surface a structured error.
    }
  }
  for (const binDir of binDirs) {
    await port.rm(binDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

interface PackageMutationResult {
  ok: boolean;
  skipped?: boolean;
  summary: string;
  installed: Array<{ name: string; version: string }>;
  removed: string[];
}

async function executePackageMutation(
  port: PrototypeRuntimeSandboxPort,
  root: string,
  options: CreatePrototypeRuntimeSandboxOptions,
  markMutated: () => void,
  params: {
    addDeps: ReadonlyArray<{ name: string; version: string }>;
    addDevDeps: ReadonlyArray<{ name: string; version: string }>;
    removeNames: ReadonlyArray<string>;
    signal?: AbortSignal;
    notifyWorkspaceMutated?: boolean;
  },
): Promise<PackageMutationResult> {
  const pkgPath = `${root}/package.json`;
  const lockPath = `${root}/package-lock.json`;
  const originalPkgRaw = await port.readFile(pkgPath);
  const originalLockRaw = await port.readFile(lockPath).catch(() => null);
  const pkgJson = JSON.parse(originalPkgRaw) as Record<string, unknown>;

  if (
    await areRequestedPackagesAlreadyInstalled(
      port,
      root,
      pkgJson,
      params.addDeps,
      params.addDevDeps,
      params.removeNames,
    )
  ) {
    const existingDeps = {
      ...((pkgJson.devDependencies as Record<string, string> | undefined) ?? {}),
      ...((pkgJson.dependencies as Record<string, string> | undefined) ?? {}),
    };
    const alreadyInstalled = [...params.addDeps, ...params.addDevDeps].map((s) => ({
      name: s.name,
      version: existingDeps[s.name] ?? s.version,
    }));
    return {
      ok: true,
      skipped: true,
      summary:
        alreadyInstalled.length > 0
          ? `Already installed: ${alreadyInstalled.map((s) => `${s.name}@${s.version}`).join(', ')}`
          : 'No package changes requested',
      installed: alreadyInstalled,
      removed: [],
    };
  }

  const deps =
    pkgJson.dependencies && typeof pkgJson.dependencies === 'object'
      ? { ...(pkgJson.dependencies as Record<string, string>) }
      : {};
  const devDeps =
    pkgJson.devDependencies && typeof pkgJson.devDependencies === 'object'
      ? { ...(pkgJson.devDependencies as Record<string, string>) }
      : {};
  const optDeps =
    pkgJson.optionalDependencies && typeof pkgJson.optionalDependencies === 'object'
      ? { ...(pkgJson.optionalDependencies as Record<string, string>) }
      : {};

  for (const name of params.removeNames) {
    delete deps[name];
    delete devDeps[name];
    delete optDeps[name];
  }

  for (const spec of params.addDeps) {
    deps[spec.name] = spec.version;
  }
  for (const spec of params.addDevDeps) {
    devDeps[spec.name] = spec.version;
  }

  pkgJson.dependencies = deps;
  pkgJson.devDependencies = devDeps;
  if (pkgJson.optionalDependencies !== undefined) {
    pkgJson.optionalDependencies = optDeps;
  }

  const rollbackManifests = async () => {
    await port.writeFile(pkgPath, originalPkgRaw, { createParents: true }).catch(() => undefined);
    if (originalLockRaw !== null) {
      await port
        .writeFile(lockPath, originalLockRaw, { createParents: true })
        .catch(() => undefined);
    } else {
      await port.rm(lockPath, { force: true }).catch(() => undefined);
    }
  };

  let finalPkgJson: Record<string, unknown> = pkgJson;
  let activeLockRaw: string | null = originalLockRaw;
  try {
    const totalDirectDeps =
      Object.keys(deps).length + Object.keys(devDeps).length + Object.keys(optDeps).length;

    if (options.resolveLockfile) {
      if (totalDirectDeps === 0) {
        const pkgName =
          typeof pkgJson.name === 'string' && pkgJson.name.trim()
            ? pkgJson.name.trim()
            : 'studio-prototype';
        const emptyLock = {
          name: pkgName,
          lockfileVersion: 3,
          requires: true,
          packages: {
            '': {
              name: pkgName,
              dependencies: {},
              devDependencies: {},
            },
          },
        };
        activeLockRaw = `${JSON.stringify(emptyLock, null, 2)}\n`;
        await port.writeFile(pkgPath, `${JSON.stringify(pkgJson, null, 2)}\n`, {
          createParents: true,
        });
        await port.writeFile(lockPath, activeLockRaw, {
          createParents: true,
        });
      } else {
        const resolved = await options.resolveLockfile({
          packageJson: pkgJson,
          packageLockJson: originalLockRaw,
          signal: params.signal,
        });
        finalPkgJson = resolved.packageJson;
        activeLockRaw = resolved.packageLockJson;
        await port.writeFile(pkgPath, `${JSON.stringify(finalPkgJson, null, 2)}\n`, {
          createParents: true,
        });
        await port.writeFile(lockPath, activeLockRaw, {
          createParents: true,
        });
      }
    } else {
      await port.writeFile(pkgPath, `${JSON.stringify(pkgJson, null, 2)}\n`, {
        createParents: true,
      });
    }

    await cleanBinSymlinksBeforeInstall(port, root, activeLockRaw);
    await port.install({ cwd: root, omitOptional: true });
  } catch (err) {
    await rollbackManifests();
    return {
      ok: false,
      summary: `Package install failed and workspace manifests were rolled back: ${
        err instanceof Error ? err.message : String(err)
      }`,
      installed: [],
      removed: [],
    };
  }

  markMutated();
  await options.onPackagesInstalled?.();
  if (params.notifyWorkspaceMutated !== false) {
    await options.onWorkspaceMutated?.(['package.json'], { serverAlreadyRestarted: true });
  }

  const finalDeps = (finalPkgJson.dependencies ?? {}) as Record<string, string>;
  const finalDevDeps = (finalPkgJson.devDependencies ?? {}) as Record<string, string>;
  const installedSpecs = [
    ...params.addDeps.map((s) => ({
      name: s.name,
      version: finalDeps[s.name] ?? s.version,
    })),
    ...params.addDevDeps.map((s) => ({
      name: s.name,
      version: finalDevDeps[s.name] ?? s.version,
    })),
  ];

  const parts: string[] = [];
  if (installedSpecs.length > 0) {
    parts.push(`Installed ${installedSpecs.map((s) => `${s.name}@${s.version}`).join(', ')}`);
  }
  if (params.removeNames.length > 0) {
    parts.push(`Removed ${params.removeNames.join(', ')}`);
  }
  return {
    ok: true,
    summary: parts.join('; '),
    installed: installedSpecs,
    removed: [...params.removeNames],
  };
}

export async function diffApplySandboxSnapshot(
  port: PrototypeRuntimeSandboxPort,
  snapshot: SandboxSnapshot,
): Promise<{ written: number; deleted: number }> {
  const root = normalizePosix(snapshot.root || '/workspace');
  const currentEntries = await port.listFiles(root);
  const currentFilePaths = new Set(
    currentEntries.filter((e) => e.type === 'file').map((e) => normalizePosix(e.path)),
  );
  const currentDirPaths = currentEntries
    .filter((e) => e.type === 'directory')
    .map((e) => normalizePosix(e.path));

  const desiredFiles = new Map<string, string>();
  const desiredDirs = new Set<string>([root]);
  for (const entry of snapshot.entries) {
    const norm = normalizePosix(entry.path);
    if (entry.type === 'directory') {
      desiredDirs.add(norm);
    } else if (entry.type === 'file' && typeof entry.content === 'string') {
      desiredFiles.set(norm, entry.content);
      let parent = norm.slice(0, norm.lastIndexOf('/')) || '/';
      while (parent.startsWith(root) && parent !== root) {
        desiredDirs.add(parent);
        parent = parent.slice(0, parent.lastIndexOf('/')) || '/';
      }
    }
  }

  let deleted = 0;
  for (const existingPath of currentFilePaths) {
    if (!desiredFiles.has(existingPath)) {
      await port.rm(existingPath, { force: true });
      deleted++;
    }
  }

  // Remove stale directories created in later turns (deepest paths first)
  const staleDirs = currentDirPaths
    .filter((dirPath) => dirPath !== root && !desiredDirs.has(dirPath))
    .sort((a, b) => b.length - a.length);
  for (const staleDir of staleDirs) {
    await port.rm(staleDir, { recursive: true, force: true }).catch(() => undefined);
  }

  // Ensure any explicit empty directories in the checkpoint exist
  for (const dirPath of [...desiredDirs].sort((a, b) => a.length - b.length)) {
    if (dirPath !== root && !currentDirPaths.includes(dirPath)) {
      await port.mkdir(dirPath, { recursive: true }).catch(() => undefined);
    }
  }

  let written = 0;
  for (const [targetPath, rawEncoded] of desiredFiles) {
    const decoded = decodeSnapshotFileContent(rawEncoded);
    let unchanged = false;
    if (currentFilePaths.has(targetPath)) {
      try {
        if (decoded.kind === 'bytes') {
          const existingBytes = await port.readFileBytes(targetPath);
          unchanged = bytesEqual(existingBytes, decoded.bytes);
        } else {
          const existingContent = await port.readFile(targetPath);
          unchanged = existingContent === decoded.text;
        }
      } catch {
        unchanged = false;
      }
    }
    if (!unchanged) {
      await port.writeFile(
        targetPath,
        decoded.kind === 'bytes' ? decoded.bytes : decoded.text,
        { createParents: true },
      );
      written++;
    }
  }

  return { written, deleted };
}

function buildInstallPackagesTool(
  port: PrototypeRuntimeSandboxPort,
  root: string,
  options: CreatePrototypeRuntimeSandboxOptions,
  markMutated: () => void,
): SandboxTool {
  return {
    name: 'install_packages',
    description:
      'Add or remove npm packages in /workspace/package.json (for example packages: ["canvas-confetti@^1.9.3"] or remove: ["canvas-confetti"]) and synchronize node_modules inside the live browser container.',
    parameters: {
      type: 'object',
      properties: {
        packages: {
          type: 'array',
          description: 'Package specifiers to install, such as "canvas-confetti@^1.9.3".',
          items: { type: 'string' },
        },
        remove: {
          type: 'array',
          description: 'Package names to uninstall from dependencies and devDependencies.',
          items: { type: 'string' },
        },
        dev: {
          type: 'boolean',
          description: 'When true, adds installed packages to devDependencies instead of dependencies.',
        },
      },
    },
    async execute(rawArgs, context) {
      const args = (rawArgs ?? {}) as {
        packages?: unknown;
        remove?: unknown;
        dev?: boolean;
      };
      const parsedSpecs = Array.isArray(args.packages)
        ? args.packages
            .filter((item): item is string => typeof item === 'string')
            .map(parsePackageSpecifier)
            .filter((item): item is { name: string; version: string } => Boolean(item))
        : [];
      const removeNames = Array.isArray(args.remove)
        ? args.remove
            .filter((item): item is string => typeof item === 'string')
            .map(parsePackageNameOnly)
            .filter((item): item is string => Boolean(item))
        : [];

      if (parsedSpecs.length === 0 && removeNames.length === 0) {
        return {
          ok: false,
          summary: 'Provide at least one package in `packages` or `remove`.',
        };
      }

      const result = await executePackageMutation(port, root, options, markMutated, {
        addDeps: args.dev ? [] : parsedSpecs,
        addDevDeps: args.dev ? parsedSpecs : [],
        removeNames,
        signal: context?.signal,
      });

      if (!result.ok) {
        return {
          ok: false,
          summary: result.summary,
        };
      }

      return {
        ok: true,
        summary: result.summary,
        data: {
          installed: result.installed,
          removed: result.removed,
          ...(result.skipped ? { skipped: true } : {}),
        },
      };
    },
  };
}

function buildApplyWorkspaceChangesTool(
  port: PrototypeRuntimeSandboxPort,
  root: string,
  sandboxFs: SandboxFileSystem,
  options: CreatePrototypeRuntimeSandboxOptions,
  markMutated: () => void,
): SandboxTool {
  const settleWindowMs = options.diagnosticsSettleMs ?? DEFAULT_DIAGNOSTICS_SETTLE_MS;
  return {
    name: 'apply_workspace_changes',
    description:
      'Atomically apply multi-file writes, edits, deletes, and optional npm package changes across /workspace in a single turn with automatic rollback on failure and inline preview diagnostics.',
    parameters: {
      type: 'object',
      properties: {
        packages: {
          type: 'array',
          description: 'Optional runtime npm package specifiers to install if not already present.',
          items: { type: 'string' },
        },
        devPackages: {
          type: 'array',
          description: 'Optional devDependencies npm package specifiers to install if not already present.',
          items: { type: 'string' },
        },
        removePackages: {
          type: 'array',
          description: 'Optional package names to uninstall.',
          items: { type: 'string' },
        },
        writes: {
          type: 'array',
          description: 'Files to create or overwrite with complete contents (paths relative to /workspace).',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Path relative to /workspace, e.g. "src/App.tsx".' },
              content: { type: 'string', description: 'Complete UTF-8 file contents.' },
            },
            required: ['path', 'content'],
          },
        },
        edits: {
          type: 'array',
          description: 'Targeted text replacements in existing files.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Path relative to /workspace.' },
              oldText: { type: 'string', description: 'Exact existing snippet to replace.' },
              newText: { type: 'string', description: 'Replacement snippet.' },
            },
            required: ['path', 'oldText', 'newText'],
          },
        },
        deletes: {
          type: 'array',
          description: 'File or directory paths relative to /workspace to remove.',
          items: { type: 'string' },
        },
      },
    },
    async execute(rawArgs, context) {
      const args = (rawArgs ?? {}) as {
        packages?: unknown;
        devPackages?: unknown;
        removePackages?: unknown;
        writes?: unknown;
        edits?: unknown;
        deletes?: unknown;
      };

      const addDeps = Array.isArray(args.packages)
        ? args.packages
            .filter((item): item is string => typeof item === 'string')
            .map(parsePackageSpecifier)
            .filter((item): item is { name: string; version: string } => Boolean(item))
        : [];
      const addDevDeps = Array.isArray(args.devPackages)
        ? args.devPackages
            .filter((item): item is string => typeof item === 'string')
            .map(parsePackageSpecifier)
            .filter((item): item is { name: string; version: string } => Boolean(item))
        : [];
      const removeNames = Array.isArray(args.removePackages)
        ? args.removePackages
            .filter((item): item is string => typeof item === 'string')
            .map(parsePackageNameOnly)
            .filter((item): item is string => Boolean(item))
        : [];

      let resolvedDeletes: Array<{ absPath: string; relPath: string }> = [];
      let resolvedWrites: Array<{ absPath: string; relPath: string; content: string }> = [];
      let resolvedEdits: Array<{
        absPath: string;
        relPath: string;
        oldText: string;
        newText: string;
      }> = [];

      try {
        if (Array.isArray(args.deletes)) {
          resolvedDeletes = args.deletes.map((raw) => {
            if (typeof raw !== 'string') {
              throw new Error('Each entry in `deletes` must be a path string.');
            }
            return resolveWorkspaceTargetPath(root, raw);
          });
        }
        if (Array.isArray(args.writes)) {
          resolvedWrites = args.writes.map((raw) => {
            const rec = (raw ?? {}) as { path?: unknown; content?: unknown };
            if (typeof rec.path !== 'string' || typeof rec.content !== 'string') {
              throw new Error('Each entry in `writes` requires string `path` and `content`.');
            }
            const target = resolveWorkspaceTargetPath(root, rec.path);
            return {
              ...target,
              content: ensurePreviewErrorBridgeInHtml(target.relPath, rec.content),
            };
          });
        }
        if (Array.isArray(args.edits)) {
          resolvedEdits = args.edits.map((raw) => {
            const rec = (raw ?? {}) as { path?: unknown; oldText?: unknown; newText?: unknown };
            if (
              typeof rec.path !== 'string' ||
              typeof rec.oldText !== 'string' ||
              !rec.oldText ||
              typeof rec.newText !== 'string'
            ) {
              throw new Error(
                'Each entry in `edits` requires non-empty `path`, non-empty `oldText`, and string `newText`.',
              );
            }
            const target = resolveWorkspaceTargetPath(root, rec.path);
            return { ...target, oldText: rec.oldText, newText: rec.newText };
          });
        }
      } catch (validationErr) {
        return {
          ok: false,
          summary:
            validationErr instanceof Error
              ? validationErr.message
              : String(validationErr),
        };
      }

      const hasPackageOps =
        addDeps.length > 0 || addDevDeps.length > 0 || removeNames.length > 0;
      const hasFileOps =
        resolvedDeletes.length > 0 || resolvedWrites.length > 0 || resolvedEdits.length > 0;

      if (!hasPackageOps && !hasFileOps) {
        return {
          ok: false,
          summary:
            'Provide at least one operation in `writes`, `edits`, `deletes`, `packages`, `devPackages`, or `removePackages`.',
        };
      }

      // Pre-validate all `edits` in memory against staged deletes/writes + existing files
      // BEFORE running package resolution or `port.install` so bad snippets fail fast with zero side effects.
      const computedEdits: Array<{ absPath: string; relPath: string; content: string }> = [];
      if (resolvedEdits.length > 0) {
        try {
          const stagedContentByAbsPath = new Map<string, string | null>();
          for (const del of resolvedDeletes) {
            stagedContentByAbsPath.set(del.absPath, null);
          }
          for (const wr of resolvedWrites) {
            stagedContentByAbsPath.set(wr.absPath, wr.content);
          }
          for (const item of resolvedEdits) {
            let currentText: string;
            if (stagedContentByAbsPath.has(item.absPath)) {
              const staged = stagedContentByAbsPath.get(item.absPath);
              if (staged === null || staged === undefined) {
                throw new Error(`ENOENT: ${item.relPath}`);
              }
              currentText = staged;
            } else {
              currentText = await port.readFile(item.absPath);
            }
            let targetSource = currentText;
            let span = findEditTargetSpan(targetSource, item.oldText);
            if (!span && !item.oldText.includes('__mdmediaPreviewErrorBridgeInstalled')) {
              const stripped = stripPreviewErrorBridgeFromHtml(item.relPath, currentText);
              if (stripped !== currentText) {
                span = findEditTargetSpan(stripped, item.oldText);
                if (span) {
                  targetSource = stripped;
                }
              }
            }
            if (!span) {
              throw new Error(`oldText snippet was not found in ${item.relPath}`);
            }
            const updated = ensurePreviewErrorBridgeInHtml(
              item.relPath,
              targetSource.slice(0, span.start) +
                item.newText +
                targetSource.slice(span.end),
            );
            stagedContentByAbsPath.set(item.absPath, updated);
            computedEdits.push({
              absPath: item.absPath,
              relPath: item.relPath,
              content: updated,
            });
          }
        } catch (editValidationErr) {
          return {
            ok: false,
            summary: `Workspace batch failed and changes were rolled back: ${
              editValidationErr instanceof Error
                ? editValidationErr.message
                : String(editValidationErr)
            }`,
          };
        }
      }

      const preSnapshot = await sandboxFs.snapshot(root);
      let pkgMutation: PackageMutationResult | null = null;
      options.onBeforeWorkspaceMutate?.();

      try {
        if (hasPackageOps) {
          pkgMutation = await executePackageMutation(port, root, options, markMutated, {
            addDeps,
            addDevDeps,
            removeNames,
            signal: context?.signal,
            notifyWorkspaceMutated: false,
          });
          if (!pkgMutation.ok) {
            throw new Error(pkgMutation.summary);
          }
        }

        for (const item of resolvedDeletes) {
          await port.rm(item.absPath, { recursive: true, force: true });
        }

        for (const item of resolvedWrites) {
          await port.writeFile(item.absPath, item.content, { createParents: true });
        }

        for (const item of computedEdits) {
          await port.writeFile(item.absPath, item.content, { createParents: true });
        }
      } catch (err) {
        await diffApplySandboxSnapshot(port, preSnapshot).catch(() => undefined);
        if (pkgMutation?.ok && !pkgMutation.skipped) {
          const restoredLockRaw = await port
            .readFile(`${root}/package-lock.json`)
            .catch(() => null);
          await cleanBinSymlinksBeforeInstall(port, root, restoredLockRaw);
          await port.install({ cwd: root, omitOptional: true }).catch(() => undefined);
          await options.onPackagesInstalled?.();
        }
        return {
          ok: false,
          summary: `Workspace batch failed and changes were rolled back: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      }

      const mutatedRelPaths = [
        ...new Set([
          ...(pkgMutation && !pkgMutation.skipped ? ['package.json'] : []),
          ...resolvedDeletes.map((d) => d.relPath),
          ...resolvedWrites.map((w) => w.relPath),
          ...resolvedEdits.map((e) => e.relPath),
        ]),
      ];

      if (hasFileOps || (pkgMutation && !pkgMutation.skipped)) {
        markMutated();
        await options.onWorkspaceMutated?.(mutatedRelPaths, {
          serverAlreadyRestarted: Boolean(pkgMutation && !pkgMutation.skipped),
        });
      }

      if (settleWindowMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, settleWindowMs));
      }
      const driverErrors = await drainActiveDriverDiagnostics(
        options.previewDriver,
        context?.signal,
      );
      const diagnostics = mergePreviewDiagnosticStrings(
        options.getPreviewDiagnostics?.() ?? {
          containerErrors: [],
          previewErrors: [],
        },
        driverErrors,
      );
      const diagCount =
        diagnostics.containerErrors.length + diagnostics.previewErrors.length;

      const summaryParts: string[] = [];
      if (pkgMutation && !pkgMutation.skipped && pkgMutation.summary) {
        summaryParts.push(pkgMutation.summary);
      }
      if (resolvedWrites.length > 0) {
        summaryParts.push(
          `Wrote ${resolvedWrites.map((w) => w.relPath).join(', ')}`,
        );
      }
      if (resolvedEdits.length > 0) {
        summaryParts.push(
          `Edited ${resolvedEdits.map((e) => e.relPath).join(', ')}`,
        );
      }
      if (resolvedDeletes.length > 0) {
        summaryParts.push(
          `Deleted ${resolvedDeletes.map((d) => d.relPath).join(', ')}`,
        );
      }
      summaryParts.push(
        diagCount === 0
          ? 'preview healthy'
          : `${diagCount} preview diagnostic issue(s) detected`,
      );

      return {
        ok: true,
        summary: summaryParts.join('; '),
        data: {
          written: resolvedWrites.map((w) => w.relPath),
          edited: resolvedEdits.map((e) => e.relPath),
          deleted: resolvedDeletes.map((d) => d.relPath),
          installed: pkgMutation?.installed ?? [],
          removed: pkgMutation?.removed ?? [],
          diagnostics,
        },
      };
    },
  };
}

function buildReadPreviewDiagnosticsTool(
  options: CreatePrototypeRuntimeSandboxOptions,
  getLastMutationAt: () => number,
): SandboxTool {
  const settleWindowMs = options.diagnosticsSettleMs ?? DEFAULT_DIAGNOSTICS_SETTLE_MS;
  return {
    name: 'read_preview_diagnostics',
    description:
      'Inspect recent Vite build/HMR errors and uncaught runtime errors from the live preview iframe. Call after editing files to verify the app renders cleanly.',
    parameters: {
      type: 'object',
      properties: {},
    },
    pure: true,
    async execute(_rawArgs, context) {
      const elapsed = Date.now() - getLastMutationAt();
      if (settleWindowMs > 0 && elapsed >= 0 && elapsed < settleWindowMs) {
        await new Promise((resolve) => setTimeout(resolve, settleWindowMs - elapsed));
      }
      const driverErrors = await drainActiveDriverDiagnostics(
        options.previewDriver,
        context?.signal,
      );
      const snapshot = mergePreviewDiagnosticStrings(
        options.getPreviewDiagnostics?.() ?? {
          containerErrors: [],
          previewErrors: [],
        },
        driverErrors,
      );
      const total = snapshot.containerErrors.length + snapshot.previewErrors.length;
      return {
        ok: true,
        summary:
          total === 0
            ? 'Preview healthy (0 build or runtime errors)'
            : `${total} preview diagnostic issue(s) detected`,
        data: snapshot,
      };
    },
  };
}

export function createPrototypeRuntimeSandbox(
  port: PrototypeRuntimeSandboxPort,
  options: CreatePrototypeRuntimeSandboxOptions = {},
): Sandbox {
  const root = normalizePosix(options.cwd ?? '/workspace');
  let lastMutationAt = 0;
  const markMutated = () => {
    lastMutationAt = Date.now();
  };

  const fsPromises = {
    async readFile(path: string, encoding?: 'utf8'): Promise<string | Uint8Array> {
      if (encoding === 'utf8') {
        return port.readFile(path);
      }
      return port.readFileBytes(path);
    },
    async writeFile(path: string, data: string | Uint8Array): Promise<void> {
      options.onBeforeWorkspaceMutate?.();
      const relPath = toWorkspaceRelative(root, path);
      const preparedData =
        typeof data === 'string' ? ensurePreviewErrorBridgeInHtml(relPath, data) : data;
      await port.writeFile(path, preparedData, { createParents: true });
      markMutated();
      await options.onWorkspaceMutated?.([relPath]);
    },
    async mkdir(path: string, mkdirOptions?: { recursive?: boolean }): Promise<void> {
      await port.mkdir(path, { recursive: mkdirOptions?.recursive ?? true });
      markMutated();
    },
    async readdir(
      path: string,
      readdirOptions?: { withFileTypes: true },
    ): Promise<string[] | SandboxDirent[]> {
      const normPath = normalizePosix(path);
      const rawNames = await port.readdir(normPath);
      const filteredNames =
        normPath === root
          ? rawNames.filter((name) => !IGNORED_ROOT_ENTRIES.has(name))
          : rawNames;

      if (!readdirOptions?.withFileTypes) {
        return filteredNames;
      }

      const dirents: SandboxDirent[] = [];
      for (const name of filteredNames) {
        const entryPath = joinPosix(normPath, name);
        try {
          const st = await port.lstat(entryPath);
          const kind = st.type === 'directory' ? 'directory' : 'file';
          dirents.push({
            name,
            path: entryPath,
            type: kind,
            isFile: () => kind === 'file',
            isDirectory: () => kind === 'directory',
          });
        } catch {
          // Entry disappeared concurrently
        }
      }
      return dirents;
    },
    async stat(path: string): Promise<SandboxStats> {
      return toSandboxStats(await port.stat(path));
    },
    async lstat(path: string): Promise<SandboxStats> {
      return toSandboxStats(await port.lstat(path));
    },
    async unlink(path: string): Promise<void> {
      await port.rm(path, { recursive: false, force: true });
      markMutated();
      await options.onWorkspaceMutated?.([toWorkspaceRelative(root, path)]);
    },
    async rmdir(path: string, rmOptions?: { recursive?: boolean }): Promise<void> {
      await port.rm(path, { recursive: rmOptions?.recursive ?? false, force: true });
      markMutated();
      await options.onWorkspaceMutated?.([toWorkspaceRelative(root, path)]);
    },
    async rename(from: string, to: string): Promise<void> {
      await port.rename(from, to);
      markMutated();
      await options.onWorkspaceMutated?.([
        toWorkspaceRelative(root, from),
        toWorkspaceRelative(root, to),
      ]);
    },
  } as SandboxFileSystemPromises;

  const sandboxFs: SandboxFileSystem = {
    root,
    promises: fsPromises,
    ...(port.onFsChange
      ? {
          watch(callback: (event: SandboxFileEvent) => void) {
            return port.onFsChange!((ev) => {
              callback({
                type: ev.eventType === 'rename' ? 'rename' : 'write',
                path: ev.filename ? joinPosix(ev.watchPath, ev.filename) : ev.watchPath,
                timestamp: Date.now(),
              });
            });
          },
        }
      : {}),
    async snapshot(targetRoot = root): Promise<SandboxSnapshot> {
      const normRoot = normalizePosix(targetRoot);
      const workspaceEntries = await port.listFiles(normRoot);
      const entries: SandboxSnapshotEntry[] = [];
      for (const item of workspaceEntries) {
        if (item.type === 'directory') {
          entries.push({ path: normalizePosix(item.path), type: 'directory' });
        } else if (item.type === 'file') {
          try {
            const bytes = await port.readFileBytes(item.path);
            entries.push({
              path: normalizePosix(item.path),
              type: 'file',
              content: encodeSnapshotFileBytes(bytes),
            });
          } catch {
            // Skip unreadable or concurrently removed files
          }
        }
      }
      return {
        root: normRoot,
        entries,
        createdAt: Date.now(),
      };
    },
    async restore(snapshot: SandboxSnapshot): Promise<void> {
      await diffApplySandboxSnapshot(port, snapshot);
      markMutated();
      await options.onWorkspaceMutated?.();
    },
  };

  const runtime: SandboxRuntime = {
    async run(command, runOptions): Promise<SandboxRunResult> {
      const cwd = runOptions?.cwd ? normalizePosix(runOptions.cwd) : root;
      const signal = runOptions?.signal;
      if (signal?.aborted) {
        return {
          stdout: '',
          stderr: 'Command aborted before start.',
          exitCode: 130,
          cwd,
          durationMs: 0,
        };
      }

      const startedAt = Date.now();
      let stdout = '';
      let stderr = '';
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let targetPid: number | null = null;
      let bufferedEvents: PrototypeOutputPayload[] = [];
      const bufferedExits = new Map<number, number>();

      let resolveExit!: (exitCode: number) => void;
      const exitPromise = new Promise<number>((resolve) => {
        resolveExit = resolve;
      });

      const appendOutput = (ev: PrototypeOutputPayload) => {
        if (ev.stream === 'stdout') {
          if (stdout.length < MAX_CAPTURE_CHARS) {
            stdout += ev.text.slice(0, MAX_CAPTURE_CHARS - stdout.length);
          } else {
            stdoutTruncated = true;
          }
        } else if (stderr.length < MAX_CAPTURE_CHARS) {
          stderr += ev.text.slice(0, MAX_CAPTURE_CHARS - stderr.length);
        } else {
          stderrTruncated = true;
        }
      };

      const unsubOut = port.onOutput((ev) => {
        if (targetPid === null) {
          bufferedEvents.push(ev);
          return;
        }
        if (ev.pid === targetPid) appendOutput(ev);
      });

      const unsubExit = port.onProcessExit((ev) => {
        if (targetPid === null) {
          bufferedExits.set(ev.pid, ev.exitCode);
          return;
        }
        if (ev.pid === targetPid) resolveExit(ev.exitCode);
      });

      const onAbort = () => {
        if (targetPid !== null) {
          void port.kill(targetPid).catch(() => undefined);
        }
        resolveExit(130);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      try {
        const spawned = await port.spawn('sh', ['-c', command], {
          cwd,
          env: {
            PATH: `${root}/node_modules/.bin:/bin`,
            HOME: root,
            NO_COLOR: '1',
          },
        });
        targetPid = spawned.pid;
        for (const ev of bufferedEvents) {
          if (ev.pid === targetPid) appendOutput(ev);
        }
        bufferedEvents = [];
        if (signal?.aborted) {
          void port.kill(targetPid).catch(() => undefined);
          return {
            stdout,
            stderr: stderr || 'Command aborted.',
            exitCode: 130,
            cwd,
            durationMs: Date.now() - startedAt,
          };
        }
        const earlyExit = bufferedExits.get(targetPid);
        const exitCode = earlyExit !== undefined ? earlyExit : await exitPromise;
        if (exitCode !== SHELL_COMMAND_NOT_FOUND_EXIT_CODE) {
          markMutated();
        }
        return {
          stdout,
          stderr,
          exitCode,
          cwd,
          durationMs: Date.now() - startedAt,
          ...(stdoutTruncated ? { stdoutTruncated: true } : {}),
          ...(stderrTruncated ? { stderrTruncated: true } : {}),
        };
      } finally {
        signal?.removeEventListener('abort', onAbort);
        unsubOut();
        unsubExit();
      }
    },
  };

  const coreTools = standardSandboxTools().filter((tool) =>
    ['read', 'write', 'edit', 'ls', 'grep', 'find', 'bash'].includes(tool.name),
  );
  const driverTools: SandboxTool[] = options.previewDriver
    ? createDriverTools(
        options.previewDriver,
        options.allowDriverEval ? { allowEval: true } : undefined,
      )
    : [];
  const practiceTools: SandboxTool[] = options.practiceBridge
    ? createPracticeTools(options.practiceBridge)
    : [];
  const customTools: SandboxTool[] = [
    buildApplyWorkspaceChangesTool(port, root, sandboxFs, options, markMutated),
    buildInstallPackagesTool(port, root, options, markMutated),
    buildReadPreviewDiagnosticsTool(options, () => lastMutationAt),
    ...driverTools,
    ...practiceTools,
  ];

  return createSandbox({
    id: options.id ?? 'studio-prototype-sandbox',
    cwd: root,
    capabilities: {
      fs: true,
      shell: true,
      git: false,
      preview: true,
      packages: true,
      persistentStorage: true,
      syncFs: false,
    },
    fs: sandboxFs,
    runtime,
    tools: [...coreTools, ...customTools],
  });
}
