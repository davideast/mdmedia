import { describe, expect, it } from 'bun:test';
import { ThinkingLevel, type GenerateContentParameters, type GenerateContentResponse } from '@google/genai';
import type { ChatContentStreamClient } from '../../studio/src/lib/chat/interactions-stream';
import {
  DEFAULT_PROTOTYPE_INFERENCE_MODEL,
  MAX_PROTOTYPE_INFERENCE_INPUT_CHARS,
  MAX_PROTOTYPE_INFERENCE_OUTPUT_CHARS,
  MAX_PROTOTYPE_INFERENCE_OUTPUT_TOKENS,
  PROTOTYPE_INFERENCE_MODELS,
  PROTOTYPE_INFERENCE_RATE_LIMIT_PER_MINUTE,
  PROTOTYPE_INFERENCE_RATE_WINDOW_MS,
  PrototypeInferenceValidationError,
  parsePrototypeInferenceRequest,
} from '../../studio/src/lib/prototypes/inference';
import {
  PrototypeInferenceError,
  createInMemoryPrototypeInferenceRateLimiter,
  runPrototypeInference,
  setPrototypeContentStreamClientForTests,
} from '../../studio/src/lib/prototypes/prototype-model-server';

describe('Prototype inference validation, limits, and route', () => {
  it('validates fields, defaults model to gemini-4-hydrogen, and enforces the model allowlist', () => {
    expect(PROTOTYPE_INFERENCE_MODELS).toEqual([
      'gemini-4-hydrogen',
      'gemini-3.5-flash-lite',
      'gemini-4-neon',
    ]);
    expect(DEFAULT_PROTOTYPE_INFERENCE_MODEL).toBe('gemini-4-hydrogen');

    expect(parsePrototypeInferenceRequest({ prompt: 'Suggest a fair split.' })).toEqual({
      prompt: 'Suggest a fair split.',
      json: false,
      model: 'gemini-4-hydrogen',
    });

    expect(
      parsePrototypeInferenceRequest({
        prompt: 'Return JSON',
        system: 'Be terse.',
        json: true,
        model: 'gemini-3.5-flash-lite',
      }),
    ).toEqual({
      prompt: 'Return JSON',
      system: 'Be terse.',
      json: true,
      model: 'gemini-3.5-flash-lite',
    });

    expect(
      parsePrototypeInferenceRequest({
        prompt: 'Draft outline',
        model: 'gemini-4-neon',
      }),
    ).toEqual({
      prompt: 'Draft outline',
      json: false,
      model: 'gemini-4-neon',
    });

    for (const badModel of ['gemini-4-carbon', 'gemini-3.8-flash', 'gemini-4-argon', '', 'unknown']) {
      let caught: unknown;
      try {
        parsePrototypeInferenceRequest({ prompt: 'hi', model: badModel });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PrototypeInferenceValidationError);
      expect((caught as PrototypeInferenceValidationError).code).toBe('unsupported_model');
    }
  });

  it('rejects empty prompts, bad types, unknown keys, and >16,000 combined characters', () => {
    expect(() => parsePrototypeInferenceRequest({})).toThrow(PrototypeInferenceValidationError);
    expect(() => parsePrototypeInferenceRequest({ prompt: '   \n\t  ' })).toThrow(
      PrototypeInferenceValidationError,
    );
    expect(() => parsePrototypeInferenceRequest({ prompt: 42 })).toThrow(
      PrototypeInferenceValidationError,
    );
    expect(() => parsePrototypeInferenceRequest({ prompt: 'ok', system: 123 })).toThrow(
      PrototypeInferenceValidationError,
    );
    expect(() => parsePrototypeInferenceRequest({ prompt: 'ok', json: 'true' })).toThrow(
      PrototypeInferenceValidationError,
    );
    expect(() => parsePrototypeInferenceRequest({ prompt: 'ok', tools: [] })).toThrow(
      PrototypeInferenceValidationError,
    );
    expect(() =>
      parsePrototypeInferenceRequest({ prompt: 'ok', previousInteractionId: 'int_1' }),
    ).toThrow(PrototypeInferenceValidationError);

    // Exact boundary 16,000 is allowed
    const exact = parsePrototypeInferenceRequest({
      prompt: 'p'.repeat(10_000),
      system: 's'.repeat(MAX_PROTOTYPE_INFERENCE_INPUT_CHARS - 10_000),
    });
    expect(exact.prompt.length + (exact.system?.length ?? 0)).toBe(
      MAX_PROTOTYPE_INFERENCE_INPUT_CHARS,
    );

    // 16,001 is rejected with prompt_too_long
    let caught: unknown;
    try {
      parsePrototypeInferenceRequest({
        prompt: 'p'.repeat(10_000),
        system: 's'.repeat(MAX_PROTOTYPE_INFERENCE_INPUT_CHARS - 10_000 + 1),
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PrototypeInferenceValidationError);
    expect((caught as PrototypeInferenceValidationError).code).toBe('prompt_too_long');
  });

  it('calls generateContentStream without tools or thinking output and supports json mode', async () => {
    const captured: GenerateContentParameters[] = [];
    const fakeClient: ChatContentStreamClient = {
      async generateContentStream(params) {
        captured.push(params);
        return (async function* (): AsyncGenerator<GenerateContentResponse> {
          yield {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    { thought: true, text: 'Internal thought should be stripped.' },
                    { text: 'Hello ' },
                  ],
                },
              },
            ],
          } as unknown as GenerateContentResponse;
          yield {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'world' }],
                },
              },
            ],
          } as unknown as GenerateContentResponse;
        })();
      },
    };

    setPrototypeContentStreamClientForTests(fakeClient);
    try {
      const textOut = await runPrototypeInference({
        request: {
          prompt: 'Say hello',
          system: 'Be brief.',
          json: false,
          model: 'gemini-4-hydrogen',
        },
      });
      expect(textOut).toEqual({ text: 'Hello world', model: 'gemini-4-hydrogen' });
      expect(captured).toHaveLength(1);
      expect(captured[0]!.config?.tools).toBeUndefined();
      expect(captured[0]!.config?.maxOutputTokens).toBe(MAX_PROTOTYPE_INFERENCE_OUTPUT_TOKENS);
      expect(captured[0]!.config?.responseMimeType).toBeUndefined();
      expect(captured[0]!.config?.thinkingConfig).toEqual({
        includeThoughts: false,
        thinkingLevel: ThinkingLevel.LOW,
      });
      expect(captured[0]!.config?.systemInstruction).toBe('Be brief.');

      const jsonOut = await runPrototypeInference({
        request: {
          prompt: 'Return greeting object',
          json: true,
          model: 'gemini-3.5-flash-lite',
        },
      });
      expect(jsonOut.model).toBe('gemini-3.5-flash-lite');
      expect(captured[1]!.config?.responseMimeType).toBe('application/json');
      expect(captured[1]!.config?.thinkingConfig).toEqual({
        includeThoughts: false,
        thinkingLevel: ThinkingLevel.MINIMAL,
      });
      expect(String(captured[1]!.config?.systemInstruction ?? '')).toContain('JSON object');
    } finally {
      setPrototypeContentStreamClientForTests(null);
    }
  });

  it('caps output length, fails on empty output, maps upstream errors safely, and enforces timeout', async () => {
    // Output cap
    const hugeClient: ChatContentStreamClient = {
      async generateContentStream() {
        return (async function* (): AsyncGenerator<GenerateContentResponse> {
          yield {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: 'x'.repeat(MAX_PROTOTYPE_INFERENCE_OUTPUT_CHARS + 500) }],
                },
              },
            ],
          } as unknown as GenerateContentResponse;
        })();
      },
    };
    const capped = await runPrototypeInference({
      request: { prompt: 'lots', json: false, model: 'gemini-4-hydrogen' },
      contentStreamClient: hugeClient,
    });
    expect(capped.text.length).toBe(MAX_PROTOTYPE_INFERENCE_OUTPUT_CHARS);

    // Empty output (only thought parts)
    const thoughtsOnlyClient: ChatContentStreamClient = {
      async generateContentStream() {
        return (async function* (): AsyncGenerator<GenerateContentResponse> {
          yield {
            candidates: [
              { content: { role: 'model', parts: [{ thought: true, text: 'only thoughts' }] } },
            ],
          } as unknown as GenerateContentResponse;
        })();
      },
    };
    await expect(
      runPrototypeInference({
        request: { prompt: 'hi', json: false, model: 'gemini-4-hydrogen' },
        contentStreamClient: thoughtsOnlyClient,
      }),
    ).rejects.toMatchObject({ status: 502, code: 'empty_model_response' });

    // Error redaction
    const failingClient: ChatContentStreamClient = {
      async generateContentStream() {
        throw new Error('Upstream failed key=secret123 AIzaSyFakeKeyToken123456789');
      },
    };
    let failedErr: unknown;
    try {
      await runPrototypeInference({
        request: { prompt: 'hi', json: false, model: 'gemini-4-hydrogen' },
        contentStreamClient: failingClient,
      });
    } catch (err) {
      failedErr = err;
    }
    expect(failedErr).toBeInstanceOf(PrototypeInferenceError);
    expect((failedErr as PrototypeInferenceError).status).toBe(502);
    expect((failedErr as PrototypeInferenceError).message).not.toContain('AIzaSyFakeKeyToken');

    // Timeout even when fake ignores abortSignal
    const hangingClient: ChatContentStreamClient = {
      async generateContentStream() {
        return new Promise<AsyncIterable<GenerateContentResponse>>(() => {});
      },
    };
    await expect(
      runPrototypeInference({
        request: { prompt: 'slow', json: false, model: 'gemini-4-hydrogen' },
        contentStreamClient: hangingClient,
        timeoutMs: 25,
      }),
    ).rejects.toMatchObject({ status: 504, code: 'inference_timeout' });
  });

  it('rate limits 30 calls per minute per prototype in memory', () => {
    let now = 5_000;
    const limiter = createInMemoryPrototypeInferenceRateLimiter({ now: () => now });
    for (let i = 0; i < PROTOTYPE_INFERENCE_RATE_LIMIT_PER_MINUTE; i += 1) {
      expect(limiter.take('proto_1')).toBe(0);
    }
    const waitMs = limiter.take('proto_1');
    expect(waitMs).toBeGreaterThan(0);
    expect(waitMs).toBeLessThanOrEqual(PROTOTYPE_INFERENCE_RATE_WINDOW_MS);

    // Separate prototype is unaffected
    expect(limiter.take('proto_2')).toBe(0);

    // Advance past window
    now += PROTOTYPE_INFERENCE_RATE_WINDOW_MS;
    expect(limiter.take('proto_1')).toBe(0);
  });

  it('enforces auth, scope, ownership, validation, rate limit, and timeout on POST /api/v1/prototypes/[id]/inference', () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        'run',
        '--tsconfig-override',
        './studio/tsconfig.json',
        'test/studio/fixtures/prototype-inference-route-fixture.ts',
      ],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString() || result.stdout.toString());
    }
    expect(result.stdout.toString()).toContain('PASS:');
  });
});
