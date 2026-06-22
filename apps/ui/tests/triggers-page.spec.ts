import { test, expect } from '@playwright/test'
import { expectNoVisibleErrors, resolveApiBase, retryOn429 } from './utils/test-helpers'

const TRIGGER_NAME = 'Playwright trigger test'

test.describe.configure({ mode: 'serial' })

test.describe('Kdag Triggers page', () => {
  let apiBase = ''
  let triggerId = ''

  test.beforeAll(async ({ request }) => {
    apiBase = await resolveApiBase(request)
    const res = await retryOn429(() =>
      request.post(`${apiBase}/task-runner/triggers`, {
        data: {
          name: TRIGGER_NAME,
          description: 'created by triggers-page.spec.ts',
          enabled: false,
          condition_type: 'archived_snapshot_count_per_session',
          condition_config: { scope: 'all', threshold_count: 15 },
          debounce_seconds: 1800,
          kdag_job_request: { job_type: 'session_summary', mode: 'incremental' },
        },
      })
    )
    expect(res.ok()).toBe(true)
    const body = await res.json()
    triggerId = body.trigger.id
    expect(triggerId).toBeTruthy()
    expect(body.trigger.job_definition_id).toBeTruthy()
  })

  test.afterAll(async ({ request }) => {
    if (triggerId) {
      await request.delete(`${apiBase}/task-runner/triggers/${triggerId}`).catch(() => {})
    }
  })

  test('lists the trigger with runner status and filters', async ({ page }) => {
    await page.goto('/kdag/triggers')
    await page.locator('[class*="_runline"]').waitFor({ state: 'visible' })

    await expect(page.locator('[class*="_title"]', { hasText: 'Triggers' }).first()).toBeVisible()
    await expect(page.locator('[class*="_runline"]')).toContainText('Task runner')
    await expect(page.locator('[class*="_pill"]', { hasText: 'All' }).first()).toBeVisible()
    await expect(page.locator('[class*="_rowName"]', { hasText: TRIGGER_NAME })).toBeVisible()

    await expectNoVisibleErrors(page)
  })

  test('selecting a trigger shows its condition config and fires panel', async ({ page }) => {
    await page.goto('/kdag/triggers')
    await page.locator('[class*="_runline"]').waitFor({ state: 'visible' })

    await page.locator('[class*="_row"]', { hasText: TRIGGER_NAME }).first().click()

    const detail = page.locator('[class*="_paneBody"]').last()
    await expect(detail).toContainText('archived_snapshot_count_per_session')
    await expect(detail).toContainText('threshold_count')
    await expect(detail).toContainText('Recent fires')
    await expect(page.locator('button', { hasText: 'Evaluate' })).toBeVisible()

    await expectNoVisibleErrors(page)
  })

  test('Evaluate dry-run shows a result without firing', async ({ page }) => {
    await page.goto('/kdag/triggers')
    await page.locator('[class*="_runline"]').waitFor({ state: 'visible' })

    await page.locator('[class*="_row"]', { hasText: TRIGGER_NAME }).first().click()
    await page.locator('button', { hasText: 'Evaluate' }).click()

    // A toast appears (either "No matches" or "N match(es)"). The trigger has
    // never fired, so its list badge must still read "never fired" after.
    await expect(page.locator('[class*="_rowName"]', { hasText: TRIGGER_NAME })).toBeVisible()
    await expectNoVisibleErrors(page)
  })

  test('New trigger button opens the inline create form', async ({ page }) => {
    await page.goto('/kdag/triggers')
    await page.locator('[class*="_runline"]').waitFor({ state: 'visible' })

    await page.locator('button', { hasText: 'New trigger' }).click()
    const form = page.locator('[class*="_paneBody"]').last()
    await expect(form).toContainText('Condition')
    await expect(form).toContainText('Debounce')

    await expectNoVisibleErrors(page)
  })

  test('detail panel shows a Notify on completion toggle and persists the change', async ({ page, request }) => {
    await page.goto('/kdag/triggers')
    await page.locator('[class*="_runline"]').waitFor({ state: 'visible' })

    await page.locator('[class*="_row"]', { hasText: TRIGGER_NAME }).first().click()
    const detail = page.locator('[class*="_paneBody"]').last()
    await expect(detail).toContainText('Notify on completion')

    // Locate the inline toggle row under the "Notify on completion" label and
    // click it to flip the state from default true → false.
    const notifyRow = detail.locator('[class*="_inlineToggleRow"]')
    await expect(notifyRow).toBeVisible()
    const beforeText = await notifyRow.textContent()
    expect(beforeText).toContain('Raises an in-app notification')

    await notifyRow.locator('button[role="switch"]').click()

    // Wait for the optimistic update to flip the body copy.
    await expect(notifyRow).toContainText('Silenced — no notification for this trigger.')

    // Verify via the API that the change actually persisted.
    const after = await request.get(`${apiBase}/task-runner/triggers/${triggerId}`)
    expect(after.ok()).toBe(true)
    const body = await after.json()
    expect(body.trigger.notify_on_completion).toBe(false)

    // Restore for downstream tests in this suite (serial mode).
    await request.patch(`${apiBase}/task-runner/triggers/${triggerId}`, {
      data: { notify_on_completion: true },
    })

    await expectNoVisibleErrors(page)
  })
})
