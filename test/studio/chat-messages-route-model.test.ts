import { describe, expect, it } from 'bun:test';

describe('POST /api/v1/chat/threads/[id]/messages model selection', () => {
  it('accepts auto and catalog models, rejects unknown values, and honours the saved selection', () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        'run',
        '--tsconfig-override',
        './studio/tsconfig.json',
        'test/studio/fixtures/chat-messages-route-fixture.ts',
      ],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString() || result.stdout.toString());
    }
    expect(result.stdout.toString()).toContain('PASS: chat-messages-route-fixture');
  });
});

describe('POST /api/v1/chat/route-model', () => {
  it('validates its input, routes per surface, and always answers with a model', () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        'run',
        '--tsconfig-override',
        './studio/tsconfig.json',
        'test/studio/fixtures/chat-route-model-route-fixture.ts',
      ],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString() || result.stdout.toString());
    }
    expect(result.stdout.toString()).toContain('PASS: chat-route-model-route-fixture');
  });
});
