import { expect, test } from '@playwright/test'

test('new team projects sort by display name and filter without losing selections', async ({ page }) => {
  await page.route('**/api/sse*', route => route.abort())
  await page.route('**/api/session-teams*', route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ teams: [] }),
  }))
  await page.route('**/api/projects*', route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ projects: [
      { id: 'z', handle: 'zulu', name: 'Zulu' },
      { id: 'b', handle: 'bravo-handle', name: 'Other name', display_name: 'Bravo' },
      { id: 'a', handle: 'alpha', name: 'Alpha' },
    ] }),
  }))

  await page.goto('/teams')
  await page.getByRole('button', { name: 'New Team' }).click()
  const choices = page.getByRole('group', { name: 'Projects' })
  const filter = choices.getByRole('searchbox', { name: 'Filter projects' })

  await expect(choices.locator('label')).toHaveText(['Alpha', 'Bravo', 'Zulu'])
  await choices.getByRole('checkbox', { name: 'Zulu' }).check()

  await filter.fill('bravo-handle')
  await expect(choices.locator('label')).toHaveText(['Bravo'])
  await filter.fill('missing')
  await expect(choices).toContainText('No projects match “missing”')
  await filter.clear()

  await expect(choices.locator('label')).toHaveText(['Alpha', 'Bravo', 'Zulu'])
  await expect(choices.getByRole('checkbox', { name: 'Zulu' })).toBeChecked()
})
