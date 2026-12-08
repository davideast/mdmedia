import { describe, expect, it } from 'bun:test';
import { stripEmptyCodeFences } from '../../studio/src/lib/prototypes/artifact-stream-parser';

describe('stripEmptyCodeFences', () => {
  it('removes a fence left empty after artifact tags were taken out', () => {
    expect(stripEmptyCodeFences('I rewrote the checklist.\n\n```xml\n\n\n```')).toBe(
      'I rewrote the checklist.',
    );
    expect(stripEmptyCodeFences('```xml\n```\n\nDone.')).toBe('Done.');
    expect(stripEmptyCodeFences('Before.\n\n~~~\n  \n~~~\n\nAfter.')).toBe('Before.\n\nAfter.');
  });

  it('hides a fence that has opened but has no content yet', () => {
    expect(stripEmptyCodeFences('Updating the banner.\n\n```xml\n')).toBe('Updating the banner.');
    expect(stripEmptyCodeFences('Updating the banner.\n\n```xml')).toBe('Updating the banner.');
  });

  it('keeps code blocks that have content, closed or still streaming', () => {
    const closed = 'Run this:\n\n```sh\nnpm test\n```\n\nThen reload.';
    expect(stripEmptyCodeFences(closed)).toBe(closed);
    const streaming = 'Run this:\n\n```sh\nnpm te';
    expect(stripEmptyCodeFences(streaming)).toBe(streaming);
  });

  it('leaves text without fences untouched', () => {
    const plain = 'I am updating the subtitle.\n\n\n\nNothing else changed.';
    expect(stripEmptyCodeFences(plain)).toBe(plain);
    expect(stripEmptyCodeFences('')).toBe('');
  });
});
