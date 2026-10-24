import { expect, test } from '@playwright/test'
import { expectNoVisibleErrors } from './utils/test-helpers'

test('shows the daily Claude gauge and supports the Today range', async ({ page }) => {
  let usageSince: string | null = null
  let usageAssistant: string | null = null
  await page.route('**/api/stats/overview*', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        memories: { total: 0, by_type: [], by_project: [], oldest: null, newest: null },
        projects: { total: 0 },
        tags: { total: 0, top: [] },
        relations: { total: 0, by_type: [] },
        files: { total: 0, total_size: 0 },
        database: { size: 0, size_human: '0 B' },
        health: { stale_todos: 0, orphan_count: 0, connected_count: 0, pending_decisions: 0, total_memories: 0 },
      }),
    })
  })
  await page.route('**/api/stats/usage*', async (route) => {
    const url = new URL(route.request().url())
    usageSince = url.searchParams.get('since')
    usageAssistant = url.searchParams.get('assistant')
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        assistant: usageAssistant || 'claude-code',
        assistant_label: usageAssistant === 'codex-cli' ? 'Codex' : 'Claude',
        total_sessions: 0,
        total_input_tokens: 5,
        total_output_tokens: 20,
        total_cache_creation_tokens: 10,
        total_cache_read_tokens: 90,
        cache_hit_rate: 0.9,
        estimated_cost: 0,
        estimated_cost_complete: true,
        unpriced_models: [],
        by_model: [{ model: 'claude-sonnet-4-6', session_count: 0, total_tokens: 25, estimated_cost: 0.01, priced: true }],
        by_project: [],
        weekly_usage: [],
        recent_sessions: [],
      }),
    })
  })
  await page.route('**/api/stats/usage/today*', async (route) => {
    const assistant = new URL(route.request().url()).searchParams.get('assistant') || 'claude-code'
    const isCodex = assistant === 'codex-cli'
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        assistant,
        assistant_label: isCodex ? 'Codex' : 'Claude',
        day: '2026-08-25',
        timezone: 'America/Chicago',
        limit_usd: isCodex ? 0 : 250,
        warn_percent: 85,
        quota_warn_percent: 85,
        spend_usd: isCodex ? 12.5 : 125,
        percent: isCodex ? 0 : 50,
        burn_rate_usd_per_hour: 10,
        projected_usd: 180,
        starts_at: '2026-08-25T00:00:00-05:00',
        resets_at: '2026-08-26T00:00:00-05:00',
        seconds_until_reset: 12_600,
        by_model: [{
          model: isCodex ? 'gpt-5.3-codex' : 'claude-opus-5',
          spend_usd: isCodex ? 12.5 : 125,
          input_tokens: 1,
          output_tokens: 1,
          cache_read_tokens: isCodex ? 3 : 1,
          cache_creation_tokens: 1,
        }],
        by_hour: Array.from({ length: 24 }, (_, hour) => ({ hour, spend_usd: hour === 10 ? 10 : 0 })),
        top_sessions: isCodex
          ? [{ nickname: 'codex-session', project: 'khef', spend_usd: 8, estimated_cost_complete: false, cache_hit_rate: 0.75 }]
          : [
              { nickname: 'claude-session', project: 'khef', spend_usd: 80, estimated_cost_complete: true, cache_hit_rate: 0.5 },
              { nickname: 'uncached-session', project: null, spend_usd: 3, estimated_cost_complete: true, cache_hit_rate: null },
            ],
        provider_quota: isCodex ? {
          primary: { used_percent: 42.5, window_minutes: 10080, resets_at: '2026-09-01T12:00:00.000Z' },
          secondary: null,
          plan_type: 'plus',
          spend_control_reached: false,
          credits: { has_credits: false, unlimited: false, balance: '0' },
          observed_at: '2026-08-25T12:00:00.000Z',
        } : null,
        unpriced_models: [],
        estimated_cost_complete: true,
      }),
    })
  })

  await page.goto('/stats')
  await page.getByRole('button', { name: 'Daily Usage' }).click()

  // The gauge lives on its own tab and is not gated on the Claude Usage fetch.
  await expect(page.getByTestId('stats-page--today-tab')).toBeVisible()
  await expect(page.getByTestId('stats-page--today-card')).toBeVisible()
  await expect(page.getByTestId('stats-page--today-spend')).toContainText('$125.00')
  await expect(page.getByTestId('stats-page--today-cache-hit-rate')).toHaveText('33%')
  await expect(page.getByText('Cache 50%')).toBeVisible()
  await expect(page.getByText('Cache —')).toBeVisible()
  const gauge = page.getByTestId('stats-page--today-gauge')
  await expect(gauge).toHaveAttribute('aria-valuenow', '50')
  await expect(gauge.locator('div')).toHaveAttribute('style', /width:\s*50%/)
  await expectNoVisibleErrors(page)

  // The Today range pill drives the filtered Usage History tab, not the gauge.
  await page.getByRole('button', { name: 'Usage History' }).click()
  await expect(page.getByText('Cache Hit Rate')).toBeVisible()
  await expect(page.getByText('90%')).toBeVisible()
  await expect(page.getByText('Token Distribution by Model')).toBeVisible()
  await expect(page.getByText('Sonnet 4 6')).toBeVisible()
  const today = page.getByTestId('stats-page--range-today')
  await today.click()
  await expect(today).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => usageSince).toBe('2026-08-25T00:00:00-05:00')
  await expect.poll(() => usageAssistant).toBe('claude-code')
  await expectNoVisibleErrors(page)

  await page.getByRole('button', { name: 'Daily Usage' }).click()
  await page.getByTestId('stats-page--usage-assistant-codex').click()
  await expect(page.getByTestId('stats-page--codex-provider-quota')).toContainText('42.5%')
  await expect(page.getByTestId('stats-page--today-spend')).toContainText('$12.50')
  await expect(page.getByTestId('stats-page--today-cache-hit-rate')).toHaveText('60%')
  await expect(page.getByText('Cache 75%')).toBeVisible()
  await expect(page.getByText('codex-session · khef').locator('..').getByText('—', { exact: true })).toBeVisible()
  await page.reload()
  await expect(page.getByTestId('stats-page--usage-assistant-codex')).toHaveAttribute('aria-pressed', 'true')

  const limitLink = page.getByTestId('stats-page--today-limit-link')
  await expect(limitLink).toHaveAttribute('href', '/settings/usage')
  await expect(limitLink).toHaveAttribute('title', 'Change usage limits in Settings')
  await limitLink.click()
  await expect(page).toHaveURL(/\/settings\/usage$/)
})
