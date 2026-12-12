import { test, expect } from '@playwright/test'

test.describe('Kdag dashboard filters', () => {
  for (const session of [
    { name: 'API cleanup', nickname: 'darla', expected: 'darla' },
    { name: 'rollout', nickname: 'rafa', expected: 'rafa' },
    { name: 'rollout', nickname: null, expected: '00000000' },
    { name: 'API cleanup', nickname: null, expected: 'API cleanup' },
  ]) {
    test(`filters session summary jobs and labels ${session.name}/${session.nickname} as ${session.expected}`, async ({ page }) => {
      await page.route('**/api/kdag/definitions?*', async (route) => {
        await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            definitions: [],
            pagination: { total_count: 0, limit: 500, offset: 0, has_more: false },
          }),
        })
      })

      await page.route('**/api/kdag/jobs?*', async (route) => {
        const url = new URL(route.request().url())
        const isSessionSummary = url.searchParams.get('job_type') === 'session_summary'
        const jobs = isSessionSummary
          ? [{
              id: '019f0000-0000-7000-8000-000000000001',
              job_type: 'session_summary',
              requested_by: 'test',
              assistant_handle: 'claude-code',
              project_id: null,
              project_handle: null,
              project_name: null,
              definition_key: 'summarize-session',
              definition_name: 'Summarize Session',
              session_id: '00000000-0000-7000-8000-000000000099',
              session_name: session.name,
              session_nickname: session.nickname,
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
            }]
          : []

        await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            jobs,
            pagination: { total_count: jobs.length, limit: 8, offset: 0, has_more: false },
            status_counts: { running: 0, queued: 0, pending: 0, failed: 0, completed: 1 },
            job_type_counts: { session_summary: 1 },
          }),
        })
      })

      await page.goto('/kdag')

      const filteredRequest = page.waitForRequest((request) => {
        const url = new URL(request.url())
        return url.pathname.endsWith('/api/kdag/jobs')
          && url.searchParams.get('job_type') === 'session_summary'
          && !url.searchParams.has('status')
      })
      const pill = page.getByRole('button', { name: 'Session Summary 1', exact: true })
      await pill.click()
      await filteredRequest

      await expect(pill).toHaveAttribute('aria-pressed', 'true')
      await expect(page.getByText('Summarize Session', { exact: true })).toBeVisible()
      await expect(page.getByText(`Session: ${session.expected}`, { exact: true })).toBeVisible()
      await expect(page.getByText('Session: rollout', { exact: true })).toHaveCount(0)
    })
  }
})
