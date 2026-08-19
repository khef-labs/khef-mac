import { describe, it, expect } from 'vitest';
import { TokenAwareChunker, snapToCodepointBoundary } from '@khef/kvec';

/**
 * DBG-001: the token-aware chunker sliced on raw UTF-16 code units, so an
 * astral-plane character (emoji, CJK extensions) sitting exactly on a chunk
 * boundary was bisected into a lone surrogate — a valid JS string that the
 * HuggingFace tokenizer rejects, failing the whole embed batch.
 */

// Default chunk geometry: 460 tokens * 3.5 chars = 1610-char chunks,
// 46 * 3.5 = 161-char overlap, so cut points land at 1610, then step 1449.
const CHUNK_CHARS = 1610;
const OVERLAP_CHARS = 161;

const THUMBS_DOWN = '\u{1F44E}'; // 👎 — two UTF-16 code units (0xD83D 0xDC4E)

function isWellFormed(s: string): boolean {
  return s === s.toWellFormed();
}

describe('snapToCodepointBoundary', () => {
  it('leaves boundaries that do not split a pair untouched', () => {
    const text = 'abcdef';
    expect(snapToCodepointBoundary(text, 3)).toBe(3);
    expect(snapToCodepointBoundary(text, 0)).toBe(0);
    expect(snapToCodepointBoundary(text, 6)).toBe(6);
  });

  it('moves a mid-pair boundary past the low surrogate', () => {
    const text = 'ab' + THUMBS_DOWN + 'cd'; // high at 2, low at 3
    expect(snapToCodepointBoundary(text, 3)).toBe(4);
  });

  it('does not move a boundary that lands on a lone low surrogate without a leading high', () => {
    const text = 'ab\uDC4Ecd'; // lone low surrogate at 2, no pair to preserve
    expect(snapToCodepointBoundary(text, 2)).toBe(2);
  });
});

describe('TokenAwareChunker surrogate safety', () => {
  const chunker = new TokenAwareChunker();

  it('never splits a surrogate pair at the chunk end boundary', () => {
    // Pair straddles the first cut at index 1610: high at 1609, low at 1610.
    const text = 'a'.repeat(CHUNK_CHARS - 1) + THUMBS_DOWN + 'b'.repeat(500);
    const chunks = chunker.chunk(text);

    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(isWellFormed(c.content)).toBe(true);
    }
    // The pair stays intact inside the first chunk.
    expect(chunks[0].content.endsWith(THUMBS_DOWN)).toBe(true);
  });

  it('never splits a surrogate pair at the overlap start boundary', () => {
    // Next-chunk start = 1610 - 161 = 1449; pair straddles it: high at 1448, low at 1449.
    const start = CHUNK_CHARS - OVERLAP_CHARS;
    const text = 'a'.repeat(start - 1) + THUMBS_DOWN + 'b'.repeat(2000);
    const chunks = chunker.chunk(text);

    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(isWellFormed(c.content)).toBe(true);
    }
  });

  it('produces well-formed chunks for emoji-dense content at every boundary', () => {
    // Emoji everywhere: any misaligned cut would surface as a lone surrogate.
    const text = THUMBS_DOWN.repeat(3000);
    const chunks = chunker.chunk(text);

    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(isWellFormed(c.content)).toBe(true);
    }
  });

  it('covers the full text despite boundary adjustments', () => {
    const text = 'a'.repeat(CHUNK_CHARS - 1) + THUMBS_DOWN + 'b'.repeat(500);
    const chunks = chunker.chunk(text);
    const last = chunks[chunks.length - 1];
    expect(last.content.endsWith('b')).toBe(true);
    expect(chunks[0].content.startsWith('a')).toBe(true);
  });
});
