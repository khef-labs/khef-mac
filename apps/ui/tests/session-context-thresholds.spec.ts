import { expect, test } from '@playwright/test'

const PROJECT_ID = '00000000-0000-7000-8000-d8e010a2a2c0'

function json(body: unknown) {
  return { status: 200, contentType: 'application/json', body: JSON.stringify(body) }
}

function session(id: string, nickname: string, contextTokens: number) {
  return {
    id,
    nickname,
    name: null,
    summary: null,
    message_count: 10,
    started_at: '2026-09-28T12:00:00.000Z',
    ended_at: '2026-09-28T12:10:00.000Z',
    updated_at: '2026-09-28T12:10:00.000Z',
    status: 'ended',
    model: null,
    file_path: `/tmp/${id}.jsonl`,
    context_window_tokens: contextTokens,
    context_baseline_tokens: null,
    project: { id: PROJECT_ID, handle: 'khef', name: 'Khef', display_name: 'Khef' },
    assistant: { handle: 'claude-code', name: 'Claude Code' },
  }
}

test('context usage turns orange at 700k and red at 900k across session views', async ({ page }) => {
  const normal = session('00000000-0000-7000-8000-697b7801ee7e', 'normal', 699_999)
  const warning = session('00000000-0000-7000-8000-f199fa033b7b', 'warning', 700_000)
  const critical = session('00000000-0000-7000-8000-dfb33e7ebb7f', 'critical', 900_000)

  await page.route('**/api/sse*', route => route.abort())
  await page.route('**/api/sessions/counts', route => route.fulfill(json({
    counts: [{ assistant_handle: 'claude-code', assistant_name: 'Claude Code', total: 3, active: 0 }],
  })))
  await page.route('**/api/active-sessions*', route => route.fulfill(json({ sessions: [] })))
  await page.route(/\/api\/sessions\?/, route => route.fulfill(json({
    sessions: [normal, warning, critical],
    pagination: { total: 3, limit: 100, offset: 0 },
  })))

  for (const item of [normal, warning, critical]) {
    await page.route(`**/api/sessions/${item.id}?*`, route => route.fulfill(json({ session: item, chunks: [] })))
  }
  await page.route('**/api/kdag/backends', route => route.fulfill(json({ backends: [] })))
  await page.route('**/api/sessions/*/summary', route => route.fulfill(json({
    summary: null,
    snapshots: [],
    job: null,
    batches: { total: 0, new: 0 },
  })))
  await page.route('**/api/sessions/*/context-budget', route => route.fulfill(json({ budget: null })))
  await page.route('**/api/sessions/*/live-memory', route => route.fulfill(json({ memory: null })))
  await page.route('**/api/sessions/*/raw*', route => route.fulfill(json({ session: { entries: [] }, pagination: { total_count: 0 } })))

  await page.goto('/sessions?assistant=claude-code')
  const listReadings = page.getByTestId('session-row--context')
  await expect(listReadings).toHaveCount(3)
  await expect(page.locator(`[data-testid="session-card--${normal.id}"] [data-testid="session-row--context"]`))
    .toHaveAttribute('data-context-level', 'normal')
  const warningCell = page.locator(`[data-testid="session-card--${warning.id}"] [data-testid="session-row--context"]`)
  const criticalCell = page.locator(`[data-testid="session-card--${critical.id}"] [data-testid="session-row--context"]`)
  await expect(warningCell).toHaveAttribute('data-context-level', 'warning')
  await expect(warningCell).toHaveCSS('color', 'rgb(245, 158, 11)')
  await expect(criticalCell).toHaveAttribute('data-context-level', 'critical')
  await expect(criticalCell).toHaveCSS('color', 'rgb(239, 68, 68)')

  await page.goto(`/sessions/${warning.id}`)
  const warningDetail = page.getByTestId('session-page--context-usage')
  await expect(warningDetail).toHaveAttribute('data-context-level', 'warning')
  await expect(warningDetail).toHaveCSS('color', 'rgb(245, 158, 11)')

  await page.goto(`/sessions/${critical.id}`)
  const criticalDetail = page.getByTestId('session-page--context-usage')
  await expect(criticalDetail).toHaveAttribute('data-context-level', 'critical')
  await expect(criticalDetail).toHaveCSS('color', 'rgb(239, 68, 68)')
})
