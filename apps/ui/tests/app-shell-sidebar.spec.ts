import { test, expect } from '@playwright/test'

test('collapses the main sidebar to an icon rail and restores it after reload', async ({ page }) => {
  await page.goto('/search')

  const sidebar = page.getByTestId('app-sidebar')
  const toggle = page.getByTestId('sidebar-toggle')
  const logo = page.getByRole('link', { name: 'Khef home' })
  await expect(toggle).toHaveAttribute('aria-label', 'Collapse sidebar')
  expect((await logo.boundingBox())!.y + (await logo.boundingBox())!.height).toBeLessThan((await toggle.boundingBox())!.y)
  const logoIcon = (await logo.locator('img').boundingBox())!
  const searchIcon = (await page.getByTestId('nav--search').locator('svg').boundingBox())!
  expect(Math.abs((logoIcon.x + logoIcon.width / 2) - (searchIcon.x + searchIcon.width / 2))).toBeLessThanOrEqual(2)
  await expect.poll(async () => Math.round((await sidebar.boundingBox())!.width)).toBe(240)

  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-label', 'Expand sidebar')
  await expect.poll(async () => Math.round((await sidebar.boundingBox())!.width)).toBe(64)
  expect((await logo.boundingBox())!.y + (await logo.boundingBox())!.height).toBeLessThan((await toggle.boundingBox())!.y)
  await expect(page.getByTestId('nav--search')).toHaveAttribute('title', 'Search')
  await expect(page.getByTestId('nav--search').locator('span')).toBeHidden()
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('khef-state') || '{}').shell.sidebarCollapsed)).toBe(true)

  await page.goto('/chat')
  await expect.poll(() => page.evaluate(() =>
    [...document.querySelectorAll('main *')].some(element => {
      const style = getComputedStyle(element)
      return style.position === 'fixed' && style.left === '64px'
    })
  )).toBe(true)

  await page.reload()
  await expect.poll(async () => Math.round((await sidebar.boundingBox())!.width)).toBe(64)
  await toggle.click()
  await expect.poll(async () => Math.round((await sidebar.boundingBox())!.width)).toBe(240)
  await expect(page.getByTestId('nav--search').locator('span')).toBeVisible()
})

test('opens and closes navigation on a narrow viewport', async ({ page }) => {
  await page.setViewportSize({ width: 500, height: 800 })
  await page.goto('/search')

  const sidebar = page.getByTestId('app-sidebar')
  await expect(page.getByRole('button', { name: 'Open navigation' })).toBeVisible()
  await page.getByRole('button', { name: 'Open navigation' }).click()
  await expect.poll(async () => Math.round((await sidebar.boundingBox())!.x)).toBe(0)
  await page.getByRole('button', { name: 'Close navigation' }).last().click()
  await expect.poll(async () => Math.round((await sidebar.boundingBox())!.x)).toBe(-280)
})
