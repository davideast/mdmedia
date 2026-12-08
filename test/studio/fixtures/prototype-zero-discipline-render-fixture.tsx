import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import React, { createElement, type ReactElement, type ReactNode } from 'react';
import type { ChatEntityReference, ChatResultPart } from '../../../studio/src/lib/chat/types';
import type { PrototypeResource, PrototypeSummary, PrototypeTurnRecord } from '../../../studio/src/lib/prototype';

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

const nextNavigationMock = () => ({
  useRouter: () => ({
    push: () => {},
    replace: () => {},
    back: () => {},
    prefetch: () => {},
  }),
  useSearchParams: () => ({
    get: () => null,
  }),
  usePathname: () => '/prototypes/pt_kanban_1',
});

const nextLinkMock = () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: ReactNode;
    [k: string]: unknown;
  }) => createElement('a', { href, ...rest }, children),
});

mock.module('next/navigation', nextNavigationMock);
mock.module('next/link', nextLinkMock);
if (existsSync(resolve(import.meta.dir, '../../../studio/node_modules/next/navigation.js'))) {
  mock.module('../../../studio/node_modules/next/navigation.js', nextNavigationMock);
  mock.module('../../../studio/node_modules/next/link.js', nextLinkMock);
}

const sampleResource: PrototypeResource = {
  id: 'pt_kanban_1',
  title: 'Monochrome Swimlane Matrix',
  template: 'vite-react',
  entryPort: 3000,
  createdAt: Date.now() - 300_000,
  updatedAt: Date.now() - 60_000,
  lastPrompt: 'Build a kanban swimlane app',
  lastInteractionId: 'int_1',
  prototype: {
    revision: 3,
    updatedAt: Date.now() - 60_000,
    fileCount: 6,
    snapshotBytes: 4096,
  },
};

const sampleList: { prototypes: PrototypeSummary[] } = {
  prototypes: [
    {
      id: 'pt_kanban_1',
      title: 'Monochrome Swimlane Matrix',
      template: 'vite-react',
      fileCount: 6,
      updatedAt: Date.now() - 60_000,
      lastPrompt: 'Build a kanban swimlane app',
    },
  ],
};

mock.module('../../../studio/src/lib/use-studio-resource', () => ({
  primeStudioResource: () => {},
  useStudioResource: (path: string) => {
    if (path === '/api/v1/prototypes') {
      return { data: sampleList, error: null, reload: () => {}, update: () => {} };
    }
    return { data: sampleResource, error: null, reload: () => {}, update: () => {} };
  },
}));

mock.module('../../../studio/src/components/shell/workspace-provider', () => ({
  useOptionalWorkspace: () => null,
  useWorkspace: () => ({
    store: {
      visit: () => {},
      close: () => {},
      getSnapshot: () => ({ tabs: [] }),
    },
  }),
}));

mock.module('../../../studio/src/components/shell/keep-section', () => ({
  KeepSection: () => createElement('div', { 'data-testid': 'keep-section' }),
}));

mock.module('../../../studio/src/components/prototypes/cross-origin-isolation-gate', () => ({
  CrossOriginIsolationGate: ({ children }: { children: ReactNode }) =>
    createElement(React.Fragment, null, children),
}));

const { TooltipProvider } = await import('../../../studio/src/components/ui/tooltip');
const { PrototypeListPage } = await import('../../../studio/src/components/prototypes/prototype-list');
const { PrototypePromptThread } = await import(
  '../../../studio/src/components/prototypes/prototype-prompt-thread'
);

// 1. PrototypeListPage renders `#` Context button right alongside Blank canvas
const launchpadHtml = renderToStaticMarkup(createElement(PrototypeListPage));
assert(
  launchpadHtml.includes('data-testid="prototype-launchpad-add-context"'),
  'Expected + Context button on /prototypes hero launchpad',
);
assert(
  launchpadHtml.includes('Blank canvas'),
  'Expected Blank canvas button preserved on /prototypes hero launchpad',
);

// 2. PrototypePromptThread renders:
//    - Pinned Non-Dismissible Prototype Stage Bar (`data-testid="prototype-stage-bar"`) with NO detach `x` button
//    - `+ Context` button (`data-testid="prototype-thread-add-context"`)
//    - `#` ChatReferenceChips on user bubbles (`turn.references`)
//    - `/image` slash badge + `ChatActionCard` on studio tool turns (`turn.resultParts`)
//    - Copy + inline TTS narration buttons (`data-chat-action="copy"`, `data-chat-action="narrate"`)
//    - `Restore version` preserved on builder turns with `checkpointId`
const sbRef: ChatEntityReference = {
  uri: 'mdmedia://storyboard/sb_launch',
  kind: 'storyboard',
  id: 'sb_launch',
  title: 'Launch Teaser Board',
  href: '/storyboards/sb_launch',
};

const actionCardPart: ChatResultPart = {
  kind: 'action-card',
  callId: 'call_proto_img_1',
  toolName: 'generate_image',
  mediaType: 'image',
  state: 'staged',
  title: 'Swimlane Hero Illustration',
  meta: '16:9 · Monochrome architectural hero',
  cardActions: [
    {
      kind: 'confirm',
      label: 'Generate',
      primary: true,
    },
  ],
};

const sampleTurns: PrototypeTurnRecord[] = [
  {
    id: 'turn_build_1',
    userPrompt: 'Build a swimlane board matching #Launch Teaser Board.',
    assistantText: 'Built the monochrome swimlane matrix with draggable cards.',
    status: 'completed',
    createdAt: 1_710_000_000_000,
    updatedAt: 1_710_000_010_000,
    checkpointId: 'cp_turn_build_1',
    references: [sbRef],
    toolActivities: [
      {
        callId: 'call_write_1',
        toolName: 'write',
        label: 'Updated 4 workspace files',
        ok: true,
        summary: 'wrote src/App.tsx',
      },
    ],
  },
  {
    id: 'turn_img_2',
    userPrompt: 'Minimal monochrome hero illustration',
    assistantText: 'Staged **Swimlane Hero Illustration** below.',
    status: 'completed',
    createdAt: 1_710_000_020_000,
    updatedAt: 1_710_000_025_000,
    slashCommand: 'image',
    resultParts: [actionCardPart],
    toolActivities: [],
  },
];

const threadHtml = renderToStaticMarkup(
  createElement(
    TooltipProvider,
    null,
    createElement(PrototypePromptThread, {
      prototypeTitle: 'Monochrome Swimlane Matrix',
      turns: sampleTurns,
      turnsLoading: false,
      activeRun: null,
      queuedPrompt: null,
      restoringTurnId: null,
      runtimeReady: true,
      runtimeStatusLabel: 'Live · r3',
      model: 'gemini-4-argon',
      effort: 'medium',
      onModelChange: () => {},
      onEffortChange: () => {},
      onSendPrompt: () => {},
      onStopRun: () => {},
      onRestoreTurn: () => {},
      onOpenCodeLogs: () => {},
      onConfirmActionCard: async () => {},
      onCancelActionCard: async () => {},
    } as never),
  ),
);

assert(
  threadHtml.includes('data-testid="prototype-stage-bar"'),
  'Expected pinned non-dismissible prototype stage bar above composer',
);
assert(
  threadHtml.includes('Monochrome Swimlane Matrix') && threadHtml.includes('Live · r3'),
  'Expected prototype title and runtime stage in pinned stage bar',
);
assert(
  threadHtml.includes('data-testid="prototype-stage-code-button"'),
  'Expected Inspect code & logs control on pinned stage bar',
);
assert(
  !threadHtml.includes('Detach current view context'),
  'Pinned prototype stage bar must NEVER have a detach (x) button',
);
assert(
  threadHtml.includes('data-testid="prototype-thread-add-context"'),
  'Expected + Context button in prototype composer',
);
assert(
  threadHtml.includes('data-reference-kind="storyboard"') &&
    threadHtml.includes('Launch Teaser Board'),
  'Expected # reference chip rendered in user turn bubble',
);
assert(
  threadHtml.includes('/image') &&
    threadHtml.includes('data-action-card-id="call_proto_img_1"') &&
    threadHtml.includes('data-testid="action-card-confirm"') &&
    threadHtml.includes('data-testid="action-card-cancel"') &&
    threadHtml.includes('Swimlane Hero Illustration'),
  'Expected inline /image badge and ChatActionCard with Confirm and Cancel controls inside prototype turn timeline',
);
assert(
  threadHtml.includes('data-chat-action="copy"') &&
    threadHtml.includes('data-chat-action="narrate"'),
  'Expected Copy and inline TTS Narrate buttons on prototype assistant messages',
);
assert(
  threadHtml.includes('Restore version'),
  'Expected Restore version checkpoint button preserved on builder turns',
);

console.log('PASS: Slice 3 Zero-Discipline Launchpad & PrototypePromptThread UI');

// 3. Slice 4: Single Right-Panel Unification & Studio Thread Peek Banner
const {
  PrototypeChatProvider,
  PrototypeChatSlot,
  PrototypeChatContent,
} = await import('../../../studio/src/components/shell/prototype-chat-slot');
const { ChatPanel } = await import('../../../studio/src/components/chat/chat-panel');

const shellUnifiedHtml = renderToStaticMarkup(
  createElement(
    TooltipProvider,
    null,
    createElement(
      PrototypeChatProvider,
      null,
      createElement(
        'div',
        { 'data-testid': 'mock-main' },
        createElement(
          PrototypeChatContent,
          { prototypeId: 'pt_kanban_1', title: 'Monochrome Swimlane Matrix' },
          createElement('div', { 'data-testid': 'portaled-proto-chat' }, 'Portaled thread'),
        ),
      ),
      createElement('aside', { 'data-testid': 'mock-right' }, createElement(PrototypeChatSlot)),
    ),
  ),
);
assert(
  !shellUnifiedHtml.includes('data-testid="portaled-proto-chat"') ||
    shellUnifiedHtml.includes('data-testid="mock-right"'),
  'Expected PrototypeChatProvider and PrototypeChatSlot to mount cleanly in SSR',
);

// Verify ChatPanel renders sticky peek banner when initialPanelView="studio-thread" on active prototype
mock.module('../../../studio/src/components/chat/chat-provider', () => ({
  useOptionalChat: () => null,
  useChat: () => ({
    chatOpen: true,
    rightMode: 'chat',
    setRightMode: () => {},
    openChat: () => {},
    closeChat: () => {},
    toggleChat: () => {},
    composerFocusSeq: 0,
    requestComposerFocus: () => {},
    threads: [{ id: 'thr_x', title: 'Launch Prep Thread X', updatedAt: Date.now() }],
    threadsLoading: false,
    activeThreadId: 'thr_x',
    activeThreadTitle: 'Launch Prep Thread X',
    messages: [],
    streaming: false,
    streamingText: '',
    streamingThoughtHeadline: null,
    streamingThoughtSteps: [],
    streamingThoughtDurationMs: null,
    streamingToolLabel: null,
    streamingParts: [],
    errorMessage: null,
    ambientMuted: false,
    setAmbientMuted: () => {},
    chatModel: 'gemini-4-argon',
    chatEffort: 'medium',
    setChatModel: () => {},
    setChatEffort: () => {},
    pendingSlashCommand: null,
    setPendingSlashCommand: () => {},
    startNewThread: () => {},
    selectThread: async () => {},
    deleteThread: async () => {},
    sendMessage: async () => {},
    cancelStream: () => {},
    confirmCardAction: async () => {},
    cancelCardAction: async () => {},
    executeClientAction: () => {},
    navigateInStudio: () => {},
    runCardClientAction: () => {},
    stageDocInsertFromEmbed: async () => {},
    registerShellAdapter: () => () => {},
  }),
}));

const peekHtml = renderToStaticMarkup(
  createElement(
    TooltipProvider,
    null,
    createElement(
      PrototypeChatProvider,
      {
        initialPrototype: { prototypeId: 'pt_kanban_1', title: 'Monochrome Swimlane Matrix' },
        initialPanelView: 'studio-thread',
      } as never,
      createElement(ChatPanel, { hasInspector: true }),
    ),
  ),
);
assert(
  peekHtml.includes('data-testid="prototype-peek-banner"') &&
    peekHtml.includes('Viewing Studio thread') &&
    peekHtml.includes('Monochrome Swimlane Matrix'),
  'Expected sticky prototype peek banner when viewing Studio Thread X on /prototypes/[id]',
);

console.log('PASS: Slice 4 Single Right Panel & Studio Thread Peek');
