import { describe, expect, it } from 'vitest';
import { summarizeHistory } from '../../src/services/browser-tab-history';
import type { Capture } from '../../src/services/browser-tabs';

const hour = 3600000;
function sample(
  time: number,
  urls = ['a', 'a', 'b'],
  instance = 'first',
): Capture {
  return {
    id: String(time),
    observed_at: new Date(time * hour),
    machine: 'Mac',
    instance,
    outcome: 'ok',
    message: null,
    tabs: urls.map((url, index) => ({
      tab_id: String(index),
      window_id: '1',
      window_position: 1,
      tab_position: index + 1,
      title: url,
      url,
      host: 'example.com',
    })),
  };
}
describe('tab history', () => {
  it('keeps page durations separate when the host union joins adjacent intervals', () => {
    const result = summarizeHistory(
      [sample(0, ['a']), sample(1, ['a', 'b']), sample(2, ['c', 'b'])],
      0,
      3 * hour,
    );
    expect(result.hosts[0].duration).toBe(2 * hour);
    expect(result.hosts[0].pages.find((p) => p.url === 'a')!.intervals).toEqual(
      [[0, hour]],
    );
    expect(result.hosts[0].pages.find((p) => p.url === 'b')!.intervals).toEqual(
      [[hour, 2 * hour]],
    );
  });
  it('distinguishes closed, denied, failed and successful empty attempts', () => {
    const samples = ['closed', 'denied', 'error', 'ok'].map(
      (outcome, index) => ({
        ...sample(index, []),
        outcome: outcome as Capture['outcome'],
      }),
    );
    expect(summarizeHistory(samples, 0, 4 * hour)).toMatchObject({
      hosts: [],
      captures: 2,
      failures: 2,
      outcomes: { ok: 1, closed: 1, denied: 1, error: 1 },
    });
  });
  it('counts each URL once per capture and unions simultaneous open time by host', () => {
    const { hosts } = summarizeHistory(
      [sample(1), sample(2), sample(3)],
      0,
      4 * hour,
    );
    expect(hosts[0].duration).toBe(2 * hour);
    expect(hosts[0].pages[0]).toMatchObject({
      count: 3,
      intervals: [[hour, 3 * hour]],
    });
  });
  it('clips intervals even when both bounding captures are outside the range', () => {
    const { hosts } = summarizeHistory(
      [sample(1), sample(2)],
      1.25 * hour,
      1.75 * hour,
    );
    expect(hosts[0].duration).toBe(hour / 2);
    expect(hosts[0].pages[0].count).toBe(0);
  });
  it('breaks estimates at failures, navigation, missed observations, and Chrome restarts', () => {
    const failed = { ...sample(1), outcome: 'error' as const, tabs: [] };
    const samples = [
      sample(0, ['a']),
      failed,
      sample(2, ['a']),
      sample(3, ['b']),
      sample(6, ['b']),
      sample(7, ['b'], 'second'),
    ];
    const result = summarizeHistory(samples, 0, 8 * hour);
    expect(result.failures).toBe(1);
    expect(result.hosts[0].duration).toBe(0);
  });
});
