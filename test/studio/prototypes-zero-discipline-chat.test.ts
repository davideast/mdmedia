import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import React, { createElement, type ReactElement } from 'react';
import type { Caller } from '../../studio/src/lib/api-auth';
import type { ApiKeyScope } from '../../studio/src/lib/api-key-token';
import {
  cancelStagedChatAction,
  ChatConfirmError,
  confirmStagedChatAction,
} from '../../studio/src/lib/chat/chat-confirm-server';
import { createInMemoryChatStore } from '../../studio/src/lib/chat/chat-store-server';
import {
  formatChatEntityUri,
  parseChatEntityUri,
  parseHashQuery,
  recommendedToolForReferenceKind,
} from '../../studio/src/lib/chat/references';
import { searchChatReferences } from '../../studio/src/lib/chat/references-server';
import { getSlashCommand } from '../../studio/src/lib/chat/slash-commands';
import { executeChatToolCall, type ChatToolContext } from '../../studio/src/lib/chat/tools';
import { setChatMediaReaderDepsForTests } from '../../studio/src/lib/chat/tools/context-tools';
import type { ChatEntityReference } from '../../studio/src/lib/chat/types';
import {
  collectMergedPrototypeReferences,
  type PrototypeTurnRecord,
} from '../../studio/src/lib/prototype';
import { encodeSnapshotBinary } from '../../studio/src/lib/prototypes/protocol';
import { createStudioPrototypeModelClient } from '../../studio/src/lib/prototypes/studio-model-client';
import { streamPrototypeModelStep } from '../../studio/src/lib/prototypes/prototype-model-server';
import { resolvePrototypeStudioReferencesBlock } from '../../studio/src/lib/prototypes/prototype-studio-context-server';
import {
  createInMemoryPrototypeTurnStore,
  runPrototypeStudioTurn,
} from '../../studio/src/lib/prototypes/prototype-studio-turn-server';
import { ChatMarkdown } from '../../studio/src/components/chat/chat-markdown';
import { ChatReferenceChip } from '../../studio/src/components/chat/chat-reference-chip';

const studioReactDomServer = resolve(
  import.meta.dir,
  '../../studio/node_modules/react-dom/server.js',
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
    ? '../../studio/node_modules/react-dom/server'
    : 'react-dom/server'
)) as {
  renderToStaticMarkup: (element: ReactElement) => string;
};

afterEach(() => {
  setChatMediaReaderDepsForTests(null);
});

const userCaller: Caller = {
  kind: 'user',
  uid: 'user_proto_1',
  email: 'proto@example.com',
};

function makeToolCtx(overrides: Partial<ChatToolContext> = {}): ChatToolContext {
  return {
    caller: userCaller,
    origin: 'http://localhost:3100',
    threadId: 'thr_general_1',
    messageId: 'msg_asst_1',
    callId: 'call_proto_1',
    viewContext: null,
    confirmedByUser: false,
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe('Slice 1 — Universal #prototype Reference, read_prototype & /prototype Action', () => {
  it('round-trips mdmedia://prototype/<id>, parses #prototype/#proto/#app shorthands, indexes prototypes in searchChatReferences, and renders prototype chips', async () => {
    const uri = formatChatEntityUri({ kind: 'prototype' as never, id: 'pt_kanban_1' });
    expect(uri).toBe('mdmedia://prototype/pt_kanban_1');

    const parsed = parseChatEntityUri(uri);
    expect(parsed).toEqual({
      uri: 'mdmedia://prototype/pt_kanban_1',
      kind: 'prototype' as never,
      id: 'pt_kanban_1',
      subId: undefined,
      href: '/prototypes/pt_kanban_1',
    });

    expect(parseHashQuery('prototype:kanban')).toEqual({
      kindFilter: 'prototype' as never,
      search: 'kanban',
    });
    expect(parseHashQuery('proto:pricing')).toEqual({
      kindFilter: 'prototype' as never,
      search: 'pricing',
    });
    expect(parseHashQuery('app:calculator')).toEqual({
      kindFilter: 'prototype' as never,
      search: 'calculator',
    });
    expect(recommendedToolForReferenceKind('prototype' as never)).toBe('read_prototype');

    const found = await searchChatReferences(
      userCaller,
      { origin: 'http://localhost:3100', query: 'swimlane' },
      {
        listMedia: async () => ({ items: [], indexing: false }),
        listTrees: async () => [],
        listProductions: async () => ({ productions: [] }),
        listStoryboards: async () => ({ storyboards: [] }),
        listCharacters: async () => ({ characters: [] }),
        listPlaylists: async () => [],
        listPrototypes: async () => ({
          prototypes: [
            {
              id: 'pt_kanban_1',
              title: 'Monochrome Swimlane Matrix',
              template: 'vite-react',
              fileCount: 6,
              updatedAt: 1_710_000_000_000,
              lastPrompt: 'Build a kanban swimlane app',
            },
          ],
        }),
      } as never,
    );

    expect(found.items).toHaveLength(1);
    expect(found.items[0]).toMatchObject({
      uri: 'mdmedia://prototype/pt_kanban_1',
      kind: 'prototype',
      id: 'pt_kanban_1',
      title: 'Monochrome Swimlane Matrix',
      metaLabel: '6 files',
      href: '/prototypes/pt_kanban_1',
    });

    // Scope isolation: API key without `prototypes:read` does not leak prototypes
    const scopedCaller: Caller = {
      kind: 'apiKey',
      uid: 'user_proto_1',
      keyId: 'key_trees_only',
      scopes: ['chat:use', 'trees:manage'] as ApiKeyScope[],
    };
    const scopedFound = await searchChatReferences(
      scopedCaller,
      { origin: 'http://localhost:3100', query: 'swimlane' },
      {
        listTrees: async () => [],
        listPrototypes: async () => ({
          prototypes: [
            {
              id: 'pt_kanban_1',
              title: 'Monochrome Swimlane Matrix',
              template: 'vite-react',
              fileCount: 6,
              updatedAt: 1_710_000_000_000,
            },
          ],
        }),
      } as never,
    );
    expect(scopedFound.items).toEqual([]);

    const mdHtml = renderToStaticMarkup(
      createElement(ChatMarkdown, {
        markdown: 'Inspect [Monochrome Swimlane Matrix](mdmedia://prototype/pt_kanban_1).',
      }),
    );
    expect(mdHtml).toContain('data-reference-kind="prototype"');

    const chipHtml = renderToStaticMarkup(
      createElement(ChatReferenceChip, {
        reference: found.items[0]!,
      }),
    );
    expect(chipHtml).toContain('data-reference-kind="prototype"');
  });

  it('executes read_prototype to inspect saved prototype metadata and /workspace source files with scope enforcement', async () => {
    const binaryFrame = encodeSnapshotBinary({
      version: 1,
      template: 'vite-react',
      createdAt: 1_710_000_000_000,
      entries: [
        {
          path: '/',
          type: 'directory',
          mode: 0o755,
          mtimeMs: 1_710_000_000_000,
        },
        {
          path: '/workspace',
          type: 'directory',
          mode: 0o755,
          mtimeMs: 1_710_000_000_000,
        },
        {
          path: '/workspace/src',
          type: 'directory',
          mode: 0o755,
          mtimeMs: 1_710_000_000_000,
        },
        {
          path: '/workspace/package.json',
          type: 'file',
          mode: 0o644,
          mtimeMs: 1_710_000_000_000,
          data: new TextEncoder().encode('{"name":"calc"}'),
        },
        {
          path: '/workspace/src/App.tsx',
          type: 'file',
          mode: 0o644,
          mtimeMs: 1_710_000_000_000,
          data: new TextEncoder().encode(
            'export default function App() { return <h1>Pricing Tier Calculator</h1>; }',
          ),
        },
      ],
    });

    setChatMediaReaderDepsForTests({
      listPrototypes: async () => ({
        prototypes: [
          {
            id: 'pt_calc_1',
            title: 'Pricing Calculator',
            template: 'vite-react',
            fileCount: 2,
            updatedAt: 1_710_000_000_000,
            lastPrompt: 'Build a pricing calculator',
          },
        ],
      }),
      getPrototype: async (_uid: string, id: string) => ({
        id,
        title: 'Pricing Calculator',
        template: 'vite-react',
        entryPort: 3000,
        createdAt: 1_710_000_000_000,
        updatedAt: 1_710_000_010_000,
        lastPrompt: 'Build a pricing calculator',
        lastInteractionId: null,
        prototype: {
          revision: 3,
          updatedAt: 1_710_000_010_000,
          fileCount: 2,
          snapshotBytes: binaryFrame.byteLength,
        },
      }),
      loadPrototypeSnapshotBinary: async () => ({
        binaryFrame,
        revision: 3,
      }),
    } as never);

    const detailOut = await executeChatToolCall(
      'read_prototype',
      { prototypeId: 'mdmedia://prototype/pt_calc_1' },
      makeToolCtx(),
    );
    expect(detailOut.isError).toBeUndefined();
    const protoSummary = detailOut.modelSummary.prototype as {
      id: string;
      title: string;
      files: string[];
      content: string;
    };
    expect(protoSummary.id).toBe('pt_calc_1');
    expect(protoSummary.title).toBe('Pricing Calculator');
    expect(protoSummary.files).toEqual(['package.json', 'src/App.tsx']);
    expect(protoSummary.content).toContain('Pricing Tier Calculator');

    const forbiddenCaller: Caller = {
      kind: 'apiKey',
      uid: 'user_proto_1',
      keyId: 'key_no_proto',
      scopes: ['chat:use', 'narrations:read'] as ApiKeyScope[],
    };
    const denied = await executeChatToolCall(
      'read_prototype',
      { prototypeId: 'pt_calc_1' },
      makeToolCtx({ caller: forbiddenCaller }),
    );
    expect(denied.isError).toBe(true);
    expect(denied.modelSummary.error).toBe('insufficient_scope');
  });

  it('wires /prototype -> create_prototype staged confirmation carrying # references into createPrototype', async () => {
    const slash = getSlashCommand('prototype');
    expect(slash?.toolName).toBe('create_prototype');

    const specRef: ChatEntityReference = {
      uri: 'mdmedia://tree-doc/t1/pricing-spec.md',
      kind: 'tree-doc',
      id: 't1',
      subId: 'pricing-spec.md',
      title: 'Pricing Spec',
      href: '/trees/t1/pricing-spec.md',
    };

    const stagedOutcome = await executeChatToolCall(
      'create_prototype',
      {
        title: 'Interactive Pricing Calculator',
        prompt: 'Build an interactive tier calculator from Pricing Spec with annual billing toggle.',
        template: 'vite-react',
      },
      makeToolCtx({
        references: [specRef],
      } as Partial<ChatToolContext>),
    );

    expect(stagedOutcome.isError).toBeUndefined();
    expect(stagedOutcome.stagedPayload).toBeDefined();
    expect(stagedOutcome.stagedPayload?.validatedInput).toMatchObject({
      title: 'Interactive Pricing Calculator',
      template: 'vite-react',
      references: [specRef],
    });

    const card = stagedOutcome.uiParts?.[0];
    expect(card?.kind).toBe('action-card');
    if (card?.kind === 'action-card') {
      expect(card.toolName).toBe('create_prototype');
      expect(card.state).toBe('staged');
      expect(card.cardActions?.[0]).toMatchObject({
        kind: 'confirm',
        label: 'Build prototype',
        primary: true,
      });
    }

    // Confirm staged action via confirmStagedChatAction and verify it creates the prototype and returns Open prototype route
    const store = createInMemoryChatStore();
    const thread = await store.createThread(userCaller.uid, { title: 'Launch Prep' });
    const asstMsgId = 'msg_create_proto_1';
    await store.appendMessage(userCaller.uid, thread.id, {
      id: asstMsgId,
      ownerUid: userCaller.uid,
      role: 'assistant',
      text: 'Staged prototype creation.',
      createdAt: Date.now(),
      resultParts: stagedOutcome.uiParts,
    });
    await store.putStagedAction(userCaller.uid, {
      callId: 'call_proto_1',
      ownerUid: userCaller.uid,
      threadId: thread.id,
      messageId: asstMsgId,
      toolName: 'create_prototype',
      state: 'staged',
      validatedInput: stagedOutcome.stagedPayload!.validatedInput,
      targetRoute: '/prototypes',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    let capturedCreateBody: Record<string, unknown> | null = null;
    const confirmed = await confirmStagedChatAction({
      caller: userCaller,
      callId: 'call_proto_1',
      origin: 'http://localhost:3100',
      signal: new AbortController().signal,
      store,
      executors: {
        create_prototype: async ({ validatedInput }) => {
          capturedCreateBody = validatedInput;
          return {
            cardState: 'succeeded',
            generationId: null,
            itemId: 'pt_created_99',
            targetRoute: '/prototypes/pt_created_99',
            cardTitle: 'Interactive Pricing Calculator',
            cardMeta: 'Vite + React · Live prototype',
            progressMessage: null,
            cardActions: [
              {
                kind: 'open-route',
                label: 'Open prototype',
                href: '/prototypes/pt_created_99',
              },
            ],
          };
        },
      },
    });

    expect(capturedCreateBody).toMatchObject({
      title: 'Interactive Pricing Calculator',
      references: [specRef],
    });
    expect(confirmed.card?.state).toBe('succeeded');
    expect(confirmed.card?.targetRoute).toBe('/prototypes/pt_created_99');
  });
});

describe('Slice 2 — Prototype # Studio Context Injection & Inline / Studio Tool Turns', () => {
  it('resolves # references into <studio_references> on streamPrototypeModelStep while enforcing caller scopes and preserving 1-pass streaming', async () => {
    setChatMediaReaderDepsForTests({
      getStoryboard: async (_uid, id) => ({
        id,
        title: 'Launch Teaser Board',
        createdAt: 1,
        updatedAt: 2,
        storyboard: {
          revision: 1,
          updatedAt: 2,
          document: {
            version: 1,
            premise: 'Three-act product reveal.',
            beats: [
              {
                id: 'beat_1',
                title: 'Opening Cue',
                purpose: 'Hook viewer',
                script: 'Every second counts on the stage.',
                visual: 'Monochrome countdown clock',
                notes: '',
                status: 'decided',
                estimatedSeconds: 12,
              },
            ],
          },
        },
      }),
      loadOwnedNarration: async (_uid, id) => ({
        id,
        ownerUid: userCaller.uid,
        title: 'Keynote Voiceover',
        status: 'ready',
        voice: 'Puck',
        model: 'gemini-2.5-flash-preview-tts',
        createdAt: 1,
        updatedAt: 2,
        durationMs: 45_000,
        adapted: false,
        sourceMarkdown: '# Keynote\nWelcome to the cue deck.',
        transcript: 'Welcome to the cue deck.',
      }),
    } as never);

    const refs: ChatEntityReference[] = [
      {
        uri: 'mdmedia://storyboard/sb_launch',
        kind: 'storyboard',
        id: 'sb_launch',
        title: 'Launch Teaser Board',
        href: '/storyboards/sb_launch',
      },
      {
        uri: 'mdmedia://narration/nar_keynote',
        kind: 'narration',
        id: 'nar_keynote',
        title: 'Keynote Voiceover',
        href: '/narration/nar_keynote',
      },
    ];

    let capturedSystemInstruction = '';
    const envelopes: unknown[] = [];

    await streamPrototypeModelStep({
      caller: userCaller,
      origin: 'http://localhost:3100',
      requestBody: {
        toolUseEnabled: false,
        references: refs,
        messages: [
          { role: 'system', text: 'You are the Studio Prototype Builder.' },
          { role: 'user', text: 'Build a beat pacing timer from #Launch Teaser Board and #Keynote Voiceover.' },
        ],
      },
      signal: new AbortController().signal,
      contentStreamClient: {
        async generateContentStream(params) {
          capturedSystemInstruction = String(params.config?.systemInstruction ?? '');
          return (async function* () {
            yield {
              candidates: [
                {
                  content: {
                    parts: [{ text: 'Building timer.' }],
                  },
                },
              ],
            } as never;
          })();
        },
      },
      onEnvelope: (env) => {
        envelopes.push(env);
      },
    });

    expect(capturedSystemInstruction).toContain('You are the Studio Prototype Builder.');
    expect(capturedSystemInstruction).toContain('<studio_references>');
    expect(capturedSystemInstruction).toContain('Launch Teaser Board');
    expect(capturedSystemInstruction).toContain('Every second counts on the stage.');
    expect(capturedSystemInstruction).toContain('Welcome to the cue deck.');
    expect(envelopes.length).toBeGreaterThanOrEqual(2);

    // Scoped API key with `storyboards:read` ONLY must not leak narration transcript
    const restrictedCaller: Caller = {
      kind: 'apiKey',
      uid: userCaller.uid,
      keyId: 'key_sb_only',
      scopes: ['prototypes:write', 'storyboards:read'] as ApiKeyScope[],
    };
    const restrictedBlock = await resolvePrototypeStudioReferencesBlock({
      caller: restrictedCaller,
      references: refs,
      origin: 'http://localhost:3100',
      signal: new AbortController().signal,
    });
    expect(restrictedBlock).toContain('Launch Teaser Board');
    expect(restrictedBlock).not.toContain('Welcome to the cue deck.');
  });

  it('runs inline /image Studio tool turns inside a prototype timeline without polluting chatThreads and confirms staged cards in place', async () => {
    const chatStore = createInMemoryChatStore();
    const protoTurnStore = createInMemoryPrototypeTurnStore([
      {
        id: 'pt_kanban_1',
        ownerUid: userCaller.uid,
        title: 'Monochrome Swimlane Matrix',
        template: 'vite-react',
        revision: 2,
      },
    ]);

    let stepCount = 0;
    const turnResult = await runPrototypeStudioTurn({
      caller: userCaller,
      prototypeId: 'pt_kanban_1',
      turnId: 'turn_img_1',
      text: 'Minimal monochrome hero illustration for our swimlane header',
      slashCommand: 'image',
      origin: 'http://localhost:3100',
      signal: new AbortController().signal,
      chatStore,
      prototypeTurnStore: protoTurnStore,
      interactionsClient: {
        async create() {
          const current = stepCount++;
          return (async function* () {
            if (current === 0) {
              yield {
                event_type: 'interaction.created',
                interaction: { id: 'ix_proto_slash_1' },
              } as never;
              yield {
                event_type: 'step.start',
                index: 0,
                step: {
                  type: 'function_call',
                  id: 'call_proto_img_1',
                  name: 'generate_image',
                  arguments: {
                    prompt: 'Minimal monochrome architectural swimlane illustration',
                    title: 'Swimlane Hero',
                    aspectRatio: '16:9',
                  },
                },
              } as never;
              yield {
                event_type: 'step.stop',
                index: 0,
              } as never;
            } else {
              yield {
                event_type: 'interaction.created',
                interaction: { id: 'ix_proto_slash_2' },
              } as never;
              yield {
                event_type: 'step.delta',
                index: 0,
                delta: {
                  type: 'text',
                  text: 'Staged **Swimlane Hero** below — click Generate to render it.',
                },
              } as never;
            }
          })();
        },
      },
    });

    expect(turnResult.aborted).toBe(false);
    expect(turnResult.turn?.slashCommand).toBe('image');
    expect(turnResult.turn?.assistantText).toContain('Swimlane Hero');
    expect(turnResult.turn?.resultParts?.[0]?.kind).toBe('action-card');

    // Crucially: zero threads were created in global Studio Chat (`1 Prototype === 1 Dedicated Chat`)!
    const globalThreads = await chatStore.listThreads(userCaller.uid);
    expect(globalThreads).toHaveLength(0);

    // Confirming the staged action updates the card directly on the prototype turn!
    const confirmed = await confirmStagedChatAction({
      caller: userCaller,
      callId: 'call_proto_img_1',
      origin: 'http://localhost:3100',
      signal: new AbortController().signal,
      store: chatStore,
      prototypeTurnStore: protoTurnStore,
      executors: {
        generate_image: async () => ({
          cardState: 'running',
          generationId: 'gen_img_99',
          itemId: 'img_swimlane_hero',
          targetRoute: '/image/img_swimlane_hero',
          progressMessage: 'Rendering frame…',
          cardActions: [
            {
              kind: 'open-route',
              label: 'Open image',
              href: '/image/img_swimlane_hero',
            },
          ],
        }),
      },
    });

    expect(confirmed.card?.state).toBe('running');
    expect(confirmed.card?.itemId).toBe('img_swimlane_hero');

    const savedTurns = await protoTurnStore.listTurns(userCaller.uid, 'pt_kanban_1');
    expect(savedTurns).toHaveLength(1);
    const updatedPart = savedTurns[0]?.resultParts?.[0];
    expect(updatedPart?.kind).toBe('action-card');
    if (updatedPart?.kind === 'action-card') {
      expect(updatedPart.state).toBe('running');
      expect(updatedPart.itemId).toBe('img_swimlane_hero');
    }

    // Replaying confirmation is idempotent
    const replayed = await confirmStagedChatAction({
      caller: userCaller,
      callId: 'call_proto_img_1',
      origin: 'http://localhost:3100',
      signal: new AbortController().signal,
      store: chatStore,
      prototypeTurnStore: protoTurnStore,
    });
    expect(replayed.replayed).toBe(true);
    expect(replayed.card?.itemId).toBe('img_swimlane_hero');

    // Canceling an already-confirmed card throws 409 action_already_submitted
    await expect(
      cancelStagedChatAction({
        caller: userCaller,
        callId: 'call_proto_img_1',
        store: chatStore,
        prototypeTurnStore: protoTurnStore,
      }),
    ).rejects.toBeInstanceOf(ChatConfirmError);
  });

  it('cancels staged action cards cleanly on prototype turns, enforces chat:use scope, and transitions aborted slash turns out of pending', async () => {
    const chatStore = createInMemoryChatStore();
    const protoTurnStore = createInMemoryPrototypeTurnStore([
      {
        id: 'pt_kanban_2',
        ownerUid: userCaller.uid,
        title: 'Swimlane Studio',
        template: 'vite-react',
        revision: 1,
      },
    ]);

    const noChatCaller: Caller = {
      kind: 'apiKey',
      uid: userCaller.uid,
      keyId: 'k_no_chat',
      scopes: ['prototypes:write', 'images:create'] as ApiKeyScope[],
    };
    await expect(
      runPrototypeStudioTurn({
        caller: noChatCaller,
        prototypeId: 'pt_kanban_2',
        text: 'Generate hero image',
        slashCommand: 'image',
        origin: 'http://localhost:3100',
        signal: new AbortController().signal,
        chatStore,
        prototypeTurnStore: protoTurnStore,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'insufficient_scope' });

    let stepIdx = 0;
    await runPrototypeStudioTurn({
      caller: userCaller,
      prototypeId: 'pt_kanban_2',
      turnId: 'turn_cancel_1',
      text: 'Generate ambient pad',
      slashCommand: 'music',
      origin: 'http://localhost:3100',
      signal: new AbortController().signal,
      chatStore,
      prototypeTurnStore: protoTurnStore,
      interactionsClient: {
        async create() {
          const current = stepIdx++;
          return (async function* () {
            if (current === 0) {
              yield {
                event_type: 'interaction.created',
                interaction: { id: 'ix_cancel_1' },
              } as never;
              yield {
                event_type: 'step.start',
                index: 0,
                step: {
                  type: 'function_call',
                  id: 'call_proto_music_1',
                  name: 'generate_music',
                  arguments: {
                    prompt: 'Warm analog synth pad',
                    title: 'Swimlane Pad',
                  },
                },
              } as never;
              yield { event_type: 'step.stop', index: 0 } as never;
            } else {
              yield {
                event_type: 'step.delta',
                index: 0,
                delta: { type: 'text', text: 'Staged Swimlane Pad.' },
              } as never;
            }
          })();
        },
      },
    });

    const canceled = await cancelStagedChatAction({
      caller: userCaller,
      callId: 'call_proto_music_1',
      store: chatStore,
      prototypeTurnStore: protoTurnStore,
    });
    expect(canceled.replayed).toBe(false);
    expect(canceled.action.state).toBe('canceled');
    expect(canceled.card?.state).toBe('canceled');
    expect(canceled.card?.cardActions).toEqual([]);

    const canceledAgain = await cancelStagedChatAction({
      caller: userCaller,
      callId: 'call_proto_music_1',
      store: chatStore,
      prototypeTurnStore: protoTurnStore,
    });
    expect(canceledAgain.replayed).toBe(true);
    expect(canceledAgain.card?.state).toBe('canceled');

    const abortController = new AbortController();
    let abortStep = 0;
    const abortedRun = await runPrototypeStudioTurn({
      caller: userCaller,
      prototypeId: 'pt_kanban_2',
      turnId: 'turn_aborted_slash',
      text: 'Generate poster',
      slashCommand: 'image',
      origin: 'http://localhost:3100',
      signal: abortController.signal,
      chatStore,
      prototypeTurnStore: protoTurnStore,
      interactionsClient: {
        async create() {
          const current = abortStep++;
          return (async function* () {
            if (current === 0) {
              yield {
                event_type: 'interaction.created',
                interaction: { id: 'ix_abort_1' },
              } as never;
              yield {
                event_type: 'step.start',
                index: 0,
                step: {
                  type: 'function_call',
                  id: 'call_proto_abort_1',
                  name: 'generate_image',
                  arguments: {
                    prompt: 'Monochrome poster',
                    title: 'Poster Draft',
                    aspectRatio: '16:9',
                  },
                },
              } as never;
              yield { event_type: 'step.stop', index: 0 } as never;
            } else {
              abortController.abort();
              throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
            }
          })();
        },
      },
    });
    expect(abortedRun.aborted).toBe(true);
    const allTurns = await protoTurnStore.listTurns(userCaller.uid, 'pt_kanban_2');
    const abortedTurn = allTurns.find((t) => t.id === 'turn_aborted_slash');
    expect(abortedTurn?.status).toBe('aborted');
  });

  it('merges Turn-1 # references into follow-up prototype build turns without including slash-turn refs', () => {
    const refA: ChatEntityReference = {
      uri: 'mdmedia://tree-doc/t1/pricing.md',
      kind: 'tree-doc',
      id: 't1',
      subId: 'pricing.md',
      title: 'Pricing Spec',
      href: '/trees/t1/pricing.md',
    };
    const refB: ChatEntityReference = {
      uri: 'mdmedia://storyboard/sb_1',
      kind: 'storyboard',
      id: 'sb_1',
      title: 'Launch Board',
      href: '/storyboards/sb_1',
    };
    const slashOnlyRef: ChatEntityReference = {
      uri: 'mdmedia://image/img_9',
      kind: 'image',
      id: 'img_9',
      title: 'Slash Image',
      href: '/image/img_9',
    };

    const priorTurns: PrototypeTurnRecord[] = [
      {
        id: 't_1',
        userPrompt: 'Build pricing matrix from #Pricing Spec',
        assistantText: 'Built.',
        status: 'completed',
        model: 'gemini-4-argon',
        effort: 'medium',
        interactionId: null,
        references: [refA],
        thoughtSummary: null,
        toolActivities: [],
        checkpointId: null,
        errorMessage: null,
        createdAt: 100,
        updatedAt: 110,
      },
      {
        id: 't_slash',
        userPrompt: '/image hero',
        assistantText: 'Staged.',
        status: 'completed',
        model: 'gemini-4-argon',
        effort: 'medium',
        interactionId: null,
        slashCommand: 'image',
        references: [slashOnlyRef],
        thoughtSummary: null,
        toolActivities: [],
        checkpointId: null,
        errorMessage: null,
        createdAt: 120,
        updatedAt: 130,
      },
    ];

    expect(collectMergedPrototypeReferences(priorTurns, undefined)).toEqual([refA]);
    expect(collectMergedPrototypeReferences(priorTurns, [refB])).toEqual([refB, refA]);
  });
});

describe('Slice 3 — Context-Aware Launchpad & Upgraded PrototypePromptThread', () => {
  it('forwards active # references on StudioPrototypeModelClient requests and clears them when unset', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const client = createStudioPrototypeModelClient({
      prototypeId: 'pt_kanban_1',
      supportsTools: false,
      fetchImpl: async (_url, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        const sse = [
          `data: ${JSON.stringify({ event: { type: 'text.delta', text: 'ok' } })}\n\n`,
          `data: ${JSON.stringify({ event: { type: 'response.done', usage: { promptTokens: 10, outputTokens: 2 } } })}\n\n`,
        ].join('');
        return new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    const ref: ChatEntityReference = {
      uri: 'mdmedia://tree-doc/t1/spec.md',
      kind: 'tree-doc',
      id: 't1',
      subId: 'spec.md',
      title: 'Swimlane Spec',
      href: '/trees/t1/spec.md',
    };

    (client as unknown as { setActiveReferences: (refs?: readonly ChatEntityReference[]) => void }).setActiveReferences([ref]);
    for await (const _ev of client.chat(
      {
        messages: [{ role: 'user', text: 'Build board from #Swimlane Spec' }],
        toolUseEnabled: false,
      },
      new AbortController().signal,
    )) {
      // consume stream
    }
    expect(capturedBodies[0]?.references).toEqual([ref]);

    (client as unknown as { setActiveReferences: (refs?: readonly ChatEntityReference[]) => void }).setActiveReferences(undefined);
    for await (const _ev of client.chat(
      {
        messages: [{ role: 'user', text: 'Tighten card padding' }],
        toolUseEnabled: false,
      },
      new AbortController().signal,
    )) {
      // consume stream
    }
    expect(capturedBodies[1]?.references).toBeUndefined();
  });

  it('renders + Context on /prototypes launchpad and Pinned Stage Bar, # chips, / cards, Copy/TTS, and Restore version in PrototypePromptThread', () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        'run',
        '--tsconfig-override',
        './studio/tsconfig.json',
        'test/studio/fixtures/prototype-zero-discipline-render-fixture.tsx',
      ],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString() || result.stdout.toString());
    }
    expect(result.stdout.toString()).toContain('PASS: Slice 3');
  });
});

describe('Slice 4 — Single Right-Panel Unification & Studio Thread X Preservation', () => {
  it('removes desktop left chat split from PrototypePage, portals prototype chat into ContextPanel, preserves Thread X, and renders peek banner', () => {
    const studioSrc = resolve(import.meta.dir, '../../studio/src');
    const slotPath = resolve(studioSrc, 'components/shell/prototype-chat-slot.tsx');
    expect(existsSync(slotPath)).toBe(true);

    const pageSource = readFileSync(
      resolve(studioSrc, 'components/prototypes/prototype-page.tsx'),
      'utf8',
    );
    expect(pageSource).not.toContain('id="prototype-prompt-pane"');
    expect(pageSource).not.toContain('mobileSurface');
    expect(pageSource).toContain('!item.slashCommand');
    expect(pageSource).toContain('PrototypeChatContent');
    expect(pageSource).toContain('usePublishChatViewContext');
    expect(pageSource).toContain("surface: 'prototype'");
    // Must NEVER clobber activeThreadId ("Thread X") when entering a prototype
    expect(pageSource).not.toContain('startNewThread(');
    expect(pageSource).not.toContain('selectThread(');

    const studioTurnServerSource = readFileSync(
      resolve(studioSrc, 'lib/prototypes/prototype-studio-turn-server.ts'),
      'utf8',
    );
    expect(studioTurnServerSource).not.toContain('@google/genai');

    const contextPanelSource = readFileSync(
      resolve(studioSrc, 'components/shell/context-panel.tsx'),
      'utf8',
    );
    expect(contextPanelSource).toContain('PrototypeChatSlot');
    expect(contextPanelSource).toContain('prototype-chat-switcher');

    const result = Bun.spawnSync(
      [
        process.execPath,
        'run',
        '--tsconfig-override',
        './studio/tsconfig.json',
        'test/studio/fixtures/prototype-zero-discipline-render-fixture.tsx',
      ],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString() || result.stdout.toString());
    }
    expect(result.stdout.toString()).toContain('PASS: Slice 4');
  });
});
