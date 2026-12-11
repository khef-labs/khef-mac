import { expect, it, vi } from 'vitest';
vi.mock('../../src/db/client', () => ({ getClient: vi.fn(), query: vi.fn() }));
import { planOpenTabDedup } from '../../src/services/browser-tab-dedup';
import type { Scan, ScannedTab } from '../../src/services/browser-tab-store';
const tab = (
  id: string,
  url: string,
  window = 1,
  position = 1,
  selected = false,
): ScannedTab => ({
  tab_id: id,
  url,
  window_id: 'w' + window,
  window_position: window,
  tab_position: position,
  title: id,
  selected,
});
const scan = (tabs: ScannedTab[]): Scan => ({
  machine: 'fixture',
  observed_at: new Date(),
  chrome_launch: '100',
  front_window_id: 'w1',
  source: 'manual',
  outcome: 'ok',
  message: null,
  tabs,
});
it('groups exact raw URLs across windows and protects all selected copies', () => {
  const groups = planOpenTabDedup(
    scan([
      tab('1', 'https://example.org/a?x=1#one', 1, 1, true),
      tab('2', 'https://example.org/a?x=1#one', 1, 2),
      tab('3', 'https://example.org/a?x=1#one', 2, 1, true),
      tab('4', 'https://example.org/a?x=1#one', 2, 2),
      tab('5', 'https://example.org/b', 1, 3),
      tab('6', 'https://example.org/b', 2, 3),
      tab('7', 'https://example.org/a?x=1#two', 1, 4),
      tab('8', 'https://EXAMPLE.org/b', 2, 4),
      tab('9', 'https://example.org/a?x=2#one', 1, 5),
    ]),
  );
  expect(groups).toHaveLength(2);
  expect(groups[0].survivor.tab_id).toBe('1');
  expect(groups[0].tabs.filter((t) => t.keep).map((t) => t.tab_id)).toEqual([
    '1',
    '3',
  ]);
  expect(groups[0].tabs.filter((t) => !t.keep).map((t) => t.tab_id)).toEqual([
    '2',
    '4',
  ]);
  expect(groups[1].survivor.tab_id).toBe('5');
});
it('prefers protected restore destinations and keeps marker groups entirely', () => {
  const marker = 'about:blank#khef-00000000-0000-4000-8000-000000000001-42';
  const groups = planOpenTabDedup(
    scan([
      tab('1', 'https://example.org/'),
      tab('2', 'https://example.org/', 2),
      tab('3', marker, 1, 2),
      tab('4', marker, 2, 2),
    ]),
    new Set(['2']),
  );
  expect(groups[0].survivor.tab_id).toBe('2');
  expect(groups[0].tabs.find((t) => t.tab_id === '2')?.reason).toBe(
    'Needed by an unfinished restore',
  );
  expect(groups[1].tabs.every((t) => t.keep)).toBe(true);
});
it('rejects ambiguous IDs and retains two selected duplicates without a close candidate', () => {
  expect(() =>
    planOpenTabDedup(scan([tab('1', 'x'), tab('1', 'x', 2)])),
  ).toThrow('Invalid Chrome tab');
  expect(
    planOpenTabDedup(
      scan([tab('1', 'x', 1, 1, true), tab('2', 'x', 2, 1, true)]),
    )[0].tabs.every((t) => t.keep),
  ).toBe(true);
});
