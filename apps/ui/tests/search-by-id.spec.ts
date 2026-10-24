import { test, expect } from '@playwright/test'
import { expectNoVisibleErrors, resolveApiBase, retryOn429 } from './utils/test-helpers'

/**
 * Exercises "search by ID": a single bare UUID typed into the search box is
 * resolved to a memory, project, or collection (in that order) and rendered as
 * a clickable card — no auto-navigation. Multiple UUIDs stay memory-only.
 *
 * Covers both the Search page (/search) and the Project page (/projects/:id).
 *
 * Note: the Search page keeps a connection open (notifications/polling) so
 * `networkidle` never settles — these tests wait on concrete elements instead.
 */
test.describe.configure({ mode: 'serial' })
test.describe('Search by ID (memory / project / collection)', () => {
  let apiBase = ''
  let projectId = ''
  let projectHandle = ''
  let collectionId = ''
  const memoryIds: string[] = []
  const suffix = Date.now().toString(36)
  const storedExternalUrl = `https://docs.google.com/document/d/${suffix}/edit?tab=t.abc`
  const externalUrl = `https://docs.google.com/document/d/${suffix}/edit?usp=sharing`
  const BOGUS_UUID = '00000000-0000-7000-8000-000000000000'

  // A real synced session to exercise session-by-id / nickname lookup. Sessions
  // can't be created via the API (they come from synced JSONL), so we discover
  // one in beforeAll and skip the session tests if the DB has none.
  let sessionDbId = ''
  let sessionNickname = ''
  // Subagent transcripts are named `agent-<hex>` rather than a UUID. The id box
  // must accept that shape; it is discovered rather than created for the same
  // reason as above (sessions come from synced JSONL, not the API).
  let agentSessionId = ''

  test.beforeAll(async ({ request }) => {
    apiBase = await resolveApiBase(request)

    projectHandle = `search-id-${suffix}`
    const projRes = await retryOn429(() =>
      request.post(`${apiBase}/projects`, {
        data: { handle: projectHandle, name: `Search By Id Test ${suffix}` },
      })
    )
    const projData = await projRes.json()
    projectId = projData.project?.id
    if (!projectId) throw new Error(`Failed to create project: ${JSON.stringify(projData)}`)

    const memories = [
      { handle: `first-mem-${suffix}`, title: 'First search-id memory', type: 'user-note' },
      { handle: `second-mem-${suffix}`, title: 'Second search-id memory', type: 'decision' },
    ]
    for (const [index, mem] of memories.entries()) {
      const res = await retryOn429(() =>
        request.post(`${apiBase}/projects/${projectId}/memories`, {
          data: {
            ...mem,
            content: `Content for ${mem.title}`,
            ...(index === 0 ? { metadata: { 'external-source-url': storedExternalUrl } } : {}),
          },
        })
      )
      const data = await res.json()
      if (!data.memory?.id) throw new Error(`Failed to create memory: ${JSON.stringify(data)}`)
      memoryIds.push(data.memory.id)
    }

    const colRes = await retryOn429(() =>
      request.post(`${apiBase}/projects/${projectId}/collections`, {
        data: { handle: `search-id-col-${suffix}`, name: 'Search Id Collection', view_mode: 'list' },
      })
    )
    const colData = await colRes.json()
    collectionId = colData.collection?.id
    if (!collectionId) throw new Error(`Failed to create collection: ${JSON.stringify(colData)}`)

    // Discover a real session (with a nickname) for the session-lookup tests.
    const sessRes = await retryOn429(() =>
      request.get(`${apiBase}/sessions?limit=20&sort=updated_at&order=desc`)
    )
    if (sessRes.ok()) {
      const sessData = await sessRes.json()
      const withNick = (sessData.sessions || []).find((s: any) => s.nickname)
      if (withNick) {
        sessionDbId = withNick.id
        sessionNickname = withNick.nickname
      }
    }

    const agentRes = await retryOn429(() =>
      request.get(`${apiBase}/sessions?session_id=agent-&limit=1`)
    )
    if (agentRes.ok()) {
      const agentData = await agentRes.json()
      const agentRow = (agentData.sessions || []).find((s: any) =>
        /^agent-[0-9a-f]+$/i.test(s.id)
      )
      if (agentRow) agentSessionId = agentRow.id
    }
  })

  test.afterAll(async ({ request }) => {
    if (!apiBase || !projectId) return
    if (collectionId) {
      await request.delete(`${apiBase}/projects/${projectId}/collections/${collectionId}`)
    }
    for (const id of memoryIds) {
      await request.delete(`${apiBase}/projects/${projectId}/memories/${id}`)
    }
    await request.delete(`${apiBase}/projects/${projectId}`)
  })

  // ---------- SEARCH PAGE ----------

  test('Scenario 1: single memory UUID shows a memory card', async ({ page }) => {
    await page.goto(`/search?q=${memoryIds[0]}`)

    await expect(page.locator(`[data-testid="memory-card--${memoryIds[0]}"]`)).toBeVisible()
    await expect(page.locator(`[data-testid^="project-result-card--"]`)).toHaveCount(0)
    await expect(page.locator(`[data-testid^="collection-result-card--"]`)).toHaveCount(0)
    await expectNoVisibleErrors(page)
  })

  test('Scenario 4: project UUID shows a project card and click navigates', async ({ page }) => {
    await page.goto(`/search?q=${projectId}`)

    const card = page.locator(`[data-testid="project-result-card--${projectId}"]`)
    await expect(card).toBeVisible()
    // It must not be rendered as a memory card.
    await expect(page.locator(`[data-testid="memory-card--${projectId}"]`)).toHaveCount(0)

    await card.click()
    await page.waitForURL(`**/projects/${projectId}`)
    await expectNoVisibleErrors(page)
  })

  test('Scenario 5: collection UUID shows a collection card and click navigates', async ({ page }) => {
    await page.goto(`/search?q=${collectionId}`)

    const card = page.locator(`[data-testid="collection-result-card--${collectionId}"]`)
    await expect(card).toBeVisible()

    await card.click()
    await page.waitForURL(`**/projects/${projectId}/collections/${collectionId}`)
    await expectNoVisibleErrors(page)
  })

  test('Scenario 6: unknown UUID shows no entity cards', async ({ page }) => {
    await page.goto(`/search?q=${BOGUS_UUID}`)

    // Wait for the search input to confirm the page is interactive, then assert absence.
    await expect(page.getByRole('textbox', { name: 'Search' })).toHaveValue(BOGUS_UUID)
    await expect(page.locator(`[data-testid^="memory-card--"]`)).toHaveCount(0)
    await expect(page.locator(`[data-testid^="project-result-card--"]`)).toHaveCount(0)
    await expect(page.locator(`[data-testid^="collection-result-card--"]`)).toHaveCount(0)
    await expectNoVisibleErrors(page)
  })

  test('Scenario 2/3: multiple UUIDs render memory cards only (no fallback)', async ({ page }) => {
    // One real memory + the project UUID (not a memory). No project card should appear.
    await page.goto(`/search?q=${memoryIds[0]},${projectId}`)

    await expect(page.locator(`[data-testid="memory-card--${memoryIds[0]}"]`)).toBeVisible()
    await expect(page.locator(`[data-testid^="project-result-card--"]`)).toHaveCount(0)
    await expect(page.locator(`[data-testid^="collection-result-card--"]`)).toHaveCount(0)
    await expectNoVisibleErrors(page)
  })

  // ---------- SHORT UUID PREFIX ----------
  // Agents often paste a truncated id (e.g. "019eac9b") instead of the full
  // UUID. The Memories tab resolves an 8+ hex-char prefix via the id_prefix
  // endpoint and renders the matching memory card(s).

  test('Short id prefix resolves to the matching memory card', async ({ page }) => {
    const prefix = memoryIds[0].slice(0, 8)
    await page.goto(`/search?q=${prefix}`)

    await expect(
      page.locator(`[data-testid="memory-card--${memoryIds[0]}"]`)
    ).toBeVisible()
    await expectNoVisibleErrors(page)
  })

  test('A prefix shorter than 8 chars does not hijack normal search', async ({ page }) => {
    // 4-char hex is below the prefix threshold — it must go through full-text
    // search, not id_prefix resolution. It should not surface our test memory
    // by id (its content does not contain this token).
    const shortToken = memoryIds[0].slice(0, 4)
    await page.goto(`/search?q=${shortToken}`)

    await expect(page.getByRole('textbox', { name: 'Search' })).toHaveValue(shortToken)
    await expect(
      page.locator(`[data-testid="memory-card--${memoryIds[0]}"]`)
    ).toHaveCount(0)
    await expectNoVisibleErrors(page)
  })

  test('External URL filter finds the linked memory', async ({ page }) => {
    await page.goto(`/search?external_url=${encodeURIComponent(externalUrl)}`)

    await expect(page.getByLabel('External URL')).toHaveValue(externalUrl)
    await expect(page.locator(`[data-testid="memory-card--${memoryIds[0]}"]`)).toBeVisible()
    await expect(page.locator(`[data-testid="memory-card--${memoryIds[1]}"]`)).toHaveCount(0)
    await expect(page.locator('[data-testid="filter-chip--externalUrl"]')).toContainText(externalUrl)
    await expectNoVisibleErrors(page)
  })

  // A session id is not always UUID-shaped. The id box gates on shape before any
  // lookup runs, so a rejected shape never reaches the resolver — the session is
  // simply reported as not found even though the API serves it.
  test('An agent-shaped session id resolves to a session card', async ({ page }) => {
    test.skip(!agentSessionId, 'No agent-shaped session in the database')

    await page.goto(`/search?q=${agentSessionId}`)
    await expect(page.getByRole('textbox', { name: 'Search' })).toHaveValue(agentSessionId)

    await expect(page.locator('[data-testid^="session-result-card--"]')).toHaveCount(1)
    await expectNoVisibleErrors(page)
  })

  // The shape gate exists to stop ordinary search terms being treated as ids.
  // Widening it for `agent-<hex>` must not widen it to the bare word.
  //
  // Asserted on the id-mode banner, NOT on an absence of session cards: an
  // over-broad pattern makes "agent" an id that resolves to nothing, which also
  // renders zero cards. Only the banner separates "searched normally" from
  // "id lookup ran and missed".
  test('The word "agent" still runs a normal search rather than an id lookup', async ({ page }) => {
    await page.goto('/search?q=agent')

    await expect(page.getByRole('textbox', { name: 'Search' })).toHaveValue('agent')
    await expect(page.getByText(/Looking up \d+ ID/)).toHaveCount(0)
    await expect(page.locator('[data-testid^="session-result-card--"]')).toHaveCount(0)
    await expectNoVisibleErrors(page)
  })

  // ---------- PROJECT PAGE ----------
  // ProjectPage search is driven by the search input (not a URL query param),
  // so these scenarios type the UUID into the box.

  test('Scenario 7: memory UUID on a project page shows a memory card', async ({ page }) => {
    await page.goto(`/projects/${projectId}`)
    await page.getByRole('textbox', { name: 'Search' }).fill(memoryIds[1])

    await expect(page.locator(`[data-testid="memory-card--${memoryIds[1]}"]`)).toBeVisible()
    await expectNoVisibleErrors(page)
  })

  test('Scenario 9: collection UUID on a project page shows a collection card', async ({ page }) => {
    await page.goto(`/projects/${projectId}`)
    await page.getByRole('textbox', { name: 'Search' }).fill(collectionId)

    const card = page.locator(`[data-testid="collection-result-card--${collectionId}"]`)
    await expect(card).toBeVisible()

    await card.click()
    await page.waitForURL(`**/projects/${projectId}/collections/${collectionId}`)
    await expectNoVisibleErrors(page)
  })

  // ---------- SESSIONS COLLECTION ----------
  // The search box is submit-on-Enter, so driving via the URL ?q= param is the
  // post-Enter equivalent. A full session UUID or a nickname surfaces session
  // cards; clicking a card opens /sessions/:dbId.

  test('Session file UUID surfaces a session card and click navigates', async ({ page }) => {
    test.skip(!sessionDbId, 'no synced session available in this DB')
    await page.goto(`/search?q=${sessionDbId}&collection=sessions`)

    const card = page.locator(`[data-testid="session-result-card--${sessionDbId}"]`)
    await expect(card).toBeVisible()

    await card.click()
    await page.waitForURL(`**/sessions/${sessionDbId}**`)
    await expectNoVisibleErrors(page)
  })

  test('A session id from the list surfaces a session card', async ({ page }) => {
    // One identifier now: the id in the UI, the session URL and the JSONL
    // filename are the same value, so this and the lookup above are the same id.
    test.skip(!sessionDbId, 'no synced session available in this DB')
    await page.goto(`/search?q=${sessionDbId}&collection=sessions`)

    await expect(page.locator(`[data-testid="session-result-card--${sessionDbId}"]`)).toBeVisible()
    await expectNoVisibleErrors(page)
  })

  test('Session nickname surfaces a session card', async ({ page }) => {
    test.skip(!sessionNickname, 'no synced session with a nickname in this DB')
    await page.goto(`/search?q=${encodeURIComponent(sessionNickname)}&collection=sessions`)

    // The matching session for this nickname must appear as a session card.
    await expect(page.locator(`[data-testid="session-result-card--${sessionDbId}"]`)).toBeVisible()
    await expectNoVisibleErrors(page)
  })

  // ---------- TAB INDEPENDENCE (whatIsIt) ----------
  // A UUID resolves to its entity regardless of the active collection tab.

  test('Session UUID resolves on the Memories tab (tab-independent)', async ({ page }) => {
    test.skip(!sessionDbId, 'no synced session available in this DB')
    // collection=memories (default) but the id is a session.
    await page.goto(`/search?q=${sessionDbId}&collection=memories`)

    await expect(page.locator(`[data-testid="session-result-card--${sessionDbId}"]`)).toBeVisible()
    await expectNoVisibleErrors(page)
  })

  test('Project UUID resolves on the Sessions tab (tab-independent)', async ({ page }) => {
    // collection=sessions but the id is a project.
    await page.goto(`/search?q=${projectId}&collection=sessions`)

    await expect(page.locator(`[data-testid="project-result-card--${projectId}"]`)).toBeVisible()
    await expectNoVisibleErrors(page)
  })

  test('Collection UUID resolves on the Sessions tab (tab-independent)', async ({ page }) => {
    await page.goto(`/search?q=${collectionId}&collection=sessions`)

    await expect(page.locator(`[data-testid="collection-result-card--${collectionId}"]`)).toBeVisible()
    await expectNoVisibleErrors(page)
  })
})
