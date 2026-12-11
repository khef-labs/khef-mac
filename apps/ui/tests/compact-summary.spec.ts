import { test, expect, type Page } from '@playwright/test'
import { expectNoVisibleErrors } from './utils/test-helpers'

const SESSION = '00000000-0000-7000-8000-f5965e638a77'
const SNAPSHOT = '00000000-0000-7000-8000-0d522d621ab2'
const json = (body: unknown, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) })

async function fixture(page: Page, assistant: string, available = true) {
  let phase: 'compacting' | 'loading' | 'ready' | 'failed' | null = null
  let posts = 0
  let operationError: string | null = null
  let waitingForInput = false
  const operation = () => phase ? {
    id: 'operation-1', session_id: SESSION, snapshot_id: SNAPSHOT, phase,
    started_at: '2026-10-21T12:00:00Z', error: operationError, waiting_for_input: waitingForInput,
  } : null
  const detail = {
    session: {
      id: SESSION, nickname: 'compactfixture', message_count: 10, status: 'active',
      started_at: '2026-10-21T10:00:00Z', ended_at: '2026-10-21T11:00:00Z',
      file_path: `/tmp/${SESSION}.jsonl`,
      project: { id: '00000000-0000-7000-8000-d8e010a2a2c0', handle: 'khef', name: 'khef', display_name: 'Khef' },
      assistant: { handle: assistant, name: assistant },
    }, chunks: [],
  }
  await page.route('**/api/kdag/backends', route => route.fulfill(json({ backends: [] })))
  await page.route('**/api/kdag/job/plan', route => route.fulfill(json({ plan: { map_reduce: { batch_count: 1, llm_calls: 1 } } })))
  await page.route('**/api/sessions/*/summary', route => route.fulfill(json({
    session: { id: SESSION }, identity: null,
    summary: { id: SNAPSHOT, content: 'Saved summary.', created_at: '2026-10-21T11:00:00Z', assistant_handle: assistant },
    snapshots: [], job: null, batches: { total: 1, new: 0 },
  })))
  await page.route('**/api/sessions/*/context-budget', route => route.fulfill(json({ budget: null })))
  await page.route('**/api/sessions/*/live-memory', route => route.fulfill(json({ memory: null })))
  await page.route('**/api/sessions/*/raw*', route => route.fulfill(json({ entries: [], total_count: 0 })))
  await page.route('**/api/sessions/*/compactions', route => route.fulfill(json({ compactions: [] })))
  await page.route('**/api/sessions/*/summary/trash', route => route.fulfill(json({ trash: [] })))
  await page.route('**/api/active-sessions*', route => route.fulfill(json({ sessions: [] })))
  await page.route(new RegExp(`/api/sessions/${SESSION}(?:\\?.*)?$`), route => route.fulfill(json(detail)))
  await page.route(`**/api/sessions/${SESSION}/compact-summary`, async route => {
    if (route.request().method() === 'POST') {
      posts++
      expect(route.request().postDataJSON()).toEqual({ snapshot_id: SNAPSHOT })
      phase = 'compacting'
      await route.fulfill(json({ operation: operation() }, 202))
    } else {
      await route.fulfill(json({
        operation: operation(), available: available && !['compacting', 'loading'].includes(phase ?? ''),
        reason: available ? null : 'Wait for the session to finish responding.',
      }))
    }
  })
  return {
    phase(value: typeof phase, error?: string) { phase = value; operationError = error ?? null },
    waiting(value: boolean) { waitingForInput = value },
    posts: () => posts,
  }
}

test.describe('Compact & Load Summary', () => {
  const JOB = '019f0000-0000-7000-8000-000000000001'
  async function jobFixture(page: Page, status = 'completed', jobType = 'session_summary') {
    const state = await fixture(page, 'claude-code')
    const run = {
      id: '019f0000-0000-7000-8000-000000000011', status,
      summary_snapshot_id: SNAPSHOT, summary_session_id: SESSION,
      created_at: '2026-10-21T11:00:00Z', steps: [], step_count: 0, steps_completed: 0, output: null,
    }
    const job = {
      id: JOB, job_type: jobType, definition_key: null, definition_name: 'Session Summary',
      session_id: SESSION, session_nickname: 'compactfixture', assistant_handle: 'claude-code',
      created_at: '2026-10-21T11:00:00Z', latest_run: run,
    }
    await page.route('**/api/kdag/definitions?*', route => route.fulfill(json({ definitions: [] })))
    await page.route('**/api/kdag/jobs?*', route => route.fulfill(json({
      jobs: [job], status_counts: { completed: 1 }, job_type_counts: { session_summary: 1 },
    })))
    await page.route(`**/api/kdag/job/${JOB}*`, route => route.fulfill(json({ job, inputs: [], runs: [run], output: null })))
    return state
  }

  test('runs from the Kdag summary job page with its saved snapshot', async ({ page }) => {
    const state = await jobFixture(page)
    await page.goto(`/kdag/jobs/${JOB}`)
    const button = page.getByTestId('compact-summary-button')
    await expect(button).toBeEnabled()
    await button.click()
    await expect(button).toHaveText('Compacting…')
    expect(state.posts()).toBe(1)
    await expectNoVisibleErrors(page)
  })

  test('runs from the Kdag dashboard job context menu', async ({ page }) => {
    const state = await jobFixture(page)
    await page.goto('/kdag')
    await page.getByText('Session Summary', { exact: true }).click({ button: 'right' })
    const button = page.getByTestId('compact-summary-button')
    await expect(button).toBeEnabled()
    await button.click()
    await expect(button).toHaveText('Compacting…')
    expect(state.posts()).toBe(1)
    await expectNoVisibleErrors(page)
  })

  test('omits the Kdag action for unfinished or unrelated jobs', async ({ page }) => {
    await jobFixture(page, 'running')
    await page.goto(`/kdag/jobs/${JOB}`)
    await expect(page.getByRole('heading', { name: 'Session Summary running', exact: true })).toBeVisible()
    await expect(page.getByTestId('compact-summary-button')).toHaveCount(0)
    await jobFixture(page, 'completed', 'single_prompt')
    await page.goto('/kdag')
    await page.getByText('Session Summary', { exact: true }).click({ button: 'right' })
    await expect(page.getByText('Copy Job ID', { exact: true })).toBeVisible()
    await expect(page.getByTestId('compact-summary-button')).toHaveCount(0)
    await expectNoVisibleErrors(page)
  })

  for (const assistant of ['claude-code', 'codex-cli']) {
    test(`shows sequenced progress and survives refresh for ${assistant}`, async ({ page }) => {
      const state = await fixture(page, assistant)
      await page.goto(`/sessions/${SESSION}`)
      const button = page.getByTestId('compact-summary-button')
      await expect(button).toBeEnabled()
      await button.click()
      await expect(button).toHaveText('Compacting…')
      await expect(button).toBeDisabled()
      expect(state.posts()).toBe(1)
      await page.reload()
      await expect(button).toHaveText('Compacting…')
      state.waiting(true)
      await expect(button).toHaveText('Waiting for empty prompt…', { timeout: 6000 })
      await expect(button).toBeDisabled()
      state.waiting(false)
      state.phase('loading')
      await expect(button).toHaveText('Loading summary…', { timeout: 6000 })
      await expect(button).toBeDisabled()
      state.phase('ready')
      await expect(page.locator('[role="status"]').filter({ hasText: /^Ready$/ })).toBeVisible({ timeout: 6000 })
      expect(state.posts()).toBe(1)
      await expectNoVisibleErrors(page)
    })
  }

  test('disables the action for a busy session', async ({ page }) => {
    const state = await fixture(page, 'claude-code', false)
    await page.goto(`/sessions/${SESSION}`)
    await expect(page.getByTestId('compact-summary-button')).toBeDisabled()
    await expect(page.getByTestId('compact-summary-button')).toHaveAttribute('title', 'Wait for the session to finish responding.')
    expect(state.posts()).toBe(0)
    await expectNoVisibleErrors(page)
  })

  test('exposes the action on the summaries page and reports unconfirmed loading', async ({ page }) => {
    const state = await fixture(page, 'codex-cli')
    await page.goto(`/sessions/${SESSION}/summaries`)
    const button = page.getByTestId('compact-summary-button')
    await expect(button).toBeEnabled()
    await button.click()
    state.phase('failed', 'Summary loading was not confirmed. Check the terminal before retrying.')
    await expect(page.getByRole('alert')).toContainText('Summary loading was not confirmed', { timeout: 6000 })
    await expect(page.locator('[role="status"]').filter({ hasText: /^Ready$/ })).toHaveCount(0)
  })
})
