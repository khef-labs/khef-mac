import { expect, test } from '@playwright/test'
import { topicFixture } from './fixtures/tabs-topics'

test('Pages can save its selection to a named session or to an existing window', async ({
  page,
}) => {
  const state = await topicFixture(page)
  const posts: Record<string, unknown>[] = []
  const sessions = [
    {
      id: '00000000-0000-4000-a000-000000000001',
      machine: 'Fixture Mac',
      name: 'Writing',
      kind: 'custom',
      labels: [],
      created_at: '2026-12-04T18:00:00Z',
      updated_at: '2026-12-04T18:00:00Z',
      windows: [
        { id: '11', name: 'Sources', position: 1, tabs: [] },
        { id: '12', name: 'Draft', position: 2, tabs: [] },
      ],
    },
  ]
  await page.route('**/api/browser-tabs/sessions**', (route) => {
    if (route.request().method() === 'POST') {
      posts.push(route.request().postDataJSON())
      return route.fulfill({ json: { id: sessions[0].id } })
    }
    return route.fulfill({ json: { sessions } })
  })
  const select = async () => {
    await page
      .getByRole('checkbox', { name: 'Select Topic fixture page' })
      .check()
    await page
      .getByRole('button', { name: 'Add to session…', exact: true })
      .click()
    return page.getByRole('dialog')
  }
  let dialog = await select()
  await dialog.getByLabel('Session name').fill('Reading list')
  await dialog.getByRole('button', { name: 'Create session' }).click()
  await expect(page).toHaveURL(/view=sessions/)
  expect(posts).toEqual([
    { action: 'create', name: 'Reading list', page_ids: ['100'] },
  ])
  await page.getByRole('link', { name: 'Pages', exact: true }).click()
  dialog = await select()
  await dialog
    .getByLabel('Session', { exact: true })
    .selectOption(sessions[0].id)
  await dialog.getByLabel('Window', { exact: true }).selectOption('12')
  await dialog.getByRole('button', { name: 'Add pages' }).click()
  await expect(page).toHaveURL(/view=sessions/)
  expect(posts[1]).toEqual({
    action: 'add-tabs',
    id: sessions[0].id,
    window_id: '12',
    page_ids: ['100'],
  })
  expect(state.writes).toHaveLength(0)
})

test('legacy Parked link opens Sessions and browser Back returns to Pages', async ({
  page,
}) => {
  await topicFixture(page)
  await page.goto('/tabs?view=parked')
  const nav = page.getByRole('navigation', { name: 'Tabs views' })
  await expect(nav.getByRole('link', { name: 'Sessions' })).toHaveAttribute(
    'aria-current',
    'page',
  )
  await nav.getByRole('link', { name: 'Pages' }).click()
  await expect(
    page.getByRole('heading', { name: 'Pages', exact: true }),
  ).toBeVisible()
  await page.goBack()
  await expect(nav.getByRole('link', { name: 'Sessions' })).toHaveAttribute(
    'aria-current',
    'page',
  )
})

test('view descriptions appear on hover, focus or tap', async ({ page, browser }) => {
  await topicFixture(page)
  const nav = page.getByRole('navigation', { name: 'Tabs views' })
  for (const title of ['Pages', 'Sessions', 'Collections']) {
    await nav.getByRole('link', { name: title, exact: true }).click()
    const help = page.getByRole('button', { name: `About ${title}` })
    await expect(page.getByRole('tooltip')).toHaveCount(0)
    await help.hover()
    await expect(page.getByRole('tooltip')).toBeVisible()
    await page.mouse.move(0, 0)
    await expect(page.getByRole('tooltip')).toHaveCount(0)
    await help.focus()
    await expect(help).toHaveAccessibleDescription(/.+/)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('tooltip')).toHaveCount(0)
  }
  const mobile = await browser.newContext({ baseURL: new URL(page.url()).origin, hasTouch: true, viewport: { width: 390, height: 844 } })
  try {
    const phone = await mobile.newPage()
    await topicFixture(phone)
    await phone.getByRole('button', { name: 'About Pages' }).tap()
    const tip = phone.getByRole('tooltip')
    await expect(tip).toBeVisible()
    const bounds = await tip.boundingBox()
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390)
    await phone.getByRole('heading', { name: 'Pages', exact: true }).tap()
    await expect(tip).toHaveCount(0)
  } finally {
    await mobile.close()
  }
})
