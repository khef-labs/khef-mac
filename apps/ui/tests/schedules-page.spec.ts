import { test, expect } from '@playwright/test'
import { expectNoVisibleErrors, resolveApiBase, retryOn429 } from './utils/test-helpers'

const SCHEDULE_NAME = 'Playwright schedule test'

test.describe.configure({ mode: 'serial' })

test.describe('Kdag Schedules page', () => {
  let apiBase = ''
  let scheduleId = ''

  test.beforeAll(async ({ request }) => {
    apiBase = await resolveApiBase(request)
    const res = await retryOn429(() =>
      request.post(`${apiBase}/task-runner/schedules`, {
        data: {
          name: SCHEDULE_NAME,
          description: 'created by schedules-page.spec.ts',
          cron_expression: '0 3 * * *',
          timezone: 'UTC',
          misfire_policy: 'fire_once',
          kdag_job_request: { job_type: 'session_summary', mode: 'v2' },
        },
      })
    )
    expect(res.ok()).toBe(true)
    const body = await res.json()
    scheduleId = body.schedule.id
    expect(scheduleId).toBeTruthy()
    // Derived definition id must be present (resolved server-side from the request).
    expect(body.schedule.job_definition_id).toBeTruthy()
  })

  test.afterAll(async ({ request }) => {
    if (scheduleId) {
      await request.delete(`${apiBase}/task-runner/schedules/${scheduleId}`).catch(() => {})
    }
  })

  test('lists the schedule with runner status and filters', async ({ page }) => {
    await page.goto('/kdag/schedules')
    // The page polls /task-runner/status on an interval, so 'networkidle' never
    // settles — wait for the runner status line to render instead.
    await page.locator('[class*="_runline"]').waitFor({ state: 'visible' })

    // Header
    await expect(page.locator('[class*="_title"]', { hasText: 'Schedules' }).first()).toBeVisible()

    // Runner status line shows the live runner
    const runline = page.locator('[class*="_runline"]')
    await expect(runline).toBeVisible()
    await expect(runline).toContainText('Task runner')

    // Filter pills
    await expect(page.locator('[class*="_pill"]', { hasText: 'All' }).first()).toBeVisible()
    await expect(page.locator('[class*="_pill"]', { hasText: 'Enabled' }).first()).toBeVisible()

    // The created schedule row is visible
    const row = page.locator('[class*="_rowName"]', { hasText: SCHEDULE_NAME })
    await expect(row).toBeVisible()

    await expectNoVisibleErrors(page)
  })

  test('selecting a schedule shows actions above at most five recent fires', async ({ page }) => {
    await page.route(`**/api/task-runner/schedules/${scheduleId}`, async route => {
      const response = await route.fetch()
      const body = await response.json()
      body.schedule.recent_fires = Array.from({ length: 7 }, (_, index) => ({
        id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        schedule_id: scheduleId,
        occurrence_at: new Date(Date.now() - index * 60_000).toISOString(),
        status: 'skipped',
        job_id: null,
        run_id: null,
        error: null,
        claimed_at: null,
        resolved_at: null,
      }))
      await route.fulfill({ response, json: body })
    })

    await page.goto('/kdag/schedules')
    // The page polls /task-runner/status on an interval, so 'networkidle' never
    // settles — wait for the runner status line to render instead.
    await page.locator('[class*="_runline"]').waitFor({ state: 'visible' })

    await page.locator('[class*="_row"]', { hasText: SCHEDULE_NAME }).first().click()

    // Detail pane renders the cron expression and the name
    const detail = page.locator('[class*="_paneBody"]').last()
    await expect(detail).toContainText('0 3 * * *')
    await expect(detail).toContainText('Recent fires')

    // Run now / Edit / Delete actions present
    await expect(page.locator('button', { hasText: 'Run now' })).toBeVisible()
    await expect(page.locator('button', { hasText: 'Edit' }).first()).toBeVisible()
    await expect(page.getByTestId('schedule-fire')).toHaveCount(5)

    const actionsBeforeFires = await page.evaluate(() => {
      const actions = document.querySelector('[data-testid="schedule-actions"]')
      const fires = document.querySelector('[data-testid="schedule-recent-fires"]')
      return !!actions && !!fires && !!(actions.compareDocumentPosition(fires) & Node.DOCUMENT_POSITION_FOLLOWING)
    })
    expect(actionsBeforeFires).toBe(true)

    await expectNoVisibleErrors(page)
  })

  test('Enabled / Off filter narrows the list', async ({ page }) => {
    await page.goto('/kdag/schedules')
    // The page polls /task-runner/status on an interval, so 'networkidle' never
    // settles — wait for the runner status line to render instead.
    await page.locator('[class*="_runline"]').waitFor({ state: 'visible' })

    // The schedule is enabled by default, so "Off" should hide it.
    await page.locator('[class*="_pill"]', { hasText: 'Off' }).first().click()
    await expect(page.locator('[class*="_rowName"]', { hasText: SCHEDULE_NAME })).toHaveCount(0)

    // "Enabled" brings it back.
    await page.locator('[class*="_pill"]', { hasText: 'Enabled' }).first().click()
    await expect(page.locator('[class*="_rowName"]', { hasText: SCHEDULE_NAME })).toBeVisible()

    await expectNoVisibleErrors(page)
  })

  test('New schedule button opens the inline create form', async ({ page }) => {
    await page.goto('/kdag/schedules')
    // The page polls /task-runner/status on an interval, so 'networkidle' never
    // settles — wait for the runner status line to render instead.
    await page.locator('[class*="_runline"]').waitFor({ state: 'visible' })

    await page.locator('button', { hasText: 'New schedule' }).click()
    const form = page.locator('[class*="_paneBody"]').last()
    await expect(form).toContainText('Cron or interval expression')
    await expect(form).toContainText('Misfire policy')
    // Cron presets present
    await expect(page.locator('[class*="_presetBtn"]', { hasText: 'Daily 3am' })).toBeVisible()

    await expectNoVisibleErrors(page)
  })
})
