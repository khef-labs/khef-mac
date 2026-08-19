import { describe, it, expect } from 'vitest';
import { debounceDelay, MIN_DEBOUNCE_MS, scheduleAction } from '../../src/services/session-watcher';

describe('debounceDelay', () => {
  it('clamps to the floor for a never-synced file (cost 0)', () => {
    expect(debounceDelay(0)).toBe(MIN_DEBOUNCE_MS);
  });

  it('clamps to the floor for cheap syncs below half the floor', () => {
    // A 118ms khef session sync: 2x is well under the 5s floor.
    expect(debounceDelay(118)).toBe(MIN_DEBOUNCE_MS);
    expect(debounceDelay(MIN_DEBOUNCE_MS / 2 - 1)).toBe(MIN_DEBOUNCE_MS);
  });

  it('returns exactly the floor at the crossover point', () => {
    expect(debounceDelay(MIN_DEBOUNCE_MS / 2)).toBe(MIN_DEBOUNCE_MS);
  });

  it('scales to 2x the last cost for expensive syncs', () => {
    // A 20s sync (the daveen case) cools down for ~40s.
    expect(debounceDelay(20_024)).toBe(40_048);
    expect(debounceDelay(8_000)).toBe(16_000);
  });
});

describe('scheduleAction (coalescing decision)', () => {
  it('syncs immediately when the file is idle', () => {
    expect(scheduleAction(false, false)).toBe('sync');
  });

  it('arms a trailing timer when a sync is in flight and nothing is pending', () => {
    expect(scheduleAction(false, true)).toBe('arm');
  });

  it('coalesces (does nothing) when a trailing timer is already armed', () => {
    expect(scheduleAction(true, false)).toBe('coalesce');
    // Pending wins even if a sync is also in flight — never re-arm.
    expect(scheduleAction(true, true)).toBe('coalesce');
  });

  it('a burst schedules exactly one sync at the first-armed deadline', () => {
    // Simulate the daveen case: a sync is in flight, then N events arrive faster
    // than the debounce window. The FIRST event arms the timer; every later
    // event coalesces (no re-arm), so the sync fires once at the first deadline
    // instead of being postponed forever.
    let pending = false;
    const inflight = true; // a sync is running throughout the burst
    let armCount = 0;

    for (let i = 0; i < 20; i++) {
      const action = scheduleAction(pending, inflight);
      if (action === 'arm') {
        armCount++;
        pending = true; // timer now armed; stays armed for the rest of the burst
      }
      // 'coalesce' → no-op; 'sync' should not happen while inflight
      expect(action).not.toBe('sync');
    }

    expect(armCount).toBe(1);
  });
});
