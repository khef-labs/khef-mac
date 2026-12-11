import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname
    const connection = '/api/dbx/connections/fixture'
    let body: unknown = {}
    if (path === '/api/dbx/connections') body = { connections: [{ id: 'fixture', name: 'Fixture database', is_builtin: true, config: {}, options: {}, driver: 'postgres' }] }
    else if (path === `${connection}/schemas`) body = { schemas: [{ name: 'public', table_count: 3, view_count: 0 }] }
    else if (path === `${connection}/schemas/public/tables`) body = { tables: ['agents', 'assistant_agents', 'projects'].map(name => ({ name, type: 'table', row_estimate: 0 })) }
    else if (path.endsWith('/functions')) body = { functions: [] }
    else if (path.endsWith('/triggers')) body = { triggers: [{ name: 'agents_updated', table_name: 'agents' }] }
    else if (path.endsWith('/scripts')) body = { scripts: ['Alpha script', 'Beta script'].map((name, i) => ({ id: `script-${i}`, name, content: 'SELECT 42', connection_id: 'fixture' })) }
    else if (path.endsWith('/saved-query-folders')) body = { folders: [] }
    else if (path.endsWith('/saved-queries')) body = { saved_queries: new URL(route.request().url()).searchParams.get('favorite') ? [] : ['Alpha query', 'Beta query'].map((name, i) => ({ id: `query-${i}`, name, handle: `fixture-query-${i}`, connection_id: 'fixture', sql: 'SELECT 1', params: [] })) }
    else if (path.endsWith('/recent')) body = { recent: [] }
    else if (path.endsWith('/history')) body = { history: [] }
    else if (path === '/api/projects') body = { projects: [] }
    else return route.fulfill({ status: 404, json: { error: 'Not part of this fixture' } })
    return route.fulfill({ json: body })
  })
  await page.goto('/dbx')
  await expect(page.getByText('Fixture database', { exact: true }).first()).toBeVisible()
  expect(errors).toEqual([])
})

test('search branches collapse and reopen independently by chevron and row', async ({ page }) => {
  await page.getByPlaceholder('Filter objects...').fill('agents')
  const table = page.getByText('assistant_agents', { exact: true })
  const trigger = page.getByText('agents_updated', { exact: true })
  await expect(table).toBeVisible()
  await expect(trigger).toBeVisible()
  await page.getByRole('button', { name: 'Collapse Tables', exact: true }).click()
  await expect(table).toBeHidden()
  await expect(trigger).toBeVisible()
  await page.getByRole('button', { name: 'Expand Tables', exact: true }).click()
  await expect(table).toBeVisible()
  await page.getByText('Tables', { exact: true }).click()
  await expect(table).toBeHidden()
  await page.getByText('Tables', { exact: true }).click()
  await expect(table).toBeVisible()
  for (const name of ['public', 'Fixture database']) {
    await page.getByRole('button', { name: `Collapse ${name}`, exact: true }).click()
    await expect(table).toBeHidden()
    await page.getByRole('button', { name: `Expand ${name}`, exact: true }).click()
    await expect(table).toBeVisible()
  }
})

test('changing or clearing search resets search collapse and preserves normal expansion', async ({ page }) => {
  const filter = page.getByPlaceholder('Filter objects...')
  // The connection starts open, but its schema starts closed.
  await expect(page.getByText('public', { exact: true })).toBeVisible()
  await expect(page.getByText('Tables', { exact: true })).toBeHidden()
  await filter.fill('agents')
  await expect(page.getByText('assistant_agents', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Collapse Tables', exact: true }).click()
  await filter.fill('assistant')
  await expect(page.getByText('assistant_agents', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Collapse public', exact: true }).click()
  await filter.fill('')
  await expect(page.getByRole('button', { name: 'Expand public', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Collapse Fixture database', exact: true })).toBeVisible()
  await filter.fill('assistant')
  await expect(page.getByText('assistant_agents', { exact: true })).toBeVisible()
})

test('filtered branches support keyboard collapse and expansion', async ({ page }) => {
  await page.getByPlaceholder('Filter objects...').fill('agents')
  const table = page.getByText('assistant_agents', { exact: true })
  await expect(table).toBeVisible()
  await page.getByRole('button', { name: 'Collapse Tables', exact: true }).focus()
  await page.keyboard.press('Enter')
  await expect(table).toBeHidden()
  await page.keyboard.press('Space')
  await expect(table).toBeVisible()
})

test('sidebar tabs use the full height and retain independent filters and expansion', async ({ page }) => {
  const tabs = page.getByRole('tablist', { name: 'Database explorer sidebar' })
  await expect(tabs.getByRole('tab')).toHaveCount(3)
  await expect(page.getByRole('tabpanel')).toHaveCount(1)
  await page.getByPlaceholder('Filter objects...').fill('agents')
  await expect(page.getByText('assistant_agents', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Collapse Tables', exact: true }).click()

  await tabs.getByRole('tab', { name: 'Saved queries', exact: true }).click()
  await expect(page.getByRole('tabpanel', { name: 'Connections', exact: true })).toBeHidden()
  await expect(page.getByRole('button', { name: 'Manage', exact: true })).toBeVisible()
  await page.getByPlaceholder('Filter queries...').fill('Alpha')
  await expect(page.getByText('Alpha query', { exact: true })).toBeVisible()
  await expect(page.getByText('Beta query', { exact: true })).toBeHidden()

  await tabs.getByRole('tab', { name: 'Scripts', exact: true }).click()
  await page.getByPlaceholder('Filter scripts...').fill('Beta')
  await expect(page.getByText('Beta script', { exact: true })).toBeVisible()
  await expect(page.getByText('Alpha script', { exact: true })).toBeHidden()
  const panel = page.getByRole('tabpanel', { name: 'Scripts', exact: true })
  const bounds = await panel.boundingBox()
  const tabBounds = await tabs.boundingBox()
  expect(bounds!.height).toBeGreaterThan(500)
  expect(bounds!.y).toBeCloseTo(tabBounds!.y + tabBounds!.height, 0)

  await tabs.getByRole('tab', { name: 'Connections', exact: true }).click()
  await expect(page.getByPlaceholder('Filter objects...')).toHaveValue('agents')
  await expect(page.getByRole('button', { name: 'Expand Tables', exact: true })).toBeVisible()
  await tabs.getByRole('tab', { name: 'Saved queries', exact: true }).click()
  await expect(page.getByPlaceholder('Filter queries...')).toHaveValue('Alpha')
  await tabs.getByRole('tab', { name: 'Scripts', exact: true }).click()
  await expect(page.getByPlaceholder('Filter scripts...')).toHaveValue('Beta')
  await page.getByTestId('dbx-script-row--script-1').click()
  await expect(page.locator('.cm-content')).toContainText('SELECT 42')
  await page.screenshot({ path: '../../shadow/dbx-sidebar-tabs.png' })
})

test('sidebar tabs support keyboard navigation and remember the selected tab after reload', async ({ page }) => {
  const tabs = page.getByRole('tablist', { name: 'Database explorer sidebar' })
  await tabs.getByRole('tab', { name: 'Connections', exact: true }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(tabs.getByRole('tab', { name: 'Saved queries', exact: true })).toBeFocused()
  await expect(tabs.getByRole('tab', { name: 'Saved queries', exact: true })).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('End')
  await expect(tabs.getByRole('tab', { name: 'Scripts', exact: true })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(tabs.getByRole('tab', { name: 'Connections', exact: true })).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expect(tabs.getByRole('tab', { name: 'Scripts', exact: true })).toBeFocused()
  await page.keyboard.press('Home')
  await expect(tabs.getByRole('tab', { name: 'Connections', exact: true })).toBeFocused()
  await tabs.getByRole('tab', { name: 'Saved queries', exact: true }).click()
  await page.reload()
  await expect(tabs.getByRole('tab', { name: 'Saved queries', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tabpanel', { name: 'Saved queries', exact: true })).toBeVisible()
  await expect(page.getByPlaceholder('Filter objects...')).toBeHidden()
})

test('sidebar tabs remain reachable at the minimum sidebar width', async ({ page }) => {
  const tabs = page.getByRole('tablist', { name: 'Database explorer sidebar' })
  // Exercise the supported 160px width and overflow without changing Roger's settings.
  await tabs.evaluate(element => element.parentElement!.style.setProperty('--sidebar-width', '160px'))
  for (const name of ['Scripts', 'Saved queries', 'Connections']) {
    const tab = tabs.getByRole('tab', { name, exact: true })
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('tabpanel', { name, exact: true })).toBeVisible()
  }
})
