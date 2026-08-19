import { describe, it, expect } from 'vitest';
import { diffDocs } from '../../src/services/summary-embeddings';
import { docRefId } from '../../src/services/session-embeddings';

describe('diffDocs', () => {
  it('returns nothing to delete when desired and existing match', () => {
    const desired = [{ doc_id: 'summary:a' }, { doc_id: 'compaction:b' }];
    const existing = ['summary:a', 'compaction:b'];
    expect(diffDocs(desired, existing).toDelete).toEqual([]);
  });

  it('flags existing docs with no backing desired row', () => {
    const desired = [{ doc_id: 'summary:a' }];
    const existing = ['summary:a', 'summary:stale', 'compaction:stale'];
    expect(diffDocs(desired, existing).toDelete).toEqual(['summary:stale', 'compaction:stale']);
  });

  it('deletes everything when no desired docs remain', () => {
    const existing = ['summary:a', 'compaction:b'];
    expect(diffDocs([], existing).toDelete).toEqual(existing);
  });

  it('handles empty existing set', () => {
    expect(diffDocs([{ doc_id: 'summary:a' }], []).toDelete).toEqual([]);
  });
});

describe('docRefId', () => {
  it('extracts the UUID from a summary doc id', () => {
    expect(docRefId('summary:019f7ae2-b80f-7a0b-93c1-2c6678923c28')).toBe(
      '019f7ae2-b80f-7a0b-93c1-2c6678923c28'
    );
  });

  it('extracts the UUID from a compaction doc id', () => {
    expect(docRefId('compaction:abc-123')).toBe('abc-123');
  });

  it('returns undefined for transcript doc ids', () => {
    expect(docRefId('session:claude-code/-Users-roger-projects-khef/uuid-here')).toBeUndefined();
  });

  it('returns undefined when there is no prefix', () => {
    expect(docRefId('no-colon-here')).toBeUndefined();
  });
});
