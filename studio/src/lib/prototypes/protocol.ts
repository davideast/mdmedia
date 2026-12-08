import type { ModelEvent } from '@inbrowser/model';
import type { FilesystemSnapshot, SnapshotEntry } from '@inbrowser/node';
import type { ChatEffortLevel, ChatModelName } from '../chat/types';

export type { FilesystemSnapshot, SnapshotEntry };

export interface PrototypeModelStepMeta {
  resolvedModel: ChatModelName;
  resolvedEffort: ChatEffortLevel;
  fallbackFrom?: ChatModelName;
}

export interface PrototypeModelSseEnvelope {
  event: ModelEvent;
  interactionId?: string | null;
  meta?: PrototypeModelStepMeta;
}

export const PROTOTYPE_RPC_CHANNEL = 'mdmedia.prototype-runtime' as const;
export const PROTOTYPE_RPC_VERSION = 1 as const;
export const SNAPSHOT_BINARY_MAGIC = 'MDMSNAP1';
export const MAX_PERSISTED_SNAPSHOT_BYTES = 16 * 1024 * 1024;
export const MAX_PERSISTED_SNAPSHOT_ENTRIES = 10_000;

export const DEFAULT_TRANSIENT_PREFIXES = [
  '/workspace/node_modules',
  '/workspace/.vite',
  '/tmp',
] as const;

const FORBIDDEN_SECRET_PATTERNS = [
  /^GEMINI_API_KEY$/i,
  /^GOOGLE_API_KEY$/i,
  /^ELEVENLABS_API_KEY$/i,
  /^FIREBASE_/i,
  /^NEXT_PUBLIC_FIREBASE_/i,
  /^MDMEDIA_.*SECRET/i,
  /^GOOGLE_APPLICATION_CREDENTIALS$/i,
];

export type PrototypePreviewMode = 'origin' | 'prefix';

export type PrototypeRpcMethod =
  | 'ping'
  | 'boot'
  | 'mount'
  | 'install'
  | 'readFile'
  | 'writeFile'
  | 'readdir'
  | 'stat'
  | 'lstat'
  | 'mkdir'
  | 'rm'
  | 'rename'
  | 'listFiles'
  | 'watch'
  | 'unwatch'
  | 'spawn'
  | 'kill'
  | 'preview'
  | 'snapshot'
  | 'restore'
  | 'resources'
  | 'teardown';

export interface WorkspaceFileEntry {
  path: string;
  relativePath: string;
  type: 'file' | 'directory';
  size: number;
}

export interface PrototypeRpcRequest {
  channel: typeof PROTOTYPE_RPC_CHANNEL;
  version: typeof PROTOTYPE_RPC_VERSION;
  kind: 'request';
  id: string;
  method: PrototypeRpcMethod;
  params: Record<string, unknown>;
}

export type PrototypeRpcResponse =
  | {
      channel: typeof PROTOTYPE_RPC_CHANNEL;
      version: typeof PROTOTYPE_RPC_VERSION;
      kind: 'response';
      id: string;
      ok: true;
      result: Record<string, unknown>;
    }
  | {
      channel: typeof PROTOTYPE_RPC_CHANNEL;
      version: typeof PROTOTYPE_RPC_VERSION;
      kind: 'response';
      id: string;
      ok: false;
      error: { code: string; message: string };
    };

export type PrototypeOutputPayload = {
  pid: number;
  stream: 'stdout' | 'stderr';
  text: string;
};

export type PrototypeProcessExitPayload = {
  pid: number;
  exitCode: number;
};

export type PrototypeFsChangePayload = {
  watchPath: string;
  eventType: 'rename' | 'change';
  filename: string | null;
};

export type PrototypeReadyPayload = {
  crossOriginIsolated: boolean;
  previewOriginTemplate: string;
};

export type PrototypeRpcEvent =
  | {
      channel: typeof PROTOTYPE_RPC_CHANNEL;
      version: typeof PROTOTYPE_RPC_VERSION;
      kind: 'event';
      event: 'ready';
      payload: PrototypeReadyPayload;
    }
  | {
      channel: typeof PROTOTYPE_RPC_CHANNEL;
      version: typeof PROTOTYPE_RPC_VERSION;
      kind: 'event';
      event: 'output';
      payload: PrototypeOutputPayload;
    }
  | {
      channel: typeof PROTOTYPE_RPC_CHANNEL;
      version: typeof PROTOTYPE_RPC_VERSION;
      kind: 'event';
      event: 'process-exit';
      payload: PrototypeProcessExitPayload;
    }
  | {
      channel: typeof PROTOTYPE_RPC_CHANNEL;
      version: typeof PROTOTYPE_RPC_VERSION;
      kind: 'event';
      event: 'fs-change';
      payload: PrototypeFsChangePayload;
    };

const VALID_METHODS = new Set<string>([
  'ping',
  'boot',
  'mount',
  'install',
  'readFile',
  'writeFile',
  'readdir',
  'stat',
  'lstat',
  'mkdir',
  'rm',
  'rename',
  'listFiles',
  'watch',
  'unwatch',
  'spawn',
  'kill',
  'preview',
  'snapshot',
  'restore',
  'resources',
  'teardown',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isForbiddenGuestEnvKey(key: string): boolean {
  return FORBIDDEN_SECRET_PATTERNS.some((pattern) => pattern.test(key.trim()));
}

/** Strips Studio server/API credentials so they can never enter a browser container. */
export function sanitizeGuestEnv(
  env: Record<string, string | undefined> | undefined,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  if (!env) return sanitized;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (isForbiddenGuestEnvKey(key)) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

export function parseRpcRequest(value: unknown): PrototypeRpcRequest | null {
  if (!isPlainRecord(value)) return null;
  if (
    value.channel !== PROTOTYPE_RPC_CHANNEL ||
    value.version !== PROTOTYPE_RPC_VERSION ||
    value.kind !== 'request' ||
    typeof value.id !== 'string' ||
    !value.id ||
    typeof value.method !== 'string' ||
    !VALID_METHODS.has(value.method) ||
    !isPlainRecord(value.params)
  ) {
    return null;
  }
  return {
    channel: PROTOTYPE_RPC_CHANNEL,
    version: PROTOTYPE_RPC_VERSION,
    kind: 'request',
    id: value.id,
    method: value.method as PrototypeRpcMethod,
    params: value.params,
  };
}

export function parseRpcResponse(value: unknown): PrototypeRpcResponse | null {
  if (!isPlainRecord(value)) return null;
  if (
    value.channel !== PROTOTYPE_RPC_CHANNEL ||
    value.version !== PROTOTYPE_RPC_VERSION ||
    value.kind !== 'response' ||
    typeof value.id !== 'string' ||
    !value.id ||
    typeof value.ok !== 'boolean'
  ) {
    return null;
  }
  if (value.ok) {
    const result = isPlainRecord(value.result) ? value.result : {};
    return {
      channel: PROTOTYPE_RPC_CHANNEL,
      version: PROTOTYPE_RPC_VERSION,
      kind: 'response',
      id: value.id,
      ok: true,
      result,
    };
  }
  if (
    !isPlainRecord(value.error) ||
    typeof value.error.code !== 'string' ||
    typeof value.error.message !== 'string'
  ) {
    return null;
  }
  return {
    channel: PROTOTYPE_RPC_CHANNEL,
    version: PROTOTYPE_RPC_VERSION,
    kind: 'response',
    id: value.id,
    ok: false,
    error: { code: value.error.code, message: value.error.message },
  };
}

export function parseRpcEvent(value: unknown): PrototypeRpcEvent | null {
  if (!isPlainRecord(value)) return null;
  if (
    value.channel !== PROTOTYPE_RPC_CHANNEL ||
    value.version !== PROTOTYPE_RPC_VERSION ||
    value.kind !== 'event' ||
    typeof value.event !== 'string' ||
    !isPlainRecord(value.payload)
  ) {
    return null;
  }
  const p = value.payload;
  switch (value.event) {
    case 'ready':
      if (typeof p.crossOriginIsolated !== 'boolean' || typeof p.previewOriginTemplate !== 'string') {
        return null;
      }
      return {
        channel: PROTOTYPE_RPC_CHANNEL,
        version: PROTOTYPE_RPC_VERSION,
        kind: 'event',
        event: 'ready',
        payload: {
          crossOriginIsolated: p.crossOriginIsolated,
          previewOriginTemplate: p.previewOriginTemplate,
        },
      };
    case 'output':
      if (
        typeof p.pid !== 'number' ||
        (p.stream !== 'stdout' && p.stream !== 'stderr') ||
        typeof p.text !== 'string'
      ) {
        return null;
      }
      return {
        channel: PROTOTYPE_RPC_CHANNEL,
        version: PROTOTYPE_RPC_VERSION,
        kind: 'event',
        event: 'output',
        payload: { pid: p.pid, stream: p.stream, text: p.text },
      };
    case 'process-exit':
      if (typeof p.pid !== 'number' || typeof p.exitCode !== 'number') return null;
      return {
        channel: PROTOTYPE_RPC_CHANNEL,
        version: PROTOTYPE_RPC_VERSION,
        kind: 'event',
        event: 'process-exit',
        payload: { pid: p.pid, exitCode: p.exitCode },
      };
    case 'fs-change':
      if (
        typeof p.watchPath !== 'string' ||
        (p.eventType !== 'rename' && p.eventType !== 'change') ||
        (p.filename !== null && typeof p.filename !== 'string')
      ) {
        return null;
      }
      return {
        channel: PROTOTYPE_RPC_CHANNEL,
        version: PROTOTYPE_RPC_VERSION,
        kind: 'event',
        event: 'fs-change',
        payload: {
          watchPath: p.watchPath,
          eventType: p.eventType,
          filename: p.filename,
        },
      };
    default:
      return null;
  }
}

export function parseFilesystemSnapshot(
  value: unknown,
  maxEntries = MAX_PERSISTED_SNAPSHOT_ENTRIES,
  maxBytes = MAX_PERSISTED_SNAPSHOT_BYTES,
): FilesystemSnapshot {
  if (!isPlainRecord(value) || value.version !== 1 || !Array.isArray(value.entries)) {
    throw new Error('Invalid filesystem snapshot.');
  }
  if (value.entries.length > maxEntries) {
    throw new Error(`Snapshot exceeds maximum entry count (${maxEntries}).`);
  }
  const seen = new Map<string, SnapshotEntry>();
  const entries: SnapshotEntry[] = [];
  let totalBytes = 0;

  for (const raw of value.entries) {
    if (!isPlainRecord(raw) || typeof raw.path !== 'string' || !raw.path.startsWith('/') || raw.path.includes('\0')) {
      throw new Error('Invalid snapshot entry path.');
    }
    const parts = raw.path === '/' ? [] : raw.path.slice(1).split('/');
    if (parts.some((part) => !part || part === '.' || part === '..')) {
      throw new Error(`Non-canonical snapshot path: ${raw.path}`);
    }
    if (seen.has(raw.path)) {
      throw new Error(`Duplicate snapshot path: ${raw.path}`);
    }

    let parsed: SnapshotEntry;
    if (raw.type === 'directory') {
      if (typeof raw.mode !== 'number' || !Number.isInteger(raw.mode) || raw.mode < 0 || raw.mode > 0o7777) {
        throw new Error(`Invalid directory mode for ${raw.path}`);
      }
      parsed = { path: raw.path, type: 'directory', mode: raw.mode };
    } else if (raw.type === 'symlink') {
      if (typeof raw.target !== 'string' || !raw.target || raw.target.includes('\0')) {
        throw new Error(`Invalid symlink target for ${raw.path}`);
      }
      totalBytes += raw.target.length;
      parsed = { path: raw.path, type: 'symlink', target: raw.target };
    } else if (raw.type === 'file') {
      if (typeof raw.mode !== 'number' || !Number.isInteger(raw.mode) || raw.mode < 0 || raw.mode > 0o7777) {
        throw new Error(`Invalid file mode for ${raw.path}`);
      }
      if (!(raw.data instanceof Uint8Array)) {
        throw new Error(`Snapshot file ${raw.path} requires Uint8Array data.`);
      }
      totalBytes += raw.data.byteLength;
      parsed = { path: raw.path, type: 'file', mode: raw.mode, data: new Uint8Array(raw.data) };
    } else {
      throw new Error(`Unsupported snapshot entry type on ${raw.path}`);
    }

    if (totalBytes > maxBytes) {
      throw new Error(`Snapshot exceeds byte limit (${maxBytes} bytes).`);
    }
    seen.set(parsed.path, parsed);
    entries.push(parsed);
  }

  if (seen.get('/')?.type !== 'directory') {
    throw new Error('Snapshot must include the root directory "/".');
  }
  for (const entry of entries) {
    if (entry.path === '/') continue;
    const parent = entry.path.slice(0, entry.path.lastIndexOf('/')) || '/';
    if (seen.get(parent)?.type !== 'directory') {
      throw new Error(`Snapshot entry ${entry.path} is missing parent directory ${parent}.`);
    }
  }
  return { version: 1, entries };
}

/** Excludes installed/cache subtrees (`node_modules`, `.vite`, `/tmp`) for compact persistence. */
export function pruneSnapshot(
  snapshot: FilesystemSnapshot,
  excludePrefixes: readonly string[] = DEFAULT_TRANSIENT_PREFIXES,
): FilesystemSnapshot {
  const normalizedPrefixes = excludePrefixes.map((prefix) =>
    prefix.endsWith('/') && prefix !== '/' ? prefix.slice(0, -1) : prefix,
  );
  const filtered = snapshot.entries.filter(
    (entry) =>
      !normalizedPrefixes.some(
        (prefix) => entry.path === prefix || entry.path.startsWith(`${prefix}/`),
      ),
  );
  if (!filtered.some((entry) => entry.path === '/')) {
    filtered.unshift({ path: '/', type: 'directory', mode: 0o755 });
  }
  return parseFilesystemSnapshot({ version: 1, entries: filtered });
}

interface BinaryManifestItem {
  path: string;
  type: 'directory' | 'file' | 'symlink';
  mode?: number;
  target?: string;
  offset?: number;
  length?: number;
}

/**
 * Encodes a `FilesystemSnapshot` into a compact binary frame:
 *   [8 bytes magic `MDMSNAP1`] [4 bytes uint32BE manifestByteLength] [UTF-8 JSON manifest] [raw file bytes]
 */
export function encodeSnapshotBinary(snapshot: FilesystemSnapshot): Uint8Array {
  const valid = parseFilesystemSnapshot(snapshot);
  const manifestItems: BinaryManifestItem[] = [];
  const chunks: Uint8Array[] = [];
  let offset = 0;

  for (const entry of valid.entries) {
    if (entry.type === 'directory') {
      manifestItems.push({ path: entry.path, type: 'directory', mode: entry.mode });
    } else if (entry.type === 'symlink') {
      manifestItems.push({ path: entry.path, type: 'symlink', target: entry.target });
    } else {
      const length = entry.data.byteLength;
      manifestItems.push({
        path: entry.path,
        type: 'file',
        mode: entry.mode,
        offset,
        length,
      });
      chunks.push(entry.data);
      offset += length;
    }
  }

  const encoder = new TextEncoder();
  const magicBytes = encoder.encode(SNAPSHOT_BINARY_MAGIC);
  const manifestBytes = encoder.encode(JSON.stringify({ version: 1, entries: manifestItems }));
  const totalLength = 8 + 4 + manifestBytes.byteLength + offset;
  const output = new Uint8Array(totalLength);
  output.set(magicBytes, 0);
  new DataView(output.buffer).setUint32(8, manifestBytes.byteLength, false);
  output.set(manifestBytes, 12);

  let cursor = 12 + manifestBytes.byteLength;
  for (const chunk of chunks) {
    output.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return output;
}

export function decodeSnapshotBinary(
  bytes: Uint8Array,
  maxEntries = MAX_PERSISTED_SNAPSHOT_ENTRIES,
  maxBytes = MAX_PERSISTED_SNAPSHOT_BYTES,
): FilesystemSnapshot {
  if (bytes.byteLength < 12) {
    throw new Error('Snapshot frame is truncated.');
  }
  if (bytes.byteLength > maxBytes + 2 * 1024 * 1024) {
    throw new Error('Snapshot frame exceeds maximum size.');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const magic = decoder.decode(bytes.subarray(0, 8));
  if (magic !== SNAPSHOT_BINARY_MAGIC) {
    throw new Error('Unsupported snapshot binary header.');
  }
  const manifestLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(
    8,
    false,
  );
  const payloadOffset = 12 + manifestLength;
  if (manifestLength > 4 * 1024 * 1024 || payloadOffset > bytes.byteLength) {
    throw new Error('Invalid snapshot manifest length.');
  }
  const manifest = JSON.parse(decoder.decode(bytes.subarray(12, payloadOffset))) as {
    version?: unknown;
    entries?: unknown;
  };
  if (manifest?.version !== 1 || !Array.isArray(manifest.entries)) {
    throw new Error('Invalid snapshot manifest payload.');
  }

  const payload = bytes.subarray(payloadOffset);
  const reconstructed: SnapshotEntry[] = manifest.entries.map((raw: unknown) => {
    if (!isPlainRecord(raw) || typeof raw.path !== 'string' || typeof raw.type !== 'string') {
      throw new Error('Malformed snapshot manifest entry.');
    }
    if (raw.type === 'directory') {
      return { path: raw.path, type: 'directory', mode: Number(raw.mode) };
    }
    if (raw.type === 'symlink') {
      return { path: raw.path, type: 'symlink', target: String(raw.target ?? '') };
    }
    if (raw.type === 'file') {
      const start = Number(raw.offset);
      const length = Number(raw.length);
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(length) ||
        start < 0 ||
        length < 0 ||
        start + length > payload.byteLength
      ) {
        throw new Error(`Invalid byte slice for snapshot file ${raw.path}`);
      }
      return {
        path: raw.path,
        type: 'file',
        mode: Number(raw.mode),
        data: payload.slice(start, start + length),
      };
    }
    throw new Error(`Unsupported manifest entry type: ${raw.type}`);
  });

  return parseFilesystemSnapshot({ version: 1, entries: reconstructed }, maxEntries, maxBytes);
}
