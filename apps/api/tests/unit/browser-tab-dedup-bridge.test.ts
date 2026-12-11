import { expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';
import { parkingScript } from '../../src/services/chrome-parking';
function bridge(numericIds = false) {
  const closed = new Set<string>(),
    urls: Record<string, string> = {
      '1': 'https://example.org/x?a=1#part',
      '2': 'https://example.org/x?a=1#part',
      '3': 'https://other.org/',
      '4': 'https://elsewhere.org/',
    };
  const membership: Record<string, string[]> = {
      w1: ['1', '3'],
      w2: ['2', '4'],
    },
    selected: Record<string, string> = { w1: '3', w2: '4' };
  const close = vi.fn((id: string) => {
    closed.add(id);
  });
  const tabs = new Map(
    Object.keys(urls).map((id) => [
      id,
      {
        id: () => (numericIds ? Number(id) : id),
        url: () => urls[id],
        close: () => close(id),
      },
    ]),
  );
  const windows = Object.keys(membership).map((window) => ({
    id: () => window,
    mode: () => 'normal',
    tabs: Object.assign(
      () =>
        membership[window]
          .filter((id) => !closed.has(id))
          .map((id) => tabs.get(id)),
      {
        id: () =>
          membership[window]
            .filter((id) => !closed.has(id))
            .map((id) => (numericIds ? Number(id) : id)),
        byId: (id: string | number) => tabs.get(String(id)),
      },
    ),
    activeTab: { id: () => selected[window] },
  }));
  const proc = {
    processIdentifier: 10,
    launchDate: { timeIntervalSince1970: 100 },
  };
  const input = {
    instance: '100',
    item: { id: '1', window: 'w1', url: urls['1'] },
    survivor: { id: '2', window: 'w2', url: urls['2'] },
  };
  return {
    close,
    urls,
    selected,
    membership,
    tabs,
    input,
    run: () =>
      JSON.parse(
        runInNewContext(
          parkingScript +
            ';run(' +
            JSON.stringify(['dedup-close', JSON.stringify(input)]) +
            ')',
          {
            Application: Object.assign(
              () => ({ running: () => true, windows: () => windows }),
              { currentApplication: () => ({}) },
            ),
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
it('closes a concrete cross-window duplicate only while its exact survivor remains live', () => {
  const fixture = bridge();
  expect(fixture.run()).toEqual({ closed: true });
  expect(fixture.close).toHaveBeenCalledExactlyOnceWith('1');
});
it('fails closed on changed, selected, moved, missing or new-launch candidate/survivor', () => {
  const scenarios = [
    (f: ReturnType<typeof bridge>) => {
      f.selected.w1 = '1';
    },
    (f: ReturnType<typeof bridge>) => {
      f.urls['1'] += '#changed';
    },
    (f: ReturnType<typeof bridge>) => {
      f.urls['2'] += '#changed';
    },
    (f: ReturnType<typeof bridge>) => {
      f.membership.w1 = ['3'];
      f.membership.w2.push('1');
    },
    (f: ReturnType<typeof bridge>) => {
      f.membership.w2 = ['4'];
    },
    (f: ReturnType<typeof bridge>) => {
      f.membership.w2 = ['4'];
      f.membership.w1.push('2');
    },
    (f: ReturnType<typeof bridge>) => {
      f.input.instance = 'new-launch';
    },
  ];
  for (const mutate of scenarios) {
    const f = bridge();
    mutate(f);
    expect(f.run()).toEqual({ closed: false });
    expect(f.close).not.toHaveBeenCalled();
  }
});
it('rechecks selection and survivor URL immediately before close, rather than trusting the first read', () => {
  const f = bridge();
  let reads = 0;
  f.tabs.get('2')!.url = () =>
    ++reads === 1 ? f.urls['2'] : 'https://changed.org/';
  expect(f.run()).toEqual({ closed: false });
  expect(f.close).not.toHaveBeenCalled();
});

it('resolves native numeric Chrome IDs while matching string capture identities', () => {
  const fixture = bridge(true);
  expect(fixture.run()).toEqual({ closed: true });
  expect(fixture.close).toHaveBeenCalledTimes(1);
});

it('does not mistake a tab moving during the close event for a confirmed close', () => {
  const fixture = bridge();
  fixture.close.mockImplementation((id: string) => {
    fixture.membership.w1 = fixture.membership.w1.filter((tab) => tab !== id);
    fixture.membership.w2.push(id);
  });
  expect(() => fixture.run()).toThrow('CLOSE_PENDING');
  expect(fixture.close).toHaveBeenCalledTimes(1);
});
