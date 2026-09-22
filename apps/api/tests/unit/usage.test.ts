import { describe, expect, it } from 'vitest';
import { buildUsageBuckets, estimateCost, estimateCostWithStatus } from '../../src/services/usage';

describe('daily usage bucketing', () => {
  it('splits turns across local midnight and falls back to the session start', () => {
    const buckets = buildUsageBuckets([
      {
        timestamp: new Date('2026-08-25T04:30:00Z'), // Aug 24 23:30 in Chicago
        model: 'claude-opus-5',
        inputTokens: 100,
        outputTokens: 10,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      },
      {
        timestamp: new Date('2026-08-25T05:30:00Z'), // Aug 25 00:30 in Chicago
        model: 'claude-opus-5',
        inputTokens: 200,
        outputTokens: 20,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      },
      {
        model: 'claude-sonnet-5',
        inputTokens: 300,
        outputTokens: 30,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      },
    ], new Date('2026-08-25T05:15:00Z'), 'America/Chicago');

    expect(buckets).toEqual(expect.arrayContaining([
      expect.objectContaining({ day: '2026-08-24', hour: 23, inputTokens: 100 }),
      expect.objectContaining({ day: '2026-08-25', hour: 0, model: 'claude-opus-5', inputTokens: 200 }),
      expect.objectContaining({ day: '2026-08-25', hour: 0, model: 'claude-sonnet-5', inputTokens: 300 }),
    ]));
  });

  it('uses DST-aware local hours on spring-forward and merges the repeated fall-back hour', () => {
    const spring = buildUsageBuckets([
      { timestamp: new Date('2026-03-08T07:30:00Z'), model: 'm', inputTokens: 1, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
      { timestamp: new Date('2026-03-08T08:30:00Z'), model: 'm', inputTokens: 1, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
    ], new Date(), 'America/Chicago');
    expect(spring.map((bucket) => bucket.hour)).toEqual([1, 3]);

    const fall = buildUsageBuckets([
      { timestamp: new Date('2026-11-01T06:30:00Z'), model: 'm', inputTokens: 1, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
      { timestamp: new Date('2026-11-01T07:30:00Z'), model: 'm', inputTokens: 2, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 },
    ], new Date(), 'America/Chicago');
    expect(fall).toHaveLength(1);
    expect(fall[0]).toMatchObject({ day: '2026-11-01', hour: 1, inputTokens: 3, turnCount: 2 });
  });

  it('falls back safely when a usage event carries an invalid timestamp', () => {
    const buckets = buildUsageBuckets([{
      timestamp: new Date('not-a-date'),
      model: 'claude-sonnet-5',
      inputTokens: 100,
      outputTokens: 10,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    }], new Date('2026-08-25T15:00:00Z'), 'UTC');

    expect(buckets).toEqual([
      expect.objectContaining({ day: '2026-08-25', hour: 15, inputTokens: 100 }),
    ]);
  });

  it('prices Claude 5 model families without falling back to Sonnet', () => {
    expect(estimateCost('claude-fable-5', 1_000_000, 1_000_000, 1_000_000, 1_000_000)).toBe(73.5);
    expect(estimateCost('claude-opus-5-20260724', 1_000_000, 0, 0, 0)).toBe(5);
    expect(estimateCost('claude-sonnet-5', 1_000_000, 1_000_000, 0, 0)).toBe(12);
  });

  it('uses published Haiku 4.5 and legacy Opus prices before family defaults', () => {
    expect(estimateCost('claude-haiku-4-5-20251001', 1_000_000, 1_000_000, 1_000_000, 1_000_000)).toBe(7.35);
    expect(estimateCost('claude-opus-4-1-20250805', 1_000_000, 0, 0, 0)).toBe(15);
    expect(estimateCost('claude-opus-4-5-20251101', 1_000_000, 0, 0, 0)).toBe(5);
    expect(estimateCost('claude-opus-future-model', 1_000_000, 0, 0, 0)).toBe(5);
  });

  it('prices observed Codex models and leaves unknown models explicitly unpriced', () => {
    expect(estimateCost('gpt-5.3-codex', 1_000_000, 1_000_000, 1_000_000, 0)).toBe(15.925);
    expect(estimateCost('gpt-5.2-codex-20260801', 1_000_000, 0, 0, 0)).toBe(1.75);
    expect(estimateCost('gpt-5.6-sol', 100_000, 100_000, 100_000, 0)).toBeCloseTo(2.44);
    expect(estimateCost('gpt-5.6-sol', 300_000, 100_000, 0, 100_000)).toBeCloseTo(6.4);
    expect(estimateCost('o4-mini', 1_000_000, 1_000_000, 1_000_000, 0)).toBe(5.775);
    expect(estimateCostWithStatus('future-codex-model', 1_000_000, 0, 0, 0)).toEqual({
      cost: 0,
      priced: false,
    });
  });
});
