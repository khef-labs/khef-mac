import { describe, it, expect } from 'vitest';
import { loadGuardTrips } from '../../src/services/vector-sync';

// DBG-002 Phase 3: the load guard threshold is a MULTIPLIER of core count so the
// same vector.pauseUnderLoad setting is portable across machines with different
// core counts.

describe('loadGuardTrips', () => {
  it('is disabled when the multiplier is null or non-positive', () => {
    expect(loadGuardTrips(999, null, 8)).toBe(false);
    expect(loadGuardTrips(999, 0, 8)).toBe(false);
    expect(loadGuardTrips(999, -1, 8)).toBe(false);
  });

  it('trips only when loadavg exceeds multiplier × cores', () => {
    // multiplier 2 on 8 cores → threshold 16.
    expect(loadGuardTrips(15.9, 2, 8)).toBe(false);
    expect(loadGuardTrips(16, 2, 8)).toBe(false); // strictly greater, not >=
    expect(loadGuardTrips(16.1, 2, 8)).toBe(true);
  });

  it('is portable across core counts — the same multiplier scales with cores', () => {
    // loadavg 10 with multiplier 2:
    //   4-core box  → threshold 8  → trips (meltdown)
    //   16-core box → threshold 32 → does not trip (routine)
    expect(loadGuardTrips(10, 2, 4)).toBe(true);
    expect(loadGuardTrips(10, 2, 16)).toBe(false);
  });

  it('treats a zero/negative core count as at least 1 core', () => {
    expect(loadGuardTrips(1.5, 1, 0)).toBe(true); // threshold clamps to 1
    expect(loadGuardTrips(0.5, 1, 0)).toBe(false);
  });
});
