import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'bun:test';
import { prototypeHref, prototypeView } from '../../studio/src/lib/prototype';

const studioSrc = resolve(import.meta.dir, '../../studio/src');
const read = (relPath: string) => readFileSync(resolve(studioSrc, relPath), 'utf8');

describe('Prompt-first Studio Prototypes UI contracts (Slice 5)', () => {
  it('routes prototypes cleanly to preview by default without forcing ?view=code', () => {
    expect(prototypeHref('pt_1')).toBe('/prototypes/pt_1');
    expect(prototypeHref('pt_1', 'preview')).toBe('/prototypes/pt_1');
    expect(prototypeHref('pt_1', 'code')).toBe('/prototypes/pt_1?view=code');
    expect(prototypeHref('pt_1', 'preview', '/workspace/src/App.tsx')).toBe(
      '/prototypes/pt_1?view=preview&file=%2Fworkspace%2Fsrc%2FApp.tsx',
    );
    expect(prototypeView(null)).toBe('preview');
    expect(prototypeView('preview')).toBe('preview');
    expect(prototypeView('code')).toBe('code');
  });

  it('turns /prototypes into a prompt-first launchpad that opens prototypes in live preview mode', () => {
    const listSource = read('components/prototypes/prototype-list.tsx');
    expect(listSource).not.toContain("prototypeHref(created.id, 'code')");
    expect(listSource).not.toContain("prototypeHref(item.id, 'code')");
    expect(listSource).toContain('prototypeHref(item.id)');
    expect(listSource).toContain('formatPrototypeUpdatedTime');
    expect(listSource).toContain('prompt');
    expect(listSource).toContain('model');
    expect(listSource).toContain('effort');
  });

  it('places PrototypePromptThread + Live Preview Stage on the primary canvas and keeps code/logs tertiary', () => {
    expect(existsSync(resolve(studioSrc, 'components/prototypes/prototype-prompt-thread.tsx'))).toBe(
      true,
    );
    expect(existsSync(resolve(studioSrc, 'components/prototypes/prototype-code-drawer.tsx'))).toBe(
      true,
    );

    const pageSource = read('components/prototypes/prototype-page.tsx');
    expect(pageSource).toContain('PrototypePromptThread');
    expect(pageSource).toContain('PrototypeCodeDrawer');
    expect(pageSource).toContain('Inspect code & logs');
    // Header compliance: strictly typed HeaderActions array with rightmost primary action, never JSX in actions=
    expect(pageSource).not.toMatch(/\bactions=\{\s*</);
    expect(pageSource).toContain(
      'const headerActions: HeaderActions = [openPreviewAction, runAction];',
    );

    const threadSource = read('components/prototypes/prototype-prompt-thread.tsx');
    expect(threadSource).toContain('ChatThoughtDisclosure');
    expect(threadSource).toContain('ChatMarkdown');
    expect(threadSource).toContain('Restore version');
    expect(threadSource).not.toContain('dangerouslySetInnerHTML');
  });

  it('renders PrototypeListPage cards (with relative time) and PrototypePage across default preview vs ?view=code', () => {
    const result = Bun.spawnSync(
      [
        process.execPath,
        'run',
        '--tsconfig-override',
        './studio/tsconfig.json',
        'test/studio/fixtures/prototype-ui-render-fixture.tsx',
      ],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    );
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.toString() || result.stdout.toString());
    }
    expect(result.stdout.toString()).toContain('PASS:');
  });
});
