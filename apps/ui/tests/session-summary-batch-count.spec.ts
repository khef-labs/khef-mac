import { test, expect } from '@playwright/test'
import { expectNoVisibleErrors } from './utils/test-helpers'

/**
 * Regression coverage for the summary batch-count badge.
 *
 * The summary endpoint (GET /api/sessions/:id/summary) reports `batches` as
 * ceil(chars / chunk_size). The real job splits with splitIntoBatches — greedy
 * packing on \n\n that never breaks a segment — so it needs >= that many
 * batches, and it adds a metadata header plus a synthesis call. The arithmetic
 * estimate therefore UNDERCOUNTS (observed live: 745,410 chars estimated 15,
 * actual 16 batches / 17 LLM calls).
 *
 * The page now prefers the exact count from POST /api/kdag/job/plan and only
 * falls back to the estimate on transport/5xx failures.
 *
 * Every prerequisite request is mocked, so these run identically against the
 * dev API and under KHEF_USE_TEST_ENV=1 with an empty test database. Do not
 * reintroduce live-session discovery — it made these tests skip in the
 * canonical environment, which is where regressions actually need catching.
 *
 * NOTE: never use waitForLoadState('networkidle') on SessionPage — an active
 * session holds a polling connection, so it never settles. Wait on an element.
 *
 * Race/timing coverage (overlapping requests, stale response after navigation,
 * asserting the 10s sync poll never calls plan) is deliberately follow-up work.
 */

const SESSION_ID = '78abc035-dcb1-420d-89cd-7617b469e1b6'

const SESSION_DETAIL = {
  session: {
    id: SESSION_ID,
    name: null,
    nickname: 'batchfixture',
    message_count: 3536,
    started_at: '2026-09-09T22:34:48.393Z',
    ended_at: '2026-09-14T18:26:15.831Z',
    project: { id: '019bfb22-c7f9-7fa8-8383-9da68a0620aa', handle: 'khef', display_name: 'Khef', name: 'khef' },
    assistant: { handle: 'claude-code', name: 'Claude Code' },
    file_path: `/tmp/${SESSION_ID}.jsonl`,
    status: 'ended',
  },
  chunks: [],
}

/** Summary with an existing snapshot, so the "New Summary" control renders. */
function summaryResponse(batches: { total: number; new: number }) {
  return {
    summary: {
      id: '01a09c8c-21b2-730f-9cff-8a4ec5a42caf',
      content: 'Existing summary content.',
      chunk_count: 655,
      created_at: '2026-09-13T20:53:44.498Z',
      assistant_handle: 'claude-code',
    },
    snapshots: [],
    job: {
      id: '01a09c79-2e77-7802-873a-488643b1cf1d',
      run_id: '01a09c79-3cdf-759d-a8c3-ec3feb6741a7',
      status: 'completed',
      error: null,
      duration_ms: 1238208,
      created_at: '2026-09-13T20:33:06.270Z',
      step_progress: { total: 18, completed: 18 },
    },
    batches,
  }
}

function planResponse(batchCount: number, llmCalls: number) {
  return {
    plan: {
      job_type: 'session_summary',
      definition_key: 'session-summary',
      mode: 'incremental',
      session: { id: SESSION_ID, nickname: 'batchfixture' },
      existing_summary: true,
      input_chunks: { offset: 655, count: 390, total: 1045 },
      consolidate_sources: null,
      inputs: [],
      transcript_chars: 746267,
      map_reduce: {
        step_key: 'summarize',
        threshold: 100000,
        chunk_size: 50000,
        below_threshold: false,
        batch_count: batchCount,
        llm_calls: llmCalls,
      },
    },
  }
}

const BACKENDS = {
  backends: [
    { key: 'claude-code', name: 'Claude Code', available: true, models: ['opus', 'sonnet'] },
  ],
}

function json(body: unknown, status = 200) {
  return { status, contentType: 'application/json', body: JSON.stringify(body) }
}

/**
 * Mock every request SessionPage needs before the summarize controls render.
 * `planHandler` decides what POST /kdag/job/plan returns for each test.
 */
async function mockSessionPage(
  page: any,
  opts: {
    batches: { total: number; new: number }
    plan: () => any
    summary?: () => any
    backends?: typeof BACKENDS.backends
  }
) {
  // EVERY pattern must contain '/api/'. The SPA route for a session is
  // `/sessions/<id>` on the app origin, while the API call is
  // `/api/sessions/<id>` (on the proxy origin in dev). A pattern without
  // '/api/' also matches the page navigation itself, and Playwright then
  // fulfils the document request with JSON — the browser renders the mock
  // payload as the page body and the app never boots.
  await page.route('**/api/kdag/backends', (route: any) => route.fulfill(json({ backends: opts.backends ?? BACKENDS.backends })))
  await page.route('**/api/kdag/job/plan', (route: any) => route.fulfill(opts.plan()))
  await page.route('**/api/sessions/*/summary', (route: any) =>
    route.fulfill(opts.summary?.() ?? json(summaryResponse(opts.batches)))
  )
  await page.route('**/api/sessions/*/context-budget', (route: any) =>
    route.fulfill(json({ budget: null }))
  )
  await page.route('**/api/sessions/*/live-memory', (route: any) =>
    route.fulfill(json({ memory: null }))
  )
  await page.route('**/api/sessions/*/raw*', (route: any) =>
    route.fulfill(json({ entries: [], total_count: 0 }))
  )
  await page.route('**/api/active-sessions*', (route: any) => route.fulfill(json({ sessions: [] })))
  await page.route(`**/api/sessions/${SESSION_ID}?*`, (route: any) =>
    route.fulfill(json(SESSION_DETAIL))
  )
}

test.describe('Session summary batch count', () => {
  test('Codex family names select full model IDs', async ({ page }) => {
    await mockSessionPage(page, {
      batches: { total: 1, new: 1 },
      plan: () => json(planResponse(1, 1)),
      backends: [
        ...BACKENDS.backends,
        { key: 'codex-cli', name: 'Codex CLI', available: true, models: ['gpt-5.3-codex'] },
      ],
    })

    await page.goto(`/sessions/${SESSION_ID}`)
    await page.locator('button:has-text("New Summary")').click()
    const models = page.getByTestId('session-page--summary-model')
    await expect(models.locator('option[value=""]')).toHaveText('sonnet')
    await expect(models.locator('optgroup[label="Model families"] option')).toHaveText(['opus', 'haiku', 'fable'])
    await page.getByTestId('session-page--summary-assistant').selectOption('codex-cli')
    await expect(models.locator('option[value=""]')).toHaveText('sol')
    await expect(models.locator('optgroup[label="Model families"] option')).toHaveText(['astra', 'luna'])
    await models.selectOption('gpt-6-astra')
    await expect(models).toHaveValue('gpt-6-astra')
  })

  test('starting a summary links to the newly running Kdag job', async ({ page }) => {
    const runningJobId = '01a09c79-2e77-7802-873a-488643b1cf2e'
    let running = false
    await mockSessionPage(page, {
      batches: { total: 15, new: 15 },
      plan: () => json(planResponse(16, 17)),
      summary: () => running
        ? json({
            ...summaryResponse({ total: 15, new: 15 }),
            summary: null,
            job: {
              ...summaryResponse({ total: 15, new: 15 }).job,
              id: runningJobId,
              status: 'running',
            },
          })
        : json({ error: 'No summary found for this session' }, 404),
    })
    await page.route('**/api/kdag/job', async (route) => {
      running = true
      await route.fulfill(json({
        job: {
          id: runningJobId,
          job_type: 'session_summary',
          created_at: '2026-09-22T12:00:00.000Z',
        },
      }))
    })
    await page.route(`**/api/kdag/job/${runningJobId}/run`, (route) =>
      route.fulfill(json({ status: 'running', job_id: runningJobId }, 202))
    )

    await page.goto(`/sessions/${SESSION_ID}`)
    await page.waitForLoadState('domcontentloaded')

    const summarizeButton = page.getByRole('button', { name: 'Summarize', exact: true }).first()
    await expect(summarizeButton).toBeVisible({ timeout: 20000 })
    await summarizeButton.click()
    const confirm = page.getByTestId('session-page--summarize-confirm')
    await expect(confirm).toBeEnabled({ timeout: 10000 })
    await confirm.click()

    const jobLink = page.getByTestId('session-page--summary-job-link')
    await expect(jobLink).toHaveText('Running job')
    await expect(jobLink).toHaveAttribute('href', `/kdag/jobs/${runningJobId}`)
    await jobLink.click()
    await expect(page).toHaveURL(new RegExp(`/kdag/jobs/${runningJobId}$`))
  })

  test('badge and modal use the exact plan count, not the arithmetic estimate', async ({ page }) => {
    // Estimate says 15; the plan says 16 batches / 17 LLM calls. The UI must
    // show the plan's number — the exact shape of the reported bug.
    await mockSessionPage(page, {
      batches: { total: 15, new: 15 },
      plan: () => json(planResponse(16, 17)),
    })

    await page.goto(`/sessions/${SESSION_ID}`)
    await page.waitForLoadState('domcontentloaded')

    const badge = page.locator('[data-testid="session-page--summary-batch-badge"]')
    await expect(badge).toBeVisible({ timeout: 20000 })
    await expect(badge).toHaveText('16')
    await expect(badge).toHaveAttribute('data-exact', 'true')

    await page.locator('button:has-text("New Summary")').click()
    const note = page.locator('[data-testid="session-page--summary-plan-note"]')
    await expect(note).toBeVisible({ timeout: 10000 })
    await expect(note).toHaveAttribute('data-state', 'exact')
    // Exact mode states the real LLM-call count and drops the "~" that marks
    // an estimate.
    await expect(note).toContainText('16 batches')
    await expect(note).toContainText('17 LLM calls')
    await expect(note).not.toContainText('~')

    await expectNoVisibleErrors(page)
  })

  test('a 400 "no new content" preflight disables the run instead of falling back to a stale estimate', async ({ page }) => {
    // The stale estimate claims 12 batches, but the exact endpoint
    // authoritatively reports nothing new. Confirming would launch a request
    // already known to 400, so the control must disable.
    await mockSessionPage(page, {
      batches: { total: 12, new: 12 },
      plan: () =>
        json({ error: 'No new session content since the last summary. Nothing to update.' }, 400),
    })

    await page.goto(`/sessions/${SESSION_ID}`)
    await page.waitForLoadState('domcontentloaded')

    const newSummaryButton = page.locator('button:has-text("New Summary")')
    await expect(newSummaryButton).toBeVisible({ timeout: 20000 })
    await expect(newSummaryButton).toBeDisabled({ timeout: 10000 })
    await expect(page.locator('[data-testid="session-page--summary-batch-badge"]')).toHaveCount(0)

    await expectNoVisibleErrors(page)
  })

  test('an unexpected client error (409) disables the run rather than degrading to an estimate', async ({ page }) => {
    // /job/plan has a documented 409 surface. A non-400 client error must not
    // take the transport/5xx fallback path and quietly re-enable Confirm.
    await mockSessionPage(page, {
      batches: { total: 9, new: 9 },
      plan: () => json({ error: 'A running summary run already exists for this session' }, 409),
    })

    await page.goto(`/sessions/${SESSION_ID}`)
    await page.waitForLoadState('domcontentloaded')

    const newSummaryButton = page.locator('button:has-text("New Summary")')
    await expect(newSummaryButton).toBeVisible({ timeout: 20000 })
    await expect(newSummaryButton).toBeDisabled({ timeout: 10000 })
  })
})
