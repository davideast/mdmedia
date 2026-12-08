import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import React, { createElement, type ReactElement } from 'react';
import type { Caller } from '../../../studio/src/lib/api-auth';
import type { ChatEntityReference } from '../../../studio/src/lib/chat/types';
import type { PrototypeTurnRecord } from '../../../studio/src/lib/prototype';

const studioReactDomServer = resolve(
  import.meta.dir,
  '../../../studio/node_modules/react-dom/server.js',
);
if (!existsSync(studioReactDomServer)) {
  const req = createRequire(import.meta.url);
  const reactDomPkg = req('react-dom/package.json') as { version?: string };
  if (reactDomPkg.version && React.version !== reactDomPkg.version) {
    Object.defineProperty(React, 'version', {
      value: reactDomPkg.version,
      configurable: true,
      writable: true,
    });
  }
}
const { renderToStaticMarkup } = (await import(
  existsSync(studioReactDomServer)
    ? '../../../studio/node_modules/react-dom/server'
    : 'react-dom/server'
)) as {
  renderToStaticMarkup: (element: ReactElement) => string;
};

type Data = Record<string, unknown>;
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
    documents.set(this.path, { ...documents.get(this.path), ...structuredClone(patch) });
  }
  async delete() {
    documents.delete(this.path);
  }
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
        const x = a[1][field] as string | number;
        const y = b[1][field] as string | number;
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

mock.module('../../../studio/src/lib/firebase-admin', () => ({
  adminDb: () => ({
    collection: (name: string) => new Query(name),
    doc: (path: string) => new Ref(path),
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        delete: (ref: Ref) => ops.push(() => documents.delete(ref.path)),
        commit: async () => ops.forEach((op) => op()),
      };
    },
    runTransaction: async <T,>(
      fn: (tx: {
        get: (ref: Ref) => ReturnType<Ref['get']>;
        set: (ref: Ref, data: Data) => void;
        update: (ref: Ref, patch: Data) => void;
        delete: (ref: Ref) => void;
      }) => Promise<T>,
    ) => {
      const run = transactionTail.then(async () => {
        const staged: Array<() => Promise<void>> = [];
        const result = await fn({
          get: (ref) => ref.get(),
          set: (ref, data) => staged.push(() => ref.set(data)),
          update: (ref, patch) => staged.push(() => ref.update(patch)),
          delete: (ref) => staged.push(() => ref.delete()),
        });
        for (const op of staged) await op();
        return result;
      });
      transactionTail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  }),
  adminBucket: () => ({
    file: (path: string) => ({
      save: async (body: Buffer | Uint8Array | string) => {
        storageBlobs.set(path, Buffer.from(body));
      },
      download: async () => {
        const blob = storageBlobs.get(path);
        if (!blob) throw Object.assign(new Error('No such object'), { code: 404 });
        return [Buffer.from(blob)];
      },
      delete: async () => {
        storageBlobs.delete(path);
      },
    }),
    deleteFiles: async ({ prefix }: { prefix: string }) => {
      for (const key of [...storageBlobs.keys()]) {
        if (key.startsWith(prefix)) storageBlobs.delete(key);
      }
    },
  }),
  isAllowlisted: async () => true,
  verifyUser: async () => ({ uid: 'user_alice_drive', email: 'alice@example.com' }),
  verifyIdToken: async () => 'user_alice_drive',
  adminApp: () => ({}),
  adminAuth: () => ({ verifyIdToken: async () => ({ uid: 'user_alice_drive' }) }),
}));

const { TooltipProvider } = await import('../../../studio/src/components/ui/tooltip');
const { PrototypePromptThread } = await import(
  '../../../studio/src/components/prototypes/prototype-prompt-thread'
);
const { createPrototype, listPrototypeTurns, savePrototypeTurn, PrototypeError } = await import(
  '../../../studio/src/lib/prototype-server'
);
const { resolvePrototypeStudioTurnCommand } = await import(
  '../../../studio/src/lib/prototypes/prototype-studio-turn-server'
);
const { createInMemoryChatStore } = await import(
  '../../../studio/src/lib/chat/chat-store-server'
);
const { confirmStagedChatAction, ChatConfirmError } = await import(
  '../../../studio/src/lib/chat/chat-confirm-server'
);
const { executeChatToolCall } = await import('../../../studio/src/lib/chat/tools');

// 1. SSR check: PrototypePromptThread renders Drive toggle pill + auto-expanded inline screenshot preview
const sampleDataUrl = 'data:image/webp;base64,UklGRhIAAABXRUJQVlA4TAYAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
const completedAgentTurn: PrototypeTurnRecord = {
  id: 'turn_agent_drive_1',
  userPrompt: 'Add "Launch row" and capture a screenshot',
  assistantText: 'Added "Launch row" and captured the live board.',
  status: 'completed',
  executionMode: 'agent',
  model: 'gemini-4-argon',
  effort: 'high',
  interactionId: 'int_agent_99',
  thoughtSummary: {
    durationMs: 2100,
    steps: ['Observing board controls', 'Capturing live screenshot'],
  },
  toolActivities: [
    {
      callId: 'call_act_ui_1',
      toolName: 'ui_act',
      label: 'Interacted with live preview (fill → click)',
      ok: true,
      details: { operation: 'tool' },
    },
    {
      callId: 'call_cap_ui_1',
      toolName: 'ui_capture',
      label: 'Captured live preview',
      ok: true,
      details: {
        operation: 'verify',
        captureDataUrl: sampleDataUrl,
        captureMimeType: 'image/webp',
        captureWidth: 1280,
        captureHeight: 720,
        captureBytes: 512,
      },
    },
    {
      callId: 'call_cap_video_1',
      toolName: 'ui_capture',
      label: 'Captured live preview video',
      ok: true,
      details: {
        operation: 'verify',
        captureMimeType: 'video/webm',
        captureWidth: 1280,
        captureHeight: 720,
        captureBytes: 245760,
      },
    },
  ],
  checkpointId: 'cp_turn_agent_drive_1',
  errorMessage: null,
  createdAt: Date.now() - 10_000,
  updatedAt: Date.now() - 5_000,
};

const defaultHtml = renderToStaticMarkup(
  createElement(
    TooltipProvider,
    null,
    createElement(PrototypePromptThread, {
      prototypeId: 'pt_task_pulse',
      prototypeTitle: 'Task Pulse',
      turns: [completedAgentTurn],
      turnsLoading: false,
      activeRun: null,
      queuedPrompt: null,
      restoringTurnId: null,
      runtimeReady: true,
      runtimeStatusLabel: 'Live · r2',
      model: 'gemini-4-argon',
      effort: 'high',
      onModelChange: () => {},
      onEffortChange: () => {},
      onSendPrompt: () => {},
      onStopRun: () => {},
      onRestoreTurn: () => {},
    }),
  ),
);

assert(
  defaultHtml.includes('data-testid="prototype-thread-agent-toggle"'),
  'Expected Drive toggle pill in PrototypePromptThread composer footer',
);
assert(
  defaultHtml.includes('aria-pressed="false"'),
  'Expected Drive toggle pill aria-pressed="false" by default',
);
assert(
  defaultHtml.includes('data-testid="prototype-tool-capture-call_cap_ui_1"'),
  'Expected inline captured screenshot <img> auto-expanded in completed ui_capture tool row',
);
assert(
  defaultHtml.includes(`src="${sampleDataUrl}"`),
  'Expected inline screenshot <img> src to match captureDataUrl',
);

const pinnedDriveHtml = renderToStaticMarkup(
  createElement(
    TooltipProvider,
    null,
    createElement(PrototypePromptThread, {
      prototypeId: 'pt_task_pulse',
      prototypeTitle: 'Task Pulse',
      turns: [],
      turnsLoading: false,
      activeRun: null,
      queuedPrompt: null,
      restoringTurnId: null,
      runtimeReady: true,
      runtimeStatusLabel: 'Live · r2',
      model: 'gemini-4-argon',
      effort: 'high',
      defaultDriveMode: true,
      onModelChange: () => {},
      onEffortChange: () => {},
      onSendPrompt: () => {},
      onStopRun: () => {},
      onRestoreTurn: () => {},
    }),
  ),
);
assert(
  pinnedDriveHtml.includes('aria-pressed="true"'),
  'Expected Drive toggle pill aria-pressed="true" when defaultDriveMode is enabled',
);

// 2. End-to-end confirmStagedChatAction for DEFAULT_EXECUTORS.drive_prototype against PrototypeServer
const aliceCaller: Caller = {
  kind: 'user',
  uid: 'user_alice_drive',
  email: 'alice@example.com',
};
const malloryCaller: Caller = {
  kind: 'user',
  uid: 'user_mallory_drive',
  email: 'mallory@example.com',
};

const createdProto = await createPrototype(aliceCaller.uid, {
  title: 'Task Pulse Board',
  template: 'node-sqlite',
});

const docRef: ChatEntityReference = {
  uri: 'mdmedia://tree-doc/t1/qa-plan.md',
  kind: 'tree-doc',
  id: 't1',
  subId: 'qa-plan.md',
  title: 'QA Plan',
  href: '/trees/t1/qa-plan.md',
};
const protoRef: ChatEntityReference = {
  uri: `mdmedia://prototype/${createdProto.id}`,
  kind: 'prototype',
  id: createdProto.id,
  title: createdProto.title,
  href: `/prototypes/${createdProto.id}`,
};

const stagedDrive = await executeChatToolCall(
  'drive_prototype',
  {
    prompt: 'Add three checklist items from QA Plan and capture a screenshot of the board.',
  },
  {
    caller: aliceCaller,
    origin: 'http://localhost:3100',
    threadId: 'thr_qa_1',
    messageId: 'msg_drive_1',
    callId: 'call_drive_proto_1',
    viewContext: null,
    references: [protoRef, docRef],
    model: 'gemini-4-argon',
    effort: 'high',
    confirmedByUser: false,
    signal: new AbortController().signal,
  },
);

assert(!stagedDrive.isError, `Expected drive_prototype to stage cleanly, got ${JSON.stringify(stagedDrive)}`);
assert(stagedDrive.stagedPayload, 'Expected stagedPayload from drive_prototype');
assert.equal(stagedDrive.stagedPayload.targetRoute, `/prototypes/${createdProto.id}`);

const chatStore = createInMemoryChatStore();
const thread = await chatStore.createThread(aliceCaller.uid, { title: 'QA Session' });
await chatStore.appendMessage(aliceCaller.uid, thread.id, {
  id: 'msg_drive_1',
  ownerUid: aliceCaller.uid,
  role: 'assistant',
  text: 'Staged live prototype run.',
  createdAt: Date.now(),
  resultParts: stagedDrive.uiParts,
});
await chatStore.putStagedAction(aliceCaller.uid, {
  callId: 'call_drive_proto_1',
  ownerUid: aliceCaller.uid,
  threadId: thread.id,
  messageId: 'msg_drive_1',
  toolName: 'drive_prototype',
  state: 'staged',
  validatedInput: stagedDrive.stagedPayload.validatedInput,
  targetRoute: stagedDrive.stagedPayload.targetRoute,
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

// Ownership check: Mallory cannot confirm Alice's staged action (or target Alice's prototype)
await assert.rejects(
  () =>
    confirmStagedChatAction({
      caller: malloryCaller,
      callId: 'call_drive_proto_1',
      origin: 'http://localhost:3100',
      signal: new AbortController().signal,
      store: chatStore,
    }),
  (err: unknown) => err instanceof ChatConfirmError && err.status === 404,
);

const confirmed = await confirmStagedChatAction({
  caller: aliceCaller,
  callId: 'call_drive_proto_1',
  origin: 'http://localhost:3100',
  signal: new AbortController().signal,
  store: chatStore,
});

assert.equal(confirmed.replayed, false);
assert.equal(confirmed.card?.state, 'succeeded');
assert.equal(confirmed.card?.itemId, createdProto.id);
assert.equal(confirmed.card?.targetRoute, `/prototypes/${createdProto.id}`);
assert.equal(confirmed.card?.title, 'Task Pulse Board');
assert.equal(confirmed.card?.cardActions?.[0]?.kind, 'open-route');

const listedAfter = await listPrototypeTurns(aliceCaller.uid, createdProto.id);
assert.equal(listedAfter.turns.length, 1);
assert.equal(listedAfter.turns[0]?.status, 'pending');
assert.equal(listedAfter.turns[0]?.executionMode, 'agent');
assert.equal(
  listedAfter.turns[0]?.userPrompt,
  'Add three checklist items from QA Plan and capture a screenshot of the board.',
);
assert.equal(listedAfter.turns[0]?.model, 'gemini-4-argon');
assert.equal(listedAfter.turns[0]?.effort, 'high');
assert.equal(listedAfter.turns[0]?.references?.length, 2);

// Verify `video/webm` / non-inline capture rows remain expandable and render capture metadata badge
assert(
  defaultHtml.includes('data-testid="prototype-tool-row-call_cap_video_1"'),
  'Expected video/webm capture row without captureDataUrl to remain expandable',
);
assert(
  defaultHtml.includes('data-testid="prototype-tool-capture-meta-call_cap_video_1"'),
  'Expected video/webm capture row to render capture metadata fallback badge',
);

// Verify server-side `resolvePrototypeStudioTurnCommand` rejects `/drive` upfront with 400 `invalid_slash_command`
assert.throws(
  () => resolvePrototypeStudioTurnCommand('/drive test the form'),
  (err: unknown) => err instanceof PrototypeError && err.status === 400 && err.code === 'invalid_slash_command',
);
assert.throws(
  () => resolvePrototypeStudioTurnCommand('test the form', 'drive'),
  (err: unknown) => err instanceof PrototypeError && err.status === 400 && err.code === 'invalid_slash_command',
);

// Verify Firestore 1 MiB document-size cap protection when a turn records many large `ui_capture` screenshots
const largeCapturePayload = `data:image/webp;base64,${'A'.repeat(160_000)}`;
const multiCaptureSaved = await savePrototypeTurn(aliceCaller.uid, createdProto.id, {
  id: 'turn_multi_cap_budget',
  userPrompt: 'Capture every step of the wizard',
  assistantText: 'Captured 6 steps.',
  status: 'completed',
  executionMode: 'agent',
  toolActivities: Array.from({ length: 6 }, (_, idx) => ({
    callId: `cap_step_${idx + 1}`,
    toolName: 'ui_capture',
    label: `Captured step ${idx + 1}`,
    ok: true,
    details: {
      operation: 'verify' as const,
      captureDataUrl: largeCapturePayload,
      captureMimeType: 'image/webp',
      captureWidth: 1280,
      captureHeight: 720,
      captureBytes: 120_000,
    },
  })),
});

const totalInlineCaptureChars = (multiCaptureSaved.turn.toolActivities ?? []).reduce(
  (sum, act) => sum + (act.details?.captureDataUrl?.length ?? 0),
  0,
);
assert(
  totalInlineCaptureChars > 0 && totalInlineCaptureChars <= 600_000,
  `Expected total inline captureDataUrl chars to be capped <= 600 KB for Firestore 1 MiB safety, got ${totalInlineCaptureChars}`,
);
// Latest screenshot keeps its inline preview while earlier ones still retain dimensions & byte metadata
assert.equal(
  multiCaptureSaved.turn.toolActivities?.at(-1)?.details?.captureDataUrl,
  largeCapturePayload,
);
assert.equal(multiCaptureSaved.turn.toolActivities?.[0]?.details?.captureDataUrl, undefined);
assert.equal(multiCaptureSaved.turn.toolActivities?.[0]?.details?.captureWidth, 1280);
assert.equal(multiCaptureSaved.turn.toolActivities?.[0]?.details?.captureBytes, 120_000);

console.log('PASS: Slice 3 agent chat driving UI + confirm fixture');
