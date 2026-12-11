import { test, expect } from '@playwright/test'

test('apps can be started and stopped and failures remain actionable', async ({ page }) => {
  let state = 'stopped'
  let desired = false
  await page.route('**/api/local-apps/**', async route => {
    const action = new URL(route.request().url()).pathname.split('/').pop()
    if (action === 'start') { state = 'running'; desired = true }
    if (action === 'restart') { state = 'running'; desired = true }
    if (action === 'stop') { state = 'stopped'; desired = false }
    await route.fulfill({ json: { error: null, apps: [{ id: 'sample', name: 'Sample app', description: 'Example', url: 'http://127.0.0.1:4310', inherit_theme: true, state, desired, logs: '' }] } })
  })
  await page.setViewportSize({ width: 320, height: 700 })
  await page.goto('/apps')
  await expect(page.getByRole('heading', { name: 'Apps', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Start Sample app' }).click()
  await expect(page.getByRole('button', { name: 'Stop Sample app' })).toBeVisible()
  await page.getByRole('button', { name: 'Restart Sample app' }).click()
  await expect(page.getByRole('button', { name: 'Stop Sample app' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Open Sample app' })).toHaveAttribute('href', /http:\/\/127\.0\.0\.1:4310\/\?khef_theme=(light|dark)/)
  await page.getByRole('button', { name: 'Stop Sample app' }).click()
  await expect(page.getByRole('button', { name: 'Start Sample app' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy()
})

test('a failed app can be retried or stopped and stale polls cannot undo stop', async ({ page }) => {
  let listCount = 0
  let state = 'failed'
  let desired = true
  await page.route('**/api/local-apps/**', async route => {
    const action = new URL(route.request().url()).pathname.split('/').pop()
    if (action === 'list') {
      listCount++
      if (listCount === 2) {
        await new Promise(resolve => setTimeout(resolve, 1500))
        await route.fulfill({ json: { error: null, apps: [{ id: 'sample', name: 'Sample app', state: 'failed', desired: true, logs: '' }] } }).catch(() => {})
        return
      }
    }
    if (action === 'stop') { state = 'stopped'; desired = false }
    await route.fulfill({ json: { error: null, apps: [{ id: 'sample', name: 'Sample app', state, desired, logs: '' }] } })
  })
  await page.goto('/apps')
  await expect(page.getByRole('button', { name: 'Retry Sample app' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Stop Sample app' })).toBeVisible()
  await expect.poll(() => listCount, { timeout: 6000 }).toBeGreaterThanOrEqual(2)
  await page.getByRole('button', { name: 'Stop Sample app' }).click()
  await expect(page.getByRole('button', { name: 'Start Sample app' })).toBeVisible()
  await page.waitForTimeout(1800)
  await expect(page.getByRole('button', { name: 'Start Sample app' })).toBeVisible()
})

test('log controls show the preview and open the full log', async ({ page }) => {
  await page.context().route('**/api/local-apps/**', async route => {
    if (route.request().url().endsWith('/log-link')) return route.fulfill({ json: { url: '/api/local-apps/logs/example' } })
    if (route.request().url().endsWith('/logs/example')) return route.fulfill({ body: 'full retained log', contentType: 'text/plain' })
    await route.fulfill({ json: { error: null, apps: [{ id: 'sample', name: 'Sample app', state: 'running', desired: true, hasLogs: true, logs: 'last line' }] } })
  })
  await page.goto('/apps')
  const toggle = page.getByRole('button', { name: 'Logs' })
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await toggle.click()
  await expect(page.getByText('last line')).toBeVisible()
  const popup = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Open full log for Sample app' }).click()
  const tab = await popup
  await expect(tab.getByText('full retained log')).toBeVisible()
})

test('standalone apps keep their original URL when theme sharing is not enabled', async ({ page }) => {
  await page.route('**/api/local-apps/**', route => route.fulfill({ json: { error: null, apps: [{ id: 'legacy', name: 'Legacy', state: 'running', desired: true, url: 'http://127.0.0.1:4311', logs: '' }] } }))
  await page.goto('/apps')
  await expect(page.getByRole('link', { name: 'Open Legacy' })).toHaveAttribute('href', 'http://127.0.0.1:4311')
})
