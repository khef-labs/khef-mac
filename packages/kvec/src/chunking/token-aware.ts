import { Chunker, ChunkResult, ChunkerOptions } from '../types';

/** Model-specific character-to-token ratios based on tokenizer research */
const MODEL_CHAR_RATIOS: Record<string, number> = {
  'stella': 3.2,
  'modernbert': 3.4,
  'bge-large': 3.3,
  'all-mpnet-base-v2': 3.5,
  'all-MiniLM-L6-v2': 3.5,
  'all-MiniLM-L12-v2': 3.5,
  'default': 3.5,
};

const DEFAULT_CHUNK_SIZE_TOKENS = 460;
const DEFAULT_OVERLAP_TOKENS = 46;

export function getCharPerTokenRatio(modelName: string): number {
  return MODEL_CHAR_RATIOS[modelName] ?? MODEL_CHAR_RATIOS['default'];
}

/**
 * Reject token counts that cannot describe a window.
 *
 * Non-finite values are the quiet ones: `Math.floor(NaN * 3.5)` is `NaN`, and
 * every subsequent comparison against it is false, so the loop exits after one
 * pass and returns a single junk chunk (or none) instead of failing. Zero and
 * negatives stall the window outright. Catching all of them here keeps the
 * caller's mistake at the caller rather than surfacing as silent data loss.
 */
export function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive integer, received ${value}`);
  }
}

/**
 * Like assertPositiveInteger, but admits zero.
 *
 * Overlap is the one knob where zero is meaningful rather than degenerate: it
 * asks for adjacent, non-overlapping chunks, which ChunkerOptions has always
 * permitted. Progress safety does not come from this check — it comes from the
 * `chunkSizeChars > overlapChars` invariant, which zero satisfies trivially.
 */
export function assertNonNegativeInteger(value: number, label: string): void {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer, received ${value}`);
  }
}

/**
 * Validate a complete chunking window: both token counts and the invariant
 * between them.
 *
 * The invariant is `chunkSizeChars > overlapChars` AFTER conversion to
 * characters, because that is the arithmetic the sliding loop actually runs:
 * it advances by (chunkSizeChars - overlapChars) per iteration, so anything
 * <= 0 leaves the window stationary and spins forever. Equality hangs too, so
 * the comparison is strict.
 *
 * Callers must pass the window they will EFFECTIVELY use, with their own
 * defaults already resolved. A chunker that validates only what the caller
 * named, then falls back to a different overlap, would accept options that its
 * own fallback rejects — making validity depend on which path happens to run.
 */
export function assertChunkWindow(
  chunkSizeTokens: number,
  overlapTokens: number,
  modelName: string = 'default'
): void {
  assertPositiveInteger(chunkSizeTokens, 'chunkSizeTokens');
  assertNonNegativeInteger(overlapTokens, 'overlapTokens');

  const charsPerToken = getCharPerTokenRatio(modelName);
  const chunkSizeChars = Math.floor(chunkSizeTokens * charsPerToken);
  const overlapChars = Math.floor(overlapTokens * charsPerToken);

  if (chunkSizeChars <= overlapChars) {
    throw new RangeError(
      `chunkSizeTokens (${chunkSizeTokens}) must exceed overlapTokens (${overlapTokens}) ` +
        `after conversion to characters at ${charsPerToken} chars/token ` +
        `(${chunkSizeChars} <= ${overlapChars}); chunking would not advance.`
    );
  }
}

/** The window TokenAwareChunker uses when a caller names neither field. */
export const TOKEN_AWARE_DEFAULTS = {
  chunkSizeTokens: DEFAULT_CHUNK_SIZE_TOKENS,
  overlapTokens: DEFAULT_OVERLAP_TOKENS,
} as const;

/**
 * Estimate token count from character count using model-specific ratios.
 */
export function estimateTokenCount(text: string, modelName: string = 'default'): number {
  const ratio = getCharPerTokenRatio(modelName);
  return Math.ceil(text.length / ratio);
}

/**
 * Snap a UTF-16 cut index forward so it never lands between the two halves of
 * a surrogate pair. Slicing mid-pair produces a lone surrogate — a valid JS
 * string that survives JSON and Python's str checks but that the HuggingFace
 * tokenizer rejects with "TextEncodeInput must be Union[...]" because it
 * cannot be encoded as UTF-8 (DBG-001).
 */
export function snapToCodepointBoundary(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index);
  const prev = text.charCodeAt(index - 1);
  if (code >= 0xdc00 && code <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
    return index + 1;
  }
  return index;
}

/**
 * Token-aware text chunker.
 * Splits text into chunks based on model-specific character-to-token ratios.
 * Ported from chroma-embedded's chunk_utils.py chunk_text_token_aware().
 * Cut points are snapped to codepoint boundaries so astral-plane characters
 * (emoji, CJK extensions) are never bisected into lone surrogates.
 */
export class TokenAwareChunker implements Chunker {
  chunk(text: string, options?: ChunkerOptions): ChunkResult[] {
    const chunkSizeTokens = options?.chunkSizeTokens ?? DEFAULT_CHUNK_SIZE_TOKENS;
    const overlapTokens = options?.overlapTokens ?? DEFAULT_OVERLAP_TOKENS;
    const modelName = options?.modelName ?? 'default';

    // Validates both counts and the progress invariant between them. At the
    // default 46-token overlap and a 3.5 chars/token ratio this rejects 46
    // tokens and below, and permits 47.
    assertChunkWindow(chunkSizeTokens, overlapTokens, modelName);

    const charsPerToken = getCharPerTokenRatio(modelName);
    const chunkSizeChars = Math.floor(chunkSizeTokens * charsPerToken);
    const overlapChars = Math.floor(overlapTokens * charsPerToken);

    const results: ChunkResult[] = [];
    let start = 0;
    let index = 0;

    while (start < text.length) {
      const end = snapToCodepointBoundary(text, start + chunkSizeChars);
      const chunk = text.slice(start, end);

      if (chunk.trim()) {
        results.push({
          content: chunk,
          index,
          tokenCount: estimateTokenCount(chunk, modelName),
          method: 'token_aware',
        });
        index++;
      }

      start = snapToCodepointBoundary(text, end - overlapChars);
      if (start >= text.length) break;
    }

    return results;
  }
}
