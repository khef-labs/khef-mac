import { test, expect } from '@playwright/test'

test.describe('Kdag definition favorites', () => {
  test('groups favorites and persists star changes', async ({ page }) => {
    const definitions = [
      {
        id: '019f0000-0000-7000-8000-000000000001',
        key: 'favorite-definition',
        name: 'Favorite Definition',
        description: 'Already favorited',
        is_system: true,
        is_favorite: true,
        step_count: 1,
        job_count: 2,
        last_used_at: null,
        created_at: '2026-09-25T12:00:00Z',
        updated_at: '2026-09-25T12:00:00Z',
      },
      {
        id: '019f0000-0000-7000-8000-000000000002',
        key: 'other-definition',
        name: 'Other Definition',
        description: 'Not yet favorited',
        is_system: false,
        is_favorite: false,
        step_count: 2,
        job_count: 0,
        last_used_at: null,
        created_at: '2026-09-25T11:00:00Z',
        updated_at: '2026-09-25T11:00:00Z',
      },
    ]

    await page.route(/\/api\/kdag\/definitions(?:\?.*)?$/, async (route) => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          definitions,
          pagination: { total_count: definitions.length, limit: 500, offset: 0, has_more: false },
        }),
      })
    })
    await page.route(/\/api\/kdag\/definitions\/other-definition$/, async (route) => {
      expect(route.request().method()).toBe('PATCH')
      expect(route.request().postDataJSON()).toEqual({ is_favorite: true })
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ updated: true }) })
    })
    await page.route(/\/api\/kdag\/definitions\/favorite-definition$/, async (route) => {
      expect(route.request().method()).toBe('PATCH')
      expect(route.request().postDataJSON()).toEqual({ is_favorite: false })
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ updated: true }) })
    })

    await page.goto('/kdag/definitions')

    const favorites = page.getByTestId('favorite-definitions-section')
    const others = page.getByTestId('other-definitions-section')
    await expect(favorites.locator('[data-definition-key="favorite-definition"]')).toBeVisible()
    await expect(others.locator('[data-definition-key="other-definition"]')).toBeVisible()

    await page.getByRole('button', { name: 'Favorite definition Other Definition' }).click()

    await expect(favorites.locator('[data-definition-key="other-definition"]')).toBeVisible()
    await expect(others.locator('[data-definition-key="other-definition"]')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Unfavorite definition Other Definition' })).toHaveAttribute('aria-pressed', 'true')

    await page.getByRole('button', { name: 'Unfavorite definition Favorite Definition' }).click()

    await expect(others.locator('[data-definition-key="favorite-definition"]')).toBeVisible()
    await expect(favorites.locator('[data-definition-key="favorite-definition"]')).toHaveCount(0)

    const filter = page.getByPlaceholder('Filter definitions...')
    await filter.fill('Other')
    await expect(page.getByRole('button', { name: 'Clear definition filter' })).toBeVisible()
    await expect(others.locator('[data-definition-key="favorite-definition"]')).toHaveCount(0)
    await page.getByRole('button', { name: 'Clear definition filter' }).click()
    await expect(filter).toHaveValue('')
    await expect(others.locator('[data-definition-key="favorite-definition"]')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Clear definition filter' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Favorite definition Favorite Definition' })).toHaveAttribute('aria-pressed', 'false')
  })
})
