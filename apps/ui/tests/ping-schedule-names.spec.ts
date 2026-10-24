import { test, expect } from '@playwright/test'

test('ping schedule name and daily cutoff fields preserve other selectors', async ({ page }) => {
  const id = '00000000-0000-4000-8000-000000000001'
  const schedule = {
    id,
    name: 'Ping Active Sessions',
    description: null,
    enabled: true,
    cron_expression: '@every 55m',
    timezone: 'UTC',
    job_definition_id: '00000000-0000-4000-8000-000000000002',
    kdag_job_request: {
      definition_key: 'ping-active-sessions',
      inputs: { targets: JSON.stringify({ include: ['project:khef', 'name:hana'], exclude: ['session:old'], quiet_hours: { enabled: true, start: '20:00', end: '08:00', timezone: 'America/Chicago' } }) },
    },
    next_run_at: '2026-10-13T15:00:00Z',
    misfire_policy: 'skip',
    catch_up_max: 50,
    created_by_session_id: null,
    created_at: '2026-10-13T14:00:00Z',
    updated_at: '2026-10-13T14:00:00Z',
    last_fire: null,
    recent_fires: [],
  }
  let savedTargets: { include: string[]; exclude: string[]; quiet_hours: { enabled: boolean; start: string; timezone: string } } | null = null
  await page.route('**/api/task-runner/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/status')) {
      await route.fulfill({ json: { enabled: true, intervalMs: 30000, stuckClaimCount: 0 } })
    } else if (path.endsWith(`/schedules/${id}`) && route.request().method() === 'PATCH') {
      const request = route.request().postDataJSON()
      savedTargets = JSON.parse(request.kdag_job_request.inputs.targets)
      await route.fulfill({ json: { schedule: { ...schedule, ...request } } })
    } else if (path.endsWith(`/schedules/${id}`)) {
      await route.fulfill({ json: { schedule } })
    } else if (path.endsWith('/schedules')) {
      await route.fulfill({ json: { schedules: [schedule], pagination: { total: 1, limit: 200, offset: 0, has_more: false } } })
    } else {
      await route.continue()
    }
  })

  await page.goto('/kdag/schedules')
  await page.locator('[class*="_row"]', { hasText: schedule.name }).first().click()
  await page.getByRole('button', { name: 'Edit' }).first().click()

  await expect(page.getByLabel('Include names')).toHaveValue('hana')
  await expect(page.getByLabel('Daily ping window')).toBeChecked()
  await expect(page.getByLabel('Stop at')).toHaveValue('20:00')
  await expect(page.getByLabel('Timezone')).toHaveValue('America/Chicago')
  await page.getByLabel('Include names').fill('hana, phil')
  await page.getByLabel('Exclude names').fill('bob, alice')
  await page.getByLabel('Stop at').fill('21:30')
  await page.getByLabel('Timezone').fill('America/New_York')
  await page.getByRole('button', { name: 'Save changes' }).click()

  await expect.poll(() => savedTargets).toEqual({
    include: ['project:khef', 'name:hana', 'name:phil'],
    exclude: ['session:old', 'name:bob', 'name:alice'],
    quiet_hours: { enabled: true, start: '21:30', timezone: 'America/New_York' },
  })
})
