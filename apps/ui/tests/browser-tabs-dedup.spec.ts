import { expect, test, type Page } from '@playwright/test'
import { topicFixture } from './fixtures/tabs-topics'
async function fixture(
  page: Page,
  options: {
    close?: number
    confirmError?: boolean
    delay?: number
    empty?: boolean
    parked?: boolean
  } = {},
) {
  const base = await topicFixture(page)
  if (options.parked)
    await page.route('**/api/browser-tabs/parking?**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          batch: {
            id: 'saved',
            phase: 'parked',
            created_at: new Date().toISOString(),
            remaining: 1,
            ready: 0,
            kept: 0,
            restored: 0,
            total: 1,
            pause_reason: null,
            pause_requested_at: null,
            windows: [],
          },
          earlier: [],
        }),
      }),
    )
  const calls: { action: string; body: any }[] = []
  let previews = 0
  const url = 'https://example.com/docs?account=1#part'
  const row = {
    tab_id: '1',
    window_id: 'w1',
    window_position: 1,
    tab_position: 1,
    title: 'Selected docs',
    url,
    selected: true,
    keep: true,
    reason: 'Selected tab',
  }
  await page.route('**/api/browser-tabs/dedup/**', async (route) => {
    const action = new URL(route.request().url()).pathname.split('/dedup/')[1]
    calls.push({ action, body: route.request().postDataJSON() })
    if (action === 'preview') {
      const preview = {
        id: 'preview-' + ++previews,
        observed_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 300000).toISOString(),
        close_count: options.empty ? 0 : options.close ?? 1,
        kept_count: options.empty ? 0 : options.close === 0 ? 3 : 2,
        groups: options.empty ? [] : [
          {
            url,
            tabs: [
              row,
              {
                ...row,
                tab_id: '2',
                window_id: 'w2',
                window_position: 2,
                title: 'Other selected docs',
              },
              {
                ...row,
                tab_id: '3',
                tab_position: 2,
                title: 'Duplicate docs',
                selected: false,
                keep: options.close === 0,
                reason:
                  options.close === 0
                    ? 'Needed by an unfinished restore'
                    : 'Duplicate to close',
              },
            ],
          },
        ],
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(preview),
      })
    }
    if (action === 'confirm') {
      if (options.delay)
        await new Promise((resolve) => setTimeout(resolve, options.delay))
      if (options.confirmError)
        return route.fulfill({
          status: 502,
          contentType: 'text/plain',
          body: 'Bad gateway',
        })
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          closed: 1,
          stopped: false,
          capture_updated: true,
          message: 'Closed 1 duplicate tab. Selected tabs stayed open.',
        }),
      })
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ canceled: true }),
    })
  })
  if (options.parked) {
    await page.reload()
    await expect(
      page.getByRole('button', { name: 'Remove duplicates…', exact: true }),
    ).toBeEnabled()
  }
  return { calls, base }
}

test('duplicate preview shows exact address and protected selected copies; Escape/cancel and opening never confirm', async ({
  page,
}) => {
  const { calls, base } = await fixture(page)
  await page
    .getByRole('button', { name: 'Remove duplicates…', exact: true })
    .click()
  const dialog = page.getByRole('dialog')
  await expect(
    dialog.getByRole('heading', { name: 'Close 1 duplicate tab?' }),
  ).toBeVisible()
  await expect(dialog.locator('code')).toHaveText(
    'https://example.com/docs?account=1#part',
  )
  await expect(
    dialog.getByText('Stays open · Selected tab', { exact: true }),
  ).toHaveCount(2)
  await expect(
    dialog.getByText('Will close', { exact: true }),
  ).toBeVisible()
  expect(calls.map((call) => call.action)).toEqual(['preview'])
  await dialog.click({ position: { x: 4, y: 4 } })
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect
    .poll(() => calls.filter((call) => call.action === 'cancel').length)
    .toBe(1)
  await page
    .getByRole('button', { name: 'Remove duplicates…', exact: true })
    .click()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(calls.filter((call) => call.action === 'confirm')).toHaveLength(0)
  expect(base.writes).toHaveLength(0)
})

test('explicit confirmation sends only the preview ID once and remains guarded during polling', async ({
  page,
}) => {
  const { calls } = await fixture(page, { delay: 800 })
  await page
    .getByRole('button', { name: 'Remove duplicates…', exact: true })
    .click()
  const dialog = page.getByRole('dialog')
  const before = calls.length
  await page.waitForResponse(
    (response) =>
      response.url().includes('/browser-tabs/parking?') &&
      response.request().method() === 'GET',
  )
  expect(calls).toHaveLength(before)
  await dialog
    .getByRole('button', { name: 'Close 1 tab', exact: true })
    .dblclick()
  await page.keyboard.press('Escape')
  await expect(
    dialog.getByRole('button', { name: 'Cancel', exact: true }),
  ).toBeDisabled()
  await expect(dialog).toHaveCount(0)
  expect(calls.filter((call) => call.action === 'confirm')).toEqual([
    { action: 'confirm', body: { id: 'preview-1' } },
  ])
  await expect(
    page.getByText('Closed 1 duplicate tab. Selected tabs stayed open.', {
      exact: true,
    }),
  ).toBeVisible()
})

test('non-JSON confirmation failure stays readable, prevents write replay and allows a fresh preview', async ({
  page,
}) => {
  const { calls } = await fixture(page, { confirmError: true })
  await page
    .getByRole('button', { name: 'Remove duplicates…', exact: true })
    .click()
  const dialog = page.getByRole('dialog')
  await dialog
    .getByRole('button', { name: 'Close 1 tab', exact: true })
    .click()
  await expect(dialog.getByRole('alert')).toContainText('HTTP 502')
  await expect(
    dialog.getByRole('button', { name: 'Close 1 tab', exact: true }),
  ).toBeDisabled()
  await page.waitForResponse(
    (response) =>
      response.url().includes('/browser-tabs/parking?') &&
      response.request().method() === 'GET',
  )
  expect(calls.filter((call) => call.action === 'confirm')).toHaveLength(1)
  await dialog
    .getByRole('button', { name: 'Refresh preview', exact: true })
    .click()
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await expect(
    dialog.getByRole('button', { name: 'Close 1 tab', exact: true }),
  ).toBeEnabled()
  expect(calls.filter((call) => call.action === 'preview')).toHaveLength(2)
  expect(calls.filter((call) => call.action === 'confirm')).toHaveLength(1)
})

test('empty duplicate check offers only Done and never closes a tab', async ({ page }) => {
  const { calls } = await fixture(page, { empty: true })
  await page.getByRole('button', { name: 'Remove duplicates…' }).click()
  const dialog = page.getByRole('dialog', { name: 'No duplicate tabs' })
  await expect(dialog.getByRole('button')).toHaveCount(1)
  const done = dialog.getByRole('button', { name: 'Done' })
  await expect(done).toBeFocused()
  await done.press('Enter')
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => calls.map(call => call.action)).toEqual(['preview', 'cancel'])
})

test('all protected duplicates have no enabled close, while stable parked batches permit preview', async ({
  page,
}) => {
  const { calls } = await fixture(page, { close: 0, parked: true })
  await page
    .getByRole('button', { name: 'Remove duplicates…', exact: true })
    .click()
  const dialog = page.getByRole('dialog')
  await expect(
    dialog.getByRole('heading', { name: 'No duplicates need closing' }),
  ).toBeVisible()
  await expect(
    dialog.getByRole('button', { name: 'Done', exact: true }),
  ).toBeFocused()
  await expect(
    dialog.getByText('Stays open · Needed by an unfinished restore', {
      exact: true,
    }),
  ).toBeVisible()
  expect(calls.filter((call) => call.action === 'confirm')).toHaveLength(0)
})

for (const width of [1100, 390])
  test(`duplicate modal fits ${width}px with pinned actions and keyboard focus`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 })
    await fixture(page)
    await expect(
      page.getByRole('button', { name: 'Remove duplicates…', exact: true }),
    ).toBeInViewport()
    await page
      .getByRole('button', { name: 'Remove duplicates…', exact: true })
      .click()
    const dialog = page.getByRole('dialog'),
      confirm = dialog.getByRole('button', {
        name: 'Close 1 tab',
        exact: true,
      })
    await expect(confirm).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(
      dialog.getByRole('button', { name: 'Cancel', exact: true }),
    ).toBeFocused()
    await expect(confirm).toBeInViewport()
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true)
    if (process.env.KHEF_TABS_SCREENSHOT)
      await dialog.screenshot({ path: `../../shadow/tabs-dedup-${width}.png` })
  })
