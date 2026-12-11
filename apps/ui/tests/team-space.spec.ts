import { expect, test, type Page } from '@playwright/test'

const team = '11111111-1111-4111-8111-111111111111',
  project = '22222222-2222-4222-8222-222222222222',
  other = '33333333-3333-4333-8333-333333333333'
const collectionId = (index: number) =>
  `44444444-4444-4444-8444-${String(index).padStart(12, '0')}`
const memoryId = (index: number) =>
  `55555555-5555-4555-8555-${String(index).padStart(12, '0')}`
const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
})
function row(index: number, kind: 'owned' | 'project' | 'shared' = 'owned') {
  const id = collectionId(index),
    owned = kind === 'owned',
    shared = kind === 'shared'
  return {
    id,
    handle: `collection-${index}`,
    name: index === 1 ? 'Team playbook' : `Collection ${index}`,
    description: '',
    parent_id: null,
    project_id: owned || shared ? null : project,
    team_id: owned ? team : shared ? other : null,
    project_handle: 'editor',
    project_name: 'Editor',
    team_name: shared ? 'Editor Tools' : 'Search & Discovery',
    home: {
      kind: owned || shared ? 'team' : 'project',
      id: owned ? team : shared ? other : project,
      name: owned ? 'Search & Discovery' : shared ? 'Editor Tools' : 'Editor',
      url: owned
        ? `/teams/${team}?view=space`
        : shared
          ? `/teams/${other}?view=space`
          : `/projects/${project}/collections`,
    },
    relationship: owned ? 'owned' : 'linked',
    memory_count: 0,
    view_mode: 'list',
    board_config: {},
    url:
      owned || shared
        ? `/collections/${id}`
        : `/projects/${project}/collections/${id}`,
    created_at: '2026-12-10T12:00:00Z',
    updated_at: '2026-12-10T12:00:00Z',
  }
}
async function fixture(page: Page, count = 3) {
  let collections = Array.from({ length: count }, (_, i) =>
    row(i + 1, i === 1 ? 'project' : i === 2 ? 'shared' : 'owned'),
  )
  const catalog = [...collections, row(999, 'project')],
    writes: Array<{ method: string; path: string; body: any }> = [],
    errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.route('**/api/**', async (route) => {
    const request = route.request(),
      url = new URL(request.url()),
      path = url.pathname,
      method = request.method()
    if (path.includes('/sse') || path.includes('/stream')) return route.abort()
    if (method !== 'GET' && method !== 'OPTIONS')
      writes.push({ method, path, body: request.postDataJSON() })
    if (path === `/api/session-teams/${team}`)
      return route.fulfill(
        json({
          team: {
            id: team,
            name: 'Search & Discovery',
            description: 'Find team artifacts',
            projects: [{ id: project, handle: 'editor', name: 'Editor' }],
            lead_session_id: null,
          },
          members: [],
        }),
      )
    if (path === `/api/session-teams/${team}/space`) {
      const offset = Number(url.searchParams.get('offset') || 0),
        limit = Number(url.searchParams.get('limit') || 20)
      return route.fulfill(
        json({
          collections: collections.slice(offset, offset + limit),
          pagination: {
            total_count: collections.length,
            limit,
            offset,
            has_more: offset + limit < collections.length,
          },
        }),
      )
    }
    if (
      path === `/api/session-teams/${team}/space/collections` &&
      method === 'POST'
    ) {
      const body = request.postDataJSON(),
        created = {
          ...row(1000, body.project_id ? 'project' : 'owned'),
          name: body.name,
          handle: body.handle,
        }
      collections.push(created)
      catalog.push(created)
      return route.fulfill(json({ collection: created }, 201))
    }
    if (
      path === `/api/session-teams/${team}/space/links` &&
      method === 'POST'
    ) {
      collections.push(
        catalog.find((row) => row.id === request.postDataJSON().collection_id)!,
      )
      return route.fulfill(json({ linked: true }, 201))
    }
    if (
      path.startsWith(`/api/session-teams/${team}/space/links/`) &&
      method === 'DELETE'
    ) {
      collections = collections.filter((row) => !path.endsWith(row.id))
      return route.fulfill({ status: 204 })
    }
    if (path === '/api/collections')
      return route.fulfill(
        json({
          collections: catalog.filter(
            (row) =>
              !collections.some((current) => current.id === row.id) &&
              row.name
                .toLowerCase()
                .includes((url.searchParams.get('q') || '').toLowerCase()),
          ),
        }),
      )
    const selected = catalog.find(
      (row) =>
        path === `/api/collections/${row.id}` ||
        path === `/api/session-teams/${row.team_id}/collections/${row.id}` ||
        path === `/api/projects/${project}/collections/${row.id}`,
    )
    if (selected)
      return route.fulfill(
        json({
          collection: {
            ...selected,
            children: [],
            memories: [],
            teams: [
              {
                id: team,
                name: 'Search & Discovery',
                relationship: selected.team_id === team ? 'owner' : 'linked',
              },
            ],
          },
        }),
      )
    if (path === '/api/search') {
      const q = url.searchParams.get('q') || '',
        offset = Number(url.searchParams.get('offset') || 0)
      if (q === 'broken')
        return route.fulfill(
          json({ error: 'Search temporarily unavailable' }, 503),
        )
      const total = q.startsWith('https://') ? 21 : 1
      const memories = Array.from(
        { length: Math.min(20, Math.max(0, total - offset)) },
        (_, i) => ({
          id: memoryId(offset + i),
          title: `Relevant guide ${offset + i}`,
          project_id: project,
          content_excerpt: 'Stored evidence',
          path: 'Search & Discovery › Team playbook',
          collection: {
            id: collectionId(1),
            name: 'Team playbook',
            url: `/collections/${collectionId(1)}`,
          },
        }),
      )
      return route.fulfill(
        json({
          collections: q.startsWith('https://') ? [] : [collections[0]],
          memories,
          meta: {
            mode: q.startsWith('https://') ? 'url' : undefined,
            team_id: team,
            backends: ['collections', 'memories'],
            collection_pagination: { total_count: 1, has_more: false },
            memory_pagination: {
              total_count: total,
              total_count_is_exact: true,
              has_more: offset + 20 < total,
            },
          },
        }),
      )
    }
    if (path === '/api/projects')
      return route.fulfill(
        json({
          projects: [
            {
              id: project,
              handle: 'editor',
              name: 'Editor',
              display_name: 'Editor',
            },
          ],
        }),
      )
    return route.fulfill(
      json({
        settings: {},
        assistants: [],
        questions: [],
        sessions: [],
        types: [],
        memory_types: [],
        backends: [],
        projects: [],
        memories: [],
        pagination: { total_count: 0, limit: 20, offset: 0, has_more: false },
      }),
    )
  })
  return { writes, errors }
}

test('Team Space groups owners, preserves Board, and collection detail returns to the searched space', async ({
  page,
}) => {
  const state = await fixture(page)
  await page.goto(`/teams/${team}?view=space`)
  await expect(
    page.getByRole('region', { name: 'Owned by this team', exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole('region', { name: 'Shared by Editor Tools', exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole('button', { name: 'Unlink Team playbook', exact: true }),
  ).toHaveCount(0)
  await page.screenshot({ path: 'shadow/team-space-desktop.png' })
  const search = page.getByRole('searchbox', {
    name: 'Search Team Space',
    exact: true,
  })
  await search.fill('release')
  await search.press('Enter')
  await expect(
    page.getByRole('link', { name: 'Relevant guide 0', exact: true }),
  ).toBeVisible()
  await page
    .getByRole('region', { name: 'Owned by this team', exact: true })
    .getByRole('link', { name: 'Team playbook', exact: false })
    .click()
  await expect(page.getByText('Home:', { exact: false })).toBeVisible()
  await expect(
    page.getByRole('navigation', { name: 'Collection teams' }),
  ).toContainText('Owner')
  await page
    .getByRole('link', { name: 'Back to Team Space', exact: false })
    .click()
  await expect(search).toHaveValue('release')
  await page
    .getByRole('navigation', { name: 'Team views' })
    .getByRole('link', { name: 'Board', exact: true })
    .click()
  await expect(
    page.getByRole('heading', { name: 'Sessions', exact: true }),
  ).toBeVisible()
  expect(state.errors).toEqual([])
})

test('keyboard create uses a team home; linking and unlinking never delete a collection', async ({
  page,
}) => {
  const state = await fixture(page)
  await page.goto(`/teams/${team}?view=space`)
  await page
    .getByRole('button', { name: 'Create collection', exact: true })
    .click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByLabel('Collection home')).toHaveValue('')
  await dialog
    .getByLabel('Collection name')
    .pressSequentially('Team notes', { delay: 30 })
  await dialog.getByLabel('Collection name').press('Enter')
  await expect(dialog).toHaveCount(0)
  expect(
    state.writes.find((row) => row.path.endsWith('/space/collections'))?.body,
  ).toEqual({ name: 'Team notes', handle: 'team-notes' })
  await page
    .getByRole('button', { name: 'Link existing collection', exact: true })
    .click()
  await dialog
    .getByRole('radio', { name: 'Collection 999', exact: false })
    .check()
  await dialog
    .getByRole('button', { name: 'Link collection', exact: true })
    .click()
  await expect(dialog).toHaveCount(0)
  await page
    .getByRole('button', { name: 'Unlink Collection 999', exact: true })
    .click()
  await expect(dialog).toContainText('The collection stays in Editor')
  await dialog.getByRole('button', { name: 'Unlink', exact: true }).click()
  await expect(
    page.getByRole('button', { name: 'Unlink Collection 999', exact: true }),
  ).toHaveCount(0)
  expect(
    state.writes.some(
      (row) => row.method === 'DELETE' && !row.path.includes('/space/links/'),
    ),
  ).toBe(false)
  expect(state.errors).toEqual([])
})

test('browse exposes collection 101 and URL search exposes mention page 21 with correct totals', async ({
  page,
}) => {
  const state = await fixture(page, 101)
  await page.goto(`/teams/${team}?view=space`)
  const pages = page.getByRole('navigation', {
    name: 'Team Space result pages',
  })
  for (let i = 0; i < 5; i++) {
    await pages.getByRole('button', { name: 'Next', exact: true }).click()
    await expect(page.getByRole('status')).toHaveCount(0)
  }
  await expect(
    page.getByRole('link', { name: 'Collection 101', exact: false }),
  ).toBeVisible()
  await expect(
    pages.getByRole('button', { name: 'Next', exact: true }),
  ).toBeDisabled()
  const search = page.getByRole('searchbox', {
    name: 'Search Team Space',
    exact: true,
  })
  await search.fill('https://example.test/page')
  await search.press('Enter')
  await expect(
    page.getByRole('heading', { name: 'Memories (21)', exact: true }),
  ).toBeVisible()
  await pages.getByRole('button', { name: 'Next', exact: true }).click()
  await expect(
    page.getByRole('link', { name: 'Relevant guide 20', exact: true }),
  ).toBeVisible()
  await expect(
    pages.getByRole('button', { name: 'Next', exact: true }),
  ).toBeDisabled()
  expect(state.errors).toEqual([])
})

test('a failed new query clears previous cards and paths; narrow view stays within the viewport', async ({
  page,
}) => {
  const state = await fixture(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/teams/${team}?view=space&space_q=release`)
  await expect(
    page.getByRole('link', { name: 'Relevant guide 0', exact: true }),
  ).toBeVisible()
  const search = page.getByRole('searchbox', {
    name: 'Search Team Space',
    exact: true,
  })
  await page.screenshot({ path: 'shadow/team-space-narrow.png' })
  await search.fill('broken')
  await search.press('Enter')
  await expect(page.getByRole('alert')).toContainText(
    'Search temporarily unavailable',
  )
  await expect(
    page.getByRole('link', { name: 'Relevant guide 0', exact: true }),
  ).toHaveCount(0)
  await expect(
    page.getByRole('region', { name: 'Owned by this team', exact: true }),
  ).toHaveCount(0)
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
  ).toBe(false)
  expect(state.errors).toEqual([])
})

test('global Search shows exact collection cards with team homes and usable canonical navigation', async ({
  page,
}) => {
  const state = await fixture(page)
  await page.goto('/search')
  const search = page.getByPlaceholder('Press Enter to search')
  await search.fill('team-playbook')
  await search.press('Enter')
  const matches = page.getByRole('region', {
    name: 'Matching collections',
    exact: true,
  })
  await expect(matches).toContainText('Search & Discovery')
  await matches
    .getByRole('button', { name: 'Team playbook', exact: false })
    .click()
  await expect(page).toHaveURL(new RegExp(`/collections/${collectionId(1)}`))
  await expect(
    page.getByRole('heading', { name: 'Team playbook', exact: true }),
  ).toBeVisible()
  expect(state.errors).toEqual([])
})

test('empty space supports project-home creation and preserves a failed dialog draft and focus', async ({
  page,
}) => {
  const state = await fixture(page, 0)
  let failures = 1
  await page.route(`**/api/session-teams/${team}/space/collections`, (route) =>
    failures-- > 0
      ? route.fulfill(
          json({ error: 'That handle already exists in this home' }, 409),
        )
      : route.fallback(),
  )
  await page.goto(`/teams/${team}?view=space`)
  await expect(
    page.getByText('No collections in this Team Space yet.', { exact: false }),
  ).toBeVisible()
  await page
    .getByRole('button', { name: 'Create collection', exact: true })
    .click()
  const dialog = page.getByRole('dialog'),
    name = dialog.getByLabel('Collection name')
  await dialog.getByLabel('Collection home').selectOption(project)
  await name.fill('Project notes')
  await name.press('Enter')
  await expect(dialog.getByRole('alert')).toContainText('already exists')
  await expect(name).toHaveValue('Project notes')
  await name.fill('Project notes again')
  await name.press('Enter')
  await expect(dialog).toHaveCount(0)
  expect(
    state.writes.find((row) => row.path.endsWith('/space/collections'))?.body,
  ).toEqual({
    name: 'Project notes again',
    handle: 'project-notes-again',
    project_id: project,
  })
  expect(state.errors).toEqual([])
})

for (const view of ['grid', 'board'] as const) {
  test(`${view} collection menu loads types and statuses from the memory project`, async ({
    page,
  }) => {
    const state = await fixture(page)
    const collection = { ...row(1), view_mode: view }
    const memory = {
      id: memoryId(90),
      project_id: project,
      title: 'Cross-project card',
      type: 'context',
      parent_type: 'knowledge',
      status: 'current',
      tags: [],
      content_excerpt: 'Original project evidence',
      position: 0,
    }
    const lookups: string[] = []
    await page.route('**/api/**', async (route) => {
      const path = new URL(route.request().url()).pathname
      if (path.includes('/memory-types')) {
        lookups.push(path)
        if (path.endsWith('/statuses'))
          return route.fulfill(
            json({
              statuses: [
                {
                  value: 'current',
                  display_name: 'Project current',
                  sort_order: 0,
                },
              ],
            }),
          )
        return route.fulfill(
          json({
            memory_types: [{ type: 'context', parent_type: 'knowledge' }],
          }),
        )
      }
      if (
        path === `/api/session-teams/${team}/collections/${collection.id}/board`
      )
        return route.fulfill(
          json({
            collection,
            columns: [
              { status_value: 'current', label: 'Current', memories: [memory] },
            ],
          }),
        )
      if (
        path === `/api/collections/${collection.id}` ||
        path === `/api/session-teams/${team}/collections/${collection.id}`
      )
        return route.fulfill(
          json({
            collection: {
              ...collection,
              children: [],
              memories: [memory],
              teams: [],
            },
          }),
        )
      return route.fallback()
    })
    await page.goto(`/collections/${collection.id}`)
    const card = page.getByText('Cross-project card', { exact: true })
    await expect(card).toBeVisible()
    await card.click({ button: 'right' })
    await page.getByRole('button', { name: 'Change Type', exact: true }).click()
    await expect
      .poll(() => lookups.includes(`/api/projects/${project}/memory-types`))
      .toBe(true)
    await page.keyboard.press('Escape')
    await page
      .getByRole('button', { name: 'Change Status', exact: true })
      .click()
    await expect(
      page.getByRole('button', { name: 'Project current', exact: false }),
    ).toBeVisible()
    expect(lookups).toContain(
      `/api/projects/${project}/memory-types/context/statuses`,
    )
    expect(
      lookups.every((path) => path.startsWith(`/api/projects/${project}/`)),
    ).toBe(true)
    expect(state.errors).toEqual([])
  })
}

test('link lookup failure invalidates the previous selection and recovery requires a fresh choice', async ({
  page,
}) => {
  const state = await fixture(page)
  await page.route('**/api/collections?**', (route) => {
    const q = new URL(route.request().url()).searchParams.get('q')
    return q === 'broken'
      ? route.fulfill(json({ error: 'Lookup unavailable' }, 503))
      : route.fallback()
  })
  await page.goto(`/teams/${team}?view=space`)
  await page
    .getByRole('button', { name: 'Link existing collection', exact: true })
    .click()
  const dialog = page.getByRole('dialog'),
    confirm = dialog.getByRole('button', {
      name: 'Link collection',
      exact: true,
    })
  await dialog
    .getByRole('radio', { name: 'Collection 999', exact: false })
    .check()
  await expect(confirm).toBeEnabled()
  await dialog.getByLabel('Search collections').fill('broken')
  await expect(dialog.getByRole('alert')).toContainText('Lookup unavailable')
  await expect(dialog.getByRole('radio')).toHaveCount(0)
  await expect(confirm).toBeDisabled()
  expect(state.writes).toHaveLength(0)
  await dialog.getByLabel('Search collections').fill('Collection 999')
  await expect(
    dialog.getByRole('radio', { name: 'Collection 999', exact: false }),
  ).toBeVisible()
  await expect(confirm).toBeDisabled()
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await dialog
    .getByRole('radio', { name: 'Collection 999', exact: false })
    .check()
  await confirm.click()
  await expect(dialog).toHaveCount(0)
  expect(
    state.writes.filter((row) => row.path.endsWith('/space/links')),
  ).toHaveLength(1)
})

test('global collection results expose result 21 and reset pagination with a new query', async ({
  page,
}) => {
  await fixture(page)
  await page.route('**/api/search?**', (route) => {
    const params = new URL(route.request().url()).searchParams
    if (params.get('backends') !== 'collections') return route.fallback()
    const offset = Number(params.get('offset') || 0),
      total = params.get('q') === 'next-query' ? 1 : 21
    const collections = Array.from(
      { length: Math.min(20, Math.max(0, total - offset)) },
      (_, i) => row(offset + i + 1),
    )
    return route.fulfill(
      json({
        collections,
        meta: {
          collection_pagination: {
            total_count: total,
            has_more: offset + 20 < total,
          },
        },
      }),
    )
  })
  await page.goto('/search')
  const search = page.getByPlaceholder('Press Enter to search')
  await search.fill('collection')
  await search.press('Enter')
  const matches = page.getByRole('region', {
    name: 'Matching collections',
    exact: true,
  })
  await expect(matches.getByRole('heading', { level: 2 })).toHaveText('Collections (21)')
  await matches
    .getByRole('button', { name: 'Next collections', exact: true })
    .click()
  await expect(
    matches.getByRole('button', { name: 'Collection 21', exact: false }),
  ).toBeVisible()
  await expect(
    matches.getByRole('button', { name: 'Next collections', exact: true }),
  ).toBeDisabled()
  await matches
    .getByRole('button', { name: 'Previous collections', exact: true })
    .click()
  await expect(
    matches.getByRole('button', { name: 'Team playbook', exact: false }),
  ).toBeVisible()
  await matches
    .getByRole('button', { name: 'Next collections', exact: true })
    .click()
  await search.fill('next-query')
  await search.press('Enter')
  await expect(matches.getByRole('heading', { level: 2 })).toHaveText('Collections (1)')
  await expect(
    matches.getByRole('button', { name: 'Team playbook', exact: false }),
  ).toBeVisible()
  await expect(matches.getByRole('navigation')).toHaveCount(0)
})

test('an older API cannot display global results as scoped Team Space matches', async ({
  page,
}) => {
  await fixture(page)
  await page.route('**/api/search?**', (route) =>
    route.fulfill(
      json({
        collections: [],
        memories: [{ id: memoryId(99), title: 'Global leak' }],
        meta: {},
      }),
    ),
  )
  await page.goto(`/teams/${team}?view=space&space_q=search`)
  await expect(page.getByRole('alert')).toContainText(
    'Restart the API and retry',
  )
  await expect(page.getByText('Global leak', { exact: true })).toHaveCount(0)
})
