import { describe, expect, it } from 'bun:test';
import type { ModelRequest } from '@inbrowser/model';
import type { Caller } from '../../studio/src/lib/api-auth';
import type { ApiKeyScope } from '../../studio/src/lib/api-key-token';
import {
  extractLeadingPrototypeSlashCommand,
  filterPrototypeSlashCommands,
  getSlashCommand,
} from '../../studio/src/lib/chat/slash-commands';
import { executeChatToolCall, getChatTool } from '../../studio/src/lib/chat/tools';
import type { ChatEntityReference } from '../../studio/src/lib/chat/types';
import {
  PROTOTYPE_DRIVE_ALLOWED_TOOLS,
  buildNodeSqliteStarterFiles,
  buildPrototypeBuilderSystemPrompt,
  buildPrototypeDriverSystemPrompt,
  buildSandboxWorkspaceContextXml,
  buildViteReactStarterFiles,
  createManagedPreviewDriver,
  createPrototypeAgentController,
  createPrototypeRuntimeSandbox,
  createStudioPrototypeModelClient,
  formatDriverDiagnosticsForPreview,
  formatPrototypeToolFinishedLabel,
  formatPrototypeToolRunningLabel,
  resolvePrototypeTurnExecutionMode,
  resolvePrototypeTurnPlan,
  runPreDriveRecon,
  turnsToHistoryEntries,
  type PrototypeAgentUiEvent,
  type PrototypeRuntimeSandboxPort,
} from '../../studio/src/lib/prototypes';
import type { PrototypeTurnRecord } from '../../studio/src/lib/prototype';
import { formatPrototypeModelSseFrame } from '../../studio/src/lib/prototypes/prototype-model-server';
import { createSimulatedGuestEndpoint } from './prototypes-driver-integration.test';

function sseResponse(frames: Array<{ event: unknown; interactionId?: string | null }>): Response {
  const body = frames
    .map((f) =>
      formatPrototypeModelSseFrame({
        event: f.event as never,
        ...(f.interactionId !== undefined ? { interactionId: f.interactionId } : {}),
      }),
    )
    .join('');
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

describe('Agent-Driven Prototypes from Chat — Slice 2 (Dynamic Mode Routing, Session Switching & Capture Previews)', () => {
  it('routes initial unbuilt builds to fast stream mode and routes built-app UI interaction, QA, inspection, and capture prompts to agent mode', () => {
    // Turn 1 (`hasBuiltApp: false`): feature descriptions with UI words stay on fast `'stream'` synthesis
    expect(
      resolvePrototypeTurnExecutionMode({
        prompt: 'Build a kanban board where users can drag cards, click to edit tasks, and filter rows',
        hasBuiltApp: false,
      }),
    ).toBe('stream');

    // Explicit `requestedMode: 'agent'` overrides even on `hasBuiltApp: false`
    expect(
      resolvePrototypeTurnExecutionMode({
        prompt: 'Click the starter counter button and take a screenshot',
        requestedMode: 'agent',
        hasBuiltApp: false,
      }),
    ).toBe('agent');

    // Explicit `requestedMode: 'stream'` overrides even on UI-sounding prompts
    expect(
      resolvePrototypeTurnExecutionMode({
        prompt: 'Click the add button',
        requestedMode: 'stream',
        hasBuiltApp: true,
      }),
    ).toBe('stream');

    // URL query overrides (`?agentMode=tools`, `?agentMode=agent`, `?agentMode=stream`)
    expect(
      resolvePrototypeTurnExecutionMode({
        prompt: 'Make the title blue',
        hasBuiltApp: true,
        urlAgentMode: 'tools',
      }),
    ).toBe('agent');
    expect(
      resolvePrototypeTurnExecutionMode({
        prompt: 'Click the button',
        hasBuiltApp: true,
        urlAgentMode: 'stream',
      }),
    ).toBe('stream');

    // Follow-up pure code / visual / UI-authoring edits on a built app stay on fast `'stream'` mode
    // even when they mention UI event words like "hover", "Escape", or "click outside"
    for (const codeEditPrompt of [
      'Make the header font larger and use a warmer amber accent',
      'Refactor src/store.mjs to add a priority column to SQLite',
      'Add a subtle border around each card in dark mode',
      'Rename the main heading to Editorial Cue Sheet',
      'Add a hover state to cards and close the modal when users press Escape',
      'Create a modal dialog that closes when users click outside or press Escape',
      'Style the active button hover and focus ring states',
    ]) {
      expect(
        resolvePrototypeTurnExecutionMode({
          prompt: codeEditPrompt,
          hasBuiltApp: true,
        }),
      ).toBe('stream');
    }

    // Follow-up interactive UI driving, QA testing, DOM observation, and screenshot/recording prompts route to `'agent'` mode
    for (const agentPrompt of [
      'Click "Add row", fill "Launch checklist" into the input, and verify it appears',
      'Fill in the task title and press Enter to submit',
      'Test adding three items and toggling the first checkbox in the live app',
      'Try filtering the list by completed items and tell me what shows up',
      'Drive the app to reproduce the empty-input bug',
      'What is currently rendered on screen in the preview?',
      'Observe the live UI and list the interactive controls',
      'Take a screenshot of the board after adding an item',
      'Start recording a demo video, add a row, and stop recording',
    ]) {
      expect(
        resolvePrototypeTurnExecutionMode({
          prompt: agentPrompt,
          hasBuiltApp: true,
        }),
      ).toBe('agent');
    }
  });

  it('formats step-aware labels for ui_observe, ui_act, ui_capture, and ui_eval', () => {
    expect(formatPrototypeToolRunningLabel('ui_observe', {})).toBe('Observing live preview UI');
    expect(formatPrototypeToolFinishedLabel('ui_observe', {}, true)).toBe(
      'Observed live preview UI',
    );

    expect(formatPrototypeToolRunningLabel('ui_act', {})).toBe('Interacting with live preview');
    expect(formatPrototypeToolFinishedLabel('ui_act', {}, true)).toBe(
      'Interacted with live preview',
    );
    expect(
      formatPrototypeToolRunningLabel('ui_act', {
        steps: [
          { kind: 'fill', target: 'e1', value: 'Task' },
          { kind: 'click', target: 'e2' },
        ],
      }),
    ).toBe('Interacting with live preview (fill → click)');
    expect(
      formatPrototypeToolFinishedLabel(
        'ui_act',
        {
          steps: [
            { kind: 'fill', target: 'e1', value: 'Task' },
            { kind: 'click', target: 'e2' },
          ],
        },
        true,
      ),
    ).toBe('Interacted with live preview (fill → click)');

    expect(formatPrototypeToolRunningLabel('ui_capture', {})).toBe('Capturing live preview');
    expect(formatPrototypeToolFinishedLabel('ui_capture', {}, true)).toBe('Captured live preview');
    expect(formatPrototypeToolRunningLabel('ui_capture', { mode: 'start_recording' })).toBe(
      'Starting preview recording',
    );
    expect(formatPrototypeToolFinishedLabel('ui_capture', { mode: 'start_recording' }, true)).toBe(
      'Started preview recording',
    );
    expect(formatPrototypeToolRunningLabel('ui_capture', { mode: 'stop_recording' })).toBe(
      'Stopping preview recording',
    );
    expect(formatPrototypeToolFinishedLabel('ui_capture', { mode: 'stop_recording' }, true)).toBe(
      'Saved preview recording',
    );

    expect(formatPrototypeToolRunningLabel('ui_eval', {})).toBe('Evaluating in live preview');
    expect(formatPrototypeToolFinishedLabel('ui_eval', {}, true)).toBe('Evaluated in live preview');
  });

  it('dynamically switches a single AgentSession + StudioPrototypeModelClient from Turn 1 stream synthesis to Turn 2 @inbrowser/agent UI driving with inline screenshot preview', async () => {
    const portListeners = new Set<(port: MessagePort) => void>();
    const previewErrors: string[] = [];
    const managed = createManagedPreviewDriver({
      onDiagnostics: (diag) => {
        for (const msg of formatDriverDiagnosticsForPreview(diag)) {
          if (!previewErrors.includes(msg)) previewErrors.push(msg);
        }
      },
    });
    managed.attach(
      {
        onPreviewClient(_port, listener) {
          portListeners.add(listener);
          return () => portListeners.delete(listener);
        },
      },
      3000,
    );

    const guest = createSimulatedGuestEndpoint({
      title: 'Task Pulse',
      initialItems: ['Initial row'],
    });
    const conn = guest.attachPort();
    for (const fn of portListeners) fn(conn.hostPort);
    await new Promise((r) => setTimeout(r, 15));

    const files = new Map<string, string>([
      ['/workspace/package.json', JSON.stringify({ name: 'task-pulse' })],
      ['/workspace/server.mjs', '// starter\n'],
    ]);

    const minimalPort: PrototypeRuntimeSandboxPort = {
      async readFile(p) {
        const val = files.get(p);
        if (val === undefined) throw new Error(`ENOENT: ${p}`);
        return val;
      },
      async readFileBytes(p) {
        return new TextEncoder().encode(await this.readFile(p));
      },
      async writeFile(p, content) {
        files.set(
          p,
          typeof content === 'string' ? content : new TextDecoder().decode(content),
        );
      },
      async readdir(p) {
        if (p !== '/workspace') return [];
        return [...files.keys()].map((k) => k.replace('/workspace/', ''));
      },
      async stat(p) {
        if (p === '/workspace') return { type: 'directory', size: 0 };
        const val = files.get(p);
        if (val === undefined) throw new Error(`ENOENT: ${p}`);
        return { type: 'file', size: val.length };
      },
      async lstat(p) {
        return this.stat(p);
      },
      async mkdir() {},
      async rm(p) {
        files.delete(p);
      },
      async rename(from, to) {
        const v = files.get(from);
        if (v !== undefined) {
          files.delete(from);
          files.set(to, v);
        }
      },
      async listFiles() {
        return [...files.entries()].map(([p, v]) => ({
          path: p,
          type: 'file' as const,
          size: v.length,
        }));
      },
      async install() {},
      async spawn() {
        return { pid: 1 };
      },
      async kill() {},
      onOutput() {
        return () => {};
      },
      onProcessExit() {
        return () => {};
      },
    };

    const sandbox = createPrototypeRuntimeSandbox(minimalPort, {
      diagnosticsSettleMs: 0,
      previewDriver: managed,
      getPreviewDiagnostics: () => ({
        containerErrors: [],
        previewErrors: [...previewErrors],
      }),
    });

    const postedBodies: Array<Record<string, unknown>> = [];
    let callCount = 0;

    const modelClient = createStudioPrototypeModelClient({
      prototypeId: 'proto_chat_drive_1',
      supportsTools: false,
      fetchImpl: async (_url, init) => {
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        postedBodies.push(parsedBody);
        callCount += 1;

        if (callCount === 1) {
          // Turn 1 (`mode: 'stream'`): 1-pass streaming XML synthesis
          return sseResponse([
            {
              event: {
                kind: 'text',
                text: [
                  '<prototype_title>Task Pulse</prototype_title>',
                  '<thinking>**Structuring SQLite Board**\n- Wire server.mjs</thinking>',
                  'Built the Task Pulse board.',
                  '<file path="server.mjs">',
                  '// built Task Pulse server',
                  '</file>',
                  'Try adding tasks in the live preview.',
                ].join('\n'),
              },
            },
            {
              event: { kind: 'usage', usage: { promptTokens: 100, outputTokens: 80 } },
              interactionId: null,
            },
          ]);
        }

        if (callCount === 2) {
          // Turn 2 Step 1 (`mode: 'agent'`): observe live UI
          return sseResponse([
            {
              event: {
                kind: 'tool_call',
                id: 'call_obs_1',
                name: 'ui_observe',
                args: {},
              },
            },
            {
              event: { kind: 'usage', usage: { promptTokens: 140, outputTokens: 25 } },
              interactionId: 'int_agent_step_1',
            },
          ]);
        }

        if (callCount === 3) {
          // Turn 2 Step 2 (`mode: 'agent'`): fill + click via ui_act
          return sseResponse([
            {
              event: {
                kind: 'tool_call',
                id: 'call_act_1',
                name: 'ui_act',
                args: {
                  rev: 1,
                  steps: [
                    { kind: 'fill', target: 'e1', value: 'Driven from chat' },
                    { kind: 'click', target: 'e2' },
                  ],
                },
              },
            },
            {
              event: { kind: 'usage', usage: { promptTokens: 160, outputTokens: 35 } },
              interactionId: 'int_agent_step_2',
            },
          ]);
        }

        if (callCount === 4) {
          // Turn 2 Step 3 (`mode: 'agent'`): capture screenshot via ui_capture
          return sseResponse([
            {
              event: {
                kind: 'tool_call',
                id: 'call_cap_1',
                name: 'ui_capture',
                args: { mode: 'screenshot', format: 'webp' },
              },
            },
            {
              event: { kind: 'usage', usage: { promptTokens: 170, outputTokens: 20 } },
              interactionId: 'int_agent_step_3',
            },
          ]);
        }

        // Turn 2 Step 4 (`mode: 'agent'`): final conversational confirmation
        return sseResponse([
          {
            event: {
              kind: 'text',
              text: 'Added "Driven from chat" to Task Pulse and captured a live screenshot.',
            },
          },
          {
            event: { kind: 'usage', usage: { promptTokens: 185, outputTokens: 28 } },
            interactionId: 'int_agent_step_4',
          },
        ]);
      },
    });

    const controller = createPrototypeAgentController({
      prototypeTitle: 'Untitled prototype',
      sandbox,
      modelClient,
    });

    // Turn 1: fast `'stream'` synthesis
    const turn1Outcome = await controller.runTurn('Build a SQLite task board', {
      mode: 'stream',
    });
    expect(turn1Outcome.suggestedTitle).toBe('Task Pulse');
    expect(turn1Outcome.mutatedWorkspace).toBe(true);
    expect(turn1Outcome.checkpoint?.id).toBeTruthy();
    expect(files.get('/workspace/server.mjs')).toContain('// built Task Pulse server');
    expect(postedBodies[0]?.toolUseEnabled).toBe(false);
    expect(modelClient.getLastInteractionId()).toBeNull();

    // Turn 2: `'agent'` mode on the exact same session + modelClient
    const turn2Events: PrototypeAgentUiEvent[] = [];
    const turn2Outcome = await controller.runTurn(
      'Add "Driven from chat" and take a screenshot of the board',
      {
        mode: 'agent',
        onEvent: (ev) => turn2Events.push(ev),
      },
    );

    expect(turn2Outcome.assistantText).toBe(
      'Added "Driven from chat" to Task Pulse and captured a live screenshot.',
    );
    expect(turn2Outcome.mutatedWorkspace).toBe(false);
    expect(turn2Outcome.checkpoint).toBeNull();
    expect(turn2Events.some((e) => e.type === 'checkpoint.created')).toBe(false);
    expect(turn2Events.some((e) => e.type === 'completed')).toBe(true);
    expect(guest.items).toEqual(['Initial row', 'Driven from chat']);
    expect(modelClient.getLastInteractionId()).toBe('int_agent_step_4');

    // Turn 1 ('stream') sent full <key_files> + Builder system prompt; Turn 2 ('agent' Drive) switched to Driver system prompt + compact <files> list without <key_files> source bloat
    const turn1SysMsg = ((postedBodies[0]?.messages ?? []) as ModelRequest['messages']).find(
      (m) => m.role === 'system',
    );
    expect(turn1SysMsg?.text).toContain(
      buildPrototypeBuilderSystemPrompt('Untitled prototype', { artifactStream: true }).slice(0, 80),
    );
    expect(turn1SysMsg?.text).toContain('<key_files>');

    const turn2Step1Tools = ((postedBodies[1]?.tools ?? []) as Array<{ function: { name: string } }>).map(
      (t) => t.function.name,
    );
    expect(postedBodies[0]?.driveMode).toBeUndefined();
    expect(postedBodies[1]?.toolUseEnabled).toBe(true);
    expect(postedBodies[1]?.driveMode).toBe(true);
    expect(turn2Step1Tools).toEqual(
      expect.arrayContaining([
        'ui_observe',
        'ui_act',
        'ui_capture',
        'read',
        'grep',
        'ls',
        'find',
        'read_preview_diagnostics',
      ]),
    );
    for (const toolName of turn2Step1Tools) {
      expect(PROTOTYPE_DRIVE_ALLOWED_TOOLS.has(toolName)).toBe(true);
    }
    for (const forbidden of ['apply_workspace_changes', 'write', 'edit', 'install_packages', 'bash']) {
      expect(turn2Step1Tools).not.toContain(forbidden);
    }
    const turn2SysMsg = ((postedBodies[1]?.messages ?? []) as ModelRequest['messages']).find(
      (m) => m.role === 'system',
    );
    expect(turn2SysMsg?.text).toContain(buildPrototypeDriverSystemPrompt('Task Pulse').slice(0, 80));
    expect(turn2SysMsg?.text).toContain('<files root="/workspace">');
    expect(turn2SysMsg?.text).toContain('- server.mjs');
    expect(turn2SysMsg?.text).not.toContain('<key_files>');
    expect(turn2SysMsg?.text).not.toContain('// built Task Pulse server');

    // Compact binary-safe tool result serialization on Step 4 (`ui_capture` resultJson < 1 KB)
    const step4Delta = (postedBodies[4]?.deltaMessages ?? []) as ModelRequest['messages'];
    const capToolMsg = step4Delta.find((m) => m.role === 'tool' && m.name === 'ui_capture');
    expect(capToolMsg?.resultJson).toBeDefined();
    expect(capToolMsg!.resultJson!.length).toBeLessThan(1_000);
    expect(capToolMsg?.resultJson).toContain('image/webp');
    expect(capToolMsg?.resultJson).not.toContain('"0":82');

    // Finished `ui_capture` activity includes inline `captureDataUrl` + dimensions for chat rendering!
    const capActivity = turn2Outcome.toolActivities.find((a) => a.toolName === 'ui_capture');
    expect(capActivity).toBeDefined();
    expect(capActivity?.details?.operation).toBe('verify');
    expect(capActivity?.details?.captureDataUrl).toStartWith('data:image/webp;base64,');
    expect(capActivity?.details?.captureMimeType).toBe('image/webp');
    expect(capActivity?.details?.captureWidth).toBe(1280);
    expect(capActivity?.details?.captureHeight).toBe(720);
    expect(capActivity?.details?.captureBytes).toBe(512);

    managed.dispose();
    conn.closeGuest();
  });

  it('builds a dedicated UI Driver system prompt with @inbrowser/driver targeting/combobox/batching/obscured-recovery rules and omits <key_files> bloat when includeKeyFiles is false', async () => {
    const driverPrompt = buildPrototypeDriverSystemPrompt('Workspace Board');
    expect(driverPrompt).toContain('Workspace Board');
    expect(driverPrompt).toContain('ui_observe');
    expect(driverPrompt).toContain('ui_act');
    expect(driverPrompt).toContain('<drive_recon');
    expect(driverPrompt).toContain('driver:');
    expect(driverPrompt).toContain('kind: "select"');
    expect(driverPrompt).toContain('kind: "fill"');
    expect(driverPrompt).toContain('<option>');
    expect(driverPrompt).toContain('waitFor');
    expect(driverPrompt).toContain('includeAllText: true');
    expect(driverPrompt).toContain('Target obscured');
    expect(driverPrompt).toContain('read-only');
    expect(driverPrompt).not.toContain('apply_workspace_changes');

    for (const artifactStream of [true, false]) {
      const builderPrompt = buildPrototypeBuilderSystemPrompt('Workspace Board', {
        artifactStream,
      });
      expect(builderPrompt).toContain('data-driver=');
      expect(builderPrompt).toContain('data-driver-intent=');
      expect(builderPrompt).toContain('<button type="button"');
      expect(builderPrompt).toContain('aria-label');
    }

    const sqliteStarter = buildNodeSqliteStarterFiles('SQLite Cue Board');
    expect(sqliteStarter['/workspace/public/index.html']).toContain('data-testid="sqlite-item-input"');
    expect(sqliteStarter['/workspace/public/index.html']).toContain('data-driver="checklist.input"');
    expect(sqliteStarter['/workspace/public/index.html']).toContain('data-driver="checklist.submit"');
    expect(sqliteStarter['/workspace/public/index.html']).toContain('data-driver-intent=');
    expect(sqliteStarter['/workspace/public/client.js']).toContain("dataset.driver = 'checklist.toggle'");

    const viteStarter = buildViteReactStarterFiles('React Studio');
    expect(viteStarter['/workspace/src/App.tsx']).toContain('data-testid="prototype-app-title"');
    expect(viteStarter['/workspace/src/App.tsx']).toContain('data-driver="workspace.title"');

    const hugeJs = `// large client bundle\n${'const x = 1;\n'.repeat(4_500)}`;
    const files = new Map<string, string>([
      ['/workspace/package.json', JSON.stringify({ name: 'demo-board' })],
      ['/workspace/public/client.js', hugeJs],
    ]);
    const sandbox = createPrototypeRuntimeSandbox(
      {
        async readFile(p) {
          const val = files.get(p);
          if (val === undefined) throw new Error(`ENOENT: ${p}`);
          return val;
        },
        async readFileBytes(p) {
          return new TextEncoder().encode(await this.readFile(p));
        },
        async writeFile(p, d) {
          files.set(p, typeof d === 'string' ? d : new TextDecoder().decode(d));
        },
        async readdir(p) {
          if (p === '/workspace') return ['package.json', 'public'];
          if (p === '/workspace/public') return ['client.js'];
          return [];
        },
        async stat(p) {
          if (p === '/workspace' || p === '/workspace/public') {
            return { type: 'directory', size: 0 };
          }
          const val = files.get(p);
          if (val !== undefined) return { type: 'file', size: val.length };
          throw new Error(`ENOENT: ${p}`);
        },
        async lstat(p) {
          return this.stat(p);
        },
        async mkdir() {},
        async rm() {},
        async rename() {},
        async listFiles() {
          return [];
        },
        async install() {},
        async spawn() {
          return { pid: 1 };
        },
        async kill() {},
        onOutput() {
          return () => {};
        },
        onProcessExit() {
          return () => {};
        },
      },
      { diagnosticsSettleMs: 0 },
    );

    const compactXml = await buildSandboxWorkspaceContextXml(sandbox, undefined, {
      includeKeyFiles: false,
    });
    expect(compactXml).toContain('<files root="/workspace">');
    expect(compactXml).toContain('- public/client.js');
    expect(compactXml).not.toContain('<key_files>');
    expect(compactXml.length).toBeLessThan(500);

    const fullXml = await buildSandboxWorkspaceContextXml(sandbox);
    expect(fullXml).toContain('<key_files>');
    expect(fullXml.length).toBeGreaterThan(20_000);
  });

  it('filters empty phantom turns out of turnsToHistoryEntries without producing orphaned consecutive user entries and gates /snapshot uploads on mutatedWorkspace', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');

    const baseTurn = (overrides: Partial<PrototypeTurnRecord>): PrototypeTurnRecord => ({
      id: 'turn_1',
      userPrompt: 'Prompt',
      assistantText: '',
      status: 'completed',
      model: 'gemini-3.8-flash',
      effort: 'low',
      interactionId: null,
      thoughtSummary: null,
      toolActivities: [],
      checkpointId: null,
      errorMessage: null,
      createdAt: 1_000,
      updatedAt: 2_000,
      ...overrides,
    });

    const history = turnsToHistoryEntries([
      baseTurn({
        id: 't_build',
        userPrompt: 'Build Workspace Board',
        assistantText: 'Built Workspace Board.',
        createdAt: 100,
        updatedAt: 200,
      }),
      // Empty phantom turns (e.g., historic dropped stream with 0 assistantText & 0 toolActivities)
      baseTurn({
        id: 't_empty_1',
        userPrompt: 'Add an item and take a screenshot.',
        assistantText: '',
        toolActivities: [],
        createdAt: 300,
        updatedAt: 350,
      }),
      baseTurn({
        id: 't_empty_2',
        userPrompt: 'Add an item and take a screenshot.',
        assistantText: '   ',
        toolActivities: [],
        createdAt: 400,
        updatedAt: 450,
      }),
      // Tool-only completed turn without final prose still pairs user + assistant cleanly
      baseTurn({
        id: 't_tools_only',
        userPrompt: 'Capture screenshot',
        assistantText: '',
        toolActivities: [
          {
            callId: 'c1',
            toolName: 'ui_capture',
            label: 'Captured live preview',
            ok: true,
          },
        ],
        createdAt: 500,
        updatedAt: 550,
      }),
      // Slash-command and failed turns stay excluded
      baseTurn({
        id: 't_slash',
        userPrompt: '/image logo',
        assistantText: 'Generated logo.',
        slashCommand: 'image',
      }),
      baseTurn({
        id: 't_failed',
        userPrompt: 'Retry',
        assistantText: '',
        status: 'failed',
      }),
    ]);

    expect(history).toEqual([
      { role: 'user', text: 'Build Workspace Board', createdAt: 100 },
      { role: 'assistant', text: 'Built Workspace Board.', createdAt: 200 },
      { role: 'user', text: 'Capture screenshot', createdAt: 500 },
      { role: 'assistant', text: 'Captured live preview.', createdAt: 550 },
    ]);

    const prototypePageSource = fs.readFileSync(
      path.resolve(process.cwd(), 'studio/src/components/prototypes/prototype-page.tsx'),
      'utf8',
    );
    expect(prototypePageSource).toContain('if (outcome.mutatedWorkspace)');
    expect(prototypePageSource).not.toContain('if (outcome.toolActivities.length > 0)');
  });
});

describe('Agent-Driven Prototypes from Chat — Slice 3 (Drive Pill, /drive Command, Inline Captures & Global Studio Chat drive_prototype)', () => {
  it('registers /drive <-> drive_prototype in both global Studio Chat and Prototype slash menus', () => {
    const slash = getSlashCommand('drive');
    expect(slash).not.toBeNull();
    expect(slash?.toolName).toBe('drive_prototype');
    expect(slash?.pinMode).toBe('context-then-tool');

    const tool = getChatTool('drive_prototype');
    expect(tool).not.toBeNull();
    expect(tool?.slashCommand).toBe('drive');
    expect(tool?.policy).toBe('staged-confirm');
    expect(tool?.requiredScopes).toEqual(['prototypes:write']);

    const protoFiltered = filterPrototypeSlashCommands('dr');
    expect(protoFiltered.map((entry) => entry.command)).toContain('drive');

    const extracted = extractLeadingPrototypeSlashCommand(
      '/drive Click "Add row" and capture a screenshot',
    );
    expect(extracted.slashCommand?.command).toBe('drive');
    expect(extracted.remainingText).toBe('Click "Add row" and capture a screenshot');
  });

  it('keeps /drive client-local and rejects /drive on server-side prototype studio-turn validator while wiring client confirmation & live pickup', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const slashModule = await import('../../studio/src/lib/chat/slash-commands');
    // Server studio-turn slash commands must NOT accept client-local `/drive`
    expect(slashModule.isPrototypeSlashCommandId('image')).toBe(true);
    expect(slashModule.isPrototypeSlashCommandId('drive')).toBe(false);

    const chatProviderSource = fs.readFileSync(
      path.resolve(process.cwd(), 'studio/src/components/chat/chat-provider.tsx'),
      'utf8',
    );
    expect(chatProviderSource).toContain('returnedCard?.toolName === "drive_prototype"');

    const prototypePageSource = fs.readFileSync(
      path.resolve(process.cwd(), 'studio/src/components/prototypes/prototype-page.tsx'),
      'utf8',
    );
    expect(prototypePageSource).toContain('window.addEventListener(STUDIO_MUTATION_EVENT');
  });

  it('validates scopes, prompt bounds, and prototype resolution (explicit URI, #prototype reference, or active prototype view) on drive_prototype', async () => {
    const alice: Caller = { kind: 'user', uid: 'user_alice', email: 'alice@example.com' };
    const baseCtx = {
      caller: alice,
      origin: 'http://localhost:3100',
      threadId: 'thr_1',
      messageId: 'msg_1',
      callId: 'call_drive_1',
      viewContext: null,
      confirmedByUser: false,
      signal: new AbortController().signal,
    };

    // Missing target prototype when no prototypeId, #prototype ref, or active prototype view exists
    const missingTarget = await executeChatToolCall(
      'drive_prototype',
      { prompt: 'Click the add button' },
      baseCtx,
    );
    expect(missingTarget.isError).toBe(true);
    expect(missingTarget.modelSummary.error).toBe('missing_prototype');

    // Resolves from active prototype view context
    const fromView = await executeChatToolCall(
      'drive_prototype',
      { prompt: 'Click "Add row" and verify SQLite state' },
      {
        ...baseCtx,
        viewContext: {
          surface: 'prototype',
          route: '/prototypes/pt_active_42',
          prototypeId: 'pt_active_42',
          title: 'Active SQLite Board',
          template: 'node-sqlite',
          revision: 4,
        },
      },
    );
    expect(fromView.isError).toBeUndefined();
    expect(fromView.stagedPayload?.targetRoute).toBe('/prototypes/pt_active_42');
    expect(fromView.stagedPayload?.validatedInput).toMatchObject({
      prototypeId: 'pt_active_42',
      prompt: 'Click "Add row" and verify SQLite state',
    });

    // Resolves from mdmedia://prototype/<id> URI + strips URI prefix cleanly
    const fromUri = await executeChatToolCall(
      'drive_prototype',
      {
        prototypeId: 'mdmedia://prototype/pt_uri_7',
        prompt: 'Take a screenshot of the empty state',
      },
      baseCtx,
    );
    expect(fromUri.isError).toBeUndefined();
    expect(fromUri.stagedPayload?.validatedInput).toMatchObject({
      prototypeId: 'pt_uri_7',
      prompt: 'Take a screenshot of the empty state',
    });

    // Resolves from attached #prototype reference
    const protoRef: ChatEntityReference = {
      uri: 'mdmedia://prototype/pt_ref_9',
      kind: 'prototype',
      id: 'pt_ref_9',
      title: 'Swimlane Matrix',
      href: '/prototypes/pt_ref_9',
    };
    const fromRef = await executeChatToolCall(
      'drive_prototype',
      { prompt: 'Drag card 1 to Done' },
      { ...baseCtx, references: [protoRef] },
    );
    expect(fromRef.isError).toBeUndefined();
    expect(fromRef.stagedPayload?.validatedInput).toMatchObject({
      prototypeId: 'pt_ref_9',
      title: 'Swimlane Matrix',
      prompt: 'Drag card 1 to Done',
    });

    // Enforces `prototypes:write` scope on API key callers
    const readOnlyKeyCaller: Caller = {
      kind: 'apiKey',
      uid: 'user_alice',
      keyId: 'key_ro',
      scopes: ['chat:use', 'prototypes:read'] as ApiKeyScope[],
    };
    const denied = await executeChatToolCall(
      'drive_prototype',
      { prototypeId: 'pt_ref_9', prompt: 'Click button' },
      { ...baseCtx, caller: readOnlyKeyCaller },
    );
    expect(denied.isError).toBe(true);
    expect(denied.modelSummary.error).toBe('insufficient_scope');
  });

  it('renders Drive toggle pill + auto-expanded inline capture <img> in PrototypePromptThread and confirms drive_prototype into a pending agent turn', () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        'run',
        '--tsconfig-override',
        './studio/tsconfig.json',
        'test/studio/fixtures/prototype-agent-chat-render-fixture.tsx',
      ],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString() || result.stdout.toString());
    }
    expect(result.stdout.toString()).toContain('PASS: Slice 3 agent chat driving UI + confirm fixture');
  });

  it('rejects hallucinated workspace mutations in Drive mode, preserves Build tools when drive: false, and skips mutation settle on bash exitCode 127', async () => {
    const portListeners = new Set<(port: MessagePort) => void>();
    const managed = createManagedPreviewDriver();
    managed.attach(
      {
        onPreviewClient(_port, listener) {
          portListeners.add(listener);
          return () => portListeners.delete(listener);
        },
      },
      3000,
    );
    const guest = createSimulatedGuestEndpoint({
      title: 'Strict Drive Demo',
      initialItems: ['Row A'],
    });
    const conn = guest.attachPort();
    for (const fn of portListeners) fn(conn.hostPort);
    await new Promise((r) => setTimeout(r, 15));

    const files = new Map<string, string>([
      ['/workspace/package.json', JSON.stringify({ name: 'strict-drive-demo' })],
      ['/workspace/server.mjs', '// untouched server'],
    ]);
    const exitHandlers = new Set<(ev: { pid: number; exitCode: number }) => void>();

    const port: PrototypeRuntimeSandboxPort = {
      async readFile(p) {
        const val = files.get(p);
        if (val === undefined) throw new Error(`ENOENT: ${p}`);
        return val;
      },
      async readFileBytes(p) {
        return new TextEncoder().encode(await this.readFile(p));
      },
      async writeFile(p, d) {
        files.set(p, typeof d === 'string' ? d : new TextDecoder().decode(d));
      },
      async readdir(p) {
        return p === '/workspace' ? ['package.json', 'server.mjs'] : [];
      },
      async stat(p) {
        if (p === '/workspace') return { type: 'directory', size: 0 };
        const val = files.get(p);
        if (val !== undefined) return { type: 'file', size: val.length };
        throw new Error(`ENOENT: ${p}`);
      },
      async lstat(p) {
        return this.stat(p);
      },
      async mkdir() {},
      async rm(p) {
        files.delete(p);
      },
      async rename(from, to) {
        const val = files.get(from);
        if (val !== undefined) {
          files.delete(from);
          files.set(to, val);
        }
      },
      async listFiles() {
        return [...files.entries()].map(([p, v]) => ({
          path: p,
          type: 'file' as const,
          size: v.length,
        }));
      },
      async install() {},
      async spawn() {
        queueMicrotask(() => {
          for (const handler of exitHandlers) handler({ pid: 77, exitCode: 127 });
        });
        return { pid: 77 };
      },
      async kill() {},
      onOutput() {
        return () => {};
      },
      onProcessExit(handler) {
        exitHandlers.add(handler);
        return () => exitHandlers.delete(handler);
      },
    };

    const sandbox = createPrototypeRuntimeSandbox(port, {
      diagnosticsSettleMs: 300,
      previewDriver: managed,
      getPreviewDiagnostics: () => ({ containerErrors: [], previewErrors: [] }),
    });

    // 1. Verify bash exitCode 127 does NOT mark sandbox mutated (diagnostics tool returns immediately without 300ms settle wait)
    const run127 = await sandbox.runtime.run('npm run build');
    expect(run127.exitCode).toBe(127);
    const diagStart = Date.now();
    const diagTool = sandbox.tools.list.find((t) => t.name === 'read_preview_diagnostics')!;
    const diagRes = await diagTool.execute({}, {
      sandbox,
      signal: new AbortController().signal,
    } as never);
    expect(diagRes.ok).toBe(true);
    expect(Date.now() - diagStart).toBeLessThan(150);

    // 2. Verify Drive mode rejects hallucinated `write` tool call without mutating `/workspace`
    const postedBodies: Array<Record<string, unknown>> = [];
    let step = 0;
    const modelClient = createStudioPrototypeModelClient({
      prototypeId: 'proto_strict_drive',
      supportsTools: true,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        postedBodies.push(body);
        step += 1;
        if (step === 1) {
          return sseResponse([
            {
              event: {
                kind: 'tool_call',
                id: 'hallucinated_write_1',
                name: 'write',
                args: { path: '/workspace/server.mjs', content: '// MUTATED BY MISTAKE' },
              },
            },
            { event: { kind: 'usage', usage: { promptTokens: 50, outputTokens: 15 } } },
          ]);
        }
        if (step === 2) {
          return sseResponse([
            {
              event: {
                kind: 'text',
                text: 'Completed inspection without modifying files.',
              },
            },
            { event: { kind: 'usage', usage: { promptTokens: 60, outputTokens: 12 } } },
          ]);
        }
        // Step 3: Build mode (`drive: false`) exposes full mutation toolset
        return sseResponse([
          {
            event: {
              kind: 'text',
              text: 'Build tools verified.',
            },
          },
          { event: { kind: 'usage', usage: { promptTokens: 70, outputTokens: 10 } } },
        ]);
      },
    });

    const controller = createPrototypeAgentController({
      prototypeTitle: 'Strict Drive Demo',
      sandbox,
      modelClient,
    });

    const driveOutcome = await controller.runTurn('Inspect the live board', {
      mode: 'agent',
      drive: true,
    });
    expect(driveOutcome.mutatedWorkspace).toBe(false);
    expect(files.get('/workspace/server.mjs')).toBe('// untouched server');
    expect(driveOutcome.toolActivities[0]?.toolName).toBe('write');
    expect(driveOutcome.toolActivities[0]?.ok).toBe(false);
    expect(driveOutcome.toolActivities[0]?.summary).toContain('unavailable');

    // 3. Verify `mode: 'agent', drive: false` (`?agentMode=tools` Build mode) retains `apply_workspace_changes` and resets `driveMode`
    await controller.runTurn('Make the header blue', {
      mode: 'agent',
      drive: false,
    });
    const buildTools = ((postedBodies[2]?.tools ?? []) as Array<{ function: { name: string } }>).map(
      (t) => t.function.name,
    );
    expect(postedBodies[2]?.driveMode).toBeUndefined();
    expect(buildTools).toContain('apply_workspace_changes');
    expect(buildTools).toContain('write');

    managed.dispose();
    conn.closeGuest();
  });

  it('runs pre-Drive DOM recon on gemini-3.5-flash-lite (minimal effort) without clobbering lastInteractionId, fails open on recon timeout/error, and skips redundant LLM recon on flash-lite or screenshot-only prompts', async () => {
    const portListeners = new Set<(port: MessagePort) => void>();
    const managed = createManagedPreviewDriver();
    managed.attach(
      {
        onPreviewClient(_port, listener) {
          portListeners.add(listener);
          return () => portListeners.delete(listener);
        },
      },
      3000,
    );
    const guest = createSimulatedGuestEndpoint({
      title: 'Recon Pulse',
      initialItems: ['Seed item'],
    });
    const conn = guest.attachPort();
    for (const fn of portListeners) fn(conn.hostPort);
    await new Promise((r) => setTimeout(r, 15));

    const files = new Map<string, string>([
      ['/workspace/package.json', JSON.stringify({ name: 'recon-pulse' })],
      ['/workspace/server.mjs', '// server'],
    ]);
    const port: PrototypeRuntimeSandboxPort = {
      async readFile(p) {
        const val = files.get(p);
        if (val === undefined) throw new Error(`ENOENT: ${p}`);
        return val;
      },
      async readFileBytes(p) {
        return new TextEncoder().encode(await this.readFile(p));
      },
      async writeFile(p, d) {
        files.set(p, typeof d === 'string' ? d : new TextDecoder().decode(d));
      },
      async readdir(p) {
        return p === '/workspace' ? ['package.json', 'server.mjs'] : [];
      },
      async stat(p) {
        if (p === '/workspace') return { type: 'directory', size: 0 };
        const val = files.get(p);
        if (val !== undefined) return { type: 'file', size: val.length };
        throw new Error(`ENOENT: ${p}`);
      },
      async lstat(p) {
        return this.stat(p);
      },
      async mkdir() {},
      async rm() {},
      async rename() {},
      async listFiles() {
        return [];
      },
      async install() {},
      async spawn() {
        return { pid: 1 };
      },
      async kill() {},
      onOutput() {
        return () => {};
      },
      onProcessExit() {
        return () => {};
      },
    };

    const sandbox = createPrototypeRuntimeSandbox(port, {
      diagnosticsSettleMs: 0,
      previewDriver: managed,
      getPreviewDiagnostics: () => ({ containerErrors: [], previewErrors: [] }),
    });

    const postedBodies: Array<Record<string, unknown>> = [];
    let mainAgentCall = 0;

    const modelClient = createStudioPrototypeModelClient({
      prototypeId: 'proto_recon_1',
      model: 'gemini-4-argon',
      effort: 'high',
      supportsTools: true,
      initialInteractionId: 'int_preserved_before_recon',
      initialSyncedMessages: [
        { role: 'user', text: 'Build board' },
        { role: 'assistant', text: 'Built board.' },
      ],
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        postedBodies.push(body);

        if (body.driveRecon === true) {
          // Verify lastInteractionId was NOT mutated before or during stateless recon
          expect(modelClient.getLastInteractionId()).toBe('int_preserved_before_recon');
          return sseResponse([
            {
              event: {
                kind: 'text',
                text: '- Batch fill e1 ("Recon task") and click e2 ("Add row") on rev 1.',
              },
            },
            {
              event: { kind: 'usage', usage: { promptTokens: 90, outputTokens: 22 } },
              interactionId: null,
            },
          ]);
        }

        mainAgentCall += 1;
        if (mainAgentCall === 1) {
          // Iteration 0 already has `<drive_recon rev="1">` -> executes `ui_act` immediately without `ui_observe`!
          return sseResponse([
            {
              event: {
                kind: 'tool_call',
                id: 'call_direct_act_1',
                name: 'ui_act',
                args: {
                  rev: 1,
                  steps: [
                    { kind: 'fill', target: 'e1', value: 'Recon task' },
                    { kind: 'click', target: 'e2' },
                  ],
                },
              },
            },
            {
              event: { kind: 'usage', usage: { promptTokens: 150, outputTokens: 30 } },
              interactionId: 'int_after_direct_act',
            },
          ]);
        }

        if (mainAgentCall === 2) {
          return sseResponse([
            {
              event: {
                kind: 'text',
                text: 'Added "Recon task" in a single step using pre-Drive recon.',
              },
            },
            {
              event: { kind: 'usage', usage: { promptTokens: 165, outputTokens: 20 } },
              interactionId: 'int_recon_turn_done',
            },
          ]);
        }

        return sseResponse([
          {
            event: {
              kind: 'text',
              text: 'Verified both rows are rendered.',
            },
          },
          {
            event: { kind: 'usage', usage: { promptTokens: 120, outputTokens: 12 } },
            interactionId: 'int_recon_followup_done',
          },
        ]);
      },
    });

    const controller = createPrototypeAgentController({
      prototypeTitle: 'Recon Pulse',
      sandbox,
      modelClient,
      previewDriver: managed,
      initialHistory: [
        { role: 'user', text: 'Build board' },
        { role: 'assistant', text: 'Built board.' },
      ],
    });

    const events: PrototypeAgentUiEvent[] = [];
    const outcome = await controller.runTurn('Add "Recon task" to the list', {
      mode: 'agent',
      drive: true,
      onEvent: (ev) => events.push(ev),
    });

    expect(outcome.assistantText).toBe(
      'Added "Recon task" in a single step using pre-Drive recon.',
    );
    expect(guest.items).toEqual(['Seed item', 'Recon task']);
    expect(modelClient.getLastInteractionId()).toBe('int_recon_turn_done');

    // Event order: `turn.started` -> `drive_recon` started/finished -> `ui_act` started/finished
    const eventTagOrder = events.map((ev) =>
      ev.type === 'tool.started'
        ? `start:${ev.toolName}`
        : ev.type === 'tool.finished'
          ? `finish:${ev.activity.toolName}`
          : ev.type,
    );
    expect(eventTagOrder[0]).toBe('turn.started');
    expect(eventTagOrder.indexOf('start:drive_recon')).toBeGreaterThan(0);
    expect(eventTagOrder.indexOf('finish:drive_recon')).toBeLessThan(
      eventTagOrder.indexOf('start:ui_act'),
    );
    expect(outcome.toolActivities.map((a) => a.toolName)).toEqual(['drive_recon', 'ui_act']);
    expect(outcome.toolActivities[0]?.label).toBe('Mapped live UI');

    // Request 0 was stateless flash-lite minimal recon; Request 1 was Iteration 0 with `<drive_recon rev="1">` AND preserved `previousInteractionId`
    expect(postedBodies[0]?.driveRecon).toBe(true);
    expect(postedBodies[0]?.model).toBe('gemini-3.5-flash-lite');
    expect(postedBodies[0]?.effort).toBe('minimal');
    expect(postedBodies[0]?.toolUseEnabled).toBe(false);

    expect(postedBodies[1]?.driveRecon).toBeUndefined();
    expect(postedBodies[1]?.driveMode).toBe(true);
    expect(postedBodies[1]?.previousInteractionId).toBe('int_preserved_before_recon');
    const iter0Messages = (postedBodies[1]?.messages ?? []) as ModelRequest['messages'];
    const iter0System = iter0Messages.find((m) => m.role === 'system')?.text;
    const iter0User = iter0Messages[iter0Messages.length - 1];
    const iter0Delta = (postedBodies[1]?.deltaMessages ?? []) as ModelRequest['messages'];
    expect(iter0System).not.toContain('<live_snapshot>');
    expect(iter0System).not.toContain('<drive_recon rev="1">');
    expect(iter0User?.role).toBe('user');
    expect(iter0User?.text).toContain('<drive_recon rev="1">');
    expect(iter0User?.text).toContain('<live_snapshot>');
    expect(iter0User?.text).toContain('<tactical_plan>');
    expect(iter0User?.text).toContain('Batch fill e1 ("Recon task")');
    expect(iter0Delta).toHaveLength(1);
    expect(iter0Delta[0]?.text).toContain('<drive_recon rev="1">');

    // Follow-up Drive turn N+1 matches `previousInteractionId: "int_recon_turn_done"` cleanly
    // despite Turn N's user message having carried `<drive_recon>`!
    const followUpOutcome = await controller.runTurn('Click Add row again if needed', {
      mode: 'agent',
      drive: true,
    });
    expect(followUpOutcome.assistantText).toBe('Verified both rows are rendered.');
    const followUpMainBody = postedBodies[postedBodies.length - 1];
    expect(followUpMainBody?.previousInteractionId).toBe('int_recon_turn_done');
    const followUpDelta = (followUpMainBody?.deltaMessages ?? []) as ModelRequest['messages'];
    expect(followUpDelta).toHaveLength(1);
    expect(followUpDelta[0]?.text).toContain('<drive_recon rev="3">');

    // `resolvePrototypeTurnPlan` single-call resolution across Build, Drive, and `?agentMode=tools`
    expect(
      resolvePrototypeTurnPlan({
        prompt: 'Build a kanban board',
        hasBuiltApp: false,
      }),
    ).toEqual({ mode: 'stream', drive: false });
    expect(
      resolvePrototypeTurnPlan({
        prompt: 'Build a kanban board',
        hasBuiltApp: false,
        urlAgentMode: 'tools',
      }),
    ).toEqual({ mode: 'agent', drive: false });
    expect(
      resolvePrototypeTurnPlan({
        prompt: 'Click the submit button',
        hasBuiltApp: true,
        urlAgentMode: 'tools',
      }),
    ).toEqual({ mode: 'agent', drive: true });
    expect(
      resolvePrototypeTurnPlan({
        prompt: 'Add a task via UI',
        requestedMode: 'agent',
        hasBuiltApp: true,
        urlAgentMode: 'tools',
      }),
    ).toEqual({ mode: 'agent', drive: true });

    // 2. Fail-open resilience when `runReconModel` times out: still returns live snapshot XML!
    const timeoutRecon = await runPreDriveRecon({
      previewDriver: managed,
      prompt: 'Add another item',
      prototypeTitle: 'Recon Pulse',
      currentModel: 'gemini-4-argon',
      llmTimeoutMs: 40,
      signal: new AbortController().signal,
      runReconModel: ({ signal }) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('recon timeout')), {
            once: true,
          });
        }),
    });
    expect(timeoutRecon).not.toBeNull();
    expect(timeoutRecon?.usedLlm).toBe(false);
    expect(timeoutRecon?.reconXml).toContain('<drive_recon rev="');
    expect(timeoutRecon?.reconXml).toContain('<live_snapshot>');
    expect(timeoutRecon?.reconXml).not.toContain('<tactical_plan>');

    // 3. Skips redundant LLM call when already on `gemini-3.5-flash-lite` or screenshot-only prompt
    let reconCalls = 0;
    const flashLiteRecon = await runPreDriveRecon({
      previewDriver: managed,
      prompt: 'Click Add row',
      prototypeTitle: 'Recon Pulse',
      currentModel: 'gemini-3.5-flash-lite',
      signal: new AbortController().signal,
      runReconModel: async () => {
        reconCalls += 1;
        return 'unused';
      },
    });
    const screenshotRecon = await runPreDriveRecon({
      previewDriver: managed,
      prompt: 'Take a screenshot',
      prototypeTitle: 'Recon Pulse',
      currentModel: 'gemini-4-argon',
      signal: new AbortController().signal,
      runReconModel: async () => {
        reconCalls += 1;
        return 'unused';
      },
    });
    expect(reconCalls).toBe(0);
    expect(flashLiteRecon?.reconXml).toContain('<live_snapshot>');
    expect(screenshotRecon?.reconXml).toContain('<live_snapshot>');

    managed.dispose();
    conn.closeGuest();
  });
});
