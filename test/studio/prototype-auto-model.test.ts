import { describe, expect, it } from 'bun:test';
import {
  PROTOTYPE_ROUTE_MODEL_PATH,
  resolvePrototypeTurnModel,
  type StudioApiFetch,
} from '../../studio/src/lib/prototypes/auto-model';

const routing = {
  mode: 'auto' as const,
  tier: 'complex' as const,
  toolsNeeded: true,
  answers: {
    reasoning: { score: 1.8, confidence: 0.9 },
    needsTools: { probability: 0.9, confidence: 0.9 },
  },
  fallbackReason: null,
  latencyMs: 200,
};

function recordingFetch(respond: () => Response | Promise<Response>) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const fetchApi: StudioApiFetch = async (path, init) => {
    calls.push({ path, body: JSON.parse(String(init.body)) });
    return respond();
  };
  return { fetchApi, calls };
}

describe('resolvePrototypeTurnModel', () => {
  it('uses the hand-picked model, with no request, when Auto model is off', async () => {
    const { fetchApi, calls } = recordingFetch(() => Response.json({ model: 'gemini-4-neon', routing }));
    const result = await resolvePrototypeTurnModel({
      autoModel: false,
      fallbackModel: 'gemini-4-hydrogen',
      fetchApi,
      text: 'Build a kanban board',
    });
    expect(result).toEqual({ model: 'gemini-4-hydrogen', routing: null });
    expect(calls).toHaveLength(0);
  });

  it('asks the server once, for the prototype surface, and uses the model it returns', async () => {
    const { fetchApi, calls } = recordingFetch(() => Response.json({ model: 'gemini-4-neon', routing }));
    const result = await resolvePrototypeTurnModel({
      autoModel: true,
      fallbackModel: 'gemini-4-hydrogen',
      fetchApi,
      text: 'Build a kanban board',
      referenceKinds: ['video', 'video', 'tree-doc'],
      slashCommand: 'image',
    });
    expect(result).toEqual({ model: 'gemini-4-neon', routing });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe(PROTOTYPE_ROUTE_MODEL_PATH);
    expect(calls[0]!.body).toEqual({
      surface: 'prototype',
      text: 'Build a kanban board',
      referenceKinds: ['video', 'tree-doc'],
      slashCommand: 'image',
    });
  });

  it('falls back to the hand-picked model when routing cannot be reached or answers badly', async () => {
    const failures: Array<() => Response | Promise<Response>> = [
      () => new Response('{}', { status: 500 }),
      () => new Response('{}', { status: 401 }),
      () => new Response('not json', { status: 200 }),
      () => Response.json({ model: 'auto', routing }),
      () => Response.json({ model: 'gemini-9', routing }),
      () => Response.json({}),
      () => Promise.reject(new Error('offline')),
    ];
    for (const respond of failures) {
      const { fetchApi } = recordingFetch(respond);
      const result = await resolvePrototypeTurnModel({
        autoModel: true,
        fallbackModel: 'gemini-4-hydrogen',
        fetchApi,
        text: 'Build a kanban board',
      });
      expect(result).toEqual({ model: 'gemini-4-hydrogen', routing: null });
    }
  });
});
