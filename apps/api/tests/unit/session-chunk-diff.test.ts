import { describe, it, expect } from 'vitest';
import { diffSessionChunks } from '../../src/services/session-sync';

// Deterministic stand-in for md5 — the diff only needs a stable content→string
// map, so identity is enough to exercise the append/shrink/mid-edit logic.
const idHash = (s: string) => s;

function chunk(chunkIndex: number, content: string) {
  return { chunkIndex, content, messageCount: 1 };
}

describe('diffSessionChunks', () => {
  it('treats every chunk as an upsert when nothing is stored (new session)', () => {
    const newChunks = [chunk(0, 'a'), chunk(1, 'b'), chunk(2, 'c')];
    const { upsertIndices, deleteIndices } = diffSessionChunks(newChunks, new Map(), idHash);
    expect(upsertIndices).toEqual([0, 1, 2]);
    expect(deleteIndices).toEqual([]);
  });

  it('writes nothing when the content is byte-identical', () => {
    const newChunks = [chunk(0, 'a'), chunk(1, 'b')];
    const existing = new Map([
      [0, idHash('a')],
      [1, idHash('b')],
    ]);
    const { upsertIndices, deleteIndices } = diffSessionChunks(newChunks, existing, idHash);
    expect(upsertIndices).toEqual([]);
    expect(deleteIndices).toEqual([]);
  });

  it('only touches the changed trailing chunk plus new chunks on append', () => {
    // Prior: chunks 0,1 where 1 was a partial chunk ('b'). After a new message,
    // chunk 1 grows ('b+') and a fresh chunk 2 appears. Chunk 0 is untouched.
    const newChunks = [chunk(0, 'a'), chunk(1, 'b+'), chunk(2, 'c')];
    const existing = new Map([
      [0, idHash('a')],
      [1, idHash('b')],
    ]);
    const { upsertIndices, deleteIndices } = diffSessionChunks(newChunks, existing, idHash);
    expect(upsertIndices).toEqual([1, 2]);
    expect(deleteIndices).toEqual([]);
  });

  it('deletes indices past the new count when the file shrinks or chunks merge', () => {
    const newChunks = [chunk(0, 'a')];
    const existing = new Map([
      [0, idHash('a')],
      [1, idHash('b')],
      [2, idHash('c')],
    ]);
    const { upsertIndices, deleteIndices } = diffSessionChunks(newChunks, existing, idHash);
    expect(upsertIndices).toEqual([]);
    expect(deleteIndices.sort((a, b) => a - b)).toEqual([1, 2]);
  });

  it('upserts a mid-session edit without touching unchanged neighbors', () => {
    const newChunks = [chunk(0, 'a'), chunk(1, 'B'), chunk(2, 'c')];
    const existing = new Map([
      [0, idHash('a')],
      [1, idHash('b')],
      [2, idHash('c')],
    ]);
    const { upsertIndices, deleteIndices } = diffSessionChunks(newChunks, existing, idHash);
    expect(upsertIndices).toEqual([1]);
    expect(deleteIndices).toEqual([]);
  });
});
