import type { Capture } from './browser-tabs';

type Interval = [number, number];
interface Page {
  url: string;
  title: string;
  first: number | null;
  last: number | null;
  count: number;
  intervals: Interval[];
}
function merge(intervals: Interval[]) {
  const merged: Interval[] = [];
  for (const [start, end] of intervals.sort((a, b) => a[0] - b[0])) {
    const previous = merged.at(-1);
    if (previous && start <= previous[1])
      previous[1] = Math.max(previous[1], end);
    else merged.push([start, end]);
  }
  return merged;
}
export function summarizeHistory(
  samples: Capture[],
  start: number,
  end: number,
) {
  const groups = new Map<string, Map<string, Page>>();
  const previous = new Map<string, Capture>();
  let captures = 0;
  let failures = 0;
  const outcomes = { ok: 0, closed: 0, denied: 0, error: 0 };
  for (const sample of samples) {
    const at = sample.observed_at.getTime();
    const inRange = at >= start && at < end;
    const prior = previous.get(sample.machine);
    previous.set(sample.machine, sample);
    if (inRange) {
      outcomes[sample.outcome]++;
      if (sample.outcome === 'error' || sample.outcome === 'denied') failures++;
      else captures++;
    }
    if (sample.outcome !== 'ok') continue;
    const from = prior?.observed_at.getTime() ?? at;
    const continuous =
      prior?.outcome === 'ok' &&
      prior.instance === sample.instance &&
      at - from <= 90 * 60000;
    const priorUrls = new Map(
      continuous ? prior.tabs.map((t) => [t.tab_id, t.url]) : [],
    );
    const counted = new Set<string>();
    for (const tab of sample.tabs) {
      const left = Math.max(from, start),
        right = Math.min(at, end);
      const overlaps = priorUrls.get(tab.tab_id) === tab.url && left < right;
      if (!inRange && !overlaps) continue;
      const pages = groups.get(tab.host) ?? new Map<string, Page>();
      groups.set(tab.host, pages);
      const page = pages.get(tab.url) ?? {
        url: tab.url,
        title: tab.title,
        first: null,
        last: null,
        count: 0,
        intervals: [],
      };
      pages.set(tab.url, page);
      if (inRange && !counted.has(tab.url)) {
        page.first ??= at;
        page.last = at;
        page.title = tab.title;
        page.count++;
        counted.add(tab.url);
      }
      if (overlaps) page.intervals.push([left, right]);
    }
  }
  const hosts = Array.from(groups, ([host, pages]) => {
    const rows = Array.from(pages.values(), (p) => ({
      ...p,
      intervals: merge(p.intervals),
    }));
    const duration = merge(rows.flatMap((p) => p.intervals)).reduce(
      (n, [a, b]) => n + b - a,
      0,
    );
    return { host, duration, pages: rows };
  }).sort(
    (a, b) => b.pages.length - a.pages.length || a.host.localeCompare(b.host),
  );
  return { hosts, captures, failures, outcomes };
}
