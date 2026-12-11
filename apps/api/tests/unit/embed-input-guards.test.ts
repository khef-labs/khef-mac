import { describe, it, expect } from 'vitest';
import { isOrphanedSessionFile } from '../../src/services/session-embeddings';
import { hasEmbeddableContent } from '../../src/services/vector-sync';
import { isEmbeddableChunk } from '@khef/kvec';
import type { ChunkResult } from '@khef/kvec';

// Guards that keep malformed input from reaching the embed sidecar. Both bugs
// surfaced as recurring ERROR log lines on the embed worker: a ValidationError
// on orphaned session ids, and "TextEncodeInput must be Union[...]" on blank
// chunk content.

describe('isOrphanedSessionFile', () => {
  it('flags an orphaned duplicate session id', () => {
    expect(
      isOrphanedSessionFile(
        '00000000-0000-7000-8000-4933379c9c83.orphaned-1783035340401-cc1a44f6'
      )
    ).toBe(true);
  });

  it('does not flag a bare UUID session id', () => {
    expect(
      isOrphanedSessionFile('00000000-0000-7000-8000-4933379c9c83')
    ).toBe(false);
  });

  it('does not flag an agent-hex session id', () => {
    expect(isOrphanedSessionFile('agent-cc1a44f6')).toBe(false);
  });
});

describe('isEmbeddableChunk', () => {
  const base: Omit<ChunkResult, 'content'> = {
    index: 0,
    tokenCount: 1,
    method: 'token-aware',
  };

  it('keeps a chunk with real text', () => {
    expect(isEmbeddableChunk({ ...base, content: 'hello world' })).toBe(true);
  });

  it('drops an empty-string chunk', () => {
    expect(isEmbeddableChunk({ ...base, content: '' })).toBe(false);
  });

  it('drops a whitespace-only chunk', () => {
    expect(isEmbeddableChunk({ ...base, content: '   \n\t  ' })).toBe(false);
  });

  it('drops a null/undefined content chunk', () => {
    expect(
      isEmbeddableChunk({ ...base, content: null as unknown as string })
    ).toBe(false);
    expect(
      isEmbeddableChunk({ ...base, content: undefined as unknown as string })
    ).toBe(false);
  });

  it('filters a mixed batch down to real chunks only', () => {
    const chunks: ChunkResult[] = [
      { ...base, index: 0, content: 'first' },
      { ...base, index: 1, content: '   ' },
      { ...base, index: 2, content: 'third' },
      { ...base, index: 3, content: '' },
    ];
    const kept = chunks.filter(isEmbeddableChunk);
    expect(kept.map((c) => c.index)).toEqual([0, 2]);
  });
});

describe('hasEmbeddableContent', () => {
  it('accepts a memory with real content', () => {
    expect(hasEmbeddableContent('some memory body')).toBe(true);
  });

  it('rejects empty-string content', () => {
    expect(hasEmbeddableContent('')).toBe(false);
  });

  it('rejects whitespace-only content', () => {
    expect(hasEmbeddableContent('  \n\t ')).toBe(false);
  });

  it('rejects null and undefined content', () => {
    expect(hasEmbeddableContent(null)).toBe(false);
    expect(hasEmbeddableContent(undefined)).toBe(false);
  });
});
