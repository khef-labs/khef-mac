import { describe, it, expect } from 'vitest';
import {
  fuseRankings,
  computeCountSemantics,
  RRF_K,
} from '../../src/utils/rank-fusion';

/**
 * Reciprocal rank fusion.
 *
 * The module is pure, so these assert exact arithmetic rather than orderings
 * that merely look right. Several tests compute the expected score by hand:
 * a formula change that preserves relative order but alters magnitudes would
 * pass an order-only test and silently invalidate any tuning grid built on
 * recorded scores.
 */
describe('fuseRankings', () => {
  const ids = (rs: Array<{ memoryId: string }>) => rs.map((r) => r.memoryId);

  describe('arithmetic', () => {
    it('scores a single source as weight / (k + rank), 1-based', () => {
      const out = fuseRankings({
        sources: [{ name: 'lexical', rankedIds: ['a', 'b', 'c'] }],
      });

      expect(out[0]).toMatchObject({ memoryId: 'a', score: 1 / (RRF_K + 1) });
      expect(out[1].score).toBeCloseTo(1 / (RRF_K + 2), 12);
      expect(out[2].score).toBeCloseTo(1 / (RRF_K + 3), 12);
    });

    it('sums contributions when both sources return the same id', () => {
      const out = fuseRankings({
        sources: [
          { name: 'lexical', rankedIds: ['a'] },
          { name: 'semantic', rankedIds: ['a'] },
        ],
      });

      expect(out[0].score).toBeCloseTo(2 / (RRF_K + 1), 12);
      expect(out[0].ranks).toEqual({ lexical: 1, semantic: 1 });
    });

    it('lets agreement beat a single first-place hit', () => {
      // The core property of RRF: something both sources rank decently
      // outranks something only one source loves.
      //   b: 1/62 + 1/62 = 0.032258
      //   a: 1/61        = 0.016393
      const out = fuseRankings({
        sources: [
          { name: 'lexical', rankedIds: ['a', 'b'] },
          { name: 'semantic', rankedIds: ['x', 'b'] },
        ],
      });

      expect(ids(out)[0]).toBe('b');
    });

    it('honors source weights', () => {
      const out = fuseRankings({
        sources: [
          { name: 'lexical', rankedIds: ['a'], weight: 2 },
          { name: 'semantic', rankedIds: ['b'], weight: 1 },
        ],
      });

      expect(out[0].memoryId).toBe('a');
      expect(out[0].score).toBeCloseTo(2 / (RRF_K + 1), 12);
      expect(out[1].score).toBeCloseTo(1 / (RRF_K + 1), 12);
    });

    it('respects a custom k', () => {
      const out = fuseRankings({
        sources: [{ name: 'lexical', rankedIds: ['a'] }],
        k: 10,
      });

      expect(out[0].score).toBeCloseTo(1 / 11, 12);
    });

    it('uses 1-based ranks, so the top result never divides by k alone', () => {
      // A 0-based bug makes the first result 1/k, inflating it relative to
      // every other position.
      const out = fuseRankings({ sources: [{ name: 's', rankedIds: ['a'] }] });
      expect(out[0].score).not.toBeCloseTo(1 / RRF_K, 12);
      expect(out[0].score).toBeCloseTo(1 / (RRF_K + 1), 12);
    });
  });

  describe('deduplication', () => {
    it('counts a repeated id once, at its best position', () => {
      // A source repeating an id must not contribute twice — that would let a
      // dedup bug upstream inflate a score.
      const out = fuseRankings({
        sources: [{ name: 'lexical', rankedIds: ['a', 'b', 'a'] }],
      });

      expect(out).toHaveLength(2);
      const a = out.find((r) => r.memoryId === 'a')!;
      expect(a.score).toBeCloseTo(1 / (RRF_K + 1), 12);
      expect(a.ranks).toEqual({ lexical: 1 });
    });
  });

  describe('missing-source candidates', () => {
    it('includes ids returned by only one source', () => {
      const out = fuseRankings({
        sources: [
          { name: 'lexical', rankedIds: ['a'] },
          { name: 'semantic', rankedIds: ['b'] },
        ],
      });

      expect(ids(out).sort()).toEqual(['a', 'b']);
    });

    it('records only the sources that actually returned an id', () => {
      // Downstream needs to see "semantic found this, lexical did not" — that
      // is the vocabulary-mismatch recovery case.
      const out = fuseRankings({
        sources: [
          { name: 'lexical', rankedIds: ['a'] },
          { name: 'semantic', rankedIds: ['b'] },
        ],
      });

      expect(out.find((r) => r.memoryId === 'b')!.ranks).toEqual({ semantic: 1 });
      expect(out.find((r) => r.memoryId === 'b')!.ranks).not.toHaveProperty('lexical');
    });

    it('handles an empty source without disturbing the other', () => {
      const out = fuseRankings({
        sources: [
          { name: 'lexical', rankedIds: [] },
          { name: 'semantic', rankedIds: ['a', 'b'] },
        ],
      });

      expect(ids(out)).toEqual(['a', 'b']);
    });

    it('returns nothing when every source is empty', () => {
      const out = fuseRankings({
        sources: [
          { name: 'lexical', rankedIds: [] },
          { name: 'semantic', rankedIds: [] },
        ],
      });
      expect(out).toEqual([]);
    });
  });

  describe('exact-identifier override', () => {
    it('puts an exact match first despite a far lower fused score', () => {
      // z is last by score but is the memory whose handle was typed.
      const out = fuseRankings({
        sources: [
          { name: 'lexical', rankedIds: ['a', 'b', 'z'] },
          { name: 'semantic', rankedIds: ['a', 'b'] },
        ],
        exactIdentifierIds: ['z'],
      });

      expect(ids(out)[0]).toBe('z');
      expect(out[0].identifierTier).toBe(1);
    });

    it('includes an exact match neither source returned', () => {
      // The tier is a retrieval contract, not a reshuffle of what retrieval
      // found. A handle that matched must come back even if the ranked lists
      // never surfaced it.
      const out = fuseRankings({
        sources: [{ name: 'lexical', rankedIds: ['a'] }],
        exactIdentifierIds: ['ghost'],
      });

      expect(ids(out)[0]).toBe('ghost');
      expect(out[0].score).toBe(0);
      expect(out[0].ranks).toEqual({});
    });

    it('orders multiple exact matches among themselves by fused score', () => {
      const out = fuseRankings({
        sources: [{ name: 'lexical', rankedIds: ['low', 'high'] }],
        exactIdentifierIds: ['high', 'low'],
      });

      // Both are tier 1; within the tier, relevance decides. 'low' was ranked
      // first by the source, so it scores higher.
      expect(ids(out)).toEqual(['low', 'high']);
      expect(out.every((r) => r.identifierTier === 1)).toBe(true);
    });

    it('does not promote a non-exact id that merely scores well', () => {
      const out = fuseRankings({
        sources: [{ name: 'lexical', rankedIds: ['a', 'z'] }],
        exactIdentifierIds: ['z'],
      });
      expect(out.find((r) => r.memoryId === 'a')!.identifierTier).toBe(0);
    });
  });

  describe('tie-breaking is total and deterministic', () => {
    it('breaks an exact score tie by source rank before anything else', () => {
      // Both appear once at rank 1 in different sources, so scores are equal.
      // The first-listed source decides, not Map insertion order.
      const out = fuseRankings({
        sources: [
          { name: 'lexical', rankedIds: ['b'] },
          { name: 'semantic', rankedIds: ['a'] },
        ],
      });

      expect(ids(out)).toEqual(['b', 'a']);
    });

    it('treats a missing source rank as worse than any present rank', () => {
      const out = fuseRankings({
        sources: [
          { name: 'lexical', rankedIds: ['present'] },
          { name: 'semantic', rankedIds: ['absent'] },
        ],
      });
      // Equal scores; 'present' has a lexical rank, 'absent' does not.
      expect(ids(out)).toEqual(['present', 'absent']);
    });

    it('falls back to recency, newest first', () => {
      const out = fuseRankings({
        sources: [{ name: 's', rankedIds: [] }],
        exactIdentifierIds: ['old', 'new'],
        updatedAtById: new Map([['old', 1000], ['new', 2000]]),
      });

      expect(ids(out)).toEqual(['new', 'old']);
    });

    it('sorts an unknown timestamp last, never first', () => {
      const out = fuseRankings({
        sources: [{ name: 's', rankedIds: [] }],
        exactIdentifierIds: ['known', 'unknown'],
        updatedAtById: new Map([['known', 1000]]),
      });

      expect(ids(out)).toEqual(['known', 'unknown']);
    });

    it('falls back to id last, so the order is always total', () => {
      const out = fuseRankings({
        sources: [{ name: 's', rankedIds: [] }],
        exactIdentifierIds: ['bbb', 'aaa'],
      });

      expect(ids(out)).toEqual(['aaa', 'bbb']);
    });

    it('produces identical output when sources arrive in a different order', () => {
      // Retrieval legs run concurrently, so completion order varies between
      // requests. Results must not.
      const a = fuseRankings({
        sources: [
          { name: 'lexical', rankedIds: ['x', 'y', 'z'] },
          { name: 'semantic', rankedIds: ['y', 'q'] },
        ],
        updatedAtById: new Map([['x', 5], ['y', 4], ['z', 3], ['q', 2]]),
      });
      const b = fuseRankings({
        sources: [
          { name: 'lexical', rankedIds: ['x', 'y', 'z'] },
          { name: 'semantic', rankedIds: ['y', 'q'] },
        ],
        updatedAtById: new Map([['q', 2], ['z', 3], ['y', 4], ['x', 5]]),
      });

      expect(ids(a)).toEqual(ids(b));
    });
  });

  describe('differing candidate depths', () => {
    it('fuses lists of very different lengths without bias from length alone', () => {
      // A long lexical list must not dominate simply by having more entries;
      // each id is scored by its own position.
      const long = Array.from({ length: 50 }, (_, i) => `L${i}`);
      const out = fuseRankings({
        sources: [
          { name: 'lexical', rankedIds: long },
          { name: 'semantic', rankedIds: ['S0'] },
        ],
      });

      // S0 at semantic rank 1 ties L0 at lexical rank 1 on score; the
      // first-listed source wins the tie.
      expect(ids(out).slice(0, 2)).toEqual(['L0', 'S0']);
      expect(out).toHaveLength(51);
    });

    it('ranks a deep double hit above a shallow single hit', () => {
      //   deep: 1/70 + 1/70 = 0.02857
      //   top:  1/61        = 0.01639
      const lex = Array.from({ length: 20 }, (_, i) => (i === 9 ? 'deep' : `L${i}`));
      const sem = Array.from({ length: 20 }, (_, i) => (i === 9 ? 'deep' : `S${i}`));
      const out = fuseRankings({
        sources: [
          { name: 'lexical', rankedIds: ['top', ...lex] },
          { name: 'semantic', rankedIds: sem },
        ],
      });

      const deep = out.findIndex((r) => r.memoryId === 'deep');
      const top = out.findIndex((r) => r.memoryId === 'top');
      expect(deep).toBeLessThan(top);
    });
  });
});

describe('computeCountSemantics', () => {
  it('is exact only when every source is exhausted', () => {
    expect(
      computeCountSemantics({ fusedCount: 5, offset: 0, limit: 10, sourcesExhausted: [true, true] })
        .totalCountIsExact,
    ).toBe(true);
  });

  it('is inexact when any source was not exhausted', () => {
    // A filled candidate window is NOT exhaustion — retrieval stopped looking,
    // so more may exist behind it. Conflating the two overstates the count.
    expect(
      computeCountSemantics({ fusedCount: 5, offset: 0, limit: 10, sourcesExhausted: [true, false] })
        .totalCountIsExact,
    ).toBe(false);
  });

  it('reports has_more when the page does not consume the window', () => {
    const out = computeCountSemantics({
      fusedCount: 25, offset: 0, limit: 10, sourcesExhausted: [true, true],
    });
    expect(out.hasMore).toBe(true);
  });

  it('reports no more when the window is consumed and both sources are exhausted', () => {
    const out = computeCountSemantics({
      fusedCount: 10, offset: 0, limit: 10, sourcesExhausted: [true, true],
    });
    expect(out.hasMore).toBe(false);
  });

  it('reports has_more on a consumed window when a source was capped', () => {
    // The fused window is fully paged, but a capped source may hold more.
    const out = computeCountSemantics({
      fusedCount: 10, offset: 0, limit: 10, sourcesExhausted: [true, false],
    });
    expect(out.hasMore).toBe(true);
  });

  it('accounts for offset when deciding has_more', () => {
    const out = computeCountSemantics({
      fusedCount: 25, offset: 20, limit: 10, sourcesExhausted: [true, true],
    });
    expect(out.hasMore).toBe(false);
  });
});
