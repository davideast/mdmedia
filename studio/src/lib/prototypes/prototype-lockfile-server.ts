import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { PrototypeError } from '../prototype-server';
import { VITE_REACT_PACKAGE_LOCK_JSON } from './vite-react-lockfile';

const MAX_DIRECT_DEPENDENCIES = 64;
const MAX_LOCKFILE_INPUT_BYTES = 4 * 1024 * 1024;
const NPM_LOCKFILE_TIMEOUT_MS = 30_000;
const REGISTRY_MANIFEST_TIMEOUT_MS = 8_000;
const REGISTRY_CHECK_CONCURRENCY = 12;
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const FORBIDDEN_SPECIFIER_PROTOCOL =
  /^(?:file|link|workspace|git|git\+[a-z]+|github|bitbucket|gitlab|http|https|ssh|ftp):/i;
const LIFECYCLE_SCRIPT_NAMES = ['preinstall', 'install', 'postinstall', 'prepare'] as const;

const DEFAULT_BROWSER_WASM_OVERRIDES: Readonly<Record<string, string>> = {
  rollup: 'npm:@rollup/wasm-node@4.63.1',
  esbuild: 'npm:esbuild-wasm@0.28.2',
};

const KNOWN_NATIVE_PACKAGE_GUIDANCE: Readonly<Record<string, string>> = {
  tailwindcss:
    'The `tailwindcss` CLI/PostCSS package pulls transitive dependencies with `prepare` lifecycle scripts (`postcss-selector-parser`) or native binaries unsupported in the browser container. Tailwind utility classes and shadcn theme tokens are ALREADY active in Vite workspaces via `@twind/core` + `@twind/preset-tailwind` in `src/main.tsx`—use Tailwind classes directly without installing `tailwindcss`.',
  '@tailwindcss/vite':
    'Tailwind CSS v4 (@tailwindcss/vite) requires native @tailwindcss/oxide binaries unsupported in the browser container. Tailwind utility classes and shadcn tokens are already pre-installed via `@twind/core` + `@twind/preset-tailwind` in `src/main.tsx`—use Tailwind classes directly without installing `@tailwindcss/vite`.',
  '@tailwindcss/postcss':
    'Tailwind CSS v4 (@tailwindcss/postcss) requires native @tailwindcss/oxide binaries unsupported in the browser container. Tailwind utility classes and shadcn tokens are already pre-installed via `@twind/core` + `@twind/preset-tailwind` in `src/main.tsx`.',
  '@tailwindcss/oxide':
    '@tailwindcss/oxide is a native Rust binary addon unsupported in the browser container. Tailwind utility classes are already active via `@twind/core` + `@twind/preset-tailwind`.',
  'postcss-selector-parser':
    '`postcss-selector-parser` defines an npm `prepare` lifecycle script unsupported by the browser container installer. Use `@twind/core` + `@twind/preset-tailwind` (already pre-installed in Vite workspaces) or standard CSS.',
  lightningcss:
    'lightningcss requires native Rust binaries unsupported in the browser container. Use standard Vite CSS or the pre-installed `@twind/core` runtime instead.',
  'better-sqlite3':
    'better-sqlite3 is a native C++ addon unsupported in the browser container. Import `{ DatabaseSync } from "node:sqlite"` directly (built into the container with zero npm install).',
  sqlite3:
    'sqlite3 is a native C++ addon unsupported in the browser container. Import `{ DatabaseSync } from "node:sqlite"` directly (built into the container with zero npm install).',
};

const PREVERIFIED_LOCK_INTEGRITIES: ReadonlySet<string> = (() => {
  try {
    const parsed = JSON.parse(VITE_REACT_PACKAGE_LOCK_JSON) as {
      packages?: Record<string, { integrity?: unknown; optional?: unknown }>;
    };
    const out = new Set<string>();
    for (const [loc, entry] of Object.entries(parsed.packages ?? {})) {
      if (!loc || entry?.optional) continue;
      if (typeof entry?.integrity === 'string') out.add(entry.integrity);
    }
    return out;
  } catch {
    return new Set<string>();
  }
})();

const registryLifecycleCache = new Map<string, string[]>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateDependencyBucket(
  field: string,
  rawBucket: unknown,
): Record<string, string> | undefined {
  if (rawBucket === undefined) return undefined;
  if (!isPlainRecord(rawBucket)) {
    throw new PrototypeError(400, 'invalid_manifest', `packageJson.${field} must be an object.`);
  }
  const normalized: Record<string, string> = {};
  for (const [name, rawSpec] of Object.entries(rawBucket)) {
    if (!name || name.length > 214 || !PACKAGE_NAME_PATTERN.test(name)) {
      throw new PrototypeError(400, 'invalid_package_name', `Invalid npm package name "${name}".`);
    }
    const nativeHint = KNOWN_NATIVE_PACKAGE_GUIDANCE[name];
    if (nativeHint) {
      throw new PrototypeError(422, 'unsupported_native_package', nativeHint);
    }
    if (typeof rawSpec !== 'string') {
      throw new PrototypeError(
        400,
        'invalid_package_specifier',
        `Version specifier for "${name}" must be a string.`,
      );
    }
    const spec = rawSpec.trim();
    if (
      !spec ||
      spec.length > 128 ||
      /[\0\r\n]/.test(spec) ||
      FORBIDDEN_SPECIFIER_PROTOCOL.test(spec) ||
      spec.startsWith('.') ||
      spec.startsWith('/') ||
      (!spec.startsWith('npm:') && spec.includes('/'))
    ) {
      throw new PrototypeError(
        400,
        'invalid_package_specifier',
        `Unsupported version specifier "${rawSpec}" for "${name}". Use a public npm semver range or dist-tag.`,
      );
    }
    normalized[name] = spec;
  }
  return normalized;
}

function sanitizePackageManifest(rawPkg: unknown): {
  manifest: Record<string, unknown>;
  totalDirectDeps: number;
} {
  if (!isPlainRecord(rawPkg)) {
    throw new PrototypeError(400, 'invalid_manifest', 'packageJson must be a JSON object.');
  }

  const manifest: Record<string, unknown> = { ...rawPkg };
  manifest.name =
    typeof rawPkg.name === 'string' && rawPkg.name.trim()
      ? rawPkg.name.trim().slice(0, 214)
      : 'studio-prototype';
  if (manifest.private === undefined) {
    manifest.private = true;
  }

  const deps = validateDependencyBucket('dependencies', rawPkg.dependencies) ?? {};
  const devDeps = validateDependencyBucket('devDependencies', rawPkg.devDependencies) ?? {};
  const optDeps = validateDependencyBucket('optionalDependencies', rawPkg.optionalDependencies);

  const totalDirectDeps =
    Object.keys(deps).length +
    Object.keys(devDeps).length +
    Object.keys(optDeps ?? {}).length;

  if (totalDirectDeps > MAX_DIRECT_DEPENDENCIES) {
    throw new PrototypeError(
      400,
      'too_many_dependencies',
      `At most ${MAX_DIRECT_DEPENDENCIES} direct dependencies are supported per prototype.`,
    );
  }

  manifest.dependencies = deps;
  manifest.devDependencies = devDeps;
  if (optDeps !== undefined) {
    manifest.optionalDependencies = optDeps;
  }

  if (isPlainRecord(rawPkg.scripts)) {
    const cleanedScripts: Record<string, string> = {};
    for (const [key, val] of Object.entries(rawPkg.scripts)) {
      if (
        typeof val === 'string' &&
        !(LIFECYCLE_SCRIPT_NAMES as readonly string[]).includes(key)
      ) {
        cleanedScripts[key] = val;
      }
    }
    manifest.scripts = cleanedScripts;
  }

  const existingOverrides = isPlainRecord(rawPkg.overrides) ? rawPkg.overrides : {};
  const safeOverrides: Record<string, string> = { ...DEFAULT_BROWSER_WASM_OVERRIDES };
  for (const [key, val] of Object.entries(existingOverrides)) {
    if (typeof val === 'string' && !FORBIDDEN_SPECIFIER_PROTOCOL.test(val.trim())) {
      safeOverrides[key] = val.trim();
    }
  }
  manifest.overrides = safeOverrides;

  return { manifest, totalDirectDeps };
}

function runNpmPackageLockOnly(cwd: string, signal?: AbortSignal): Promise<void> {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.npm_config_prefix;
  delete childEnv.NPM_CONFIG_PREFIX;
  childEnv.NPM_CONFIG_UPDATE_NOTIFIER = 'false';
  childEnv.NPM_CONFIG_FUND = 'false';
  childEnv.NPM_CONFIG_AUDIT = 'false';
  childEnv.NO_COLOR = '1';

  return new Promise((resolve, reject) => {
    const child = execFile(
      'npm',
      [
        'install',
        '--package-lock-only',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--legacy-peer-deps',
      ],
      {
        cwd,
        env: childEnv,
        timeout: NPM_LOCKFILE_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        signal,
      },
      (error, _stdout, stderr) => {
        if (!error) {
          resolve();
          return;
        }
        const detail = stderr.trim() || error.message || 'npm lockfile resolution failed';
        reject(new Error(detail.slice(0, 600)));
      },
    );
    child.stdin?.end();
  });
}

function validateAndSyncResolvedLockfile(
  manifest: Record<string, unknown>,
  lock: Record<string, unknown>,
): void {
  if (
    lock.lockfileVersion !== 3 ||
    !isPlainRecord(lock.packages) ||
    !isPlainRecord(lock.packages[''])
  ) {
    throw new PrototypeError(
      500,
      'invalid_resolved_lockfile',
      'Resolved lockfile is not a valid npm v3 lockfile.',
    );
  }

  const packages = lock.packages as Record<string, unknown>;
  const rootPkg = packages[''] as Record<string, unknown>;

  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
    const rawBucket = manifest[field];
    if (!isPlainRecord(rawBucket)) continue;
    const bucket = rawBucket as Record<string, string>;
    for (const [depName, spec] of Object.entries(bucket)) {
      if (spec === 'latest' || spec === '*') {
        const entry = packages[`node_modules/${depName}`];
        if (isPlainRecord(entry) && typeof entry.version === 'string' && entry.version) {
          bucket[depName] = `^${entry.version}`;
        }
      }
    }
    if (Object.keys(bucket).length > 0) {
      rootPkg[field] = { ...bucket };
    } else {
      delete rootPkg[field];
    }
  }

  const seenBins = new Map<string, string>();
  const entries = Object.entries(packages)
    .filter(([loc]) => loc !== '')
    .sort(([a], [b]) => a.localeCompare(b));

  if (entries.length > 2048) {
    throw new PrototypeError(
      422,
      'too_many_locked_packages',
      `Resolved lockfile contains ${entries.length} packages, exceeding the 2048 package limit.`,
    );
  }

  for (const [location, rawEntry] of entries) {
    if (!isPlainRecord(rawEntry)) {
      throw new PrototypeError(
        422,
        'unsupported_package',
        `Invalid lockfile entry at "${location}".`,
      );
    }

    const leafModule = location.slice(location.lastIndexOf('node_modules/') + 'node_modules/'.length);

    if (
      typeof rawEntry.version !== 'string' ||
      typeof rawEntry.resolved !== 'string' ||
      typeof rawEntry.integrity !== 'string'
    ) {
      throw new PrototypeError(
        422,
        'unsupported_package',
        `Package "${leafModule}" is missing registry tarball or integrity metadata.`,
      );
    }

    if (rawEntry.optional === true) continue;

    const nativeGuidance = KNOWN_NATIVE_PACKAGE_GUIDANCE[leafModule];
    if (nativeGuidance) {
      throw new PrototypeError(422, 'unsupported_native_package', nativeGuidance);
    }

    if (rawEntry.link || rawEntry.hasInstallScript || rawEntry.os || rawEntry.cpu) {
      throw new PrototypeError(
        422,
        'unsupported_package',
        `Package "${leafModule}" (${location}) uses install scripts or OS-native bindings unsupported in the browser container.`,
      );
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawEntry.resolved);
    } catch {
      throw new PrototypeError(
        422,
        'unsupported_package',
        `Invalid tarball URL for "${leafModule}".`,
      );
    }
    if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname !== 'registry.npmjs.org') {
      throw new PrototypeError(
        422,
        'unsupported_package',
        `Only public registry.npmjs.org packages are supported ("${leafModule}").`,
      );
    }

    if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(rawEntry.integrity)) {
      throw new PrototypeError(
        422,
        'unsupported_package',
        `Package "${leafModule}" is missing a SHA-512 integrity digest.`,
      );
    }

    if (isPlainRecord(rawEntry.bin)) {
      const modulesPrefix = location.slice(
        0,
        location.lastIndexOf('node_modules/') + 'node_modules/'.length,
      );
      for (const binName of Object.keys(rawEntry.bin)) {
        const binPath = `${modulesPrefix}.bin/${binName}`;
        const existingOwner = seenBins.get(binPath);
        if (existingOwner) {
          throw new PrototypeError(
            422,
            'conflicting_package_bins',
            `Conflicting CLI binary "${binName}" between "${existingOwner}" and "${location}".`,
          );
        }
        seenBins.set(binPath, location);
      }
    }
  }
}

function readNullTerminatedAscii(bytes: Uint8Array, start: number, length: number): string {
  let end = start;
  const max = Math.min(bytes.byteLength, start + length);
  while (end < max && bytes[end] !== 0) {
    end += 1;
  }
  return Buffer.from(bytes.subarray(start, end)).toString('utf8');
}

export function extractLifecycleScriptsFromTarball(tgzBytes: Uint8Array): string[] {
  const tar = new Uint8Array(gunzipSync(Buffer.from(tgzBytes)));
  let offset = 0;

  while (offset + 512 <= tar.byteLength) {
    const namePart = readNullTerminatedAscii(tar, offset, 100);
    if (!namePart) {
      offset += 512;
      continue;
    }
    const prefixPart = readNullTerminatedAscii(tar, offset + 345, 155);
    const entryName = (prefixPart ? `${prefixPart}/${namePart}` : namePart).replace(/^\.\//, '');
    const sizeOctal = readNullTerminatedAscii(tar, offset + 124, 12).trim();
    const entrySize = sizeOctal ? Number.parseInt(sizeOctal, 8) : 0;
    const typeFlag = tar[offset + 156];
    const dataOffset = offset + 512;

    if (!Number.isFinite(entrySize) || entrySize < 0 || dataOffset + entrySize > tar.byteLength) {
      break;
    }

    const isRegularFile = typeFlag === 0 || typeFlag === 48; // '\0' or '0'
    if (isRegularFile && /^[^/]+\/package\.json$/.test(entryName)) {
      const manifestRaw = Buffer.from(tar.subarray(dataOffset, dataOffset + entrySize)).toString(
        'utf8',
      );
      const parsed = JSON.parse(manifestRaw) as { scripts?: unknown };
      const scripts = isPlainRecord(parsed.scripts) ? parsed.scripts : {};
      return LIFECYCLE_SCRIPT_NAMES.filter((s) => Object.hasOwn(scripts, s));
    }

    offset = dataOffset + Math.ceil(entrySize / 512) * 512;
  }

  return [];
}

async function fetchPackageLifecycleScripts(
  pkgName: string,
  version: string,
  resolvedTarballUrl: string | null,
  signal?: AbortSignal,
): Promise<string[]> {
  const cacheKey = `${pkgName}@${version}`;
  const cached = registryLifecycleCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const encodedName = pkgName.startsWith('@')
    ? `@${encodeURIComponent(pkgName.slice(1))}`
    : encodeURIComponent(pkgName);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REGISTRY_MANIFEST_TIMEOUT_MS);
  const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;

  try {
    try {
      const res = await fetch(
        `https://registry.npmjs.org/${encodedName}/${encodeURIComponent(version)}`,
        {
          headers: { Accept: 'application/json' },
          signal: combinedSignal,
        },
      );
      if (res.ok) {
        const data = (await res.json()) as { scripts?: unknown };
        const scripts = isPlainRecord(data.scripts) ? data.scripts : {};
        const detected = LIFECYCLE_SCRIPT_NAMES.filter((s) => Object.hasOwn(scripts, s));
        registryLifecycleCache.set(cacheKey, detected);
        return detected;
      }
    } catch (err) {
      if (signal?.aborted) throw err;
    }

    if (resolvedTarballUrl) {
      try {
        const tgzRes = await fetch(resolvedTarballUrl, { signal: combinedSignal });
        if (tgzRes.ok) {
          const tgzBytes = new Uint8Array(await tgzRes.arrayBuffer());
          const detected = extractLifecycleScriptsFromTarball(tgzBytes);
          registryLifecycleCache.set(cacheKey, detected);
          return detected;
        }
      } catch (err) {
        if (signal?.aborted) throw err;
      }
    }

    throw new PrototypeError(
      502,
      'registry_manifest_unavailable',
      `Could not verify lifecycle script safety for "${pkgName}@${version}". Retry or choose an already pre-bundled package.`,
    );
  } finally {
    clearTimeout(timer);
  }
}

async function assertNoHiddenLifecycleScripts(
  lock: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<void> {
  if (!isPlainRecord(lock.packages)) return;
  const candidates: Array<{
    location: string;
    pkgName: string;
    version: string;
    resolvedTarballUrl: string | null;
  }> = [];

  for (const [location, rawEntry] of Object.entries(lock.packages)) {
    if (!location || !isPlainRecord(rawEntry) || rawEntry.optional === true) continue;
    if (
      typeof rawEntry.integrity === 'string' &&
      PREVERIFIED_LOCK_INTEGRITIES.has(rawEntry.integrity)
    ) {
      continue;
    }
    const leafModule = location.slice(
      location.lastIndexOf('node_modules/') + 'node_modules/'.length,
    );
    const pkgName =
      typeof rawEntry.name === 'string' && rawEntry.name.trim()
        ? rawEntry.name.trim()
        : leafModule;
    const version = typeof rawEntry.version === 'string' ? rawEntry.version : '';
    const resolvedTarballUrl =
      typeof rawEntry.resolved === 'string' && rawEntry.resolved.startsWith('https://registry.npmjs.org/')
        ? rawEntry.resolved
        : null;
    if (pkgName && version) {
      candidates.push({ location, pkgName, version, resolvedTarballUrl });
    }
  }

  for (let i = 0; i < candidates.length; i += REGISTRY_CHECK_CONCURRENCY) {
    const batch = candidates.slice(i, i + REGISTRY_CHECK_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (item) => ({
        ...item,
        scripts: await fetchPackageLifecycleScripts(
          item.pkgName,
          item.version,
          item.resolvedTarballUrl,
          signal,
        ),
      })),
    );
    for (const hit of results) {
      if (hit.scripts.length > 0) {
        throw new PrototypeError(
          422,
          'unsupported_package',
          `Package "${hit.pkgName}@${hit.version}" (${hit.location}) defines npm lifecycle script(s) (${hit.scripts.join(', ')}) unsupported by the browser container installer. Choose a pure-JS alternative or build the UI primitive directly in src/components/ui/.`,
        );
      }
    }
  }
}

export async function resolvePrototypeLockfile(
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{
  packageJson: Record<string, unknown>;
  packageLockJson: string;
}> {
  const allowedKeys = new Set(['packageJson', 'packageLockJson']);
  if (Object.keys(body).some((key) => !allowedKeys.has(key))) {
    throw new PrototypeError(
      400,
      'invalid_lockfile_request',
      'Only packageJson and packageLockJson are supported.',
    );
  }

  const existingLockRaw =
    body.packageLockJson === undefined || body.packageLockJson === null
      ? null
      : typeof body.packageLockJson === 'string'
        ? body.packageLockJson
        : null;

  if (existingLockRaw && existingLockRaw.length > MAX_LOCKFILE_INPUT_BYTES) {
    throw new PrototypeError(400, 'lockfile_too_large', 'packageLockJson exceeds 4 MiB limit.');
  }

  const { manifest, totalDirectDeps } = sanitizePackageManifest(body.packageJson);
  const pkgName = String(manifest.name || 'studio-prototype');

  if (totalDirectDeps === 0) {
    const emptyLock = {
      name: pkgName,
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': {
          name: pkgName,
        },
      },
    };
    return {
      packageJson: manifest,
      packageLockJson: `${JSON.stringify(emptyLock, null, 2)}\n`,
    };
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-proto-lock-'));
  try {
    const pkgPath = path.join(tempDir, 'package.json');
    const lockPath = path.join(tempDir, 'package-lock.json');
    await fs.writeFile(pkgPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    let wroteSeedLock = false;
    if (existingLockRaw) {
      try {
        const parsedSeed = JSON.parse(existingLockRaw) as { lockfileVersion?: number };
        if (parsedSeed.lockfileVersion === 3) {
          await fs.writeFile(lockPath, existingLockRaw, 'utf8');
          wroteSeedLock = true;
        }
      } catch {
        // Ignore malformed seed lockfile and resolve fresh
      }
    }

    try {
      await runNpmPackageLockOnly(tempDir, signal);
    } catch (firstErr) {
      if (!wroteSeedLock) {
        throw new PrototypeError(
          422,
          'lockfile_resolution_failed',
          firstErr instanceof Error ? firstErr.message : 'Unable to resolve npm package lockfile.',
        );
      }
      await fs.rm(lockPath, { force: true }).catch(() => undefined);
      try {
        await runNpmPackageLockOnly(tempDir, signal);
      } catch (retryErr) {
        throw new PrototypeError(
          422,
          'lockfile_resolution_failed',
          retryErr instanceof Error ? retryErr.message : 'Unable to resolve npm package lockfile.',
        );
      }
    }

    const resolvedPkgRaw = await fs.readFile(pkgPath, 'utf8');
    const resolvedLockRaw = await fs.readFile(lockPath, 'utf8');
    const resolvedManifest = JSON.parse(resolvedPkgRaw) as Record<string, unknown>;
    const resolvedLock = JSON.parse(resolvedLockRaw) as Record<string, unknown>;

    validateAndSyncResolvedLockfile(resolvedManifest, resolvedLock);
    await assertNoHiddenLifecycleScripts(resolvedLock, signal);

    return {
      packageJson: resolvedManifest,
      packageLockJson: `${JSON.stringify(resolvedLock, null, 2)}\n`,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
