import { test, expect } from '@playwright/test'
import { expectNoVisibleErrors, resolveApiBase } from './utils/test-helpers'

// Note: /sessions keeps live/polling connections open, so networkidle never
// settles — wait on concrete selectors instead of load state.

test.describe('Sessions list redesign', () => {
  test('Updated follows transcript timestamps instead of heartbeat or session start', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-12-12T12:00:00Z'))
    await page.route('**/api/sse*', route => route.abort())
    await page.route('**/api/sessions/summary-actions', route => route.fulfill({ json: { actions: [] } }))
    await page.route('**/api/sessions/counts', route => route.fulfill({ json: { counts: [
      { assistant_handle: 'codex-cli', assistant_name: 'Codex', total: 4, active: 2 },
    ] } }))
    let polls = 0
    await page.route('**/api/active-sessions*', route => {
      polls++
      return route.fulfill({ json: { sessions: [
        { id: 'idle-active', nickname: 'idle', last_seen_at: new Date().toISOString(), updated_at: new Date().toISOString(),
          transcript: { message_count: 10, started_at: '2026-12-01T00:00:00Z', ended_at: '2026-12-12T09:00:00Z' } },
        { id: 'unsynced-active', nickname: 'unsynced', last_seen_at: new Date().toISOString(), transcript: null },
      ] } })
    })
    await page.route(/\/api\/sessions\?/, route => {
      expect(new URL(route.request().url()).searchParams.get('sort')).toBe('ended_at')
      return route.fulfill({ json: { sessions: [
        { id: 'newly-started', nickname: 'newer-start', message_count: 2, project: { name: 'Test', handle: 'test' },
          started_at: '2026-12-11T00:00:00Z', ended_at: '2026-12-11T06:00:00Z', updated_at: '2026-12-12T12:00:00Z' },
        { id: 'older-start', nickname: 'older-start', message_count: 2, project: { name: 'Test', handle: 'test' },
          started_at: '2026-12-01T00:00:00Z', ended_at: '2026-12-12T10:00:00Z', updated_at: '2026-12-12T12:00:00Z' },
      ], pagination: { total: 2, limit: 100, offset: 0 } } })
    })
    await page.goto('/sessions?assistant=codex-cli')
    const updated = page.getByTestId('active-session--idle-active').getByTestId('session-row--updated')
    await expect(updated).toHaveText('3h ago')
    await expect(updated).toHaveAttribute('datetime', '2026-12-12T09:00:00Z')
    await expect(page.getByTestId('active-session--unsynced-active').getByTestId('session-row--updated')).toHaveText('—')
    await expect(page.getByTestId('session-card--older-start').getByTestId('session-row--updated')).toHaveText('2h ago')
    await expect(page.getByTestId('session-card--newly-started').getByTestId('session-row--updated')).toHaveText('1d ago')
    await expect(page.locator('[data-testid^="session-card--"]').first()).toHaveAttribute('data-testid', 'session-card--older-start')
    await page.reload()
    await expect.poll(() => polls).toBeGreaterThan(1)
    await expect(updated).toHaveText('3h ago')
  })
  for (const assistant of ['codex-cli','claude-code']) {
    test(`shows latest model and effort for active and recent ${assistant} sessions`, async ({page}) => {
      const model = assistant === 'codex-cli' ? 'gpt-6.1-sol' : 'claude-opus-5-5'
      await page.route('**/api/sse*',route=>route.abort())
      await page.route('**/api/sessions/summary-actions',route=>route.fulfill({json:{actions:[]}}))
      await page.route('**/api/sessions/counts',route=>route.fulfill({json:{counts:[{assistant_handle:assistant,assistant_name:assistant,total:2,active:1}]}}))
      await page.route('**/api/active-sessions*',route=>route.fulfill({json:{sessions:[{
            id:'settings-active',nickname:'active-settings',led_teams:[{id:'team-search',name:'Search & Discovery'},{id:'team-build',name:'Build'}],project:{id:'settings-project',name:'settings-internal',display_name:'Application Settings',handle:'settings'},
        transcript:{current_model:model,reasoning_effort:'medium',model:'old-model',context_window_tokens:100,message_count:5},
      }]}}))
      await page.route(/\/api\/sessions\?/,route=>route.fulfill({json:{sessions:[{
            id:'settings-recent',nickname:'recent-settings',led_teams:[{id:'team-editor',name:'Editorial'},{id:'team-apps',name:'App Resources'},{id:'team-fraud',name:'Fraud'}],project:{id:'settings-project',name:'settings-internal',display_name:'Application Settings',handle:'settings'},
        current_model:model,reasoning_effort:'high',model:'old-model',message_count:5,started_at:'2026-11-20T00:00:00Z',updated_at:'2026-11-20T00:00:00Z',
      },{
        id:'settings-unknown',nickname:'unknown-settings',current_model:null,reasoning_effort:null,model:'historical-model',
        message_count:5,started_at:'2026-11-20T00:00:00Z',updated_at:'2026-11-20T00:00:00Z',
      }],pagination:{total:2,limit:100,offset:0}}}))
      await page.goto(`/sessions?assistant=${assistant}`)
      await expect(page.getByTestId('active-session--settings-active')).toContainText(`${model} · medium`)
        await expect(page.getByTestId('active-session--settings-active').getByRole('group', {name:'Leads: Search & Discovery, Build',exact:true})).toBeVisible()
        await expect(page.getByTestId('session-card--settings-recent').getByRole('group', {name:'Leads: Editorial, App Resources, Fraud',exact:true})).toBeVisible()
        await expect(page.getByTestId('session-card--settings-unknown').getByRole('group', {name:/^Leads:/})).toHaveCount(0)
        const recent = page.getByTestId('session-card--settings-recent'), tags=recent.getByRole('group', {name:'Leads: Editorial, App Resources, Fraud',exact:true})
        await expect(tags).toHaveAttribute('title','Leads: Editorial, App Resources, Fraud')
        await expect(tags).toContainText('+2')
        await expect(tags.getByText('App Resources',{exact:true})).toHaveCount(0)
        await expect(tags.getByText('Fraud',{exact:true})).toHaveCount(0)
        const nickname=await recent.getByText('recent-settings',{exact:true}).boundingBox(), chip=await tags.boundingBox(), modelLabel=await recent.getByText(`${model} · high`,{exact:true}).boundingBox()
        expect(nickname&&chip&&modelLabel).toBeTruthy()
        expect(Math.abs((nickname!.y+nickname!.height/2)-(chip!.y+chip!.height/2))).toBeLessThan(2)
        expect(chip!.y+chip!.height).toBeLessThanOrEqual(modelLabel!.y)
        if(assistant==='codex-cli')await page.screenshot({path:'../../shadow/sessions-lead-tags.png'})
        await expect(page.getByTestId('active-session--settings-active')).toContainText('Application Settings')
        await expect(page.locator('a[href="/sessions/settings-recent"]')).toContainText('Application Settings')
      await expect(page.getByText(`${model} · high`,{exact:true})).toBeVisible()
      await expect(page.getByText('· · ·',{exact:true})).toBeVisible()
      await expect(page.getByText('old-model',{exact:true})).toHaveCount(0)
    })
  }

  test('shows saved summary status for active sessions outside the recent page', async ({ page }) => {
    await page.route('**/api/sse*', route => route.abort())
    await page.route('**/api/sessions/summary-actions', route => route.fulfill({ json: { actions: [] } }))
    await page.route('**/api/sessions/counts', route => route.fulfill({ json: { counts: [
      { assistant_handle: 'codex-cli', assistant_name: 'Codex', total: 1, active: 1 },
    ] } }))
    await page.route('**/api/active-sessions*', route => route.fulfill({ json: { sessions: [
      { id: 'active-one', nickname: 'Rafa', summary_updated_at: '2026-11-16T14:36:10Z' },
    ] } }))
    await page.route(/\/api\/sessions\?/, route => route.fulfill({ json: { sessions: [], pagination: { total: 0, limit: 100, offset: 0 } } }))
    await page.goto('/sessions?assistant=codex-cli')
    await expect(page.getByTestId('active-session--active-one').getByTestId('session-row--summary-status')).toHaveText('Summarized')
  })

  test('persists tab order and uses the first tab as the default', async ({ page }) => {
    let order = '[]'
    await page.route('**/api/settings', async route => {
      if (route.request().method() === 'PATCH') {
        order = route.request().postDataJSON()['sessions.assistantTabOrder']
      }
      await route.fulfill({ json: { settings: { 'sessions.assistantTabOrder': order }, metadata: {} } })
    })
    await page.route('**/api/sse*', route => route.abort())
    await page.route('**/api/sessions/counts', route => route.fulfill({ json: { counts: [
      { assistant_handle: 'claude-code', assistant_name: 'Claude', total: 1, active: 0 },
      { assistant_handle: 'codex-cli', assistant_name: 'Codex', total: 1, active: 0 },
      { assistant_handle: 'grok', assistant_name: 'Grok', total: 0, active: 0 },
    ] } }))
    await page.route('**/api/active-sessions*', route => route.fulfill({ json: { sessions: [] } }))
    await page.route(/\/api\/sessions\?/, route => route.fulfill({ json: { sessions: [], pagination: { total: 0, limit: 100, offset: 0 } } }))
    await page.goto('/sessions')
    await page.getByRole('tab', { name: 'Codex' }).dragTo(page.getByRole('tab', { name: 'Claude' }))
    await expect.poll(() => order).toBe('["codex-cli","claude-code","grok"]')
    await page.reload()
    await expect(page.getByRole('tab', { name: 'Codex' })).toHaveAttribute('aria-selected', 'true')
    // Dropping beyond the last tab should move the first tab to the end.
    const source = await page.getByRole('tab', { name: 'Codex' }).boundingBox()
    const last = await page.getByRole('tab', { name: 'Grok' }).boundingBox()
    expect(source).not.toBeNull()
    expect(last).not.toBeNull()
    await page.mouse.move(source!.x + source!.width / 2, source!.y + source!.height / 2)
    await page.mouse.down()
    await page.mouse.move(last!.x + last!.width + 25, last!.y + last!.height / 2, { steps: 12 })
    await page.mouse.up()
    await expect.poll(() => order).toBe('["claude-code","grok","codex-cli"]')
    await page.reload()
    await expect(page.getByRole('tab', { name: 'Claude' })).toHaveAttribute('aria-selected', 'true')
    await page.goto('/sessions?assistant=grok')
    await expect(page.getByRole('tab', { name: 'Grok' })).toHaveAttribute('aria-selected', 'true')
  })

  test('unmounts the previous assistant list when switching tabs', async ({ page }) => {
    await page.route('**/api/sse*', route => route.abort())
    await page.route('**/api/sessions/counts', route => route.fulfill({ json: {
      counts: [
        { assistant_handle: 'claude-code', assistant_name: 'Claude Code', total: 1, active: 1 },
        { assistant_handle: 'codex-cli', assistant_name: 'Codex', total: 1, active: 1 },
      ],
    } }))
    await page.route('**/api/active-sessions*', route => {
      const assistant = new URL(route.request().url()).searchParams.get('assistant')
      return route.fulfill({ json: { sessions: [{ id: assistant, nickname: assistant }] } })
    })
    await page.route(/\/api\/sessions\?/, route => route.fulfill({ json: {
      sessions: [], pagination: { total: 0, limit: 100, offset: 0 },
    } }))

    await page.goto('/sessions?assistant=claude-code')
    await expect(page.getByTestId('active-session--claude-code')).toBeVisible()
    await page.getByRole('tab', { name: 'Codex' }).click()
    await expect(page.getByTestId('active-session--codex-cli')).toBeVisible()
    await expect(page.getByTestId('active-session--claude-code')).toHaveCount(0)
    await expect(page.locator('[class*="_tabPanel_"]')).toHaveCount(1)
  })

  for (const assistant of ['claude-code', 'codex-cli']) {
    test(`sorts active sessions by context descending for ${assistant}`, async ({ page }) => {
      const sessions = [
        { id: 'low', nickname: 'low', transcript: { context_window_tokens: 100_000 } },
        { id: 'unknown', nickname: 'unknown', transcript: null },
        { id: 'high', nickname: 'high', transcript: { context_window_tokens: 900_000 } },
        { id: 'middle', nickname: 'middle', transcript: { context_window_tokens: 500_000 } },
        { id: 'agent-hidden', nickname: 'agent-hidden', transcript: { context_window_tokens: 950_000 } },
      ]
      await page.route('**/api/sse*', route => route.abort())
      await page.route('**/api/sessions/counts', route => route.fulfill({ json: {
        counts: [{ assistant_handle: assistant, assistant_name: assistant, total: 5, active: 5 }],
      } }))
      await page.route('**/api/active-sessions*', route => route.fulfill({ json: { sessions } }))
      await page.route(/\/api\/sessions\?/, route => route.fulfill({ json: {
        sessions: [], pagination: { total: 0, limit: 100, offset: 0 },
      } }))
      await page.goto(`/sessions?assistant=${assistant}`)
      const rows = page.locator('[data-testid="sessions-section--active"] [data-testid^="active-session--"]')
      await expect(rows).toHaveCount(4)
      expect(await rows.evaluateAll(elements => elements.map(element => element.getAttribute('data-testid'))))
        .toEqual(['active-session--high', 'active-session--middle', 'active-session--low', 'active-session--unknown'])
      await page.getByTestId('sessions-section--hide-agents-filter').click()
      await expect(rows).toHaveCount(5)
      await expect(rows.first()).toHaveAttribute('data-testid', 'active-session--agent-hidden')
    })
  }

  test('collects active sessions and hides background agents and unnamed sessions by default', async ({ page, request }) => {
    const apiBase = await resolveApiBase(request)
    const [activeRes, sessionsRes] = await Promise.all([
      request.get(`${apiBase}/active-sessions?assistant=claude-code&status=active`),
      request.get(`${apiBase}/sessions?assistant=claude-code&limit=100&sort=started_at&order=desc`),
    ])
    const activeData = await activeRes.json()
    const sessionsData = await sessionsRes.json()
    const visibleActive = (activeData.sessions || []).filter((session: any) =>
      !!session.nickname && !/^agent-/i.test(session.nickname) && !/^agent-/i.test(session.id)
    )
    const agentSession = (sessionsData.sessions || []).find((session: any) =>
      /^agent-/i.test(session.nickname || '') || /^agent-/i.test(session.id)
    )
    const unnamedSession = (sessionsData.sessions || []).find((session: any) =>
      !session.nickname && !/^agent-/i.test(session.id)
    )

    await page.goto('/sessions?assistant=claude-code')
    await page.waitForSelector('[data-testid="sessions-section--hide-agents-filter"]', { timeout: 20000 })

    const hideAgents = page.locator('[data-testid="sessions-section--hide-agents-filter"]')
    await expect(hideAgents).toHaveAttribute('aria-pressed', 'true')

    if (visibleActive.length > 0) {
      const activeSection = page.locator('[data-testid="sessions-section--active"]')
      await expect(activeSection).toBeVisible()
      await expect(activeSection.locator('[data-testid^="active-session--"]')).toHaveCount(visibleActive.length)
    }

    if (agentSession) {
      const row = page.locator(`[data-testid="session-card--${agentSession.id}"]`)
      await expect(row).toHaveCount(0)
      await hideAgents.click()
      await page.locator('[data-testid="sessions-section--name-filter"]').fill(agentSession.nickname || agentSession.id)
      await expect(row).toBeVisible({ timeout: 15000 })
    }

    if (unnamedSession) {
      await page.locator('[data-testid="sessions-section--name-filter"]').fill('')
      if (await hideAgents.getAttribute('aria-pressed') === 'false') await hideAgents.click()
      await expect(page.locator(`[data-testid="session-card--${unnamedSession.id}"]`)).toHaveCount(0)
    }

    await expectNoVisibleErrors(page)
  })

  test('renders the single control row and column header', async ({ page }) => {
    await page.goto('/sessions')
    await page.waitForSelector('[data-testid^="session-card--"]', { timeout: 20000 })

    // One search field replaces the old search box + mode toggle + name input.
    await expect(page.locator('[data-testid="sessions-section--name-filter"]')).toBeVisible()
    await expect(page.locator('[data-testid="sessions-section--summarized-filter"]')).toBeVisible()

    // Live counts replaced the static subtitle.
    const subline = page.locator('[data-testid="sessions-page--subline"]')
    await expect(subline).toBeVisible()
    await expect(subline).not.toContainText('Browse synced sessions')

    // The column header is new; the summary column is gone.
    const header = page.locator('[class*="_recentHeaderRow_"]').first()
    await expect(header).toBeVisible()
    for (const label of ['Session', 'Project', 'Msgs', 'Context', 'Updated']) {
      await expect(header).toContainText(label)
    }
    await expect(page.locator('[class*="_recentSummary_"]')).toHaveCount(0)

    await expectNoVisibleErrors(page)
  })

  test('summary marker opens a peek without navigating', async ({ page, request }) => {
    const apiBase = await resolveApiBase(request)
    const res = await request.get(`${apiBase}/sessions?assistant=claude-code&has_summary=true&limit=1`)
    const data = await res.json()
    test.skip(!data.sessions?.length, 'no session with a summary snapshot')

    await page.goto('/sessions')
    await page.waitForSelector('[data-testid^="session-card--"]', { timeout: 20000 })

    const markers = page.locator('[data-testid="session-row--summary-marker"]')
    await expect.poll(() => markers.count(), { timeout: 15000 }).toBeGreaterThan(0)

    // Markers render only on rows that have a summary, never on every row.
    const rowCount = await page.locator('[data-testid^="session-card--"]').count()
    expect(await markers.count()).toBeLessThan(rowCount)

    const listUrl = page.url()
    await markers.first().scrollIntoViewIfNeeded()
    await markers.first().click()

    const peek = page.locator('[data-testid="session-row--summary-peek"]')
    await expect(peek).toBeVisible({ timeout: 15000 })
    await expect(peek).toContainText('Summary')
    // Clicking the marker must not follow the row's link.
    expect(page.url()).toBe(listUrl)

    // Escape closes it.
    await page.keyboard.press('Escape')
    await expect(peek).toBeHidden()

    await expectNoVisibleErrors(page)
  })

  test('peek shows the short description when there is no snapshot', async ({ page, request }) => {
    const apiBase = await resolveApiBase(request)
    // A description-only session: flagged, but with no snapshot to fetch.
    const res = await request.get(`${apiBase}/sessions?assistant=claude-code&has_summary=true&limit=100`)
    const data = await res.json()
    const descOnly = (data.sessions || []).find((s: any) => s.summary && !s.summary_updated_at)
    test.skip(!descOnly, 'no description-only session available')

    await page.goto('/sessions')
    await page.waitForSelector('[data-testid^="session-card--"]', { timeout: 20000 })

    // Narrow to flagged rows so the target is on the first page of its group.
    await page.locator('[data-testid="sessions-section--summarized-filter"]').click()
    const marker = page
      .locator(`[data-testid="session-card--${descOnly.id}"] [data-testid="session-row--summary-marker"]`)
    await expect(marker).toBeVisible({ timeout: 15000 })

    await marker.scrollIntoViewIfNeeded()
    await marker.click()

    const peek = page.locator('[data-testid="session-row--summary-peek"]')
    await expect(peek).toBeVisible({ timeout: 15000 })
    // The description is the body, and nothing sits in a permanent loading state.
    await expect(peek).toContainText(descOnly.summary.slice(0, 40))
    await expect(peek).not.toContainText('Fetching summary')
    await expect(peek).not.toContainText('No summary yet')

    await expectNoVisibleErrors(page)
  })

  test('peek near the bottom opens upward and does not resize the page', async ({ page }) => {
    // Opening downward off the bottom of the scroll container grows its
    // scrollHeight, which shifts content under the cursor, drops the hover and
    // closes the panel — the page springs back and the cycle repeats as a
    // flicker. The panel must stay inside the container instead.
    await page.setViewportSize({ width: 1400, height: 800 })
    await page.goto('/sessions')
    await page.waitForSelector('[data-testid^="session-card--"]', { timeout: 20000 })

    // Tag the real scroll container (AppShell scrolls its content, not the body).
    const hasScroller = await page.evaluate(() => {
      const els = Array.from(document.querySelectorAll('*')) as HTMLElement[]
      const s = els.find(e => e.scrollHeight > e.clientHeight + 50 && getComputedStyle(e).overflowY === 'auto')
      if (!s) return false
      s.setAttribute('data-scroller', '1')
      s.scrollTop = s.scrollHeight
      return true
    })
    test.skip(!hasScroller, 'list too short to scroll at this viewport')

    const markers = page.locator('[data-testid="session-row--summary-marker"]')
    await expect.poll(() => markers.count(), { timeout: 15000 }).toBeGreaterThan(0)

    // The lowest marker currently on screen is the one at risk.
    const count = await markers.count()
    let target = -1
    let targetY = -1
    for (let i = 0; i < count; i++) {
      const box = await markers.nth(i).boundingBox()
      if (box && box.y > 0 && box.y < 800 && box.y > targetY) {
        target = i
        targetY = box.y
      }
    }
    test.skip(target < 0, 'no marker visible near the bottom')

    const before = await page.evaluate(
      () => (document.querySelector('[data-scroller]') as HTMLElement).scrollHeight
    )

    await markers.nth(target).click()
    const peek = page.locator('[data-testid="session-row--summary-peek"]')
    await expect(peek).toBeVisible({ timeout: 15000 })

    const after = await page.evaluate(() => {
      const s = document.querySelector('[data-scroller]') as HTMLElement
      const p = document.querySelector('[data-testid="session-row--summary-peek"]') as HTMLElement
      const sr = s.getBoundingClientRect()
      const pr = p.getBoundingClientRect()
      return {
        scrollHeight: s.scrollHeight,
        spaceBelow: Math.round(sr.bottom - pr.bottom),
        spaceAbove: Math.round(pr.top - sr.top),
      }
    })

    // The panel fits inside the container on both edges, and opening it changed
    // nothing about the scrollable area.
    expect(after.scrollHeight).toBe(before)
    expect(after.spaceBelow).toBeGreaterThanOrEqual(0)
    expect(after.spaceAbove).toBeGreaterThanOrEqual(0)

    await expectNoVisibleErrors(page)
  })

  test('Summarized filter narrows the list to rows with a marker', async ({ page, request }) => {
    const apiBase = await resolveApiBase(request)
    const res = await request.get(`${apiBase}/sessions?assistant=claude-code&has_summary=true&limit=1`)
    const data = await res.json()
    test.skip(!data.sessions?.length, 'no session with a summary snapshot')

    await page.goto('/sessions')
    await page.waitForSelector('[data-testid^="session-card--"]', { timeout: 20000 })

    const rows = page.locator('[data-testid^="session-card--"]')
    const markers = page.locator('[data-testid="session-row--summary-marker"]')
    const before = await rows.count()

    await page.locator('[data-testid="sessions-section--summarized-filter"]').click()

    // Every remaining row carries a marker.
    await expect
      .poll(async () => {
        const [r, m] = [await rows.count(), await markers.count()]
        return r > 0 && r === m
      }, { timeout: 15000 })
      .toBe(true)
    expect(await rows.count()).toBeLessThanOrEqual(before)

    await expectNoVisibleErrors(page)
  })
})
