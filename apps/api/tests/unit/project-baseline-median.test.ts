import { describe, it, expect } from 'vitest';
import { medianOf } from '../../src/routes/projects';

/**
 * Baseline rollup median. An earlier version indexed `(n-1)/2`, which returns
 * the LOWER of the two middle values on an even count — so a project with two
 * measured sessions reported a median identical to its min.
 */
describe('medianOf', () => {
  it('returns null for an empty set', () => {
    expect(medianOf([])).toBeNull();
  });

  it('returns the single value for one session', () => {
    expect(medianOf([10])).toBe(10);
  });

  it('returns the middle value for an odd count', () => {
    expect(medianOf([10, 20, 30])).toBe(20);
    expect(medianOf([1, 2, 3, 4, 5])).toBe(3);
  });

  it('averages the two middle values for an even count', () => {
    expect(medianOf([10, 20])).toBe(15);
    expect(medianOf([10, 20, 30, 40])).toBe(25);
    expect(medianOf([1, 2, 3, 4, 5, 6])).toBe(4);
  });

  it('rounds a fractional midpoint to a whole token count', () => {
    expect(medianOf([11, 20])).toBe(16);
  });

  it('does not report the min as the median for two sessions', () => {
    const sorted = [90066, 98236];
    expect(medianOf(sorted)).not.toBe(sorted[0]);
    expect(medianOf(sorted)).toBe(94151);
  });
});
