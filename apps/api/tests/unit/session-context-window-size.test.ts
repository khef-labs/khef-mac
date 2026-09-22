import { describe, it, expect } from 'vitest';
import { getContextWindowSize } from '../../src/services/session-context-watcher';

/**
 * The session context watcher skips any session whose window size it cannot
 * resolve, so a gap here means no alerts at all for that model. Every Opus 5
 * and Fable session was silently invisible until this was fixed.
 */
describe('getContextWindowSize', () => {
  describe('by model family', () => {
    it('maps the Claude large-context families to 1M', () => {
      for (const m of ['claude-opus-4-6', 'claude-opus-4-8', 'claude-opus-5', 'claude-fable-5', 'claude-fable-5-1', 'claude-mythos-5-1']) {
        expect(getContextWindowSize(m), m).toBe(1_000_000);
      }
    });

    it('maps sonnet and haiku to 200k', () => {
      expect(getContextWindowSize('claude-sonnet-5')).toBe(200_000);
      expect(getContextWindowSize('claude-haiku-4-5')).toBe(200_000);
    });

    it('still maps the legacy families', () => {
      expect(getContextWindowSize('claude-3-opus')).toBe(200_000);
      expect(getContextWindowSize('gpt-4o')).toBe(128_000);
    });

    // A point release must not fall through the way claude-opus-5 did.
    it('matches a future version of a known family', () => {
      expect(getContextWindowSize('claude-opus-9-3')).toBe(1_000_000);
      expect(getContextWindowSize('claude-sonnet-7')).toBe(200_000);
    });
  });

  describe('inference from observed usage', () => {
    it('resolves an unknown model from what the session actually held', () => {
      // The point: an unrecognized name must not mean "no alerts".
      expect(getContextWindowSize('some-new-model', 300_000)).toBe(400_000);
      expect(getContextWindowSize('<synthetic>', 101_997)).toBe(128_000);
    });

    it('resolves a null model name from observed usage', () => {
      expect(getContextWindowSize(null, 50_000)).toBe(128_000);
    });

    it('returns null when there is nothing to go on', () => {
      expect(getContextWindowSize(null, 0)).toBeNull();
      expect(getContextWindowSize('unknown-model', 0)).toBeNull();
    });
  });

  describe('observed usage overrides a stale table', () => {
    // A session cannot be at 130% of its own window. If usage exceeds the named
    // size, the constant is wrong and the session is the better evidence.
    it('never returns a window below the observed peak', () => {
      const cases: [string, number][] = [
        ['claude-sonnet-5', 900_000],
        ['claude-haiku-4-5', 450_000],
        ['gpt-4o', 300_000],
        ['claude-opus-5', 601_895],
      ];
      for (const [model, observed] of cases) {
        const size = getContextWindowSize(model, observed)!;
        expect(size, `${model} @ ${observed}`).toBeGreaterThanOrEqual(observed);
      }
    });

    it('keeps the named size when observed usage fits inside it', () => {
      expect(getContextWindowSize('claude-opus-5', 601_895)).toBe(1_000_000);
      expect(getContextWindowSize('claude-sonnet-5', 10_000)).toBe(200_000);
    });
  });

  it('resolves the real session that went dark (regression)', () => {
    // claude-opus-5 at 599,150 tokens returned null before this fix, so the
    // watcher skipped it and no tier ever fired.
    const size = getContextWindowSize('claude-opus-5', 599_150);
    expect(size).toBe(1_000_000);
    expect(599_150 / size!).toBeGreaterThan(0.5); // crosses the 50% info tier
  });
});
