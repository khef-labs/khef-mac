import { expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import { parkingScript } from '../../src/services/chrome-parking';
function context(
  moved = false,
  selected = false,
  incognito = false,
  url = 'https://example.com/',
  extraUrl?: string,
  numericIds = false,
) {
  const tab = {
    id: () => (numericIds ? 7 : '7'),
    url: () => url,
    close: vi.fn(),
  };
  let closed = false;
  tab.close.mockImplementation(() => {
    closed = true;
  });
  const win = (id: string, hasTab: boolean, privateWindow = false) => ({
    id: () => id,
    mode: () => (privateWindow ? 'incognito' : 'normal'),
    tabs: Object.assign(() => (hasTab && !closed ? [tab] : []), {
      id: () => (hasTab && !closed ? [numericIds ? 7 : '7'] : []),
      url: () => (hasTab && !closed ? [url] : []),
      byId: (id: string | number) => {
        expect(id).toBe(numericIds ? 7 : '7');
        return tab;
      },
    }),
    activeTab: Object.assign(() => tab, {
      id: () => (selected ? '7' : 'different'),
    }),
  });
  const windows = [win('original', !moved), win('other', moved, incognito)];
  if (extraUrl) {
    const copy = { ...tab, id: () => '8', url: () => extraUrl };
    windows.push({
      ...win('third', false),
      tabs: Object.assign(() => [copy], {
        id: () => ['8'],
        url: () => [extraUrl],
        byId: () => copy,
      }),
    });
  }
  const proc = {
    processIdentifier: 10,
    launchDate: { timeIntervalSince1970: 100 },
  };
  const Application = Object.assign(
    () => ({ running: () => true, windows: () => windows }),
    { currentApplication: () => ({}) },
  );
  return {
    tab,
    run: (action: string, input: any) =>
      JSON.parse(
        runInNewContext(
          parkingScript +
            ';run(' +
            JSON.stringify([action, JSON.stringify(input)]) +
            ')',
          {
            Application,
            ObjC: { import() {} },
            $: {
              NSRunningApplication: {
                runningApplicationsWithBundleIdentifier: () => ({
                  count: 1,
                  objectAtIndex: () => proc,
                }),
              },
              NSWorkspace: {
                sharedWorkspace: {
                  frontmostApplication: { processIdentifier: 10 },
                },
              },
            },
            delay() {},
          },
        ),
      ),
  };
}
const input = {
  instance: '100',
  item: { id: '7', window: 'original', url: 'https://example.com/' },
};
it('reconciles a moved tab by ID across normal windows but never closes it from the old window', () => {
  const fixture = context(true);
  expect(fixture.run('exists', input)).toEqual({ exists: true });
  expect(fixture.run('park', input)).toEqual({ closed: false });
  expect(fixture.tab.close).not.toHaveBeenCalled();
});
it('never infers same identity across Chrome launches or reads incognito tabs', () => {
  expect(
    context(true).run('exists', { ...input, instance: 'prior-launch' }),
  ).toEqual({ exists: false });
  expect(context(true, false, true).run('exists', input)).toEqual({
    exists: false,
  });
});
it('preserves current selection and checks exact original URL before close', () => {
  const selected = context(false, true);
  expect(selected.run('park', input)).toEqual({ closed: false });
  expect(selected.tab.close).not.toHaveBeenCalled();
  const changed = context();
  expect(
    changed.run('park', {
      ...input,
      item: { ...input.item, url: 'https://different.example/' },
    }),
  ).toEqual({ closed: false });
  expect(changed.tab.close).not.toHaveBeenCalled();
  const eligible = context();
  expect(eligible.run('park', input)).toEqual({ closed: true });
  expect(eligible.tab.close).toHaveBeenCalledTimes(1);
});

it('parks and cleans up numeric native Chrome IDs with string capture identities', () => {
  const eligible = context(
    false,
    false,
    false,
    input.item.url,
    undefined,
    true,
  );
  expect(eligible.run('park', input)).toEqual({ closed: true });
  expect(eligible.tab.close).toHaveBeenCalledTimes(1);
  const url = 'about:blank#khef-00000000-0000-4000-8000-000000000123-42';
  const cleanup = context(false, false, false, url, undefined, true);
  expect(
    cleanup.run('cleanup', { ...input, item: { ...input.item, url } }),
  ).toEqual({ closed: true });
  expect(
    context(false, true, false, input.item.url, undefined, true).run(
      'park',
      input,
    ),
  ).toEqual({ closed: false });
});

it('pauses an ambiguous new-window allocation and recovers a known item marker first', () => {
  const uncertain = context(false, false, false, 'https://example.com/other');
  expect(() =>
    uncertain.run('allocate', {
      ...input,
      instance: 'old-launch',
      marker: 'about:blank#khef-marker',
      allocationWindows: [],
    }),
  ).toThrow('ALLOCATION_UNCERTAIN');
  const marked = context(false, false, false, 'about:blank#khef-marker');
  expect(
    marked.run('allocate', {
      ...input,
      instance: 'old-launch',
      marker: 'about:blank#khef-marker',
      allocationWindows: [],
    }),
  ).toMatchObject({ instance: '100', window: 'original', id: '7' });
});

it('cleanup closes only exact obsolete marker candidates and preserves moved, changed, selected and new-launch tabs', () => {
  const url = 'about:blank#khef-00000000-0000-4000-8000-000000000123-42';
  const markerInput = { ...input, item: { ...input.item, url } };
  const eligible = context(false, false, false, url);
  expect(eligible.run('cleanup', markerInput)).toEqual({ closed: true });
  expect(eligible.tab.close).toHaveBeenCalledTimes(1);
  for (const [fixture, data] of [
    [context(false, true, false, url), markerInput],
    [context(true, false, false, url), markerInput],
    [
      context(false, false, false, url),
      { ...markerInput, instance: 'old-launch' },
    ],
    [context(false, false, false, 'https://example.org/changed'), markerInput],
  ] as const) {
    expect(fixture.run('cleanup', data)).toEqual({ closed: false });
    expect(fixture.tab.close).not.toHaveBeenCalled();
  }
  for (const malformed of [
    'about:blank#khef-looking-like-a-marker-42',
    url + '?x=1',
    url.replace('-42', '-01'),
  ]) {
    const fixture = context(false, false, false, malformed);
    expect(
      fixture.run('cleanup', {
        ...input,
        item: { ...input.item, url: malformed },
      }),
    ).toEqual({ closed: false });
    expect(fixture.tab.close).not.toHaveBeenCalled();
  }
  const ordinaryPark = context(false, false, false, url);
  expect(ordinaryPark.run('park', markerInput)).toEqual({ closed: false });
  expect(ordinaryPark.tab.close).not.toHaveBeenCalled();
});

it('reuses an exact URL across normal windows and Chrome launches before allocating', () => {
  const fixture = context(true);
  expect(
    fixture.run('allocate', {
      ...input,
      instance: 'old-launch',
      marker: 'about:blank#own-marker',
      allocationWindows: [],
    }),
  ).toEqual({ alreadyOpen: true });
  expect(fixture.tab.close).not.toHaveBeenCalled();
  for (const candidate of [
    context(true, false, true),
    context(true, false, false, input.item.url + '#different'),
  ]) {
    expect(() =>
      candidate.run('allocate', {
        ...input,
        instance: 'old-launch',
        marker: 'about:blank#own-marker',
        allocationWindows: [],
      }),
    ).toThrow('ALLOCATION_UNCERTAIN');
  }
});

it('rechecks for a live copy after allocation and preserves selected or repurposed destinations', () => {
  const marker = 'about:blank#khef-own-marker';
  const navigation = {
    ...input,
    marker,
    item: { ...input.item, restored: { instance: '100', id: '7' } },
  };
  for (const selected of [true, false]) {
    const fixture = context(false, selected, false, marker, input.item.url);
    expect(fixture.run('navigate', navigation)).toEqual({
      verified: true,
      alreadyOpen: true,
    });
    expect(fixture.tab.close).toHaveBeenCalledTimes(selected ? 0 : 1);
  }
  const occupied = context(
    false,
    false,
    false,
    'https://other.example/',
    input.item.url,
  );
  expect(occupied.run('navigate', navigation)).toEqual({ occupied: true });
  expect(occupied.tab.close).not.toHaveBeenCalled();
});
