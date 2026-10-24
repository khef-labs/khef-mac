import { test, expect, type Page } from '@playwright/test'

const SESSION = '11111111-1111-4111-8111-111111111111'
const ARCHIVED = '22222222-2222-4222-8222-222222222222'
async function fixture(page: Page, assistant = 'claude-code', availability: object = { available: true, mode: 'incremental', reason: null }) {
  let action: any = null
  const requests: any[] = []
  await page.route('**/api/sse*', route => route.abort())
  await page.route('**/api/sessions/counts', route => route.fulfill({ json: {
    counts: [{ assistant_handle: assistant, assistant_name: assistant, total: 2, active: 1 }],
  } }))
  await page.route('**/api/active-sessions*', route => route.fulfill({ json: {
    sessions: [{ id: SESSION, nickname: 'livefixture', transcript: { synced_session_id: SESSION, message_count: 10 } }],
  } }))
  await page.route(/\/api\/sessions\?/, route => route.fulfill({ json: {
    sessions: [{ id: ARCHIVED, nickname: 'savedfixture', project: { id: 'project', handle: 'khef', name: 'Khef' }, message_count: 5, has_summary: true, summary_updated_at: '2026-10-21T12:00:00Z' }],
    pagination: { total: 1 },
  } }))
  await page.route('**/api/sessions/*/summary-action/availability*', route => route.fulfill({ json: availability }))
  await page.route('**/api/sessions/summary-actions', route => route.fulfill({ json: { actions: action ? [action] : [] } }))
  await page.route('**/api/sessions/*/summary-action', route => {
    requests.push({ url: route.request().url(), ...route.request().postDataJSON() })
    action = {
      id: 'action-1', session_id: route.request().url().includes(ARCHIVED) ? ARCHIVED : SESSION,
      phase: 'queued', compact: route.request().postDataJSON().compact,
      job_id: 'job-1', snapshot_id: null, error: null, waiting_for_input: false,
      started_at: new Date().toISOString(),
    }
    return route.fulfill({ status: 202, json: { action } })
  })
  return {
    requests,
    clear() { action = null },
    phase(phase: string, extra = {}) { action = { ...action, phase, ...extra } },
  }
}

test.describe('Sessions context menu summary actions', () => {
  for (const assistant of ['claude-code', 'codex-cli']) {
    test('summarizes and restores the row status for ' + assistant, async ({ page }) => {
      const state = await fixture(page, assistant)
      await page.goto('/sessions?assistant=' + assistant)
      const row = page.getByTestId('active-session--' + SESSION)
      await row.click({ button: 'right' })
      await page.getByRole('button', { name: 'Summarize', exact: true }).click()
      await expect(row.getByRole('status')).toHaveText('Queued')
      expect(state.requests).toHaveLength(1)
      expect(state.requests[0]).toMatchObject({ assistant_handle: assistant, compact: false })
      state.phase('summarizing')
      await expect(row.getByRole('status')).toHaveText('Summarizing…', { timeout: 6000 })
      await row.click({ button: 'right' })
      await expect(page.getByRole('button', { name: 'Summarize', exact: true })).toBeDisabled()
      await page.keyboard.press('Escape')
      state.phase('summarized')
      await expect(row.getByRole('status')).toHaveText('Summarized', { timeout: 6000 })
      await page.reload()
      await expect(page.getByTestId('active-session--' + SESSION).getByRole('status')).toHaveText('Summarized')
      expect(state.requests).toHaveLength(1)
    })
  }

  test('shows each combined stage, prompt wait, and ready confirmation', async ({ page }) => {
    const state = await fixture(page)
    await page.goto('/sessions')
    const row = page.getByTestId('active-session--' + SESSION)
    await row.click({ button: 'right' })
    await page.getByRole('button', { name: 'Summarize + Compact + Load', exact: true }).click()
    expect(state.requests[0]).toMatchObject({ compact: true })
    for (const [phase, label] of [['compacting', 'Compacting…'], ['loading', 'Loading…'], ['ready', 'Ready']]) {
      state.phase(phase)
      await expect(row.getByRole('status')).toHaveText(label, { timeout: 6000 })
      if (phase === 'compacting') {
        state.phase(phase, { waiting_for_input: true })
        await expect(row.getByRole('status')).toHaveText('Waiting for empty prompt…', { timeout: 6000 })
        state.phase(phase, { waiting_for_input: false })
      }
    }
    expect(state.requests).toHaveLength(1)
  })

  test('disables both summary actions with a hint when nothing is new', async ({ page }) => {
    const reason = 'No new session content since the last summary.'
    const state = await fixture(page, 'claude-code', { available: false, mode: null, reason })
    await page.goto('/sessions')
    await page.getByTestId('active-session--' + SESSION).click({ button: 'right' })
    await expect(page.getByTestId('summary-unavailable-hint')).toHaveText(reason)
    await expect(page.getByRole('button', { name: 'Summarize', exact: true })).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Summarize + Compact + Load', exact: true })).toBeDisabled()
    expect(state.requests).toHaveLength(0)
  })

  test('allows summary-only for archived rows and exposes failure details', async ({ page }) => {
    const state = await fixture(page)
    await page.goto('/sessions')
    const row = page.getByTestId('session-card--' + ARCHIVED)
    await expect(row.getByRole('status')).toHaveText('Summarized')
    await row.click({ button: 'right' })
    await expect(page.getByRole('button', { name: 'Summarize + Compact + Load', exact: true })).toBeDisabled()
    await page.getByRole('button', { name: 'Summarize', exact: true }).click()
    state.phase('failed', { error: 'Summary failed' })
    await expect(row.getByRole('status')).toHaveText('Failed', { timeout: 6000 })
    await expect(row.getByRole('status')).toHaveAttribute('title', 'Summary failed')
    expect(state.requests).toHaveLength(1)
  })

  test('targets the synced session ID and reports interrupted tracking', async ({ page }) => {
    const state = await fixture(page)
    await page.route('**/api/active-sessions*', route => route.fulfill({ json: {
      sessions: [{ id: 'registry-id', nickname: 'livefixture', transcript: { synced_session_id: SESSION, message_count: 10 } }],
    } }))
    await page.goto('/sessions')
    const row = page.getByTestId('active-session--registry-id')
    await row.click({ button: 'right' })
    await expect(page.getByRole('button', { name: 'Summarize + Compact + Load', exact: true })).toBeEnabled()
    await page.screenshot({ path: '/tmp/khef-session-summary-menu.png' })
    await page.getByRole('button', { name: 'Summarize', exact: true }).click()
    await expect(row.getByRole('status')).toHaveText('Queued')
    expect(state.requests[0].url).toContain('/sessions/' + SESSION + '/summary-action')
    state.clear()
    await expect(row.getByRole('status')).toHaveText('Failed', { timeout: 6000 })
    await expect(row.getByRole('status')).toHaveAttribute('title', /tracking was interrupted/)
    expect(state.requests).toHaveLength(1)
  })
})
