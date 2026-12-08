import { describe, expect, it } from 'bun:test';
import type { GenerateContentParameters, GenerateContentResponse, Interactions } from '@google/genai';
import type { ModelEvent, ModelMessage, ToolSpec } from '@inbrowser/model';
import type {
  ChatContentStreamClient,
  ChatInteractionsClient,
} from '../../studio/src/lib/chat/interactions-stream';
import { normalizeEffortForModel } from '../../studio/src/lib/chat/types';
import {
  buildPrototypeBuilderSystemPrompt,
  createPrototypeAgentController,
} from '../../studio/src/lib/prototypes/prototype-agent';
import {
  createPrototypeModelSseStream,
  resolvePrototypeFirstTokenTimeoutMs,
  setPrototypeContentStreamClientForTests,
} from '../../studio/src/lib/prototypes/prototype-model-server';
import {
  createPrototypeRuntimeSandbox,
  type PrototypeRuntimeSandboxPort,
} from '../../studio/src/lib/prototypes/runtime-sandbox';
import { createStudioPrototypeModelClient } from '../../studio/src/lib/prototypes/studio-model-client';

const SAMPLE_TOOLS: ToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'write',
      description: 'Write UTF-8 text to a file in /workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
  },
];

function createMinimalSandboxPort(files: Map<string, string>): PrototypeRuntimeSandboxPort {
  return {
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
    async readdir() {
      return [];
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
      return [...files.entries()].map(([path, content]) => ({
        path,
        relativePath: path.replace(/^\/workspace\//, ''),
        type: 'file' as const,
        size: content.length,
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
}

describe('Prototype shared @google/genai Interactions ModelClient & SSE route', () => {
  it('streams thinking, tool_call, stateful previous_interaction_id tool continuation, and single turn-final usage', async () => {
    const recordedCalls: Interactions.CreateModelInteractionParamsStreaming[] = [];

    const fakeInteractions: ChatInteractionsClient = {
      async create(params) {
        recordedCalls.push(structuredClone(params));
        const callNum = recordedCalls.length;

        if (callNum === 1) {
          return (async function* (): AsyncGenerator<Interactions.InteractionSSEEvent> {
            yield {
              event_type: 'interaction.created',
              interaction: { id: 'int_proto_1', status: 'in_progress' },
            };
            yield {
              event_type: 'step.delta',
              index: 0,
              delta: {
                type: 'thought_summary',
                content: { type: 'text', text: '**Designing beat timer**\nUpdating App.tsx.' },
              } as unknown as Interactions.StepDelta['delta'],
            };
            yield {
              event_type: 'interaction.completed',
              interaction: {
                id: 'int_proto_1',
                status: 'requires_action',
                usage: {
                  total_input_tokens: 180,
                  total_output_tokens: 45,
                  total_thought_tokens: 20,
                },
                steps: [
                  {
                    type: 'function_call',
                    id: 'call_write_1',
                    name: 'write',
                    arguments: {
                      path: 'src/App.tsx',
                      content: 'export default function App() { return <h1>Beat Timer</h1>; }',
                    },
                  },
                ],
              },
            };
          })();
        }

        return (async function* (): AsyncGenerator<Interactions.InteractionSSEEvent> {
          yield {
            event_type: 'interaction.created',
            interaction: { id: 'int_proto_2', status: 'in_progress' },
          };
          yield {
            event_type: 'step.delta',
            index: 0,
            delta: {
              type: 'text',
              text: 'Built the Beat Timer interface in `src/App.tsx`.',
            } as unknown as Interactions.StepDelta['delta'],
          };
          yield {
            event_type: 'interaction.completed',
            interaction: {
              id: 'int_proto_2',
              status: 'completed',
              usage: {
                total_input_tokens: 210,
                total_output_tokens: 32,
                total_cached_tokens: 140,
              },
              steps: [],
            },
          };
        })();
      },
    };

    const client = createStudioPrototypeModelClient({
      prototypeId: 'pt_demo_1',
      model: 'gemini-4-argon',
      effort: 'high',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const stream = createPrototypeModelSseStream({
          requestBody: body,
          signal: (init?.signal as AbortSignal | undefined) ?? new AbortController().signal,
          interactionsClient: fakeInteractions,
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    const baseMessages: ModelMessage[] = [
      { role: 'system', text: 'You build Vite + React prototypes.' },
      { role: 'user', text: 'Build a beat timer.' },
    ];

    const step0Events: ModelEvent[] = [];
    for await (const ev of client.chat(
      {
        messages: baseMessages,
        tools: SAMPLE_TOOLS,
        toolUseEnabled: true,
      },
      new AbortController().signal,
    )) {
      step0Events.push(ev);
    }

    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0]!.model).toBe('gemini-4-argon');
    expect(recordedCalls[0]!.generation_config?.thinking_level).toBe('high');
    expect(recordedCalls[0]!.previous_interaction_id).toBeUndefined();

    expect(
      step0Events.some((e) => e.kind === 'thinking' && e.text.includes('Designing beat timer')),
    ).toBe(true);
    expect(step0Events).toContainEqual({
      kind: 'tool_call',
      id: 'call_write_1',
      name: 'write',
      args: {
        path: 'src/App.tsx',
        content: 'export default function App() { return <h1>Beat Timer</h1>; }',
      },
    });
    // Intermediate tool-call step suppresses `usage` so @inbrowser/agent does not commit premature assistant history
    expect(step0Events.some((e) => e.kind === 'usage')).toBe(false);
    expect(client.getLastInteractionId()).toBe('int_proto_1');

    // Step 1: Agent appends assistant tool_call + tool result and calls chat() again
    const step1Messages: ModelMessage[] = [
      ...baseMessages,
      {
        role: 'assistant',
        toolCalls: [
          {
            id: 'call_write_1',
            name: 'write',
            args: {
              path: 'src/App.tsx',
              content: 'export default function App() { return <h1>Beat Timer</h1>; }',
            },
          },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'call_write_1',
        name: 'write',
        resultJson: JSON.stringify({ ok: true, summary: 'Wrote src/App.tsx' }),
      },
    ];

    const step1Events: ModelEvent[] = [];
    for await (const ev of client.chat(
      {
        messages: step1Messages,
        tools: SAMPLE_TOOLS,
        toolUseEnabled: true,
      },
      new AbortController().signal,
    )) {
      step1Events.push(ev);
    }

    expect(recordedCalls).toHaveLength(2);
    expect(recordedCalls[1]!.previous_interaction_id).toBe('int_proto_1');
    expect(recordedCalls[1]!.input).toEqual([
      {
        type: 'function_result',
        call_id: 'call_write_1',
        name: 'write',
        result: JSON.stringify({ ok: true, summary: 'Wrote src/App.tsx' }),
      },
    ]);
    expect(step1Events).toEqual([
      { kind: 'text', text: 'Built the Beat Timer interface in `src/App.tsx`.' },
      {
        kind: 'usage',
        usage: {
          promptTokens: 390,
          outputTokens: 77,
          cachedTokens: 140,
          reasoningTokens: 20,
        },
      },
    ]);
    expect(client.getLastInteractionId()).toBe('int_proto_2');
  });

  it('chains previousInteractionId cleanly across Turn 1 (with tools) -> Turn 2 -> post-reload Turn 3 in real AgentSession', async () => {
    const recordedBodies: Array<Record<string, unknown>> = [];
    let stepCounter = 0;

    const fakeFetch = async (_url: string, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      recordedBodies.push(structuredClone(body));
      stepCounter += 1;
      const stepNum = stepCounter;

      const stream = createPrototypeModelSseStream({
        requestBody: body,
        signal: (init?.signal as AbortSignal | undefined) ?? new AbortController().signal,
        interactionsClient: {
          async create() {
            return (async function* (): AsyncGenerator<Interactions.InteractionSSEEvent> {
              if (stepNum === 1) {
                yield {
                  event_type: 'interaction.completed',
                  interaction: {
                    id: 'int_t1_s0',
                    status: 'requires_action',
                    usage: { total_input_tokens: 100, total_output_tokens: 25 },
                    steps: [
                      {
                        type: 'function_call',
                        id: 'tc_t1',
                        name: 'write',
                        arguments: { path: 'src/App.tsx', content: 'export default () => <div>v1</div>;\n' },
                      },
                    ],
                  },
                };
                return;
              }
              if (stepNum === 2) {
                yield {
                  event_type: 'interaction.completed',
                  interaction: {
                    id: 'int_t1_final',
                    status: 'completed',
                    usage: { total_input_tokens: 120, total_output_tokens: 15 },
                    steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Built v1.' }] }],
                  },
                };
                return;
              }
              if (stepNum === 3) {
                yield {
                  event_type: 'interaction.completed',
                  interaction: {
                    id: 'int_t2_final',
                    status: 'completed',
                    usage: { total_input_tokens: 140, total_output_tokens: 18 },
                    steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Added dark mode.' }] }],
                  },
                };
                return;
              }
              yield {
                event_type: 'interaction.completed',
                interaction: {
                  id: 'int_t3_final',
                  status: 'completed',
                  usage: { total_input_tokens: 160, total_output_tokens: 16 },
                  steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Added reset button.' }] }],
                },
              };
            })();
          },
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };

    const files = new Map<string, string>([
      ['/workspace/src/App.tsx', 'export default () => <div>starter</div>;\n'],
    ]);
    const sandbox = createPrototypeRuntimeSandbox(createMinimalSandboxPort(files), {
      id: 'sbx_chain',
      getPreviewDiagnostics: () => ({ containerErrors: [], previewErrors: [] }),
    });

    const modelClient1 = createStudioPrototypeModelClient({
      prototypeId: 'pt_chain',
      fetchImpl: fakeFetch,
    });
    const controller1 = createPrototypeAgentController({
      prototypeTitle: 'Chain Demo',
      sandbox,
      modelClient: modelClient1,
    });

    // Turn 1 (calls write -> settles)
    const t1 = await controller1.runTurn('Build v1.');
    expect(t1.assistantText).toBe('Built v1.');
    expect(modelClient1.getLastInteractionId()).toBe('int_t1_final');
    // Untouched model/effort omitted so server userSettings can apply
    expect(recordedBodies[0]!.model).toBeUndefined();
    expect(recordedBodies[0]!.effort).toBeUndefined();
    // Step 1 within Turn 1 chained from int_t1_s0
    expect(recordedBodies[1]!.previousInteractionId).toBe('int_t1_s0');

    // Turn 2 on the same live AgentSession MUST chain from int_t1_final with deltaMessages = [user2]
    const t2 = await controller1.runTurn('Add dark mode.');
    expect(t2.assistantText).toBe('Added dark mode.');
    expect(recordedBodies[2]!.previousInteractionId).toBe('int_t1_final');
    expect(recordedBodies[2]!.deltaMessages).toEqual([{ role: 'user', text: 'Add dark mode.' }]);
    expect(modelClient1.getLastInteractionId()).toBe('int_t2_final');

    // Simulate page reload with persisted turns + lastInteractionId
    const persistedHistory = [
      { role: 'user' as const, text: 'Build v1.' },
      { role: 'assistant' as const, text: 'Built v1.' },
      { role: 'user' as const, text: 'Add dark mode.' },
      { role: 'assistant' as const, text: 'Added dark mode.' },
    ];
    const modelClientReloaded = createStudioPrototypeModelClient({
      prototypeId: 'pt_chain',
      initialInteractionId: 'int_t2_final',
      initialSyncedMessages: [
        { role: 'system', text: buildPrototypeBuilderSystemPrompt('Chain Demo') },
        ...persistedHistory,
      ],
      fetchImpl: fakeFetch,
    });
    const controllerReloaded = createPrototypeAgentController({
      prototypeTitle: 'Chain Demo',
      sandbox,
      modelClient: modelClientReloaded,
      initialHistory: persistedHistory,
    });

    const t3 = await controllerReloaded.runTurn('Add reset.');
    expect(t3.assistantText).toBe('Added reset button.');
    expect(recordedBodies[3]!.previousInteractionId).toBe('int_t2_final');
    expect(recordedBodies[3]!.deltaMessages).toEqual([{ role: 'user', text: 'Add reset.' }]);
    expect(modelClientReloaded.getLastInteractionId()).toBe('int_t3_final');
  });

  it('transparently falls back to structured history replay when previous_interaction_id has expired', async () => {
    const recordedCalls: Interactions.CreateModelInteractionParamsStreaming[] = [];

    const fakeInteractions: ChatInteractionsClient = {
      async create(params) {
        recordedCalls.push(structuredClone(params));
        if (params.previous_interaction_id === 'int_expired_99') {
          const err = new Error('404 previous_interaction_id int_expired_99 not found');
          (err as Error & { status?: number }).status = 404;
          throw err;
        }
        return (async function* (): AsyncGenerator<Interactions.InteractionSSEEvent> {
          yield {
            event_type: 'interaction.completed',
            interaction: {
              id: 'int_recovered_1',
              status: 'completed',
              usage: { total_input_tokens: 95, total_output_tokens: 18 },
              steps: [
                {
                  type: 'model_output',
                  content: [{ type: 'text', text: 'Added reset button after replay.' }],
                },
              ],
            },
          };
        })();
      },
    };

    const priorHistory: ModelMessage[] = [
      { role: 'system', text: 'System prompt' },
      { role: 'user', text: 'Create a counter.' },
      { role: 'assistant', text: 'Created counter.' },
    ];

    const client = createStudioPrototypeModelClient({
      prototypeId: 'pt_demo_2',
      initialInteractionId: 'int_expired_99',
      initialSyncedMessages: priorHistory,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const stream = createPrototypeModelSseStream({
          requestBody: body,
          signal: (init?.signal as AbortSignal | undefined) ?? new AbortController().signal,
          interactionsClient: fakeInteractions,
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    const events: ModelEvent[] = [];
    for await (const ev of client.chat(
      {
        messages: [...priorHistory, { role: 'user', text: 'Now add a reset button.' }],
        tools: [],
        toolUseEnabled: false,
      },
      new AbortController().signal,
    )) {
      events.push(ev);
    }

    expect(recordedCalls).toHaveLength(2);
    expect(recordedCalls[0]!.previous_interaction_id).toBe('int_expired_99');
    expect(recordedCalls[1]!.previous_interaction_id).toBeUndefined();
    expect(Array.isArray(recordedCalls[1]!.input)).toBe(true);
    expect(events).toEqual([
      { kind: 'text', text: 'Added reset button after replay.' },
      { kind: 'usage', usage: { promptTokens: 95, outputTokens: 18 } },
    ]);
    expect(client.getLastInteractionId()).toBe('int_recovered_1');
  });

  it('enforces auth, owner isolation, userSettings fallback, and AbortSignal cancellation on POST /api/v1/prototypes/[id]/model', () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        'run',
        '--tsconfig-override',
        './studio/tsconfig.json',
        'test/studio/fixtures/prototype-model-route-fixture.ts',
      ],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString() || result.stdout.toString());
    }
    expect(result.stdout.toString()).toContain('PASS:');
  });

  it('clamps unsupported minimal effort on gemini-4-argon and gemini-3.8-flash to low, emits SSE keepalive heartbeats during slow thinking, and retries transient pre-output fetch failures', async () => {
    expect(normalizeEffortForModel('gemini-4-argon', 'minimal')).toBe('low');
    expect(normalizeEffortForModel('gemini-4-argon', 'low')).toBe('low');
    expect(normalizeEffortForModel('gemini-3.8-flash', 'minimal')).toBe('low');
    expect(normalizeEffortForModel('gemini-3.8-flash', 'low')).toBe('low');
    expect(normalizeEffortForModel('gemini-3.5-flash-lite', 'minimal')).toBe('minimal');

    const recordedCalls: Interactions.CreateModelInteractionParamsStreaming[] = [];
    const slowInteractions: ChatInteractionsClient = {
      async create(params) {
        recordedCalls.push(structuredClone(params));
        return (async function* (): AsyncGenerator<Interactions.InteractionSSEEvent> {
          await new Promise((resolve) => setTimeout(resolve, 45));
          yield {
            event_type: 'interaction.completed',
            interaction: {
              id: 'int_keepalive_1',
              status: 'completed',
              usage: { total_input_tokens: 40, total_output_tokens: 12 },
              steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Done after thinking.' }] }],
            },
          };
        })();
      },
    };

    const rawChunks: string[] = [];
    let fetchAttempts = 0;
    const client = createStudioPrototypeModelClient({
      prototypeId: 'pt_resilient',
      model: 'gemini-4-argon',
      effort: 'minimal',
      retryDelayMs: 5,
      fetchImpl: async (_url, init) => {
        fetchAttempts += 1;
        if (fetchAttempts === 1) {
          throw new TypeError('Failed to fetch');
        }
        const body = JSON.parse(String(init?.body ?? '{}'));
        const upstream = createPrototypeModelSseStream({
          requestBody: body,
          signal: (init?.signal as AbortSignal | undefined) ?? new AbortController().signal,
          interactionsClient: slowInteractions,
          keepaliveIntervalMs: 15,
        });
        const decoder = new TextDecoder();
        const teeStream = upstream.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              rawChunks.push(decoder.decode(chunk, { stream: true }));
              controller.enqueue(chunk);
            },
          }),
        );
        return new Response(teeStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    const events: ModelEvent[] = [];
    for await (const ev of client.chat(
      {
        messages: [
          { role: 'system', text: 'System v1' },
          { role: 'user', text: 'Build todo app' },
        ],
        tools: [],
        toolUseEnabled: false,
      },
      new AbortController().signal,
    )) {
      events.push(ev);
    }

    expect(fetchAttempts).toBe(2);
    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0]!.model).toBe('gemini-4-argon');
    expect(recordedCalls[0]!.generation_config?.thinking_level).toBe('low');
    expect(rawChunks.join('')).toContain(': keepalive\n\n');
    expect(events).toEqual([
      { kind: 'text', text: 'Done after thinking.' },
      { kind: 'usage', usage: { promptTokens: 40, outputTokens: 12 } },
    ]);

    // Verify dynamic system prompt context updates between turns do not break previousInteractionId chaining
    const turn2Events: ModelEvent[] = [];
    for await (const ev of client.chat(
      {
        messages: [
          { role: 'system', text: 'System v2 with updated <workspace_context>' },
          { role: 'user', text: 'Build todo app' },
          { role: 'assistant', text: 'Done after thinking.' },
          { role: 'user', text: 'Add priority filter' },
        ],
        tools: [],
        toolUseEnabled: false,
      },
      new AbortController().signal,
    )) {
      turn2Events.push(ev);
    }

    expect(recordedCalls).toHaveLength(2);
    expect(recordedCalls[1]!.previous_interaction_id).toBe('int_keepalive_1');
    expect(recordedCalls[1]!.system_instruction).toBe('System v2 with updated <workspace_context>');
    expect(recordedCalls[1]!.input).toBe('Add priority filter');
    expect(turn2Events[0]).toEqual({ kind: 'text', text: 'Done after thinking.' });
  });

  it('routes tool-calling steps onto models.generateContentStream with functionDeclarations, thoughtSignature preservation, and grouped functionResponse parts', async () => {
    const recordedCalls: GenerateContentParameters[] = [];

    const fakeContentStreamClient: ChatContentStreamClient = {
      async generateContentStream(params) {
        const { abortSignal: _abortSignal, ...restConfig } = params.config ?? {};
        recordedCalls.push(structuredClone({ ...params, config: restConfig }));
        const callNum = recordedCalls.length;
        if (callNum === 1) {
          return (async function* (): AsyncGenerator<GenerateContentResponse> {
            yield {
              candidates: [
                {
                  content: {
                    role: 'model',
                    parts: [
                      {
                        thought: true,
                        text: '**Inspecting controls**\nCalling write first.',
                      },
                      {
                        functionCall: {
                          id: 'fc_write_1',
                          name: 'write',
                          args: { path: 'src/App.tsx', content: 'export default () => <main />;' },
                        },
                        thoughtSignature: 'sig_thought_step_0',
                      },
                    ],
                  },
                },
              ],
              usageMetadata: {
                promptTokenCount: 120,
                candidatesTokenCount: 30,
                thoughtsTokenCount: 14,
              },
            } as unknown as GenerateContentResponse;
          })();
        }

        return (async function* (): AsyncGenerator<GenerateContentResponse> {
          yield {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'Updated `src/App.tsx` via direct content stream.' }],
                },
              },
            ],
            usageMetadata: {
              promptTokenCount: 150,
              candidatesTokenCount: 18,
              cachedContentTokenCount: 90,
            },
          } as unknown as GenerateContentResponse;
        })();
      },
    };

    setPrototypeContentStreamClientForTests(fakeContentStreamClient);
    try {
      const client = createStudioPrototypeModelClient({
        prototypeId: 'pt_direct_tools',
        model: 'gemini-3.8-flash',
        effort: 'low',
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}'));
          const stream = createPrototypeModelSseStream({
            requestBody: body,
            signal: (init?.signal as AbortSignal | undefined) ?? new AbortController().signal,
          });
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        },
      });

      const baseMessages: ModelMessage[] = [
        { role: 'system', text: 'Drive and update prototypes cleanly.' },
        { role: 'user', text: 'Update App.tsx and verify diagnostics.' },
      ];

      const step0Events: ModelEvent[] = [];
      for await (const ev of client.chat(
        {
          messages: baseMessages,
          tools: SAMPLE_TOOLS,
          toolUseEnabled: true,
        },
        new AbortController().signal,
      )) {
        step0Events.push(ev);
      }

      expect(recordedCalls).toHaveLength(1);
      expect(recordedCalls[0]!.model).toBe('gemini-3.8-flash');
      expect(recordedCalls[0]!.config?.tools).toEqual([
        {
          functionDeclarations: [
            {
              name: 'write',
              description: 'Write UTF-8 text to a file in /workspace.',
              parametersJsonSchema: SAMPLE_TOOLS[0]!.function.parameters,
            },
          ],
        },
      ]);
      expect(step0Events).toContainEqual({
        kind: 'tool_call',
        id: 'fc_write_1',
        name: 'write',
        args: { path: 'src/App.tsx', content: 'export default () => <main />;' },
        signature: 'sig_thought_step_0',
      });
      expect(step0Events.some((e) => e.kind === 'usage')).toBe(false);
      expect(client.getLastInteractionId()).toBeNull();

      const step1Messages: ModelMessage[] = [
        ...baseMessages,
        {
          role: 'assistant',
          toolCalls: [
            {
              id: 'fc_write_1',
              name: 'write',
              args: { path: 'src/App.tsx', content: 'export default () => <main />;' },
              signature: 'sig_thought_step_0',
            },
            {
              id: 'fc_diag_2',
              name: 'read_preview_diagnostics',
              args: {},
            },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'fc_write_1',
          name: 'write',
          resultJson: JSON.stringify({ ok: true, summary: 'Wrote src/App.tsx' }),
        },
        {
          role: 'tool',
          toolCallId: 'fc_diag_2',
          name: 'read_preview_diagnostics',
          resultJson: JSON.stringify({ errors: [] }),
        },
      ];

      const step1Events: ModelEvent[] = [];
      for await (const ev of client.chat(
        {
          messages: step1Messages,
          tools: SAMPLE_TOOLS,
          toolUseEnabled: true,
        },
        new AbortController().signal,
      )) {
        step1Events.push(ev);
      }

      expect(recordedCalls).toHaveLength(2);
      expect(recordedCalls[1]!.contents).toEqual([
        {
          role: 'user',
          parts: [{ text: 'Update App.tsx and verify diagnostics.' }],
        },
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc_write_1',
                name: 'write',
                args: { path: 'src/App.tsx', content: 'export default () => <main />;' },
              },
              thoughtSignature: 'sig_thought_step_0',
            },
            {
              functionCall: {
                id: 'fc_diag_2',
                name: 'read_preview_diagnostics',
                args: {},
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'fc_write_1',
                name: 'write',
                response: { ok: true, summary: 'Wrote src/App.tsx' },
              },
            },
            {
              functionResponse: {
                id: 'fc_diag_2',
                name: 'read_preview_diagnostics',
                response: { errors: [] },
              },
            },
          ],
        },
      ]);
      expect(step1Events).toEqual([
        { kind: 'text', text: 'Updated `src/App.tsx` via direct content stream.' },
        {
          kind: 'usage',
          usage: {
            promptTokens: 270,
            outputTokens: 48,
            cachedTokens: 90,
            reasoningTokens: 14,
          },
        },
      ]);
    } finally {
      setPrototypeContentStreamClientForTests(null);
    }
  });

  it('aborts stalled gemini-4-argon on firstTokenTimeoutMs and auto-falls back to gemini-3.8-flash without aborting active streams after first token', async () => {
    const modelsAttempted: Array<{ model: string; thinkingLevel: unknown }> = [];
    let argonAborted = false;

    const fallbackContentStreamClient: ChatContentStreamClient = {
      async generateContentStream(params) {
        modelsAttempted.push({
          model: params.model,
          thinkingLevel: params.config?.thinkingConfig?.thinkingLevel,
        });
        const sig = params.config?.abortSignal;

        if (params.model === 'gemini-4-argon') {
          return (async function* (): AsyncGenerator<GenerateContentResponse> {
            await new Promise<void>((_resolve, reject) => {
              const onAbort = () => {
                argonAborted = true;
                const err = new Error('The operation was aborted.');
                err.name = 'AbortError';
                reject(err);
              };
              if (sig?.aborted) {
                onAbort();
                return;
              }
              sig?.addEventListener('abort', onAbort, { once: true });
            });
          })();
        }

        // Fallback on gemini-3.8-flash emits first token quickly (10ms), then takes 55ms (> 35ms timeout) to finish
        return (async function* (): AsyncGenerator<GenerateContentResponse> {
          await new Promise((resolve) => setTimeout(resolve, 10));
          yield {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ thought: true, text: '**Driving UI**\nObserving form.' }],
                },
              },
            ],
          } as unknown as GenerateContentResponse;

          await new Promise((resolve) => setTimeout(resolve, 55));
          yield {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'Completed via gemini-3.8-flash fallback.' }],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 12 },
          } as unknown as GenerateContentResponse;
        })();
      },
    };

    const client = createStudioPrototypeModelClient({
      prototypeId: 'pt_argon_fallback',
      model: 'gemini-4-argon',
      effort: 'minimal',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const stream = createPrototypeModelSseStream({
          requestBody: body,
          signal: (init?.signal as AbortSignal | undefined) ?? new AbortController().signal,
          contentStreamClient: fallbackContentStreamClient,
          firstTokenTimeoutMs: 35,
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    const events: ModelEvent[] = [];
    for await (const ev of client.chat(
      {
        messages: [{ role: 'user', text: 'Add an item.' }],
        tools: SAMPLE_TOOLS,
        toolUseEnabled: true,
      },
      new AbortController().signal,
    )) {
      events.push(ev);
    }

    expect(argonAborted).toBe(true);
    expect(modelsAttempted.map((m) => m.model)).toEqual(['gemini-4-argon', 'gemini-3.8-flash']);
    expect(events).toContainEqual({
      kind: 'text',
      text: 'Completed via gemini-3.8-flash fallback.',
    });
    expect(events).toContainEqual({
      kind: 'usage',
      usage: { promptTokens: 60, outputTokens: 12 },
    });

    // Also falls back from gemini-4-argon -> gemini-3.8-flash on pre-stream transient 503 UNAVAILABLE
    const transientModels: string[] = [];
    const transientClient = createStudioPrototypeModelClient({
      prototypeId: 'pt_argon_503',
      model: 'gemini-4-argon',
      effort: 'low',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const stream = createPrototypeModelSseStream({
          requestBody: body,
          signal: (init?.signal as AbortSignal | undefined) ?? new AbortController().signal,
          contentStreamClient: {
            async generateContentStream(params) {
              transientModels.push(params.model);
              if (params.model === 'gemini-4-argon') {
                throw Object.assign(new Error('503 UNAVAILABLE: capacity busy'), { status: 503 });
              }
              return (async function* (): AsyncGenerator<GenerateContentResponse> {
                yield {
                  candidates: [
                    { content: { role: 'model', parts: [{ text: 'Recovered from 503.' }] } },
                  ],
                  usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 },
                } as unknown as GenerateContentResponse;
              })();
            },
          },
          firstTokenTimeoutMs: 500,
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });
    const transientEvents: ModelEvent[] = [];
    for await (const ev of transientClient.chat(
      { messages: [{ role: 'user', text: 'Ping' }], tools: [], toolUseEnabled: false },
      new AbortController().signal,
    )) {
      transientEvents.push(ev);
    }
    expect(transientModels).toEqual(['gemini-4-argon', 'gemini-3.8-flash']);
    expect(transientEvents).toContainEqual({ kind: 'text', text: 'Recovered from 503.' });

    // When a non-argon model (or fallback itself) stalls past firstTokenTimeoutMs, emit model_first_token_timeout error
    const stalledClient = createStudioPrototypeModelClient({
      prototypeId: 'pt_stalled_flash',
      model: 'gemini-3.5-flash-lite',
      effort: 'medium',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const stream = createPrototypeModelSseStream({
          requestBody: body,
          signal: (init?.signal as AbortSignal | undefined) ?? new AbortController().signal,
          contentStreamClient: {
            async generateContentStream(params) {
              const sig = params.config?.abortSignal;
              return (async function* (): AsyncGenerator<GenerateContentResponse> {
                await new Promise<void>((_resolve, reject) => {
                  sig?.addEventListener(
                    'abort',
                    () => {
                      const err = new Error('Aborted');
                      err.name = 'AbortError';
                      reject(err);
                    },
                    { once: true },
                  );
                });
              })();
            },
          },
          firstTokenTimeoutMs: 30,
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    const stalledEvents: ModelEvent[] = [];
    for await (const ev of stalledClient.chat(
      {
        messages: [{ role: 'user', text: 'Stall test' }],
        tools: [],
        toolUseEnabled: false,
      },
      new AbortController().signal,
    )) {
      stalledEvents.push(ev);
    }

    expect(stalledEvents).toHaveLength(1);
    expect(stalledEvents[0]!.kind).toBe('error');
    if (stalledEvents[0]!.kind === 'error') {
      expect(stalledEvents[0]!.code).toBe('model_first_token_timeout');
    }
  });

  it('retries premature empty SSE EOF (: keepalive only) and surfaces an error instead of fake 0-token completion', async () => {
    let attempts = 0;
    const encoder = new TextEncoder();

    const client = createStudioPrototypeModelClient({
      prototypeId: 'pt_eof_drop',
      maxTransientRetries: 1,
      retryDelayMs: 5,
      fetchImpl: async () => {
        attempts += 1;
        const bodyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(': keepalive\n\n'));
            controller.close();
          },
        });
        return new Response(bodyStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    const events: ModelEvent[] = [];
    for await (const ev of client.chat(
      {
        messages: [{ role: 'user', text: 'Drive test' }],
        tools: SAMPLE_TOOLS,
        toolUseEnabled: true,
      },
      new AbortController().signal,
    )) {
      events.push(ev);
    }

    expect(attempts).toBe(2);
    expect(events.some((e) => e.kind === 'usage')).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('error');
  });

  it('scales firstTokenTimeoutMs by effort/mode, clamps Drive effort to low, and chains multi-hop fallback (argon -> 3.8-flash -> 3.5-flash-lite) with low effort', async () => {
    // 1. Effort- and mode-scaled firstTokenTimeoutMs
    expect(
      resolvePrototypeFirstTokenTimeoutMs({
        model: 'gemini-4-argon',
        effort: 'high',
        driveMode: false,
      }),
    ).toBe(20_000);
    expect(
      resolvePrototypeFirstTokenTimeoutMs({
        model: 'gemini-3.8-flash',
        effort: 'high',
        driveMode: false,
      }),
    ).toBe(40_000);
    expect(
      resolvePrototypeFirstTokenTimeoutMs({
        model: 'gemini-3.8-flash',
        effort: 'medium',
        driveMode: false,
      }),
    ).toBe(40_000);
    expect(
      resolvePrototypeFirstTokenTimeoutMs({
        model: 'gemini-3.8-flash',
        effort: 'low',
        driveMode: false,
      }),
    ).toBe(20_000);
    expect(
      resolvePrototypeFirstTokenTimeoutMs({
        model: 'gemini-3.8-flash',
        effort: 'high',
        driveMode: true,
      }),
    ).toBe(20_000);
    expect(
      resolvePrototypeFirstTokenTimeoutMs({
        model: 'gemini-3.8-flash',
        effort: 'high',
        driveMode: false,
        overrideMs: 123,
      }),
    ).toBe(123);

    // 2. Drive mode effort clamping vs Build mode preservation
    const recordedEffortCalls: Array<{
      model: string;
      thinkingLevel: unknown;
      driveMode: boolean;
    }> = [];
    const effortClient = createStudioPrototypeModelClient({
      prototypeId: 'pt_drive_clamp',
      model: 'gemini-3.8-flash',
      effort: 'high',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const stream = createPrototypeModelSseStream({
          requestBody: body,
          signal: (init?.signal as AbortSignal | undefined) ?? new AbortController().signal,
          contentStreamClient: {
            async generateContentStream(params) {
              recordedEffortCalls.push({
                model: params.model,
                thinkingLevel: params.config?.thinkingConfig?.thinkingLevel,
                driveMode: body.driveMode === true,
              });
              return (async function* (): AsyncGenerator<GenerateContentResponse> {
                yield {
                  candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] } }],
                  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 },
                } as unknown as GenerateContentResponse;
              })();
            },
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    effortClient.setDriveMode(true);
    for await (const _ of effortClient.chat(
      { messages: [{ role: 'user', text: 'Click button' }], tools: SAMPLE_TOOLS, toolUseEnabled: true },
      new AbortController().signal,
    )) {
      // drain
    }
    effortClient.setDriveMode(false);
    for await (const _ of effortClient.chat(
      { messages: [{ role: 'user', text: 'Build dashboard' }], tools: [], toolUseEnabled: false },
      new AbortController().signal,
    )) {
      // drain
    }

    expect(recordedEffortCalls).toEqual([
      { model: 'gemini-3.8-flash', thinkingLevel: 'LOW', driveMode: true },
      { model: 'gemini-3.8-flash', thinkingLevel: 'HIGH', driveMode: false },
    ]);

    // 3. Multi-hop fallback: gemini-4-argon (high) -> gemini-3.8-flash (clamped low, stalls) -> gemini-3.5-flash-lite (clamped low, succeeds)
    const hopAttempts: Array<{ model: string; thinkingLevel: unknown }> = [];
    const multiHopClient = createStudioPrototypeModelClient({
      prototypeId: 'pt_multihop',
      model: 'gemini-4-argon',
      effort: 'high',
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const stream = createPrototypeModelSseStream({
          requestBody: body,
          signal: (init?.signal as AbortSignal | undefined) ?? new AbortController().signal,
          firstTokenTimeoutMs: 25,
          contentStreamClient: {
            async generateContentStream(params) {
              hopAttempts.push({
                model: params.model,
                thinkingLevel: params.config?.thinkingConfig?.thinkingLevel,
              });
              if (params.model === 'gemini-4-argon') {
                throw Object.assign(new Error('503 UNAVAILABLE'), { status: 503 });
              }
              if (params.model === 'gemini-3.8-flash') {
                const sig = params.config?.abortSignal;
                return (async function* (): AsyncGenerator<GenerateContentResponse> {
                  await new Promise<void>((_resolve, reject) => {
                    sig?.addEventListener(
                      'abort',
                      () => {
                        const err = new Error('Aborted');
                        err.name = 'AbortError';
                        reject(err);
                      },
                      { once: true },
                    );
                  });
                })();
              }
              return (async function* (): AsyncGenerator<GenerateContentResponse> {
                yield {
                  candidates: [
                    {
                      content: {
                        role: 'model',
                        parts: [{ text: 'Answered on flash-lite fallback.' }],
                      },
                    },
                  ],
                  usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 8 },
                } as unknown as GenerateContentResponse;
              })();
            },
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      },
    });

    const hopEvents: ModelEvent[] = [];
    for await (const ev of multiHopClient.chat(
      { messages: [{ role: 'user', text: 'Drive flow' }], tools: SAMPLE_TOOLS, toolUseEnabled: true },
      new AbortController().signal,
    )) {
      hopEvents.push(ev);
    }

    expect(hopAttempts).toEqual([
      { model: 'gemini-4-argon', thinkingLevel: 'HIGH' },
      { model: 'gemini-3.8-flash', thinkingLevel: 'LOW' },
      { model: 'gemini-3.5-flash-lite', thinkingLevel: 'LOW' },
    ]);
    expect(hopEvents).toContainEqual({
      kind: 'text',
      text: 'Answered on flash-lite fallback.',
    });
    expect(multiHopClient.getLastStepModelMeta()).toEqual({
      resolvedModel: 'gemini-3.5-flash-lite',
      resolvedEffort: 'low',
      fallbackFrom: 'gemini-4-argon',
    });

    // 4. `getLastStepModelMeta` resets at the start of a new user turn (so an errored Turn 2
    // never leaks Turn 1's fallback metadata) and resets on `setModelConfig` / `setLastInteractionId`
    let shouldFailTurn2 = true;
    const metaLifecycleClient = createStudioPrototypeModelClient({
      prototypeId: 'pt_meta_lifecycle',
      model: 'gemini-4-argon',
      effort: 'low',
      maxTransientRetries: 0,
      fetchImpl: async () => {
        if (!shouldFailTurn2) {
          const encoder = new TextEncoder();
          const okBody = [
            `event: model\ndata: ${JSON.stringify({ event: { kind: 'text', text: 'Turn 1 ok' } })}\n\n`,
            `event: model\ndata: ${JSON.stringify({
              event: { kind: 'usage', usage: { promptTokens: 12, outputTokens: 3 } },
              interactionId: 'int_meta_1',
              meta: {
                resolvedModel: 'gemini-3.8-flash',
                resolvedEffort: 'low',
                fallbackFrom: 'gemini-4-argon',
              },
            })}\n\n`,
          ].join('');
          return new Response(encoder.encode(okBody), {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        return new Response(JSON.stringify({ error: { message: 'Bad request' } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    shouldFailTurn2 = false;
    for await (const _ of metaLifecycleClient.chat(
      { messages: [{ role: 'user', text: 'Turn 1' }], tools: SAMPLE_TOOLS, toolUseEnabled: true },
      new AbortController().signal,
    )) {
      // drain Turn 1
    }
    expect(metaLifecycleClient.getLastStepModelMeta()).toEqual({
      resolvedModel: 'gemini-3.8-flash',
      resolvedEffort: 'low',
      fallbackFrom: 'gemini-4-argon',
    });

    shouldFailTurn2 = true;
    for await (const _ of metaLifecycleClient.chat(
      {
        messages: [
          { role: 'user', text: 'Turn 1' },
          { role: 'assistant', text: 'Turn 1 ok' },
          { role: 'user', text: 'Turn 2 fails before usage' },
        ],
        tools: SAMPLE_TOOLS,
        toolUseEnabled: true,
      },
      new AbortController().signal,
    )) {
      // drain Turn 2 error
    }
    expect(metaLifecycleClient.getLastStepModelMeta()).toBeNull();

    shouldFailTurn2 = false;
    for await (const _ of metaLifecycleClient.chat(
      { messages: [{ role: 'user', text: 'Turn 3' }], tools: SAMPLE_TOOLS, toolUseEnabled: true },
      new AbortController().signal,
    )) {
      // drain Turn 3
    }
    expect(metaLifecycleClient.getLastStepModelMeta()?.resolvedModel).toBe('gemini-3.8-flash');
    metaLifecycleClient.setModelConfig({ model: 'gemini-3.5-flash-lite' });
    expect(metaLifecycleClient.getLastStepModelMeta()).toBeNull();
  });

  it('falls back from each newer gemini-4 model to gemini-3.8-flash when the first attempt is unavailable', async () => {
    for (const requested of ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen'] as const) {
      const attempts: Array<{ model: string; thinkingLevel: unknown }> = [];
      const client = createStudioPrototypeModelClient({
        prototypeId: `pt_fallback_${requested}`,
        model: requested,
        effort: 'high',
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}'));
          const stream = createPrototypeModelSseStream({
            requestBody: body,
            signal: (init?.signal as AbortSignal | undefined) ?? new AbortController().signal,
            firstTokenTimeoutMs: 25,
            contentStreamClient: {
              async generateContentStream(params) {
                attempts.push({
                  model: params.model,
                  thinkingLevel: params.config?.thinkingConfig?.thinkingLevel,
                });
                if (params.model === requested) {
                  throw Object.assign(new Error('503 UNAVAILABLE'), { status: 503 });
                }
                return (async function* (): AsyncGenerator<GenerateContentResponse> {
                  yield {
                    candidates: [
                      { content: { role: 'model', parts: [{ text: 'Answered on fallback.' }] } },
                    ],
                    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4 },
                  } as unknown as GenerateContentResponse;
                })();
              },
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        },
      });

      const events: ModelEvent[] = [];
      for await (const ev of client.chat(
        { messages: [{ role: 'user', text: 'Build it' }], tools: [], toolUseEnabled: false },
        new AbortController().signal,
      )) {
        events.push(ev);
      }

      expect(attempts).toEqual([
        { model: requested, thinkingLevel: 'HIGH' },
        { model: 'gemini-3.8-flash', thinkingLevel: 'LOW' },
      ]);
      expect(events).toContainEqual({ kind: 'text', text: 'Answered on fallback.' });
      expect(client.getLastStepModelMeta()).toEqual({
        resolvedModel: 'gemini-3.8-flash',
        resolvedEffort: 'low',
        fallbackFrom: requested,
      });
    }
  });
});
