import { expect, test } from '@playwright/test'
const tab = {
  page_id: '10',
  state_id: '100',
  tab_id: '7',
  title: 'Example docs',
  url: 'https://example.com/docs',
  host: 'example.com',
  window_position: 1,
  tab_position: 1,
  selected: true,
  topics: [],
}
const other = {
  ...tab,
  page_id: '11',
  state_id: '101',
  tab_id: '8',
  title: 'Example guide',
  url: 'https://example.org/guide',
  host: 'example.org',
  selected: false,
}
const topics = [
  { id: '1', parent_id: null, name: 'Work', position: 0, page_count: 0 },
  { id: '2', parent_id: '1', name: 'Empty folder', position: 0, page_count: 0 },
]
const batch = () => ({
  id: '00000000-0000-4000-8000-000000000001',
  phase: 'preview',
  purpose: 'parking',
  created_at: '2026-12-04T12:00:00Z',
  pause_reason: null,
  pause_requested_at: null,
  remaining: 1,
  ready: 1,
  kept: 1,
  restored: 0,
  total: 1,
  windows: [
    {
      id: '1',
      original_position: 1,
      items: [
        {
          state_id: '100',
          page_id: '10',
          title: tab.title,
          url: tab.url,
          status: 'kept',
          keep_reason: 'selected',
          last_error_code: null,
          attempt_count: 0,
        },
        {
          state_id: '101',
          page_id: '11',
          title: other.title,
          url: other.url,
          status: 'ready',
          keep_reason: null,
          last_error_code: null,
          attempt_count: 0,
        },
      ],
    },
  ],
})
async function fixture(
  page: any,
  remotePreview = false,
  previewFactory: () => any = batch,
) {
  let active: any = remotePreview ? previewFactory() : null
  let preparations = 0
  const writes: { path: string; body: any }[] = []
  let tabs: any[] = [{ ...tab }, { ...other }]
  await page.route('**/api/browser-tabs/**', async (route: any) => {
    const req = route.request(),
      url = new URL(req.url()),
      path = url.pathname.split('/browser-tabs')[1],
      body = req.postDataJSON?.()
    if (req.method() === 'GET') {
      expect(req.headers()['x-khef-capture']).toBeUndefined()
      expect(req.headers()['content-type']).toBeUndefined()
    }
    if (req.method() !== 'GET') writes.push({ path, body })
    let data: any
    if (path === '/machines')
      data = {
        current: 'Fixture Mac',
        machines: [{ machine: 'Fixture Mac' }, { machine: 'Other Mac' }],
      }
    else if (path === '/latest')
      data = {
        id: 'capture',
        observed_at: '2026-12-04T12:00:00Z',
        outcome: 'ok',
        tabs,
        latest_attempt: { outcome: 'ok' },
      }
    else if (path === '/sessions') data = { sessions: [] }
    else if (path.startsWith('/collections/') && path.endsWith('/pages'))
      data = { pages: [] }
    else if (path === '/topics') data = { topics }
    else if (req.method() === 'DELETE' && path.startsWith('/topics/')) {
      expect(req.headers()['content-type']).toBeUndefined()
      data = { deleted: true }
    } else if (path.startsWith('/topics/'))
      data = {
        pages: path.includes('/none/')
          ? tabs.filter((t) => !t.topics.length)
          : [],
      }
    else if (path === '/parking')
      data = {
        batch:
          remotePreview && url.searchParams.get('machine') === 'Other Mac'
            ? previewFactory()
            : active,
        earlier: [],
      }
    else if (path === '/parking/prepare') {
      active = {
        ...previewFactory(),
        id:
          '00000000-0000-4000-8000-' + String(++preparations).padStart(12, '0'),
      }
      data = { batch: active, earlier: [] }
    } else if (
      path === '/parking/park-selected' ||
      path === '/parking/park-selected-cleanup'
    ) {
      expect(Array.isArray(body.keep_state_ids)).toBe(true)
      const keep = new Set(body.keep_state_ids)
      if (path.endsWith('cleanup'))
        expect([...body.cleanup_state_ids].sort()).toEqual(
          active.windows
            .flatMap((w: any) => w.items)
            .filter(
              (i: any) =>
                i.cleanup && i.status === 'ready' && !keep.has(i.state_id),
            )
            .map((i: any) => i.state_id)
            .sort(),
        )
      active = {
        ...active,
        phase: 'parked',
        ready: 0,
        windows: active.windows.map((w: any) => ({
          ...w,
          items: w.items.map((i: any) =>
            i.status === 'ready'
              ? {
                  ...i,
                  status: keep.has(i.state_id)
                    ? 'kept'
                    : i.cleanup
                      ? 'discarded'
                      : 'closed',
                  keep_reason: keep.has(i.state_id)
                    ? i.cleanup
                      ? 'placeholder-kept'
                      : 'user-kept'
                    : i.keep_reason,
                  last_error_code:
                    i.cleanup && !keep.has(i.state_id)
                      ? 'placeholder-removed'
                      : null,
                }
              : i,
          ),
        })),
      }
      const items = active.windows.flatMap((w: any) => w.items)
      active.kept = items.filter((i: any) => i.status === 'kept').length
      active.remaining = items.filter((i: any) => i.status === 'closed').length
      active.total = active.remaining
      if (!active.remaining) active = null
      data = { batch: active, earlier: [] }
    } else if (path === '/parking/cancel' || path === '/parking/discard') {
      active = null
      data = { batch: null, earlier: [] }
    } else if (path === '/capture') {
      tabs = tabs.map((t) => ({ ...t }))
      data = { outcome: 'ok', count: 2 }
    } else if (path === '/focus') data = { focused: true }
    else if (path === '/membership') {
      tabs = tabs.map((t) =>
        t.page_id === body.page_id
          ? { ...t, topics: [{ id: body.topic_id, name: 'Work' }] }
          : t,
      )
      data = { saved: true }
    } else if (
      path === '/search' &&
      url.searchParams.get('scope') === 'parked'
    ) {
      const query = (url.searchParams.get('q') || '').toLowerCase()
      const parked = {
        ...other,
        url: other.url + '?source=' + 'campaign'.repeat(100),
      }
      const matches = [parked].filter((item) =>
        [item.title, item.url].some((value) =>
          value.toLowerCase().includes(query),
        ),
      )
      data = {
        results: matches.map((item) => ({
          ...item,
          scope: 'parked',
          copies: 3,
          batch_id: batch().id,
          original_state_id: item.state_id,
        })),
        counts: { parked: matches.length },
        truncated: false,
      }
    } else if (path === '/search')
      data = {
        results: [
          {
            scope: 'topics',
            topic_id: '2',
            title: 'Empty folder',
            page_id: null,
            url: '',
          },
        ],
        counts: { topics: 1, open: 0, parked: 0, history: 0 },
        truncated: false,
      }
    else data = {}
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(data),
    })
  })
  await page.goto('/tabs')
  await expect(
    page.getByRole('heading', { name: 'Pages', exact: true }),
  ).toBeVisible()
  await expect(page.getByRole('button', { name: 'Capture now' })).toBeEnabled()
  return writes
}
test('an unfinished operation is reachable from Pages after a reload', async ({ page }) => {
  const writes = await fixture(page, true, () => ({ ...batch(), phase: 'paused' }))
  await page.reload()
  await page.getByRole('link', { name: 'View current operation' }).click()
  await expect(page.getByRole('heading', { name: 'Current operation' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Continue parking' })).toBeEnabled()
  expect(writes).toEqual([])
})

test('capture keeps expanded sites in Pages and reports the result', async ({
  page,
}) => {
  const writes = await fixture(page)
  const site = page.getByRole('button', { name: /example.com.*page/ })
  if ((await site.getAttribute('aria-expanded')) !== 'true') await site.click()
  await page.getByRole('button', { name: 'Capture now' }).click()
  await expect(
    page.getByText('Capture updated.', { exact: true }),
  ).toBeVisible()
  await expect(site).toHaveAttribute('aria-expanded', 'true')
  expect(writes.filter((w) => w.path === '/capture')).toHaveLength(1)
})
test('parking preview explains kept tabs and closes nothing until explicit confirmation', async ({
  page,
}) => {
  const writes = await fixture(page)
  await page
    .getByRole('button', { name: 'Park tabs…', exact: true })
    .first()
    .click()
  const dialog = page.getByRole('dialog')
  await expect(
    dialog.getByRole('heading', { name: 'Park 1 tab?' }),
  ).toBeVisible()
  expect(writes.some((w) => w.path === '/parking/park-selected')).toBe(false)
  await expect(
    dialog.getByText('Stays open · Selected tab', { exact: true }),
  ).toBeVisible()
  await expect(dialog.getByRole('status')).toBeVisible()
  await dialog.getByRole('button', { name: 'Park and close 1 tab' }).click()
  await expect(dialog).toHaveCount(0)
  await page
    .getByRole('navigation', { name: 'Tabs views' })
    .getByRole('link', { name: 'Sessions', exact: true })
    .click()
  await expect(
    page.getByRole('heading', { name: 'Sessions', exact: true }),
  ).toBeVisible()
  expect(
    writes.filter((w) => w.path === '/parking/park-selected'),
  ).toHaveLength(1)
})
test('a collection in the Pages sidebar opens its folder directly', async ({
  page,
}) => {
  await fixture(page)
  await page
    .getByRole('complementary', { name: 'Collections' })
    .getByRole('button', { name: /Empty folder/ })
    .click()
  await expect(page).toHaveURL(/view=collections&collection=2/)
  await expect(
    page.getByRole('heading', { name: 'Empty folder', exact: true }),
  ).toBeVisible()
  await page.goBack()
  await expect(
    page.getByRole('heading', { name: 'Pages', exact: true }),
  ).toBeVisible()
})
test('a remote preview does not offer local Chrome confirmation or controls', async ({
  page,
}) => {
  await fixture(page, true)
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.getByLabel('Machine', { exact: true }).selectOption('Other Mac')
  await expect(page.getByRole('button', { name: 'Capture now' })).toBeDisabled()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(
    page.getByText(
      'Viewing another Mac’s saved observations. Chrome controls are available on its machine.',
    ),
  ).toBeVisible()
})

test('narrow and dark layouts keep the main controls reachable without horizontal overflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await fixture(page)
  await expect(
    page.getByRole('button', { name: 'Capture now' }),
  ).toBeInViewport()
  const heading = await page
    .getByRole('heading', { name: 'Pages', exact: true })
    .boundingBox()
  const toggle = await page
    .getByRole('button', { name: 'Open navigation', exact: true })
    .boundingBox()
  expect(heading!.y).toBeGreaterThanOrEqual(toggle!.y + toggle!.height)
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    ),
  ).toBe(true)
  await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'))
  const colors = await page
    .locator('main')
    .last()
    .evaluate((el) => ({
      fg: getComputedStyle(el).color,
      bg: getComputedStyle(document.documentElement)
        .getPropertyValue('--surface')
        .trim(),
    }))
  expect(colors.fg).not.toBe('rgb(0, 0, 0)')
  expect(colors.bg).not.toBe('')
  if (process.env.KHEF_TABS_SCREENSHOT)
    await page
      .locator('main')
      .last()
      .screenshot({ path: '../../shadow/tabs-redesign-narrow-dark.png' })
})

function windowPreview() {
  const original = batch(),
    selected = original.windows[0].items[0],
    closing = original.windows[0].items[1]
  return {
    ...original,
    total: 3,
    kept: 3,
    remaining: 3,
    ready: 3,
    windows: [
      {
        id: '3',
        original_position: 3,
        items: [
          {
            ...closing,
            state_id: '305',
            title: 'Third window later to close',
            position: 5,
          },
          {
            ...closing,
            state_id: '302',
            title: 'Third window first to close',
            position: 2,
          },
        ],
      },
      {
        id: '1',
        original_position: 1,
        items: [
          {
            ...selected,
            state_id: '199',
            title: 'about:blank#khef-00000000-0000-4000-8000-000000000001-999',
            url: 'about:blank#khef-00000000-0000-4000-8000-000000000001-999',
            keep_reason: 'unsupported-url',
            position: 3,
          },
          { ...closing, position: 2 },
          {
            ...selected,
            title:
              'Selected page with a deliberately long title that wraps neatly alongside its reason',
            position: 1,
          },
        ],
      },
      {
        id: '2',
        original_position: 2,
        items: [
          {
            ...selected,
            state_id: '200',
            title: 'Other selected page',
            position: 1,
          },
        ],
      },
    ],
  }
}
for (const action of ['Cancel', 'Escape', 'Confirm'] as const) {
  test(`parking preview ignores backdrop clicks until explicit ${action}`, async ({
    page,
  }) => {
    const writes = await fixture(page)
    await page
      .getByRole('button', { name: 'Park tabs…', exact: true })
      .first()
      .click()
    const dialog = page.getByRole('dialog')
    await expect(
      dialog.getByRole('heading', { name: 'Park 1 tab?' }),
    ).toBeVisible()
    // The dialog locator is the viewport overlay; this real click hits its
    // backdrop outside the centered modal, rather than a mocked event handler.
    await dialog.click({ position: { x: 4, y: 4 } })
    await expect(dialog).toBeVisible()
    expect(
      writes.filter((w) =>
        ['/parking/cancel', '/parking/park-selected'].includes(w.path),
      ),
    ).toHaveLength(0)
    if (action === 'Escape') await page.keyboard.press('Escape')
    else
      await dialog
        .getByRole('button', {
          name: action === 'Confirm' ? 'Park and close 1 tab' : 'Cancel',
          exact: true,
        })
        .click()
    await expect(dialog).toHaveCount(0)
    const expected =
      action === 'Confirm' ? '/parking/park-selected' : '/parking/cancel'
    await expect
      .poll(() => writes.filter((w) => w.path === expected).length)
      .toBe(1)
    expect(
      writes.filter((w) =>
        ['/parking/cancel', '/parking/park-selected'].includes(w.path),
      ),
    ).toHaveLength(1)
  })
}

for (const width of [1100, 390])
  for (const theme of ['light', 'dark']) {
    test(`ordered parking preview has inline switches, addresses, pinned controls and full counts at ${width}px ${theme}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 })
      const writes = await fixture(page, false, windowPreview)
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value
      }, theme)
      await page
        .getByRole('button', { name: 'Park tabs…', exact: true })
        .first()
        .click()
      const dialog = page.getByRole('dialog'),
        first = dialog.getByRole('region', { name: 'Window 1', exact: true }),
        third = dialog.getByRole('region', { name: 'Window 3', exact: true })
      await expect(dialog.getByRole('status')).toContainText(
        '3 close · 3 stay open (3 required, 0 your choice)',
      )
      await expect(first.locator('li strong')).toHaveText([
        'Selected page with a deliberately long title that wraps neatly alongside its reason',
        'Restore tab',
        'Example guide',
      ])
      await expect(third.locator('li strong')).toHaveText([
        'Third window first to close',
        'Third window later to close',
      ])
      await expect(first.getByRole('switch')).toHaveCount(1)
      await expect(
        first.getByText('Stays open · Selected tab', { exact: true }),
      ).toBeVisible()
      await expect(
        first.getByText('Keep for now · new preview needed for cleanup', {
          exact: true,
        }),
      ).toBeVisible()
      await expect(
        first.locator('code').filter({ hasText: 'example.org/guide' }),
      ).toBeVisible()
      await expect(
        third.getByText('Open 3 times', { exact: true }),
      ).toHaveCount(2)
      await first.getByRole('switch').click()
      await expect(dialog.getByRole('status')).toContainText(
        '2 close · 4 stay open (3 required, 1 your choice)',
      )
      const header = await dialog
        .getByRole('heading', { name: 'Park 2 tabs?' })
        .boundingBox()
      const filter = await dialog
        .getByRole('textbox', { name: 'Filter by title or site' })
        .boundingBox()
      const icon = await dialog
        .getByRole('textbox', { name: 'Filter by title or site' })
        .locator('..')
        .locator('svg')
        .boundingBox()
      expect(icon!.y + icon!.height / 2).toBeCloseTo(
        filter!.y + filter!.height / 2,
        0,
      )
      expect(
        await first
          .locator('code')
          .first()
          .evaluate((el) => getComputedStyle(el).backgroundColor),
      ).toBe('rgba(0, 0, 0, 0)')
      const confirm = dialog.getByRole('button', {
        name: 'Park and close 2 tabs',
        exact: true,
      })
      const footer = await confirm.boundingBox()
      await third.locator('li').last().scrollIntoViewIfNeeded()
      await expect(
        dialog.getByRole('heading', { name: 'Park 2 tabs?' }),
      ).toBeInViewport()
      await expect(confirm).toBeInViewport()
      expect(
        (await dialog
          .getByRole('textbox', { name: 'Filter by title or site' })
          .boundingBox())!.y,
      ).toBeCloseTo(filter!.y, 0)
      expect((await confirm.boundingBox())!.y).toBeCloseTo(footer!.y, 0)
      expect(
        (await dialog
          .getByRole('heading', { name: 'Park 2 tabs?' })
          .boundingBox())!.y,
      ).toBeCloseTo(header!.y, 0)
      expect(
        await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
      ).toBe(true)
      expect(writes.filter((w) => w.path !== '/parking/prepare')).toHaveLength(
        0,
      )
      if (process.env.KHEF_TABS_SCREENSHOT) {
        await first
          .getByRole('button', { name: 'Window 1', exact: true })
          .scrollIntoViewIfNeeded()
        await dialog.screenshot({
          path: `../../shadow/tabs-preview-v2-${width}-${theme}.png`,
        })
      }
    })
  }

test('window collapse and keyboard switches retain focus and choices across polling', async ({
  page,
}) => {
  const writes = await fixture(page, false, windowPreview)
  await page
    .getByRole('button', { name: 'Park tabs…', exact: true })
    .first()
    .click()
  const dialog = page.getByRole('dialog'),
    first = dialog.getByRole('region', { name: 'Window 1', exact: true }),
    third = dialog.getByRole('region', { name: 'Window 3', exact: true })
  const toggle = first.getByRole('button', { name: 'Window 1', exact: true })
  await expect(
    dialog.getByRole('button', { name: 'Park and close 3 tabs', exact: true }),
  ).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(
    dialog.getByRole('textbox', { name: 'Session name', exact: true }),
  ).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(
    dialog.getByRole('button', { name: 'Park and close 3 tabs', exact: true }),
  ).toBeFocused()
  await toggle.focus()
  await page.keyboard.press('Enter')
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(first.getByRole('switch')).toBeHidden()
  await page.keyboard.press('Tab')
  await expect(
    first.getByRole('button', { name: 'Keep whole window', exact: true }),
  ).toBeFocused()
  await toggle.press('Enter')
  const keep = first.getByRole('switch', {
    name: 'Keep Example guide open',
    exact: true,
  })
  await keep.focus()
  await page.keyboard.press('Space')
  await expect(keep).toBeChecked()
  await expect(keep).toBeFocused()
  await third.getByRole('button', { name: 'Window 3', exact: true }).click()
  await page.waitForResponse(
    (r) =>
      r.url().includes('/browser-tabs/parking?') &&
      r.request().method() === 'GET',
  )
  await expect(keep).toBeChecked()
  await expect(
    third.getByRole('button', { name: 'Window 3', exact: true }),
  ).toHaveAttribute('aria-expanded', 'false')
  await keep.focus()
  await page.keyboard.press('Space')
  await expect(keep).not.toBeChecked()
  await page.keyboard.press('Space')
  await third.getByRole('button', { name: 'Window 3', exact: true }).click()
  await third
    .getByRole('switch', {
      name: 'Keep Third window first to close open',
      exact: true,
    })
    .click()
  await dialog
    .getByRole('button', { name: 'Park and close 1 tab', exact: true })
    .click()
  await expect(dialog).toHaveCount(0)
  const confirms = writes.filter((w) => w.path === '/parking/park-selected')
  expect(confirms).toHaveLength(1)
  expect(confirms[0].body.keep_state_ids.sort()).toEqual(['101', '302'])
})

test('title/site filtering leaves full counts and whole-window actions intact; reset preserves required exclusions', async ({
  page,
}) => {
  const writes = await fixture(page, false, windowPreview)
  await page
    .getByRole('button', { name: 'Park tabs…', exact: true })
    .first()
    .click()
  const dialog = page.getByRole('dialog'),
    filter = dialog.getByRole('textbox', { name: 'Filter by title or site' })
  await filter.fill('first to close')
  await expect(dialog.getByRole('region')).toHaveCount(1)
  await expect(dialog.getByRole('switch')).toHaveCount(1)
  await expect(dialog.getByRole('status')).toContainText(
    '3 close · 3 stay open',
  )
  await expect(
    dialog.getByText(
      'Showing 1 of 6 tabs. Choices and confirmation apply to the full preview.',
      { exact: true },
    ),
  ).toBeVisible()
  await dialog
    .getByRole('button', { name: 'Keep whole window', exact: true })
    .click()
  await expect(dialog.getByRole('status')).toContainText(
    '1 close · 5 stay open (3 required, 2 your choice)',
  )
  await expect(dialog.getByRole('switch')).toBeChecked()
  await filter.fill('example.org')
  await expect(dialog.getByRole('switch')).toHaveCount(3)
  await expect(dialog.getByRole('switch', { checked: true })).toHaveCount(2)
  await dialog
    .getByRole('region', { name: 'Window 3', exact: true })
    .getByRole('button', { name: 'Undo keep whole window', exact: true })
    .click()
  await expect(dialog.getByRole('status')).toContainText(
    '3 close · 3 stay open (3 required, 0 your choice)',
  )
  await dialog
    .getByRole('region', { name: 'Window 1', exact: true })
    .getByRole('switch')
    .click()
  await filter.fill('no matching tab')
  await expect(
    dialog.getByText(
      'No tabs match this filter. Your choices still apply to the full preview.',
      { exact: true },
    ),
  ).toBeVisible()
  await expect(
    dialog.getByRole('button', { name: 'Park and close 2 tabs', exact: true }),
  ).toBeEnabled()
  await dialog
    .getByRole('button', { name: 'Reset choices', exact: true })
    .click()
  await expect(dialog.getByRole('status')).toContainText(
    '3 close · 3 stay open (3 required, 0 your choice)',
  )
  await expect(
    dialog.getByRole('button', { name: 'Reset choices', exact: true }),
  ).toBeDisabled()
  await filter.fill('')
  await expect(dialog.getByRole('switch', { checked: true })).toHaveCount(0)
  expect(writes.filter((w) => w.path !== '/parking/prepare')).toHaveLength(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  expect(
    writes.filter((w) => w.path === '/parking/park-selected'),
  ).toHaveLength(0)
})

test('local-file addresses and duplicate badges include hidden windows; identical URLs remain individual switches', async ({
  page,
}) => {
  const preview = () => {
    const value = windowPreview()
    value.windows[0].items[0] = {
      ...value.windows[0].items[0],
      title: 'Notes file',
      url: 'file:///Users/example/Project%20Notes.html',
    }
    return value
  }
  await fixture(page, false, preview)
  await page
    .getByRole('button', { name: 'Park tabs…', exact: true })
    .first()
    .click()
  const dialog = page.getByRole('dialog'),
    filter = dialog.getByRole('textbox', { name: 'Filter by title or site' })
  await filter.fill('Project Notes')
  await expect(dialog.getByText('Local file', { exact: true })).toBeVisible()
  await expect(dialog.locator('code')).toHaveText(
    'Local file · /Users/example/Project Notes.html',
  )
  await filter.fill('Example guide')
  await expect(dialog.getByText('Open twice', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('switch')).toHaveCount(1)
  await dialog.getByRole('switch').click()
  await filter.fill('')
  await expect(dialog.getByRole('switch', { checked: true })).toHaveCount(1)
})

test('all-kept confirmation finishes and a new batch resets choices, collapse and filter; cancel never confirms', async ({
  page,
}) => {
  const writes = await fixture(page)
  const open = () =>
    page
      .getByRole('button', { name: 'Park tabs…', exact: true })
      .first()
      .click()
  await open()
  const dialog = page.getByRole('dialog')
  await dialog
    .getByRole('button', { name: 'Keep whole window', exact: true })
    .click()
  await expect(
    dialog.getByRole('heading', { name: 'Keep all tabs open?' }),
  ).toBeVisible()
  await dialog
    .getByRole('textbox', { name: 'Filter by title or site' })
    .fill('guide')
  await dialog.getByRole('button', { name: 'Window 1', exact: true }).click()
  await dialog
    .getByRole('button', { name: 'Keep all tabs open', exact: true })
    .click()
  await expect(dialog).toHaveCount(0)
  expect(
    writes.filter((w) => w.path === '/parking/park-selected')[0].body
      .keep_state_ids,
  ).toEqual(['101'])
  await open()
  await expect(
    dialog.getByRole('textbox', { name: 'Filter by title or site' }),
  ).toHaveValue('')
  await expect(
    dialog.getByRole('button', { name: 'Window 1', exact: true }),
  ).toHaveAttribute('aria-expanded', 'true')
  await expect(dialog.getByRole('switch')).not.toBeChecked()
  await dialog.getByRole('switch').click()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(
    writes.filter((w) => w.path === '/parking/park-selected'),
  ).toHaveLength(1)
  expect(writes.filter((w) => w.path === '/parking/cancel')).toHaveLength(1)
})

test('an older API rejecting confirmation retains choices without falling back to legacy park', async ({
  page,
}) => {
  const writes = await fixture(page)
  let calls = 0
  await page.route(
    '**/api/browser-tabs/parking/park-selected',
    async (route) => {
      calls++
      return route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'Selected-tab confirmation is not available on this API.',
        }),
      })
    },
  )
  await page
    .getByRole('button', { name: 'Park tabs…', exact: true })
    .first()
    .click()
  const dialog = page.getByRole('dialog')
  const keep = dialog.getByRole('switch', {
    name: 'Keep Example guide open',
    exact: true,
  })
  await keep.click()
  await dialog
    .getByRole('button', { name: 'Keep all tabs open', exact: true })
    .click()
  await expect(dialog.getByRole('alert')).toHaveText(
    'Selected-tab confirmation is not available on this API.',
  )
  await expect(keep).toBeChecked()
  expect(calls).toBe(1)
  expect(writes.filter((w) => w.path !== '/parking/prepare')).toHaveLength(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  expect(calls).toBe(1)
})

function cleanupPreviewFixture(normal = true) {
  const value = batch(),
    automatic = value.windows[0].items[0],
    original = value.windows[0].items[1]
  return {
    ...value,
    total: normal ? 1 : 0,
    remaining: normal ? 1 : 0,
    ready: normal ? 1 : 0,
    cleanup_ready: 2,
    windows: [
      {
        ...value.windows[0],
        items: [
          automatic,
          ...(normal ? [original] : []),
          {
            ...original,
            state_id: '401',
            title: '',
            url: 'about:blank#khef-00000000-0000-4000-8000-000000000999-42',
            cleanup: true,
            keep_reason: 'obsolete-placeholder',
          },
          {
            ...original,
            state_id: '402',
            title: '',
            url: 'about:blank#khef-00000000-0000-4000-8000-000000000999-43',
            cleanup: true,
            keep_reason: 'obsolete-placeholder',
          },
        ],
      },
    ],
  }
}

test('cleanup is visible and specifically authorized; keeping an unused tab omits its ID and hides internal markers', async ({
  page,
}) => {
  const writes = await fixture(page, false, () => cleanupPreviewFixture())
  await page
    .getByRole('button', { name: 'Park tabs…', exact: true })
    .first()
    .click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('status')).toContainText('1 park · 2 remove')
  await expect(
    dialog.getByText('Temporary tab from an earlier restore', { exact: true }),
  ).toHaveCount(2)
  await expect(
    dialog.locator('code').filter({ hasText: 'about:blank#khef' }),
  ).toHaveCount(0)
  await expect(
    dialog.getByRole('button', {
      name: 'Park 1 tab and remove 2 restore tabs',
      exact: true,
    }),
  ).toBeEnabled()
  const switches = dialog.getByRole('switch', {
    name: 'Keep Unused restore tab open',
    exact: true,
  })
  await switches.first().click()
  await expect(dialog.getByRole('status')).toContainText('1 park · 1 remove')
  await page.waitForResponse(
    (r) =>
      r.url().includes('/browser-tabs/parking?') &&
      r.request().method() === 'GET',
  )
  await expect(switches.first()).toBeChecked()
  expect(writes.filter((w) => w.path !== '/parking/prepare')).toHaveLength(0)
  await dialog
    .getByRole('button', {
      name: 'Park 1 tab and remove 1 restore tab',
      exact: true,
    })
    .click()
  await expect(dialog).toHaveCount(0)
  const confirmation = writes.filter(
    (w) => w.path === '/parking/park-selected-cleanup',
  )
  expect(confirmation).toHaveLength(1)
  expect(confirmation[0].body).toMatchObject({
    keep_state_ids: ['401'],
    cleanup_state_ids: ['402'],
  })
  expect(writes.some((w) => w.path === '/parking/park-selected')).toBe(false)
})

test('cleanup-only preview can finish, while Cancel performs no cleanup', async ({
  page,
}) => {
  const writes = await fixture(page, false, () => cleanupPreviewFixture(false))
  await page
    .getByRole('button', { name: 'Park tabs…', exact: true })
    .first()
    .click()
  const dialog = page.getByRole('dialog')
  await expect(
    dialog.getByRole('heading', { name: 'Remove 2 unused restore tabs?' }),
  ).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(
    writes.filter((w) => w.path === '/parking/park-selected-cleanup'),
  ).toHaveLength(0)
  await page
    .getByRole('button', { name: 'Park tabs…', exact: true })
    .first()
    .click()
  await dialog
    .getByRole('button', { name: 'Remove 2 restore tabs', exact: true })
    .click()
  await expect(dialog).toHaveCount(0)
  expect(
    writes.filter((w) => w.path === '/parking/park-selected-cleanup'),
  ).toHaveLength(1)
  await page
    .getByRole('navigation', { name: 'Tabs views' })
    .getByRole('link', { name: 'Sessions', exact: true })
    .click()
  await expect(
    page.getByRole('heading', { name: 'Sessions', exact: true }),
  ).toBeVisible()
})

for (const restorable of [0, 1]) {
  test(`paused cleanup can continue with ${restorable} normal tabs remaining and no regular ready tabs`, async ({
    page,
  }) => {
    const initial = cleanupPreviewFixture(!!restorable)
    const value = {
      ...initial,
      phase: 'paused',
      remaining: restorable,
      ready: 0,
      cleanup_ready: 2,
      pause_reason: 'automation-error',
      windows: initial.windows.map((w) => ({
        ...w,
        items: w.items.map((i) =>
          i.state_id === '101' ? { ...i, status: 'closed' } : i,
        ),
      })),
    }
    const writes = await fixture(page, true, () => value)
    await page
      .getByRole('navigation', { name: 'Tabs views' })
      .getByRole('link', { name: 'Sessions', exact: true })
      .click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(
      page.getByText(
        '2 unused restore tabs awaiting cleanup. These are not restorable pages.',
        { exact: true },
      ),
    ).toBeVisible()
    const restore = page.getByRole('button', {
      name: `Restore ${restorable} ${restorable === 1 ? 'tab' : 'tabs'}`,
      exact: true,
    })
    if (restorable) await expect(restore).toBeEnabled()
    else await expect(restore).toHaveCount(0)
    await page.route('**/api/browser-tabs/parking/park', async (route) => {
      writes.push({
        path: '/parking/park',
        body: route.request().postDataJSON(),
      })
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ batch: null, earlier: [] }),
      })
    })
    await page
      .getByRole('button', { name: 'Continue cleanup', exact: true })
      .click()
    expect(writes.filter((w) => w.path === '/parking/park')).toHaveLength(1)
  })
}

test('legacy and active restore tabs are explained without silently adding cleanup', async ({
  page,
}) => {
  const value = windowPreview()
  const writes = await fixture(page, false, () => value)
  await page
    .getByRole('button', { name: 'Park tabs…', exact: true })
    .first()
    .click()
  const dialog = page.getByRole('dialog')
  await expect(
    dialog.getByText(
      'To check temporary restore tabs for cleanup, cancel this preview and choose Park tabs again.',
      { exact: true },
    ),
  ).toBeVisible()
  await expect(
    dialog.getByText('Keep for now · new preview needed for cleanup', {
      exact: true,
    }),
  ).toBeVisible()
  await expect(
    dialog.getByRole('switch', { name: 'Keep Restore tab open', exact: true }),
  ).toHaveCount(0)
  await dialog
    .getByRole('button', { name: 'Park and close 3 tabs', exact: true })
    .click()
  await expect(dialog).toHaveCount(0)
  expect(
    writes.filter((w) => w.path === '/parking/park-selected-cleanup'),
  ).toHaveLength(0)
})

test('narrow cleanup confirmation keeps the long action label visible and temporary URLs readable', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const writes = await fixture(page, false, () => cleanupPreviewFixture())
  await page
    .getByRole('button', { name: 'Park tabs…', exact: true })
    .first()
    .click()
  const dialog = page.getByRole('dialog')
  await expect(
    dialog.getByRole('button', {
      name: 'Park 1 tab and remove 2 restore tabs',
      exact: true,
    }),
  ).toBeInViewport()
  await expect(
    dialog.getByRole('button', { name: 'Cancel', exact: true }),
  ).toBeInViewport()
  expect(
    await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true)
  if (process.env.KHEF_TABS_SCREENSHOT)
    await dialog.screenshot({
      path: '../../shadow/tabs-cleanup-preview-390.png',
    })
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  expect(
    writes.filter((w) => w.path === '/parking/park-selected-cleanup'),
  ).toHaveLength(0)
})

test('required kept rows are first per window with original positions; manual toggles, filters and polling never reorder them', async ({
  page,
}) => {
  const preview = () => {
    const value = batch(),
      base = value.windows[0].items[1]
    return {
      ...value,
      total: 2,
      ready: 2,
      remaining: 2,
      kept: 2,
      windows: [
        {
          ...value.windows[0],
          items: [
            {
              ...base,
              state_id: '501',
              title: 'Shared selectable A',
              position: undefined,
            },
            {
              ...base,
              state_id: '502',
              title: 'Shared selected B',
              status: 'kept',
              keep_reason: 'selected',
              position: 2,
            },
            {
              ...base,
              state_id: '503',
              title: 'Other selectable C',
              position: 3,
            },
            {
              ...base,
              state_id: '504',
              title: 'Shared unsupported D',
              status: 'kept',
              keep_reason: 'unsupported-url',
              url: 'chrome://settings',
              position: undefined,
            },
          ],
        },
      ],
    }
  }
  const writes = await fixture(page, false, preview)
  await page
    .getByRole('button', { name: 'Park tabs…', exact: true })
    .first()
    .click()
  const dialog = page.getByRole('dialog'),
    rows = dialog
      .getByRole('region', { name: 'Window 1', exact: true })
      .locator('li')
  const titles = [
    'Shared selected B',
    'Shared unsupported D',
    'Shared selectable A',
    'Other selectable C',
  ]
  await expect(rows.locator('strong')).toHaveText(titles)
  await expect(rows.locator('[aria-label^="Tab position"]')).toHaveText([
    '2',
    '4',
    '1',
    '3',
  ])
  const toggle = dialog.getByRole('switch', {
    name: 'Keep Other selectable C open',
    exact: true,
  })
  await toggle.click()
  await expect(toggle).toBeFocused()
  await expect(rows.locator('strong')).toHaveText(titles)
  await expect(rows.locator('[aria-label^="Tab position"]')).toHaveText([
    '2',
    '4',
    '1',
    '3',
  ])
  await page.waitForResponse(
    (r) =>
      r.url().includes('/browser-tabs/parking?') &&
      r.request().method() === 'GET',
  )
  await expect(rows.locator('strong')).toHaveText(titles)
  await dialog
    .getByRole('textbox', { name: 'Filter by title or site' })
    .fill('Shared')
  await expect(rows.locator('strong')).toHaveText(titles.slice(0, 3))
  await expect(rows.locator('[aria-label^="Tab position"]')).toHaveText([
    '2',
    '4',
    '1',
  ])
  await dialog
    .getByRole('textbox', { name: 'Filter by title or site' })
    .fill('')
  await expect(rows.locator('strong')).toHaveText(titles)
  expect(writes.filter((w) => w.path !== '/parking/prepare')).toHaveLength(0)
})
