import { mock } from 'bun:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import React, { createElement, type ReactElement, type ReactNode } from 'react';
import type { PrototypeResource, PrototypeSummary } from '../../../studio/src/lib/prototype';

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

let currentViewParam: string | null = null;

const nextNavigationMock = () => ({
  useRouter: () => ({
    push: () => {},
    replace: () => {},
    back: () => {},
    prefetch: () => {},
  }),
  useSearchParams: () => ({
    get: (key: string) => (key === 'view' ? currentViewParam : null),
  }),
  usePathname: () => '/prototypes/pt_render_1',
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
  id: 'pt_render_1',
  title: 'Editorial Cue Deck',
  template: 'vite-react',
  entryPort: 3000,
  createdAt: Date.now() - 300_000,
  updatedAt: Date.now() - 120_000,
  lastPrompt: 'Build an 8-pad interactive Web Audio cue trigger board',
  lastInteractionId: 'int_1',
  prototype: {
    revision: 3,
    updatedAt: Date.now() - 120_000,
    fileCount: 7,
    snapshotBytes: 4096,
  },
};

const sampleList: { prototypes: PrototypeSummary[] } = {
  prototypes: [
    {
      id: 'pt_render_1',
      title: 'Editorial Cue Deck',
      template: 'vite-react',
      fileCount: 7,
      updatedAt: Date.now() - 180_000, // ~3 min ago
      lastPrompt: 'Build an 8-pad interactive Web Audio cue trigger board',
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

const { TooltipProvider } = await import(
  '../../../studio/src/components/ui/tooltip'
);
const { PrototypeListPage, formatPrototypeUpdatedTime } = await import(
  '../../../studio/src/components/prototypes/prototype-list'
);
const { PrototypePage } = await import(
  '../../../studio/src/components/prototypes/prototype-page'
);
const { PrototypePromptThread } = await import(
  '../../../studio/src/components/prototypes/prototype-prompt-thread'
);

// 1. Render PrototypeListPage and verify launchpad composer, href='/prototypes/pt_render_1', lastPrompt, file count, and relative update time
const expectedRelTime = formatPrototypeUpdatedTime(sampleList.prototypes[0]!.updatedAt);
assert(expectedRelTime.length > 0);
const listHtml = renderToStaticMarkup(createElement(PrototypeListPage));
assert(listHtml.includes('Editorial Cue Deck'));
assert(listHtml.includes('Build an 8-pad interactive Web Audio cue trigger board'));
assert(listHtml.includes('7 files'));
assert(listHtml.includes(expectedRelTime));
assert(listHtml.includes('href="/prototypes/pt_render_1"'));
assert(!listHtml.includes('?view=code'));

// 2. Render PrototypePage in default preview mode (no ?view=code):
//    - Code drawer MUST NOT be rendered (`data-testid="prototype-code-drawer"` absent)
//    - Header actions place Open preview in new tab FIRST (quiet) and Run prototype SECOND (rightmost primary: bg-foreground text-background)
currentViewParam = null;
const previewPageHtml = renderToStaticMarkup(
  createElement(TooltipProvider, null, createElement(PrototypePage, { id: 'pt_render_1' })),
);
assert(previewPageHtml.includes('Editorial Cue Deck'));
assert(previewPageHtml.includes('data-testid="prototype-preview-stage"'));
assert(!previewPageHtml.includes('data-testid="prototype-code-drawer"'));

const openPreviewIdx = previewPageHtml.indexOf('aria-label="Open preview in new tab"');
const runActionIdx = previewPageHtml.indexOf('aria-label="Run prototype"');
assert(openPreviewIdx > 0 && runActionIdx > openPreviewIdx, 'Primary Run action must be rightmost');

// 3. Render PrototypePage with ?view=code:
//    - Code drawer IS rendered (`data-testid="prototype-code-drawer"` present)
currentViewParam = 'code';
const codePageHtml = renderToStaticMarkup(
  createElement(TooltipProvider, null, createElement(PrototypePage, { id: 'pt_render_1' })),
);
assert(codePageHtml.includes('data-testid="prototype-code-drawer"'));

// 4. Render PrototypePromptThread between ReAct tool rounds (even after Step 0 emitted a thoughtHeadline):
//    - Shows live `role="status"` "Generating next changes…" while waiting on Step 1 model output
//    - Hides the interim status once assistantText begins streaming
const betweenRoundsHtml = renderToStaticMarkup(
  createElement(
    TooltipProvider,
    null,
    createElement(PrototypePromptThread, {
      turns: [],
      turnsLoading: false,
      activeRun: {
        userPrompt: 'Build a todo app that uses shadcn and Vite',
        thoughtHeadline: 'Inspecting workspace',
        thoughtSteps: ['Inspecting workspace'],
        runningTools: [],
        completedTools: [
          {
            callId: 'call_1',
            toolName: 'ls',
            label: 'Listed /workspace',
            ok: true,
            summary: 'listed /workspace',
          },
          {
            callId: 'call_2',
            toolName: 'read',
            label: 'Read package.json',
            ok: true,
            summary: 'read /workspace/package.json',
          },
        ],
        assistantText: '',
        errorMessage: null,
      },
      queuedPrompt: null,
      restoringTurnId: null,
      runtimeReady: true,
      runtimeStatusLabel: 'Building live changes…',
      model: 'gemini-4-argon',
      effort: 'medium',
      onModelChange: () => {},
      onEffortChange: () => {},
      onSendPrompt: () => {},
      onStopRun: () => {},
      onRestoreTurn: () => {},
    }),
  ),
);
assert(
  betweenRoundsHtml.includes('Generating next changes…'),
  'Expected active status indicator between completed tool round and next model step',
);

const streamingSummaryHtml = renderToStaticMarkup(
  createElement(
    TooltipProvider,
    null,
    createElement(PrototypePromptThread, {
      turns: [],
      turnsLoading: false,
      activeRun: {
        userPrompt: 'Build a todo app that uses shadcn and Vite',
        thoughtHeadline: 'Inspecting workspace',
        thoughtSteps: ['Inspecting workspace'],
        runningTools: [],
        completedTools: [
          {
            callId: 'call_1',
            toolName: 'ls',
            label: 'Listed /workspace',
            ok: true,
            summary: 'listed /workspace',
          },
        ],
        assistantText: 'Built the interactive todo board with filters.',
        errorMessage: null,
      },
      queuedPrompt: null,
      restoringTurnId: null,
      runtimeReady: true,
      runtimeStatusLabel: 'Building live changes…',
      model: 'gemini-4-argon',
      effort: 'medium',
      onModelChange: () => {},
      onEffortChange: () => {},
      onSendPrompt: () => {},
      onStopRun: () => {},
      onRestoreTurn: () => {},
    }),
  ),
);
assert(streamingSummaryHtml.includes('Built the interactive todo board with filters.'));
assert(!streamingSummaryHtml.includes('Generating next changes…'));

console.log('PASS: PrototypeListPage and PrototypePage render cleanly across preview and ?view=code');
