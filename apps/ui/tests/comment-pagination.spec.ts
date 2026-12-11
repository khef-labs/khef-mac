import { test, expect, type Page } from '@playwright/test'

const uuid = (number: number) => `01900000-0000-7000-8000-${String(number).padStart(12, '0')}`
const memoryId = uuid(1)
const projectId = uuid(2)
const now = '2026-01-01T00:00:00Z'

async function fixture(page: Page, entity: 'memory' | 'plan', entityId = memoryId) {
  const rows: any[] = Array.from({ length: 45 }, (_, index) => ({ id: uuid(100 + index), content: `Parent comment ${index}`,
    entity_type: entity, entity_id: entityId, parent_comment_id: null, author: 'user', status: 'active', created_at: now, updated_at: now }))
  for (let index = 0; index < 45; index++) rows.push({ ...rows[0], id: uuid(1000 + index), parent_comment_id: rows[0].id, content: `Reply number ${index}` })
  let failMore = false
  let held: { entered: () => void; gate: Promise<void> } | null = null
  const requestedDetails: string[] = []
  const pageRequests: string[] = []
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url())
    const path = url.pathname
    const root = `/api/${entity === 'memory' ? 'memories' : 'plans'}/${entityId}/comments`
    if (path === root) {
      if (route.request().method() === 'POST') {
        const created = { ...rows[0], ...route.request().postDataJSON(), id: uuid(9999 + rows.length), parent_comment_id: route.request().postDataJSON().parent_comment_id || null }
        rows.push(created)
        return route.fulfill({ json: { comment: created }, status: 201 })
      }
      pageRequests.push(url.search)
      if (held && url.searchParams.has('after')) { const current = held; held = null; current.entered(); await current.gate }
      if (failMore && url.searchParams.has('after')) return route.fulfill({ status: 500, json: { error: 'Page unavailable' } })
      const parent = url.searchParams.get('parent_id')
      const target = rows.find(row => row.id === url.searchParams.get('target_id'))
      const parents = rows.filter(row => !row.parent_comment_id)
      const pageRows = parent ? rows.filter(row => row.parent_comment_id === parent)
        : target ? parents.filter(row => row.id === (target.parent_comment_id || target.id)) : parents
      const after = url.searchParams.get('after')
      const matching = pageRows.filter(row => !after || row.id > after).sort((a, b) => a.id.localeCompare(b.id))
      const selected = matching.slice(0, 20)
      const comments = [...selected]
      const replies: any = {}
      if (!parent) for (const row of selected) {
        const children = rows.filter(child => child.parent_comment_id === row.id)
        comments.push(...children.slice(0, 20))
        if (target?.parent_comment_id === row.id && !comments.some(child => child.id === target.id)) comments.push(target)
        replies[row.id] = { total_count: children.length, next_cursor: children.length > 20 ? children[19].id : null }
      }
      return route.fulfill({ json: { comments, replies, next_cursor: matching.length > 20 ? selected[19].id : null,
        total_count: parents.length, open_count: parents.filter(row => row.status === 'active').length,
        resolved_threads: parents.filter(row => row.status === 'resolved').length, resolved_comments: rows.filter(row => row.status === 'resolved').length } })
    }
    const memory = { id: entityId, project_id: projectId, handle: 'fixture-memory', title: 'Pagination fixture', content: 'A short document for comment testing.',
      type: 'user-note', status: 'active', tags: [], metadata: {}, created_at: now, updated_at: now }
    if (path === `/api/memories/${entityId}` || path === `/api/projects/${projectId}/memories/${entityId}`) {
      requestedDetails.push(url.search)
      return route.fulfill({ json: { memory } })
    }
    if (path === '/api/assistants/claude-code/plans/fixture.md') return route.fulfill({ json: { plan: { ...memory, filename: 'fixture.md', current_version: 1, version_count: 1 } } })
    if (path === '/api/projects') return route.fulfill({ json: { projects: [] } })
    if (path === `/api/projects/${projectId}`) return route.fulfill({ json: { project: { id: projectId, handle: 'fixture', name: 'Fixture' } } })
    if (path.endsWith('/versions')) return route.fulfill({ json: { versions: [] } })
    if (path.endsWith('/memory-types')) return route.fulfill({ json: { types: [] } })
    if (path.endsWith('/snapshots')) return route.fulfill({ json: { snapshots: [] } })
    return route.fulfill({ status: 404, json: { error: 'Fixture has no such resource' } })
  })
  return { rows, pageRequests, requestedDetails, holdNext: () => {
    let entered!: () => void
    let release!: () => void
    const ready = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    held = { entered, gate }
    return { ready, release }
  }, fail: (value: boolean) => { failMore = value } }
}

for (const entity of ['memory', 'plan'] as const) {
  test(`${entity}: lazy pages, replies, retry and newly posted comments remain reachable`, async ({ page }) => {
    const state = await fixture(page, entity)
    await page.goto(entity === 'memory' ? `/memories/${memoryId}` : '/assistants/claude-code/plans/fixture.md')
    await expect(page.getByText('Parent comment 0', { exact: true })).toBeVisible()
    await expect(page.getByText('Parent comment 44', { exact: true })).toHaveCount(0)
    expect(state.requestedDetails.every(query => !query.includes('comments=true'))).toBe(true)
    await page.getByRole('button', { name: /Load more replies/ }).first().click()
    await expect(page.getByText('Reply number 39', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Reply', exact: true }).first().click()
    const replyInput = page.getByPlaceholder('Write a reply...')
    await replyInput.fill('New reply beyond the loaded reply pages')
    await replyInput.press('Control+Enter')
    await expect(page.getByText('New reply beyond the loaded reply pages', { exact: true })).toBeVisible()
    state.fail(true)
    await page.getByRole('button', { name: 'Load more comments' }).scrollIntoViewIfNeeded()
    await expect(page.getByRole('alert').filter({ hasText: /Page unavailable/ })).toBeVisible({ timeout: 15000 })
    state.fail(false)
    await page.getByRole('button', { name: 'Retry comments' }).click()
    await page.getByRole('button', { name: 'Load more comments' }).scrollIntoViewIfNeeded()
    await expect(page.getByText('Parent comment 39', { exact: true })).toBeVisible()
    // Post with later history still unloaded. Target retrieval must show the saved row.
    const input = page.locator('textarea').last()
    await input.fill('New comment beyond the loaded pages')
    await input.press('Control+Enter')
    await expect(page.getByText('New comment beyond the loaded pages', { exact: true })).toBeVisible()
    expect(state.pageRequests.some(query => query.includes('target_id='))).toBe(true)
  })
}

test('a direct link loads and reveals a resolved reply beyond the first pages', async ({ page }) => {
  const state = await fixture(page, 'memory')
  state.rows[44].status = 'resolved'
  const target = { ...state.rows[44], id: uuid(8888), parent_comment_id: state.rows[44].id, content: 'Linked resolved reply' }
  state.rows.push(target)
  await page.goto(`/memories/${memoryId}#comment-${target.id}`)
  await expect(page.getByText('Linked resolved reply', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /Delete all resolved comments and their replies/ })).toBeVisible()
})


test('a delayed page from a previous memory cannot replace the new memory comments', async ({ page }) => {
  const old = await fixture(page, 'memory')
  old.rows[0].content = 'Old memory parent'
  await page.goto(`/memories/${memoryId}`)
  await expect(page.getByText('Old memory parent', { exact: true })).toBeVisible()
  const held = old.holdNext()
  await page.getByRole('button', { name: 'Load more comments' }).scrollIntoViewIfNeeded()
  await held.ready
  const otherId = uuid(3)
  const next = await fixture(page, 'memory', otherId)
  next.rows[0].content = 'New memory parent'
  try {
    await page.evaluate(id => { history.pushState({}, '', `/memories/${id}`); window.dispatchEvent(new PopStateEvent('popstate')) }, otherId)
    await expect(page.getByText('New memory parent', { exact: true })).toBeVisible()
  } finally { held.release() }
  await expect(page.getByText('Old memory parent', { exact: true })).toHaveCount(0)
  await expect(page.getByText('New memory parent', { exact: true })).toBeVisible()
})

test('preserves loaded replies of a targeted thread during refresh', async ({ page }) => {
  const state = await fixture(page, 'memory')
  const parent = state.rows[44]
  for (let i = 0; i < 45; i++) state.rows.push({ ...parent, id: uuid(5000+i), parent_comment_id: parent.id, content: `Target reply ${i}` })
  await page.goto(`/memories/${memoryId}#comment-${parent.id}`)
  const thread = page.locator(`[data-comment-thread="${parent.id}"]`)
  await expect(thread.getByText('Target reply 19', { exact: true })).toBeVisible()
  await thread.getByRole('button', { name: /Load more replies/ }).click()
  await expect(thread.getByText('Target reply 39', { exact: true })).toBeVisible()
  await page.evaluate(() => window.dispatchEvent(new HashChangeEvent('hashchange')))
  await expect.poll(() => state.pageRequests.filter(query => query.includes('target_id=')).length).toBeGreaterThan(1)
  await expect(thread.getByText('Target reply 39', { exact: true })).toBeVisible({ timeout: 2000 })
})

test('does not repeat hash navigation when another reply page loads', async ({ page }) => {
  const state = await fixture(page, 'memory')
  const parent = state.rows[0]
  await page.addInitScript(() => {
    const original = Element.prototype.scrollIntoView
    ;(window as any).commentScrolls = []
    Element.prototype.scrollIntoView = function(...args) {
      ;(window as any).commentScrolls.push(this.getAttribute('data-comment-id'))
      return original.apply(this, args)
    }
  })
  await page.goto(`/memories/${memoryId}#comment-${parent.id}`)
  const thread = page.locator(`[data-comment-thread="${parent.id}"]`)
  await expect.poll(() => page.evaluate(() => (window as any).commentScrolls.length)).toBeGreaterThan(0)
  await page.evaluate(() => { (window as any).commentScrolls = [] })
  await thread.getByRole('button', { name: /Load more replies/ }).evaluate((el: HTMLButtonElement) => el.click())
  await expect(thread.getByText('Reply number 39', { exact: true })).toHaveCount(1)
  await page.waitForTimeout(250)
  expect(await page.evaluate(() => (window as any).commentScrolls)).toEqual([])
})
