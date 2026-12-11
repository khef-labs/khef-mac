import { expect, test } from '@playwright/test'
import { topicFixture } from './fixtures/tabs-topics'

test('Captured groups all-time pages by host and only offers removal for closed pages', async ({
  page,
}) => {
  await topicFixture(page)
  const oldPage = {
    page_id: '2',
    host: 'example.com',
    title: 'Earlier guide',
    url: 'https://example.com/guide',
  }
  const openPage = {
    page_id: '1',
    host: 'example.com',
    title: 'Current notes',
    url: 'https://example.com/notes',
    state_id: '11',
    window_position: 1,
  }
  let removed = false,
    attempts = 0
  await page.route('**/api/browser-tabs/latest?**', (route) =>
    route.fulfill({
      json: {
        id: removed ? 'second' : 'first',
        outcome: 'ok',
        tabs: [openPage],
        library: removed ? [openPage] : [oldPage, openPage],
      },
    }),
  )
  await page.route('**/api/browser-tabs/library/delete', (route) => {
    expect(route.request().postDataJSON()).toEqual({
      machine: 'Fixture Mac',
      page_ids: ['2'],
    })
    attempts++
    removed = true
    return route.fulfill({ json: { removed: 1, undo_token: 'undo' } })
  })
  await page.reload()
  await expect(
    page.getByRole('button', { name: 'Current notes', exact: true }),
  ).toBeVisible()
  await page
    .getByRole('button', { name: 'More actions for Current notes' })
    .click()
  await expect(page.getByRole('button', { name: 'Delete…' })).toBeDisabled()
  await page
    .getByRole('button', { name: 'More actions for Earlier guide' })
    .click()
  await page.getByRole('button', { name: 'Delete…' }).click()
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(attempts).toBe(0)
  await page
    .getByRole('button', { name: 'More actions for Earlier guide' })
    .click()
  await page.getByRole('button', { name: 'Delete…' }).click()
  await page
    .getByRole('dialog')
    .getByRole('button', { name: 'Delete', exact: true })
    .click()
  await expect(page.getByText('Earlier guide', { exact: true })).toHaveCount(0)
  expect(attempts).toBe(1)
  await page
    .getByRole('navigation', { name: 'Tabs views' })
    .getByRole('link', { name: 'Sessions' })
    .click()
  await expect(page).toHaveURL(/view=sessions/)
  await expect(page.getByRole('button', { name: 'Capture now' })).toHaveCount(0)
  await page.goBack()
  await expect(page.getByRole('button', { name: 'Capture now' })).toBeVisible()
})

test('drag hosts and pages into a persistent order within their group', async ({
  page,
}) => {
  await topicFixture(page)
  const library = ['a.test/one', 'a.test/two', 'b.test/three'].map(
    (path, index) => ({
      page_id: String(index + 1),
      host: path.split('/')[0],
      title: path,
      url: 'https://' + path,
    }),
  )
  await page.route('**/api/browser-tabs/latest?**', (route) =>
    route.fulfill({ json: { id: 'first', outcome: 'ok', tabs: [], library } }),
  )
  await page.reload()
  const hosts = page.locator('button[draggable=true]')
  const a = hosts.filter({ hasText: 'a.test' })
  const b = hosts.filter({ hasText: 'b.test' })
  await b.dragTo(a)
  await expect(hosts.first()).toContainText('b.test')
  const rows = page.locator('li[draggable=true]')
  const one = rows.filter({ hasText: 'a.test/one' })
  const two = rows.filter({ hasText: 'a.test/two' })
  await two.dragTo(one)
  await one.dragTo(rows.filter({ hasText: 'b.test/three' }))
  await expect(rows.getByRole('link')).toHaveText([
    'b.test/three',
    'a.test/two',
    'a.test/one',
  ])
  await page.reload()
  await expect(hosts.first()).toContainText('b.test')
  await expect(rows.getByRole('link')).toHaveText([
    'b.test/three',
    'a.test/two',
    'a.test/one',
  ])
})

test('keyboard moves hosts and tabs, keeps focus, and respects group boundaries', async ({
  page,
}) => {
  await topicFixture(page)
  const library = ['a.test/one', 'a.test/two', 'b.test/three'].map(
    (path, index) => ({
      page_id: String(index + 1),
      host: path.split('/')[0],
      title: path,
      url: 'https://' + path,
    }),
  )
  await page.route('**/api/browser-tabs/latest?**', (route) =>
    route.fulfill({ json: { id: 'first', outcome: 'ok', tabs: [], library } }),
  )
  await page.reload()
  const hosts = page.locator('button[draggable=true]')
  const a = hosts.filter({ hasText: 'a.test' })
  await a.focus()
  await page.keyboard.press('Alt+ArrowDown')
  await expect(hosts.last()).toContainText('a.test')
  await expect(a).toBeFocused()
  const rows = page.locator('li[draggable=true]')
  const one = rows.filter({ hasText: 'a.test/one' })
  await expect(one).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(one).toBeFocused()
  await page.keyboard.press('Alt+ArrowDown')
  await expect(rows.last()).toContainText('a.test/one')
  await expect(one).toBeFocused()
  await page.keyboard.press('Alt+ArrowDown')
  await expect(one).toBeFocused()
  await page.keyboard.press('Alt+ArrowUp')
  await expect(rows.getByRole('link')).toHaveText([
    'b.test/three',
    'a.test/one',
    'a.test/two',
  ])
  await page.reload()
  await expect(hosts.last()).toContainText('a.test')
})
