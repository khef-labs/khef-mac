import { describe, it, expect } from 'vitest';
import {
  validateCron,
  computeNext,
  computeNextAfterDue,
  computeOccurrencesBetween,
  computeDueOccurrences,
} from '../../src/services/task-runner/cron';

describe('task-runner cron helper', () => {
  describe('validateCron', () => {
    it('accepts a valid 5-field cron expression', () => {
      expect(validateCron('*/15 * * * *')).toEqual({ ok: true });
      expect(validateCron('0 0 * * *')).toEqual({ ok: true });
      expect(validateCron('5 4 * * 0', 'America/Chicago')).toEqual({ ok: true });
    });

    it('accepts a fixed minute interval and rejects malformed intervals', () => {
      expect(validateCron('@every 55m')).toEqual({ ok: true });
      expect(validateCron('@every 0m').ok).toBe(false);
      expect(validateCron('@every 55h').ok).toBe(false);
    });

    it('rejects an invalid expression with an error message', () => {
      const result = validateCron('not a cron');
      expect(result.ok).toBe(false);
      expect(result.error).toBeTruthy();
    });

    it('rejects an out-of-range field', () => {
      const result = validateCron('* * * 13 *');
      expect(result.ok).toBe(false);
    });
  });

  describe('computeNext', () => {
    it('returns the next occurrence strictly after from', () => {
      const from = new Date('2026-05-18T10:00:00Z');
      const next = computeNext('*/15 * * * *', 'UTC', from);
      expect(next.toISOString()).toBe('2026-05-18T10:15:00.000Z');
    });

    it('respects timezone', () => {
      // 0 0 * * * = midnight local. In Chicago (CDT, UTC-5) on a May day,
      // midnight local = 05:00 UTC.
      const from = new Date('2026-05-18T10:00:00Z');
      const next = computeNext('0 0 * * *', 'America/Chicago', from);
      expect(next.toISOString()).toBe('2026-05-19T05:00:00.000Z');
    });

    it('keeps a 55-minute cadence across the hour and skips missed slots without drift', () => {
      const first = computeNext('@every 55m', 'UTC', new Date('2026-05-18T10:10:00Z'));
      expect(first.toISOString()).toBe('2026-05-18T11:05:00.000Z');
      expect(computeNextAfterDue('@every 55m', 'UTC', first, new Date('2026-05-18T11:05:30Z')).toISOString())
        .toBe('2026-05-18T12:00:00.000Z');
      expect(computeNextAfterDue('@every 55m', 'UTC', first, new Date('2026-05-18T13:00:00Z')).toISOString())
        .toBe('2026-05-18T13:50:00.000Z');
    });
  });

  describe('computeOccurrencesBetween', () => {
    it('returns every occurrence in (anchor, now]', () => {
      const anchor = new Date('2026-05-18T10:00:00Z');
      const now = new Date('2026-05-18T10:45:00Z');
      const results = computeOccurrencesBetween('*/15 * * * *', 'UTC', anchor, now, 100);
      expect(results.map(d => d.toISOString())).toEqual([
        '2026-05-18T10:15:00.000Z',
        '2026-05-18T10:30:00.000Z',
        '2026-05-18T10:45:00.000Z',
      ]);
    });

    it('honors the cap', () => {
      const anchor = new Date('2026-05-18T00:00:00Z');
      const now = new Date('2026-05-19T00:00:00Z');
      const results = computeOccurrencesBetween('*/15 * * * *', 'UTC', anchor, now, 5);
      expect(results).toHaveLength(5);
      expect(results[0].toISOString()).toBe('2026-05-18T00:15:00.000Z');
      expect(results[4].toISOString()).toBe('2026-05-18T01:15:00.000Z');
    });

    it('returns empty when cap is zero', () => {
      const anchor = new Date('2026-05-18T10:00:00Z');
      const now = new Date('2026-05-18T11:00:00Z');
      expect(computeOccurrencesBetween('*/15 * * * *', 'UTC', anchor, now, 0)).toEqual([]);
    });

    it('returns empty when now is before anchor', () => {
      const anchor = new Date('2026-05-18T12:00:00Z');
      const now = new Date('2026-05-18T11:00:00Z');
      expect(computeOccurrencesBetween('*/15 * * * *', 'UTC', anchor, now, 10)).toEqual([]);
    });
  });

  describe('computeDueOccurrences', () => {
    const baseArgs = {
      expression: '*/15 * * * *',
      timezone: 'UTC',
      anchor: new Date('2026-05-18T10:00:00Z'),
      catchUpMax: 50,
    };

    it('returns [] when next_run_at is in the future', () => {
      const result = computeDueOccurrences({
        ...baseArgs,
        nextRunAt: new Date('2026-05-18T11:00:00Z'),
        now: new Date('2026-05-18T10:30:00Z'),
        misfirePolicy: 'fire_once',
      });
      expect(result).toEqual([]);
    });

    it('skip policy fires once when within one interval of next_run_at', () => {
      const result = computeDueOccurrences({
        ...baseArgs,
        nextRunAt: new Date('2026-05-18T10:15:00Z'),
        now: new Date('2026-05-18T10:20:00Z'), // 5 min late, interval is 15
        misfirePolicy: 'skip',
      });
      expect(result.map(d => d.toISOString())).toEqual(['2026-05-18T10:15:00.000Z']);
    });

    it('skip policy drops misfire beyond one interval', () => {
      const result = computeDueOccurrences({
        ...baseArgs,
        nextRunAt: new Date('2026-05-18T10:15:00Z'),
        now: new Date('2026-05-18T10:40:00Z'), // 25 min late, interval is 15
        misfirePolicy: 'skip',
      });
      expect(result).toEqual([]);
    });

    it('fire_once collapses many missed occurrences into one fire keyed on next_run_at, NOT now', () => {
      const nextRunAt = new Date('2026-05-18T10:15:00Z');
      const result = computeDueOccurrences({
        ...baseArgs,
        nextRunAt,
        now: new Date('2026-05-18T12:00:00Z'), // 7 missed occurrences worth of lag
        misfirePolicy: 'fire_once',
      });
      // Must be exactly the persisted next_run_at — this is the deterministic
      // key that makes UNIQUE(schedule_id, occurrence_at) dedupe across
      // concurrent ticks. Wall-clock NOW would let two ticks insert two rows.
      expect(result.map(d => d.toISOString())).toEqual(['2026-05-18T10:15:00.000Z']);
    });

    it('catch_up returns every missed occurrence between anchor and now', () => {
      const result = computeDueOccurrences({
        ...baseArgs,
        anchor: new Date('2026-05-18T10:00:00Z'),
        nextRunAt: new Date('2026-05-18T10:15:00Z'),
        now: new Date('2026-05-18T11:00:00Z'),
        misfirePolicy: 'catch_up',
      });
      expect(result.map(d => d.toISOString())).toEqual([
        '2026-05-18T10:15:00.000Z',
        '2026-05-18T10:30:00.000Z',
        '2026-05-18T10:45:00.000Z',
        '2026-05-18T11:00:00.000Z',
      ]);
    });

    it('catch_up honors catch_up_max', () => {
      const result = computeDueOccurrences({
        ...baseArgs,
        catchUpMax: 3,
        anchor: new Date('2026-05-18T10:00:00Z'),
        nextRunAt: new Date('2026-05-18T10:15:00Z'),
        now: new Date('2026-05-18T11:00:00Z'),
        misfirePolicy: 'catch_up',
      });
      expect(result).toHaveLength(3);
      expect(result[0].toISOString()).toBe('2026-05-18T10:15:00.000Z');
      expect(result[2].toISOString()).toBe('2026-05-18T10:45:00.000Z');
    });
  });
});
