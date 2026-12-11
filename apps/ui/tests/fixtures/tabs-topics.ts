import { expect, type Page } from '@playwright/test'
export interface TopicRow {
  id: string
  name: string
  parent_id: string | null
  position: number
  page_count: number
}
export async function topicFixture(page: Page) {
  const state = {
    topics: [
      { id: '1', name: 'Work', parent_id: null, position: 0, page_count: 0 },
      { id: '2', name: 'Child', parent_id: '1', position: 0, page_count: 0 },
      { id: '3', name: 'Home', parent_id: null, position: 1, page_count: 0 },
      { id: '4', name: 'Leaf', parent_id: null, position: 2, page_count: 0 },
    ] as TopicRow[],
    writes: [] as { path: string; method: string; body: any }[],
    topicReads: 0,
    failMembership: 0,
    failSave: 0,
    failCycle: 0,
    failDelete: 0,
    delay: 0,
    next: 10,
    memberships: [] as string[],
  }
  const tab = {
    page_id: '100',
    state_id: '200',
    tab_id: '7',
    title: 'Topic fixture page',
    url: 'https://example.com/topics',
    host: 'example.com',
    window_position: 1,
    tab_position: 1,
    selected: true,
  }
  await page.route('**/api/browser-tabs/**', async (route) => {
    const req = route.request(),
      url = new URL(req.url()),
      path = url.pathname.split('/browser-tabs')[1],
      method = req.method(),
      body = req.postDataJSON()
    const write = !['GET', 'HEAD', 'OPTIONS'].includes(method)
    if (write) {
      state.writes.push({ path, method, body })
      if (state.delay) await new Promise((r) => setTimeout(r, state.delay))
    }
    const json = (data: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(data),
      })
    if (path === '/machines')
      return json({
        current: 'Fixture Mac',
        machines: [{ machine: 'Fixture Mac' }],
      })
    if (path === '/schedule') return json({ schedule: null })
    if (path === '/latest')
      return json({
        id: 'capture',
        observed_at: '2026-12-04T12:00:00Z',
        outcome: 'ok',
        latest_attempt: { outcome: 'ok' },
        tabs: [
          {
            ...tab,
            topics: state.topics
              .filter((t) => state.memberships.includes(t.id))
              .map((t) => ({ id: t.id, name: t.name })),
          },
        ],
      })
    if (path === '/parking') return json({ batch: null, earlier: [] })
    if (path === '/search')
      return json({ results: [], counts: {}, truncated: false })
    if (path === '/topics' && method === 'GET') {
      state.topicReads++
      return json({
        topics: state.topics.map((t) => ({
          ...t,
          page_count: state.memberships.includes(t.id) ? 1 : 0,
        })),
      })
    }
    if (path.startsWith('/topics/') && path.endsWith('/pages'))
      return json({ pages: [], truncated: false })
    if (path === '/topics' && method === 'POST') {
      if (state.failCycle-- > 0)
        return json(
          { error: 'A topic cannot contain itself or its descendants.' },
          409,
        )
      if (state.failSave-- > 0)
        return json(
          {
            error:
              'A topic with this name already exists. Refresh or choose another name.',
          },
          409,
        )
      if (
        !body.name?.trim() ||
        body.name.trim().length > 120 ||
        !Number.isInteger(body.position) ||
        body.position < 0
      )
        return json({ error: 'Invalid topic name or position.' }, 400)
      if (
        state.topics.some(
          (t) =>
            t.id !== body.id &&
            t.parent_id === body.parent_id &&
            t.name.toLowerCase() === body.name.trim().toLowerCase(),
        )
      )
        return json({ error: 'A topic with this name already exists.' }, 409)
      let parent = state.topics.find((t) => t.id === body.parent_id)
      const seen = new Set<string>()
      while (parent && !seen.has(parent.id)) {
        if (parent.id === body.id)
          return json(
            { error: 'A topic cannot contain itself or its descendants.' },
            409,
          )
        seen.add(parent.id)
        parent = state.topics.find((t) => t.id === parent!.parent_id)
      }
      const existing = state.topics.find((t) => t.id === body.id),
        saved = {
          ...body,
          id: existing?.id || String(state.next++),
          name: body.name.trim(),
          page_count: 0,
        }
      if (existing) Object.assign(existing, saved)
      else state.topics.push(saved)
      return json(saved)
    }
    if (path === '/membership') {
      if (state.failMembership-- > 0)
        return json(
          {
            error:
              'Assignment temporarily unavailable. Retry adding this page.',
          },
          503,
        )
      if (!state.topics.some((t) => t.id === body.topic_id))
        return json({ error: 'Topic no longer exists.' }, 404)
      state.memberships = body.remove
        ? state.memberships.filter((id) => id !== body.topic_id)
        : [...new Set([...state.memberships, body.topic_id])]
      return json({ saved: true })
    }
    if (path.startsWith('/topics/') && method === 'DELETE') {
      const id = path.split('/').at(-1)!
      if (state.failDelete-- > 0)
        return json(
          { error: 'Delete temporarily unavailable. Try again.' },
          503,
        )
      if (state.topics.some((t) => t.parent_id === id))
        return json({ error: 'Move or remove child topics first.' }, 409)
      state.topics = state.topics.filter((t) => t.id !== id)
      state.memberships = state.memberships.filter((member) => member !== id)
      return json({ deleted: true })
    }
    return json({})
  })
  await page.goto('/tabs')
  await expect(page.getByRole('button', { name: 'Capture now' })).toBeEnabled()
  return state
}
