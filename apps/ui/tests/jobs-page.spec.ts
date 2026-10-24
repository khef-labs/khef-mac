import { test, expect } from '@playwright/test'

const jobs = {
  session_summary: {
    id: '019f0000-0000-7000-8000-000000000001',
    job_type: 'session_summary',
    requested_by: 'test',
    assistant_handle: 'claude-code',
    project_id: null,
    project_handle: null,
    project_name: null,
    definition_key: 'summarize-session',
    definition_name: 'Summarize Session',
    latest_run: {
      id: '019f0000-0000-7000-8000-000000000011',
      status: 'completed',
      model: null,
      exit_code: 0,
      error: null,
      duration_ms: 1000,
      step_count: 1,
      steps_completed: 1,
      started_at: '2026-09-25T12:00:00Z',
      completed_at: '2026-09-25T12:00:01Z',
      created_at: '2026-09-25T12:00:00Z',
    },
    created_at: '2026-09-25T12:00:00Z',
  },
  custom: {
    id: '019f0000-0000-7000-8000-000000000002',
    job_type: 'custom',
    requested_by: 'test',
    assistant_handle: 'claude-code',
    project_id: null,
    project_handle: null,
    project_name: null,
    definition_key: 'single-prompt',
    definition_name: 'Single Prompt',
    latest_run: null,
    created_at: '2026-09-25T11:00:00Z',
  },
}

test.describe('Jobs page type filter', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('**/api/kdag/jobs/types', async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          job_types: [
            { key: 'session_summary', description: 'Summarize a synced session transcript' },
            { key: 'custom', description: 'Run a custom prompt' },
            { key: 'session_rehydrate', description: 'Deprecated rehydration job' },
          ],
        }),
      })
    })
    await page.route('**/api/kdag/definitions?*', async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          definitions: [
            { key: 'summarize-session', name: 'Summarize Session' },
            { key: 'single-prompt', name: 'Single Prompt' },
          ],
          pagination: { total_count: 2, limit: 500, offset: 0, has_more: false },
        }),
      })
    })
    await page.route('**/api/kdag/jobs?*', async (route) => {
      const type = new URL(route.request().url()).searchParams.get('job_type')
      const matchingJobs = type ? [jobs[type as keyof typeof jobs]].filter(Boolean) : Object.values(jobs)
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          jobs: matchingJobs,
          pagination: { total_count: matchingJobs.length, limit: 20, offset: 0, has_more: false },
          status_counts: { completed: 1, pending: 1 },
          job_type_counts: { session_summary: 1, custom: 1 },
        }),
      })
    })
  })

  test('filters jobs by type and persists the selection in the URL', async ({ page }) => {
    await page.goto('/kdag/jobs')

    const typeFilter = page.getByRole('button', { name: 'Filter by job type: All types' })
    await expect(page.getByText('Summarize Session', { exact: true })).toBeVisible()
    await expect(page.getByText('Single Prompt', { exact: true })).toBeVisible()

    const filteredRequest = page.waitForRequest((request) => {
      const url = new URL(request.url())
      return url.pathname.endsWith('/api/kdag/jobs') && url.searchParams.get('job_type') === 'session_summary'
    })
    await typeFilter.click()
    await expect(page.getByRole('option', { name: /Deprecated rehydration job/ })).toHaveCount(0)
    await page.getByRole('option', { name: /session summary/ }).click()
    await filteredRequest

    await expect(page).toHaveURL(/job_type=session_summary/)
    await expect(page.getByRole('button', { name: 'Filter by job type: session summary' })).toBeVisible()
    await expect(page.getByText('Summarize Session', { exact: true })).toBeVisible()
    await expect(page.getByText('Single Prompt', { exact: true })).toBeHidden()
  })

  test('restores the type filter from the URL', async ({ page }) => {
    await page.goto('/kdag/jobs?job_type=custom')

    await expect(page.getByRole('button', { name: 'Filter by job type: custom' })).toBeVisible()
    await expect(page.getByText('Single Prompt', { exact: true })).toBeVisible()
    await expect(page.getByText('Summarize Session', { exact: true })).toBeHidden()
  })

  test('provides a Session Summary quick-filter pill', async ({ page }) => {
    await page.goto('/kdag/jobs')

    const pill = page.getByRole('button', { name: /^Session Summary/ })
    await expect(pill).toHaveAttribute('aria-pressed', 'false')

    await pill.click()
    await expect(page).toHaveURL(/job_type=session_summary/)
    await expect(pill).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('button', { name: 'Filter by job type: session summary' })).toBeVisible()
    await expect(page.getByText('Summarize Session', { exact: true })).toBeVisible()
    await expect(page.getByText('Single Prompt', { exact: true })).toBeHidden()

    await pill.click()
    await expect(page).not.toHaveURL(/job_type=/)
    await expect(pill).toHaveAttribute('aria-pressed', 'false')
    await expect(page.getByRole('button', { name: 'Filter by job type: All types' })).toBeVisible()
  })

  test('clears definition search and selected definitions from the filter box', async ({ page }) => {
    await page.goto('/kdag/jobs')
    const filter = page.getByPlaceholder('Filter definitions...')
    await filter.fill('Summarize')
    const clear = page.getByRole('button', { name: 'Clear definition filter' })
    await expect(clear).toBeVisible()
    await clear.click()
    await expect(filter).toHaveValue('')

    await filter.fill('Summarize')
    await page.locator('label').filter({ hasText: 'Summarize Session' }).getByRole('checkbox').check()
    await expect(page).toHaveURL(/definition_key=summarize-session/)
    await expect(clear).toBeVisible()
    await clear.click()
    await expect(page).not.toHaveURL(/definition_key=/)
    await expect(page.locator('input[class*="defComboboxInput"]')).toHaveValue('')
    await expect(clear).toHaveCount(0)
  })
})
