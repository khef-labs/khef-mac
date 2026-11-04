import { createHash } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  vectorQuery: vi.fn(),
}));

vi.mock('../../src/db/client', () => ({ query: mocks.query }));
vi.mock('../../src/services/kvec-service', () => ({
  getMemoriesCollection: async () => ({ query: mocks.vectorQuery }),
}));

import { mapSemanticPassages, searchSemanticPassages } from '../../src/services/within-memory-semantic';

const memoryId = '00000000-0000-0000-0000-000000000001';
const content = '# First\n\nA cedar team manages the atlas repository.\n\n# Second\n\nThe birch team owns it now.';
const firstChunk = content.slice(0, 65);
const secondChunk = content.slice(55);

describe('within-memory semantic passages', () => {
  beforeEach(() => {
    mocks.query.mockReset();
    mocks.vectorQuery.mockReset();
  });

  it('maps overlapping chunks to their source positions and keeps distinct passages', () => {
    const passages = mapSemanticPassages(content, [
      { chunk_index: 0, content: firstChunk, metadata: null },
      { chunk_index: 1, content: secondChunk, metadata: null },
    ], [
      { chunkIndex: 1, content: secondChunk, score: 0.76, filePath: memoryId } as any,
      { chunkIndex: 0, content: firstChunk, score: 0.65, filePath: memoryId } as any,
    ], 'Who owns the repository now?');

    expect(passages).toHaveLength(2);
      const birchPassage = passages.find((passage) => passage.excerpt.includes('birch team'));
      const cedarPassage = passages.find((passage) => passage.excerpt.includes('cedar team'));
      expect(birchPassage?.start).toBeGreaterThanOrEqual(55);
      expect(cedarPassage?.start).toBeGreaterThanOrEqual(0);
      expect(cedarPassage?.score).toBe(0.65);
  });

  it('puts the passage matching specific query terms ahead of a generic higher-scoring chunk', () => {
    const generic = 'Relationship rules define a canonical owner and an inverse relation.';
    const ownership = 'Team Cedar owned Repository Atlas before Team Birch took over.';
    const document = `${generic}\n\n${ownership}`;
    const passages = mapSemanticPassages(document, [
      { chunk_index: 0, content: generic, metadata: null },
      { chunk_index: 1, content: ownership, metadata: null },
    ], [
      { chunkIndex: 0, content: generic, score: 0.24, filePath: memoryId } as any,
      { chunkIndex: 1, content: ownership, score: 0.22, filePath: memoryId } as any,
    ], 'Who owned Atlas before Birch?');

    expect(passages[0].excerpt).toContain('Team Cedar owned Repository Atlas');
    expect(passages[0].score).toBe(0.22);
  });

  it('does not query stale vectors after the memory changes', async () => {
    mocks.query.mockResolvedValueOnce([{ content_hash: 'old-revision' }]);

    const result = await searchSemanticPassages(memoryId, content, 'current owner');

    expect(result).toEqual({ status: 'indexing', passages: [] });
    expect(mocks.vectorQuery).not.toHaveBeenCalled();
  });

  it('searches only this memory when its indexed revision is current', async () => {
    const hash = createHash('sha256').update(content).digest('hex');
    mocks.query.mockResolvedValueOnce([{ content_hash: hash }]);
    mocks.query.mockResolvedValueOnce([
      { chunk_index: 0, content: firstChunk, metadata: null },
      { chunk_index: 1, content: secondChunk, metadata: null },
    ]);
    mocks.vectorQuery.mockResolvedValueOnce([
      { chunkIndex: 1, content: secondChunk, score: 0.76, filePath: memoryId },
      { chunkIndex: 0, content: firstChunk, score: 0.65, filePath: 'other-memory' },
    ]);

    const result = await searchSemanticPassages(memoryId, content, 'Who owns the repository now?');

    expect(mocks.vectorQuery).toHaveBeenCalledWith('Who owns the repository now?', {
      filter: { memory_id: memoryId }, limit: 20, minScore: 0.10,
    });
    expect(result.status).toBe('ready');
    expect(result.passages).toHaveLength(1);
    expect(result.passages[0].excerpt).toContain('birch team');
  });

  it('reports a temporary embedding outage without disguising it as no matches', async () => {
    const hash = createHash('sha256').update(content).digest('hex');
    mocks.query.mockResolvedValueOnce([{ content_hash: hash }]);
    mocks.query.mockResolvedValueOnce([{ chunk_index: 0, content: firstChunk, metadata: null }]);
    mocks.vectorQuery.mockRejectedValueOnce(Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' }));

    expect(await searchSemanticPassages(memoryId, content, 'owner')).toEqual({ status: 'unavailable', passages: [] });
  });
});
