import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import {
  NODE_SQLITE_DEFAULT_FILE,
  VITE_REACT_DEFAULT_FILE,
  decodeSnapshotBinary,
  encodeSnapshotBinary,
} from '../../../studio/src/lib/prototypes';

type Data = Record<string, unknown>;
type Sortable = string | number;

const documents = new Map<string, Data>();
const storageBlobs = new Map<string, Buffer>();
let sequence = 0;
let transactionTail = Promise.resolve();

class Ref {
  constructor(readonly path: string) {}
  get id() {
    return this.path.split('/').at(-1)!;
  }
  async get() {
    const data = documents.get(this.path);
    return {
      ref: this,
      id: this.id,
      exists: !!data,
      data: () => (data ? structuredClone(data) : undefined),
    };
  }
  async set(data: Data) {
    documents.set(this.path, structuredClone(data));
  }
  async update(patch: Data) {
    assert(documents.has(this.path), `Missing ${this.path}`);
    for (const key of Object.keys(patch)) {
      for (const segment of key.split('.')) {
        assert(
          segment !== '__proto__' && segment !== 'prototype' && segment !== 'constructor',
          `Invalid field-path segment '${segment}': reserved key`,
        );
      }
    }
    documents.set(this.path, { ...documents.get(this.path), ...structuredClone(patch) });
  }
  async delete() {
    documents.delete(this.path);
  }
}

interface Transaction {
  get(ref: Ref): ReturnType<Ref['get']>;
  set(ref: Ref, data: Data): void;
  update(ref: Ref, patch: Data): void;
  delete(ref: Ref): void;
}

class Query {
  constructor(
    readonly collection: string,
    readonly filters: Array<[string, string, unknown]> = [],
    readonly orders: Array<[string, string]> = [],
    readonly cap = Infinity,
  ) {}
  doc(id = `auto${++sequence}`) {
    return new Ref(`${this.collection}/${id}`);
  }
  where(field: string, op: string, value: unknown) {
    return new Query(this.collection, [...this.filters, [field, op, value]], this.orders, this.cap);
  }
  orderBy(field: string, direction = 'asc') {
    return new Query(this.collection, this.filters, [...this.orders, [field, direction]], this.cap);
  }
  limit(cap: number) {
    return new Query(this.collection, this.filters, this.orders, cap);
  }
  async get() {
    const depth = this.collection.split('/').length + 1;
    let entries = [...documents.entries()].filter(
      ([path]) => path.startsWith(`${this.collection}/`) && path.split('/').length === depth,
    );
    entries = entries.filter(([, data]) =>
      this.filters.every(([field, op, expected]) => op === '==' && data[field] === expected),
    );
    for (const [field, direction] of [...this.orders].reverse()) {
      entries.sort((a, b) => {
        const x = a[1][field] as Sortable;
        const y = b[1][field] as Sortable;
        return (x < y ? -1 : x > y ? 1 : 0) * (direction === 'desc' ? -1 : 1);
      });
    }
    return {
      empty: entries.length === 0,
      docs: entries.slice(0, this.cap).map(([path]) => {
        const ref = new Ref(path);
        return { id: ref.id, ref, data: () => structuredClone(documents.get(path)) };
      }),
    };
  }
}

const db = {
  collection: (name: string) => new Query(name),
  async runTransaction<T>(run: (tx: Transaction) => Promise<T>): Promise<T> {
    const previous = transactionTail;
    let release!: () => void;
    transactionTail = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    const writes: Array<() => Promise<void>> = [];
    let writing = false;
    const write = (step: () => Promise<void>) => {
      writing = true;
      writes.push(step);
    };
    try {
      const result = await run({
        get: (ref: Ref) => {
          assert(!writing, 'Read after write in transaction');
          return ref.get();
        },
        set: (ref: Ref, data: Data) => write(() => ref.set(data)),
        update: (ref: Ref, patch: Data) => write(() => ref.update(patch)),
        delete: (ref: Ref) => write(() => ref.delete()),
      });
      for (const step of writes) await step();
      return result;
    } finally {
      release();
    }
  },
};

const bucket = {
  file(path: string) {
    return {
      name: path,
      async save(data: Buffer | Uint8Array) {
        storageBlobs.set(path, Buffer.from(data));
      },
      async download(): Promise<[Buffer]> {
        const existing = storageBlobs.get(path);
        if (!existing) throw new Error(`Missing storage blob ${path}`);
        return [Buffer.from(existing)];
      },
      async delete() {
        storageBlobs.delete(path);
      },
    };
  },
  async deleteFiles({ prefix }: { prefix: string }) {
    for (const key of [...storageBlobs.keys()]) {
      if (key.startsWith(prefix)) storageBlobs.delete(key);
    }
  },
};

mock.module('../../../studio/src/lib/firebase-admin', () => ({
  adminDb: () => db,
  adminBucket: () => bucket,
  isAllowlisted: async () => true,
  verifyUser: async (header: string) =>
    header === 'Bearer owner'
      ? { uid: 'owner', email: 'owner@example.test' }
      : header === 'Bearer other'
        ? { uid: 'other', email: 'other@example.test' }
        : null,
}));

const { generateApiKey } = await import('../../../studio/src/lib/api-key-token');
const keys = {
  read: generateApiKey(),
  write: generateApiKey(),
  storyboardOnly: generateApiKey(),
};
const scopes = {
  read: ['prototypes:read'],
  write: ['prototypes:read', 'prototypes:write'],
  storyboardOnly: ['storyboards:read', 'storyboards:write'],
};
for (const [name, key] of Object.entries(keys)) {
  documents.set(`apiKeys/${key.keyId}`, {
    ownerUid: 'owner',
    ownerEmail: 'owner@example.test',
    hash: key.hash,
    scopes: scopes[name as keyof typeof scopes],
    revokedAt: null,
    lastUsedAt: Date.now(),
  });
}

const listRoute = await import('../../../studio/src/app/api/v1/prototypes/route');
const itemRoute = await import('../../../studio/src/app/api/v1/prototypes/[id]/route');
const snapshotRoute = await import(
  '../../../studio/src/app/api/v1/prototypes/[id]/snapshot/route'
);

const jsonReq = (method: string, token: string, body?: unknown) =>
  new Request('http://studio.test/api/v1/prototypes', {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const binReq = (
  method: string,
  token: string,
  bytes?: Uint8Array,
  expectedRevision?: number,
) =>
  new Request('http://studio.test/api/v1/prototypes/id/snapshot', {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(bytes ? { 'Content-Type': 'application/octet-stream' } : {}),
      ...(expectedRevision !== undefined
        ? { 'X-Expected-Revision': String(expectedRevision) }
        : {}),
    },
    ...(bytes ? { body: Buffer.from(bytes) } : {}),
  });

const params = (id: string) => ({ params: Promise.resolve({ id }) });

// Auth & scope enforcement
assert.equal((await listRoute.GET(jsonReq('GET', 'missing'))).status, 401);
assert.equal((await listRoute.POST(jsonReq('POST', keys.read.token, { title: 'Nope' }))).status, 403);
assert.equal((await listRoute.GET(jsonReq('GET', keys.storyboardOnly.token))).status, 403);
assert.equal((await listRoute.POST(jsonReq('POST', 'owner', { title: '   ' }))).status, 400);
assert.equal((await listRoute.POST(jsonReq('POST', 'owner', { template: 'unknown' }))).status, 400);

// Create default zero-install node-sqlite starter prototype
const defaultCreateRes = await listRoute.POST(
  jsonReq('POST', keys.write.token, { title: 'SQLite Trial' }),
);
assert.equal(defaultCreateRes.status, 201);
const defaultCreated = await defaultCreateRes.json();
assert.equal(defaultCreated.title, 'SQLite Trial');
assert.equal(defaultCreated.template, 'node-sqlite');
assert.equal(defaultCreated.entryPort, 3000);
const defaultSnapRes = await snapshotRoute.GET(
  binReq('GET', keys.read.token),
  params(defaultCreated.id),
);
const defaultDecoded = decodeSnapshotBinary(new Uint8Array(await defaultSnapRes.arrayBuffer()));
const defaultConfigEntry = defaultDecoded.entries.find(
  (entry) => entry.path === NODE_SQLITE_DEFAULT_FILE,
);
assert(defaultConfigEntry?.data);
assert(new TextDecoder().decode(defaultConfigEntry.data).includes('SQLite Trial'));
assert.equal(
  (await itemRoute.DELETE(jsonReq('DELETE', keys.write.token), params(defaultCreated.id))).status,
  204,
);

// Create explicit vite-react starter prototype
const createRes = await listRoute.POST(
  jsonReq('POST', keys.write.token, { title: 'Deck Trial', template: 'vite-react' }),
);
assert.equal(createRes.status, 201);
const created = await createRes.json();
assert.equal(created.title, 'Deck Trial');
assert.equal(created.template, 'vite-react');
assert.equal(created.entryPort, 3000);
assert.equal(created.prototype.revision, 1);
assert(created.prototype.fileCount >= 7);
const id: string = created.id;

// Cross-account isolation
assert.equal((await itemRoute.GET(jsonReq('GET', 'other'), params(id))).status, 404);
assert.equal((await snapshotRoute.GET(binReq('GET', 'other'), params(id))).status, 404);
assert.equal((await itemRoute.DELETE(jsonReq('DELETE', 'other'), params(id))).status, 404);
assert.equal((await (await listRoute.GET(jsonReq('GET', 'other'))).json()).prototypes.length, 0);

// Download initial starter snapshot and verify App.tsx
const initialSnapRes = await snapshotRoute.GET(binReq('GET', keys.read.token), params(id));
assert.equal(initialSnapRes.status, 200);
assert.equal(initialSnapRes.headers.get('X-Prototype-Revision'), '1');
const initialDecoded = decodeSnapshotBinary(new Uint8Array(await initialSnapRes.arrayBuffer()));
const appEntry = initialDecoded.entries.find((entry) => entry.path === VITE_REACT_DEFAULT_FILE);
assert(appEntry?.data);
assert(new TextDecoder().decode(appEntry.data).includes('Deck Trial'));

// Save edited snapshot (including transient node_modules entries that server must prune)
const editedSnapshot = {
  version: 1 as const,
  entries: [
    ...initialDecoded.entries.map((entry) =>
      entry.path === VITE_REACT_DEFAULT_FILE
        ? {
            ...entry,
            data: new TextEncoder().encode('export function App() { return <h1>Edited v2</h1>; }\n'),
          }
        : entry,
    ),
    {
      path: '/workspace/node_modules',
      type: 'directory' as const,
      mode: 0o755,
      mtimeMs: Date.now(),
    },
    {
      path: '/workspace/node_modules/fake',
      type: 'directory' as const,
      mode: 0o755,
      mtimeMs: Date.now(),
    },
    {
      path: '/workspace/node_modules/fake/index.js',
      type: 'file' as const,
      mode: 0o644,
      mtimeMs: Date.now(),
      data: new TextEncoder().encode('transient'),
    },
  ],
};
const encodedEdited = encodeSnapshotBinary(editedSnapshot);
const saveSnapRes = await snapshotRoute.PUT(
  binReq('PUT', keys.write.token, encodedEdited, 1),
  params(id),
);
assert.equal(saveSnapRes.status, 200);
const savedMeta = await saveSnapRes.json();
assert.equal(savedMeta.prototype.revision, 2);

// Stale X-Expected-Revision fails with 409
const staleSnapRes = await snapshotRoute.PUT(
  binReq('PUT', keys.write.token, encodedEdited, 1),
  params(id),
);
assert.equal(staleSnapRes.status, 409);

// Verify persisted snapshot has edited App.tsx and pruned node_modules
const secondSnapRes = await snapshotRoute.GET(binReq('GET', keys.read.token), params(id));
const secondDecoded = decodeSnapshotBinary(new Uint8Array(await secondSnapRes.arrayBuffer()));
assert.equal(
  secondDecoded.entries.some((entry) => entry.path.includes('node_modules')),
  false,
);
const secondApp = new TextDecoder().decode(
  secondDecoded.entries.find((entry) => entry.path === VITE_REACT_DEFAULT_FILE)!.data,
);
assert.equal(secondApp, 'export function App() { return <h1>Edited v2</h1>; }\n');

// Concurrent metadata title CAS check
const rename = (expectedRevision: number, title: string) =>
  itemRoute.PUT(jsonReq('PUT', keys.write.token, { expectedRevision, title }), params(id));
const renameStatuses = (await Promise.all([rename(2, 'Renamed A'), rename(2, 'Renamed B')])).map(
  (r) => r.status,
);
assert.deepEqual(renameStatuses.sort(), [200, 409]);

// Reset to starter preserves updated title and bumps revision
const resetRes = await snapshotRoute.POST(binReq('POST', keys.write.token), params(id));
assert.equal(resetRes.status, 200);
const resetMeta = await resetRes.json();
assert.equal(resetMeta.prototype.revision, 4);
const resetDecoded = decodeSnapshotBinary(
  new Uint8Array(
    await (await snapshotRoute.GET(binReq('GET', keys.read.token), params(id))).arrayBuffer(),
  ),
);
const resetAppSource = new TextDecoder().decode(
  resetDecoded.entries.find((entry) => entry.path === VITE_REACT_DEFAULT_FILE)!.data,
);
assert(resetAppSource.includes('data-studio-starter-placeholder="vite-react"'));
assert(!resetAppSource.includes('Count: 0'));

// Delete cleans up Firestore doc and Storage blobs
assert(storageBlobs.size >= 1);
assert.equal((await itemRoute.DELETE(jsonReq('DELETE', keys.write.token), params(id))).status, 204);
assert.equal((await itemRoute.GET(jsonReq('GET', keys.read.token), params(id))).status, 404);
assert.equal(
  [...storageBlobs.keys()].filter((key) => key.startsWith(`prototypes/owner/${id}/`)).length,
  0,
);

// Prompt-first creation, turn persistence, and saved version checkpoint round-trip
const turnsRoute = await import('../../../studio/src/app/api/v1/prototypes/[id]/turns/route');
const lockfileRoute = await import(
  '../../../studio/src/app/api/v1/prototypes/[id]/lockfile/route'
);
const checkpointRoute = await import(
  '../../../studio/src/app/api/v1/prototypes/[id]/turns/[turnId]/checkpoint/route'
);

const promptedRes = await listRoute.POST(
  jsonReq('POST', keys.write.token, {
    prompt: 'Build an interactive audio cue pad with keyboard triggers and BPM tap tempo.',
    model: 'gemini-4-argon',
    effort: 'medium',
  }),
);
assert.equal(promptedRes.status, 201);
const promptedProto = await promptedRes.json();
assert.equal(promptedProto.title, 'Interactive audio cue pad');
assert.equal(
  promptedProto.lastPrompt,
  'Build an interactive audio cue pad with keyboard triggers and BPM tap tempo.',
);
assert.equal(promptedProto.template, 'node-sqlite');

// Prompt naming Vite / shadcn / React automatically selects vite-react when template is omitted
const vitePromptedRes = await listRoute.POST(
  jsonReq('POST', keys.write.token, {
    prompt: 'Build a todo app that uses shadcn and Vite',
  }),
);
assert.equal(vitePromptedRes.status, 201);
const vitePromptedProto = await vitePromptedRes.json();
assert.equal(vitePromptedProto.template, 'vite-react');
const vitePromptedSnapRes = await snapshotRoute.GET(
  binReq('GET', keys.read.token),
  params(vitePromptedProto.id),
);
const vitePromptedDecoded = decodeSnapshotBinary(
  new Uint8Array(await vitePromptedSnapRes.arrayBuffer()),
);
assert(vitePromptedDecoded.entries.some((entry) => entry.path === VITE_REACT_DEFAULT_FILE));
assert(vitePromptedDecoded.entries.some((entry) => entry.path === '/workspace/package-lock.json'));
assert.equal(
  (await itemRoute.DELETE(jsonReq('DELETE', keys.write.token), params(vitePromptedProto.id)))
    .status,
  204,
);

const initialTurnsRes = await turnsRoute.GET(
  jsonReq('GET', keys.read.token),
  params(promptedProto.id),
);
assert.equal(initialTurnsRes.status, 200);
const initialTurnsBody = await initialTurnsRes.json();
assert.equal(initialTurnsBody.turns.length, 1);
assert.equal(initialTurnsBody.turns[0].status, 'pending');
assert.equal(initialTurnsBody.turns[0].model, 'gemini-4-argon');
const pendingTurnId: string = initialTurnsBody.turns[0].id;

// Cross-user isolation on turns
assert.equal(
  (await turnsRoute.GET(jsonReq('GET', 'other'), params(promptedProto.id))).status,
  404,
);

// Lockfile v3 resolution route: auth, ownership, unsafe specifier rejection, native-addon guardrail, and real npm v3 sync
assert.equal(
  (await lockfileRoute.POST(jsonReq('POST', 'missing', { packageJson: {} }), params(promptedProto.id)))
    .status,
  401,
);
assert.equal(
  (
    await lockfileRoute.POST(
      jsonReq('POST', keys.read.token, { packageJson: {} }),
      params(promptedProto.id),
    )
  ).status,
  403,
);
assert.equal(
  (await lockfileRoute.POST(jsonReq('POST', 'other', { packageJson: {} }), params(promptedProto.id)))
    .status,
  404,
);
assert.equal(
  (
    await lockfileRoute.POST(
      jsonReq('POST', keys.write.token, {
        packageJson: {
          name: 'studio-prototype',
          dependencies: { bad: 'file:/etc/passwd' },
        },
      }),
      params(promptedProto.id),
    )
  ).status,
  400,
);
const nativeTailwindRes = await lockfileRoute.POST(
  jsonReq('POST', keys.write.token, {
    packageJson: {
      name: 'studio-prototype',
      devDependencies: { '@tailwindcss/vite': 'latest' },
    },
  }),
  params(promptedProto.id),
);
assert.equal(nativeTailwindRes.status, 422);
const nativeTailwindErr = await nativeTailwindRes.json();
assert(JSON.stringify(nativeTailwindErr).includes('@twind/core'));

// Transitive hidden `"prepare"` script guardrail (e.g. tailwindcss v3 -> postcss-selector-parser)
const prepareLifecycleRes = await lockfileRoute.POST(
  jsonReq('POST', keys.write.token, {
    packageJson: {
      name: 'studio-prototype',
      devDependencies: { tailwindcss: '^3.4.17' },
    },
  }),
  params(promptedProto.id),
);
assert.equal(prepareLifecycleRes.status, 422);

const lockRes = await lockfileRoute.POST(
  jsonReq('POST', keys.write.token, {
    packageJson: {
      name: 'studio-prototype',
      private: true,
      type: 'module',
      scripts: { start: 'node server.mjs', postinstall: 'echo strip-me' },
      dependencies: { 'lucide-react': 'latest' },
      devDependencies: {},
    },
  }),
  params(promptedProto.id),
);
assert.equal(lockRes.status, 200);
const lockPayload = (await lockRes.json()) as {
  packageJson: {
    scripts?: Record<string, string>;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
    overrides?: Record<string, string>;
  };
  packageLockJson: string;
};
assert.equal(lockPayload.packageJson.scripts?.postinstall, undefined);
assert(lockPayload.packageJson.dependencies['lucide-react']?.startsWith('^'));
assert.equal(lockPayload.packageJson.overrides?.rollup, 'npm:@rollup/wasm-node@4.63.1');
assert.equal(lockPayload.packageJson.overrides?.esbuild, 'npm:esbuild-wasm@0.28.2');
const parsedLock = JSON.parse(lockPayload.packageLockJson) as {
  lockfileVersion: number;
  packages: Record<string, { version?: string; resolved?: string; integrity?: string; dependencies?: Record<string, string> }>;
};
assert.equal(parsedLock.lockfileVersion, 3);
assert.deepEqual(
  parsedLock.packages['']?.dependencies,
  lockPayload.packageJson.dependencies,
);
assert(
  parsedLock.packages['node_modules/lucide-react']?.resolved?.startsWith(
    'https://registry.npmjs.org/',
  ),
);
assert(parsedLock.packages['node_modules/lucide-react']?.integrity?.startsWith('sha512-'));

// Complete the pending turn with assistant output, tool activities, interactionId, and source checkpoint
const saveTurnRes = await turnsRoute.POST(
  jsonReq('POST', keys.write.token, {
    id: pendingTurnId,
    userPrompt: initialTurnsBody.turns[0].userPrompt,
    assistantText: 'Built the 8-pad audio cue surface with keyboard triggers.',
    status: 'completed',
    model: 'gemini-4-argon',
    effort: 'medium',
    interactionId: 'int_cue_turn_1',
    thoughtSummary: { durationMs: 840, steps: ['Designing 8-pad layout'] },
    toolActivities: [
      {
        callId: 'c1',
        toolName: 'write',
        label: 'Wrote src/App.tsx',
        ok: true,
        summary: 'wrote /workspace/src/App.tsx',
      },
    ],
    turnTrace: {
      strategyId: 'app-builder',
      totalDurationMs: 1420,
      repairAttempts: 1,
      verificationPassed: true,
      verificationIssues: ['[vite] Failed to resolve import "./Badge"'],
      steps: [
        {
          iteration: 0,
          llmDurationMs: 910,
          toolDurationMs: 120,
          promptTokens: 380,
          outputTokens: 95,
          toolCalls: ['write'],
          toolErrors: [
            {
              toolName: 'edit',
              summary: 'oldText snippet was not found',
              error: 'oldText snippet was not found in src/App.tsx',
            },
          ],
        },
      ],
    },
    checkpointSnapshot: {
      root: '/workspace',
      createdAt: Date.now(),
      entries: [
        {
          path: '/workspace/src/App.tsx',
          type: 'file',
          content: 'export default function App() { return <div>Cue Pad v1</div>; }\n',
        },
      ],
    },
  }),
  params(promptedProto.id),
);
assert.equal(saveTurnRes.status, 200);
const savedTurnBody = await saveTurnRes.json();
assert.equal(savedTurnBody.turn.status, 'completed');
assert(savedTurnBody.turn.checkpointId);

// Reload turns and verify persisted checkpoint snapshot downloads cleanly
const reloadedTurns = await (
  await turnsRoute.GET(jsonReq('GET', keys.read.token), params(promptedProto.id))
).json();
assert.equal(reloadedTurns.lastInteractionId, 'int_cue_turn_1');
assert.equal(reloadedTurns.turns.length, 1);
assert.equal(reloadedTurns.turns[0].toolActivities[0].label, 'Wrote src/App.tsx');
assert.equal(reloadedTurns.turns[0].turnTrace?.strategyId, 'app-builder');
assert.equal(reloadedTurns.turns[0].turnTrace?.verificationPassed, true);
assert.equal(reloadedTurns.turns[0].turnTrace?.repairAttempts, 1);
assert.deepEqual(reloadedTurns.turns[0].turnTrace?.verificationIssues, [
  '[vite] Failed to resolve import "./Badge"',
]);
assert.equal(reloadedTurns.turns[0].turnTrace?.steps[0]?.toolCalls[0], 'write');
assert.equal(reloadedTurns.turns[0].turnTrace?.steps[0]?.toolErrors?.[0]?.toolName, 'edit');

const cpRes = await checkpointRoute.GET(jsonReq('GET', keys.read.token), {
  params: Promise.resolve({ id: promptedProto.id, turnId: pendingTurnId }),
});
assert.equal(cpRes.status, 200);
const cpBody = await cpRes.json();
assert.equal(cpBody.snapshot.entries[0].path, '/workspace/src/App.tsx');
assert(cpBody.snapshot.entries[0].content.includes('Cue Pad v1'));

// Persist a pending agent-driven turn (`executionMode: 'agent'`) and complete it with a screenshot captureDataUrl
const pendingDriveRes = await turnsRoute.POST(
  jsonReq('POST', keys.write.token, {
    id: 'turn_agent_drive_1',
    userPrompt: 'Click the cue button and capture a screenshot',
    status: 'pending',
    executionMode: 'agent',
  }),
  params(promptedProto.id),
);
assert.equal(pendingDriveRes.status, 200);
const pendingDriveBody = await pendingDriveRes.json();
assert.equal(pendingDriveBody.turn.executionMode, 'agent');

const completedDriveRes = await turnsRoute.POST(
  jsonReq('POST', keys.write.token, {
    id: 'turn_agent_drive_1',
    userPrompt: 'Click the cue button and capture a screenshot',
    assistantText: 'Clicked the cue button and captured the live frame.',
    status: 'completed',
    toolActivities: [
      {
        callId: 'call_cap_1',
        toolName: 'ui_capture',
        label: 'Captured live preview',
        ok: true,
        summary: 'captured: image/webp 1280x720 (512 B, silent)',
        details: {
          operation: 'verify',
          captureDataUrl: 'data:image/webp;base64,UklGRg==',
          captureMimeType: 'image/webp',
          captureWidth: 1280,
          captureHeight: 720,
          captureBytes: 512,
        },
      },
      {
        callId: 'call_unsafe_url',
        toolName: 'ui_capture',
        label: 'Ignored unsafe URL',
        ok: true,
        details: {
          operation: 'verify',
          captureDataUrl: 'javascript:alert(1)',
        },
      },
    ],
  }),
  params(promptedProto.id),
);
assert.equal(completedDriveRes.status, 200);
const completedDriveBody = await completedDriveRes.json();
assert.equal(completedDriveBody.turn.executionMode, 'agent');
assert.equal(
  completedDriveBody.turn.toolActivities[0].details?.captureDataUrl,
  'data:image/webp;base64,UklGRg==',
);
assert.equal(completedDriveBody.turn.toolActivities[0].details?.captureWidth, 1280);
assert.equal(completedDriveBody.turn.toolActivities[0].details?.captureHeight, 720);
assert.equal(completedDriveBody.turn.toolActivities[0].details?.captureBytes, 512);
assert.equal(completedDriveBody.turn.toolActivities[1].details?.captureDataUrl, undefined);

// Accurate wall-clock `startedAt` persistence (clamped <= now, preserved on updates)
const wallClockBefore = Date.now();
const explicitStartedAt = wallClockBefore - 18_500;
const timedTurnRes = await turnsRoute.POST(
  jsonReq('POST', keys.write.token, {
    userPrompt: 'Drive checklist and verify elapsed wall-clock timing',
    assistantText: 'Verified checklist in 18.5s.',
    status: 'completed',
    executionMode: 'agent',
    startedAt: explicitStartedAt,
  }),
  params(promptedProto.id),
);
assert.equal(timedTurnRes.status, 200);
const timedTurnBody = await timedTurnRes.json();
assert.equal(timedTurnBody.turn.createdAt, explicitStartedAt);
assert(timedTurnBody.turn.updatedAt >= wallClockBefore);

const updatedTimedTurnRes = await turnsRoute.POST(
  jsonReq('POST', keys.write.token, {
    id: timedTurnBody.turn.id,
    userPrompt: 'Drive checklist and verify elapsed wall-clock timing',
    assistantText: 'Updated turn text preserves original createdAt.',
    status: 'completed',
    startedAt: wallClockBefore - 1_000,
  }),
  params(promptedProto.id),
);
assert.equal(updatedTimedTurnRes.status, 200);
const updatedTimedTurnBody = await updatedTimedTurnRes.json();
assert.equal(updatedTimedTurnBody.turn.createdAt, explicitStartedAt);

const futureStartedTurnRes = await turnsRoute.POST(
  jsonReq('POST', keys.write.token, {
    userPrompt: 'Clamp future startedAt',
    assistantText: 'Clamped.',
    status: 'completed',
    startedAt: Date.now() + 120_000,
  }),
  params(promptedProto.id),
);
assert.equal(futureStartedTurnRes.status, 200);
const futureStartedTurnBody = await futureStartedTurnRes.json();
assert(futureStartedTurnBody.turn.createdAt <= futureStartedTurnBody.turn.updatedAt);

// Deleting prototype cleans up all turn docs and checkpoint blobs
assert.equal(
  (await itemRoute.DELETE(jsonReq('DELETE', keys.write.token), params(promptedProto.id))).status,
  204,
);
assert.equal(
  [...storageBlobs.keys()].filter((key) => key.startsWith(`prototypes/owner/${promptedProto.id}/`))
    .length,
  0,
);

console.log('PASS: prototypes CRUD, binary snapshot persistence, turns & checkpoints, pruning, scopes, owner isolation, CAS, reset, and storage cleanup');
