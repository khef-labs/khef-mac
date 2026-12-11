import { expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'

const sessionId = '00000000-0000-7000-8000-ac7a755e650f'
const chunkId = '5158e674-1227-4e17-ab3a-000000000005'
const url = 'https://tickets.test/ORG-2076'
const content = `Assistant: 😀 First ${url}.\nThen [second visible label](${url}) and [third visible label](${url}).`
const offsets = [
  content.indexOf(url),
  content.indexOf(url, content.indexOf(url) + 1),
  content.lastIndexOf(url),
]
const href = (offset: number) =>
  `/sessions/${sessionId}?${new URLSearchParams({
    mention_chunk: chunkId,
    mention_revision: createHash('sha256').update(content).digest('hex'),
    mention_offset: String(offset),
    mention_url: url,
  })}`
const json = (body: unknown) => ({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(body),
})

test.beforeEach(async ({ page }) => {
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/sse')) return route.abort()
    if (path.includes('/settings')) return route.fulfill(json({ settings: {} }))
    if (path.endsWith('/projects')) return route.fulfill(json({ projects: [] }))
    if (path.endsWith('/memory-types'))
      return route.fulfill(json({ types: [] }))
    if (path.endsWith('/kdag/backends'))
      return route.fulfill(json({ backends: [] }))
    if (path.endsWith('/active-sessions'))
      return route.fulfill(json({ sessions: [] }))
    if (path.endsWith('/summary'))
      return route.fulfill(
        json({
          summary: null,
          snapshots: [],
          job: null,
          batches: { total: 0, new: 0 },
        }),
      )
    if (path.endsWith(`/sessions/${sessionId}`))
      return route.fulfill(
        json({
          session: {
            id: sessionId,
            nickname: 'urlfixture',
            message_count: 1,
            started_at: '2026-12-10T12:00:00Z',
            project: {
              id: '00000000-0000-7000-8000-d8e010a2a2c0',
              handle: 'khef',
              display_name: 'Khef',
              name: 'khef',
            },
            assistant: { handle: 'codex-cli', name: 'Codex CLI' },
            file_path: `/tmp/${sessionId}.jsonl`,
            status: 'ended',
          },
          chunks: [{ id: chunkId, chunk_index: 5, message_count: 1, content }],
        }),
      )
    if (path.endsWith('/search'))
      return route.fulfill(
        json({
          sessions: [
            {
              id: sessionId,
              title: 'URL discussion',
              project_handle: 'khef',
              project_display_name: 'Khef',
              updated_at: '2026-12-10T12:00:00Z',
              evidence: ['Mentioned in session'],
              mentions: offsets.map((offset, i) => ({
                raw_url: url,
                evidence: 'Mentioned in session',
                excerpt: `Passage ${i + 1}`,
                href: href(offset),
              })),
            },
          ],
          memories: [],
          meta: {
            mode: 'url',
            indexing_pending: false,
            totals: { sessions: 1, memories: 0 },
            offset: 0,
            limit: 20,
          },
        }),
      )
    return route.fulfill(
      json({
        budget: null,
        memory: null,
        memories: [],
        projects: [],
        types: [],
        sessions: [],
        items: [],
        assistants: [],
        questions: [],
      }),
    )
  })
})

test('paste URL into search and jump to second rendered mention with a different Markdown label', async ({
  page,
}) => {
  await page.goto('/search')
  const search = page.getByPlaceholder('Press Enter to search')
  await search.fill(url)
  await search.press('Enter')
  await expect(
    page.getByRole('heading', { name: 'Sessions (1)' }),
  ).toBeVisible()
  await expect(page.getByRole('article')).toHaveCount(1)
  await page
    .getByRole('link', {
      name: 'Mentioned in session · Mention 2',
      exact: true,
    })
    .click()
  const target = page.locator('a[data-url-mention-target]')
  await expect(target).toHaveText('second visible label')
  await expect(target).toBeInViewport()
  await expect(target).toBeFocused()
  await expect(page.locator('[data-url-mention-target]')).toHaveCount(1)
  await page.evaluate(
    (next) => history.pushState(null, '', next),
    href(offsets[2]),
  )
  await page.evaluate(() => window.dispatchEvent(new PopStateEvent('popstate')))
  await expect(page).toHaveURL(new RegExp('mention_offset=' + offsets[2]))
  await expect(target).toHaveText('third visible label')
})

test('a stale passage reports its changed location instead of claiming a match', async ({
  page,
}) => {
  await page.goto(href(999999))
  await expect(
    page.getByText('This stored passage has changed.', { exact: false }),
  ).toBeVisible()
  await expect(page.locator('[data-url-mention-target]')).toHaveCount(0)
})

for (const suffix of ['0', '?view=other', '#different']) {
  test(`a URL changed by ${suffix} at the same offset cannot satisfy an old passage link`, async ({
    page,
  }) => {
    await page.route(`**/api/sessions/${sessionId}?*`, (route) =>
      route.fulfill(
        json({
          session: {
            id: sessionId,
            nickname: 'urlfixture',
            message_count: 1,
            assistant: { handle: 'codex-cli', name: 'Codex CLI' },
            file_path: `/tmp/${sessionId}.jsonl`,
            status: 'ended',
          },
          chunks: [
            {
              id: chunkId,
              chunk_index: 5,
              message_count: 1,
              content: content.replaceAll(url, url + suffix),
            },
          ],
        }),
      ),
    )
    await page.goto(href(offsets[0]))
    await expect(
      page.getByText('This stored passage has changed.', { exact: false }),
    ).toBeVisible()
    await expect(page.locator('[data-url-mention-target]')).toHaveCount(0)
  })
}

test('an incomplete empty lookup is visibly pending', async ({ page }) => {
  await page.route('**/api/search?*', (route) =>
    route.fulfill(
      json({
        sessions: [],
        memories: [],
        meta: {
          mode: 'url',
          indexing_pending: true,
          totals: { sessions: 0, memories: 0 },
          offset: 0,
          limit: 20,
        },
      }),
    ),
  )
  await page.goto(`/search?q=${encodeURIComponent(url)}`)
  await expect(
    page.getByText('Indexing is still in progress;', { exact: false }),
  ).toBeVisible()
  await expect(
    page.getByText('No matches indexed yet.', { exact: true }),
  ).toBeVisible()
})

test('missing browser digest support fails closed without throwing', async ({
  page,
}) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.addInitScript(() =>
    Object.defineProperty(globalThis.crypto, 'subtle', { value: undefined }),
  )
  await page.goto(href(offsets[0]))
  await expect(
    page.getByText('This browser cannot verify the stored passage.', {
      exact: false,
    }),
  ).toBeVisible()
  await expect(page.locator('[data-url-mention-target]')).toHaveCount(0)
  expect(errors).toEqual([])
})

test('a completed empty lookup states there are no matching mentions', async ({
  page,
}) => {
  await page.route('**/api/search?*', (route) =>
    route.fulfill(
      json({
        sessions: [],
        memories: [],
        meta: {
          mode: 'url',
          indexing_pending: false,
          totals: { sessions: 0, memories: 0 },
          offset: 0,
          limit: 20,
        },
      }),
    ),
  )
  await page.goto(`/search?q=${encodeURIComponent(url)}`)
  await expect(
    page.getByText('No matching URL mentions in the selected projects.', {
      exact: true,
    }),
  ).toBeVisible()
  await expect(
    page.getByText('Indexing is still in progress;', { exact: false }),
  ).toHaveCount(0)
})

test('a stored tool result opens its exact URL passage even with tools initially hidden', async ({
  page,
}) => {
  const toolContent = `[Tool Result: Fetch] 😀 stored result ${url}`
  await page.route(`**/api/sessions/${sessionId}?*`, (route) =>
    route.fulfill(
      json({
        session: {
          id: sessionId,
          nickname: 'toolfixture',
          message_count: 1,
          assistant: { handle: 'codex-cli', name: 'Codex CLI' },
          file_path: `/tmp/${sessionId}.jsonl`,
          status: 'ended',
        },
        chunks: [
          {
            id: chunkId,
            chunk_index: 0,
            message_count: 1,
            content: toolContent,
          },
        ],
      }),
    ),
  )
  const query = new URLSearchParams({
    mention_chunk: chunkId,
    mention_url: url,
    mention_offset: String(toolContent.indexOf(url)),
    mention_revision: createHash('sha256').update(toolContent).digest('hex'),
  })
  await page.goto(`/sessions/${sessionId}?${query}`)
  const target = page.locator('mark[data-url-mention-target]')
  await expect(target).toHaveText(url)
  await expect(target).toBeInViewport()
  await expect(target).toBeFocused()
})
