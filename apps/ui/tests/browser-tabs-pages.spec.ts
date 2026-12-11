import { expect, test, type Page } from '@playwright/test'
import { topicFixture } from './fixtures/tabs-topics'

async function expectGroupControlPlacement(page: Page) {
  const grouping = await page
    .getByRole('group', { name: 'Group by', exact: true })
    .boundingBox()
  const control = await page
    .getByRole('group', { name: 'Page groups', exact: true })
    .getByRole('button')
    .boundingBox()
  expect(grouping).not.toBeNull()
  expect(control).not.toBeNull()
  expect(control!.x).toBeGreaterThanOrEqual(grouping!.x + grouping!.width)
  expect(
    Math.abs(
      control!.y + control!.height / 2 - grouping!.y - grouping!.height / 2,
    ),
  ).toBeLessThan(2)
}

async function fixture(page: Page) {
  const state = await topicFixture(page)
  const now = new Date()
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  const old = new Date(now)
  old.setDate(now.getDate() - 90)
  const pages = [
    {
      page_id: '11',
      title: 'Open manual',
      url: 'https://alpha.test/manual',
      host: 'alpha.test',
      last_seen_at: now.toISOString(),
    },
    {
      page_id: '12',
      title: 'Session notes',
      url: 'https://alpha.test/work/notes',
      host: 'alpha.test',
      last_seen_at: yesterday.toISOString(),
    },
    {
      page_id: '13',
      title: 'Long address',
      url: 'https://beta.test/' + 'archive/'.repeat(35),
      host: 'beta.test',
      last_seen_at: old.toISOString(),
    },
  ].map((row, index) => ({
    ...row,
    first_seen_at: old.toISOString(),
    seen_count: 3 + index,
  }))
  const assigned = new Set(['11'])
  let submitted: string[] = []
  let undone: string[] = []
  let fail = false
  const hidden = new Set<string>()
  await page.route('**/api/browser-tabs/latest?**', (route) => {
    const library = pages
      .filter((row) => !hidden.has(row.page_id))
      .map((row) => ({
        ...row,
        topics: assigned.has(row.page_id) ? [{ id: '1', name: 'Work' }] : [],
      }))
    return route.fulfill({
      json: {
        id: 'snapshot',
        outcome: 'ok',
        observed_at: now.toISOString(),
        library,
        tabs: [
          {
            ...library.find((row) => row.page_id === '11'),
            state_id: '21',
            tab_position: 1,
            window_position: 1,
          },
        ],
      },
    })
  })
  await page.route('**/api/browser-tabs/collections/place', async (route) => {
    const { page_ids: ids, collection_id } = route.request().postDataJSON()
    expect(collection_id).toBe('1')
    submitted = ids
    if (fail)
      return route.fulfill({
        status: 409,
        json: { error: 'Collection temporarily unavailable' },
      })
    const inserted = ids.filter((id: string) => !assigned.has(id))
    for (const id of inserted) assigned.add(id)
    return route.fulfill({ json: { inserted, undo_token: 'placement-token' } })
  })
  await page.route('**/api/browser-tabs/collections/remove', (route) => {
    expect(route.request().postDataJSON().undo_token).toBe('placement-token')
    undone = route.request().postDataJSON().page_ids
    for (const id of undone) assigned.delete(id)
    return route.fulfill({ json: { removed: undone } })
  })
  await page.route('**/api/browser-tabs/library/delete', (route) => {
    const { page_ids } = route.request().postDataJSON()
    page_ids.forEach((id: string) => hidden.add(id))
    return route.fulfill({
      json: { removed: page_ids.length, undo_token: 'fixture-undo' },
    })
  })
  await page.route('**/api/browser-tabs/library/undo', (route) => {
    expect(route.request().postDataJSON().undo_token).toBe('fixture-undo')
    hidden.clear()
    return route.fulfill({ json: { restored: 1 } })
  })
  await page.route('**/api/browser-tabs/sessions?**', (route) =>
    route.fulfill({ json: { sessions: [] } }),
  )
  await page.reload()
  await expect(
    page.getByRole('checkbox', { name: 'Select Open manual' }),
  ).toBeVisible()
  return {
    state,
    assigned,
    submitted: () => submitted,
    undone: () => undone,
    fail: (value: boolean) => {
      fail = value
    },
  }
}

test('Collapse all and Expand all work across polling, search and date grouping without clearing selection', async ({
  page,
}) => {
  await fixture(page)
  await page.getByRole('checkbox', { name: 'Select Open manual' }).check()
  const controls = page.getByRole('group', { name: 'Page groups', exact: true })
  await expectGroupControlPlacement(page)
  await expect(controls.getByRole('button')).toHaveCount(1)
  await expect(controls.getByRole('button')).toHaveText('')
  await page
    .getByRole('button', { name: 'alpha.test 2 pages', exact: true })
    .click()
  await expect(controls.getByRole('button')).toHaveAccessibleName('Expand all')
  await expect(controls.getByRole('button')).toHaveAttribute(
    'title',
    'Expand all',
  )
  await controls.getByRole('button').click()
  await controls
    .getByRole('button', { name: 'Collapse all', exact: true })
    .click()
  await expect(page.getByRole('checkbox')).toHaveCount(0)
  await expect(page.getByText('1 selected', { exact: true })).toBeVisible()
  await page.waitForResponse(
    (response) =>
      response.url().includes('/browser-tabs/latest?') &&
      response.request().method() === 'GET',
  )
  await expect(page.getByRole('checkbox')).toHaveCount(0)
  const search = page.getByRole('searchbox', { name: 'Search pages' })
  await search.fill('manual')
  await controls
    .getByRole('button', { name: 'Expand all', exact: true })
    .click()
  await expect(
    page.getByRole('checkbox', { name: 'Select Open manual' }),
  ).toBeChecked()
  await search.fill('')
  await expect(page.getByRole('checkbox')).toHaveCount(2)
  await controls
    .getByRole('button', { name: 'Expand all', exact: true })
    .click()
  await expect(page.getByRole('checkbox')).toHaveCount(3)
  await page.getByRole('button', { name: 'Last seen', exact: true }).click()
  await controls
    .getByRole('button', { name: 'Collapse all', exact: true })
    .click()
  await expect(page.getByRole('checkbox')).toHaveCount(0)
  await controls
    .getByRole('button', { name: 'Expand all', exact: true })
    .click()
  await expect(page.getByRole('checkbox')).toHaveCount(3)
  await expect(
    page.getByRole('checkbox', { name: 'Select Open manual' }),
  ).toBeChecked()
  await page.getByRole('button', { name: 'None', exact: true }).click()
  await expect(controls).toHaveCount(0)
})

test('Pages search, collection and date filters match the captured catalog', async ({
  page,
}) => {
  await fixture(page)
  const search = page.getByRole('searchbox', { name: 'Search pages' })
  if (process.env.KHEF_TABS_SCREENSHOT)
    await page.screenshot({
      path: '/private/tmp/khef-pages-desktop.png',
      fullPage: true,
    })
  await page.keyboard.press('/')
  await expect(search).toBeFocused()
  await search.fill('archive')
  await expect(page.getByRole('checkbox')).toHaveCount(1)
  await expect(page.getByRole('link', { name: 'Long address' })).toBeVisible()
  await search.fill('')
  await page.getByRole('button', { name: 'Last seen', exact: true }).click()
  for (const day of ['Today', 'Yesterday', 'Earlier']) {
    await expect(
      page.getByRole('button', { name: day + ' 1 page' }),
    ).toBeVisible()
  }
  await page.getByRole('button', { name: 'Open now', exact: true }).click()
  await expect(page.getByRole('checkbox')).toHaveCount(1)
  await expect(page.getByText('Seen 3 times')).toBeVisible()
  await page
    .getByRole('button', { name: 'Not in a collection', exact: true })
    .click()
  await expect(page.getByRole('checkbox')).toHaveCount(2)
  await page.getByRole('button', { name: 'None', exact: true }).click()
  await expect(
    page.getByRole('button', { name: 'All pages 2 pages' }),
  ).toHaveAttribute('aria-expanded', 'true')
  await page.getByRole('button', { name: 'All pages 2 pages' }).click()
  await expect(page.getByRole('checkbox')).toHaveCount(0)
})

test('bulk placement retries inline and Undo preserves pre-existing membership', async ({
  page,
}) => {
  const data = await fixture(page)
  await page.getByRole('checkbox', { name: 'Select Open manual' }).check()
  await page.getByRole('checkbox', { name: 'Select Long address' }).check()
  await expect(page.getByRole('button', { name: 'Delete…' })).toBeDisabled()
  await page.getByRole('button', { name: 'Place in collection…' }).click()
  const folder = page
    .getByRole('complementary', { name: 'Collections' })
    .getByRole('button', { name: /Work Place here/ })
  await expect(folder).toBeFocused()
  data.fail(true)
  await folder.press('Enter')
  await expect(page.getByRole('alert')).toHaveText(
    'Collection temporarily unavailable',
  )
  data.fail(false)
  await folder.click()
  await expect(page.getByText('Placed 1 page in Work.')).toBeVisible()
  expect(data.submitted()).toEqual(['11', '13'])
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.getByText('Change undone.')).toBeVisible()
  expect(data.undone()).toEqual(['13'])
  expect([...data.assigned]).toEqual(['11'])
})

test('drag-to-collection, delete/undo, and session destination actions use selected page IDs', async ({
  page,
}) => {
  const data = await fixture(page)
  const row = page.getByRole('listitem', { name: 'Session notes', exact: true })
  await row.dragTo(
    page
      .getByRole('complementary', { name: 'Collections' })
      .getByRole('button', { name: /Work/ }),
  )
  await expect(page.getByText('Placed 1 page in Work.')).toBeVisible()
  expect(data.submitted()).toEqual(['12'])
  await page.getByRole('checkbox', { name: 'Select Session notes' }).check()
  await page.getByRole('button', { name: 'Add to session…' }).click()
  const session = page.getByRole('dialog', { name: 'Add to session' })
  await expect(session).toContainText('1 page selected')
  await session.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('button', { name: 'Delete…' }).click()
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Delete', exact: true })
    .click()
  await expect(row).toHaveCount(0)
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(row).toBeVisible()
})

test('narrow Pages layout keeps search, long links and destination selection inside the viewport', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await fixture(page)
  await expectGroupControlPlacement(page)
  if (process.env.KHEF_TABS_SCREENSHOT)
    await page.screenshot({
      path: '/private/tmp/khef-pages-mobile.png',
      fullPage: true,
    })
  await expect(page.getByRole('searchbox')).toBeInViewport()
  await page.getByRole('checkbox', { name: 'Select Long address' }).check()
  await page.getByRole('button', { name: 'Place in collection…' }).click()
  await expect(
    page
      .getByRole('complementary', { name: 'Collections' })
      .getByRole('button', { name: /Work Place here/ }),
  ).toBeInViewport()
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390)
})
