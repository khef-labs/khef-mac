import { test, expect } from '@playwright/test'
import { expectNoVisibleErrors, resolveApiBase, retryOn429 } from './utils/test-helpers'

test.describe.configure({ mode: 'serial' })

test.describe('Notifications settings — Triggered jobs card', () => {
  test.skip(!process.env.KHEF_USE_TEST_ENV, 'Mutates settings — requires test env')
  let apiBase: string

  test.beforeAll(async ({ request }) => {
    apiBase = await resolveApiBase(request)
    // Reset to default (enabled) before the suite.
    await retryOn429(() =>
      request.patch(`${apiBase}/settings`, {
        data: { 'notifications.triggered.bell': 'true' },
      }),
    )
  })

  test.afterAll(async ({ request }) => {
    // Restore default after the suite — keep dev/test state predictable.
    await request.patch(`${apiBase}/settings`, {
      data: { 'notifications.triggered.bell': 'true' },
    })
  })

  test('shows the Triggered jobs card and persists the toggle', async ({ page, request }) => {
    await page.goto('/settings/notifications')
    await page.waitForLoadState('networkidle')

    // The card is identified by its h2 title — the schema doesn't expose data-testid here.
    const card = page.locator('section', { hasText: 'Triggered jobs' })
    await expect(card).toBeVisible()
    await expect(card).toContainText('Notifications when a kdag job finishes')

    // Toggle off the Bell + toast switch (first switch in the card).
    const toggle = card.locator('button[role="switch"]').first()
    await toggle.click()

    // Save via the save button (or Cmd+S — either should work)
    await page.locator('button', { hasText: /Save settings/i }).click()
    await expect(page.locator('text=Settings saved successfully')).toBeVisible({ timeout: 3000 })

    // Verify via API
    const res = await request.get(`${apiBase}/settings`)
    expect(res.ok()).toBe(true)
    const body = await res.json()
    const map: Record<string, string> = {}
    for (const row of body.settings) map[row.key] = row.value
    expect(map['notifications.triggered.bell']).toBe('false')

    await expectNoVisibleErrors(page)
  })
})

test.describe('Notifications settings — Desktop notifications card (permission-only)', () => {
  test.skip(!process.env.KHEF_USE_TEST_ENV, 'Requires test env')

  test('Enable button requests permission and shows granted state', async ({ page }) => {
    // Stub the Notification API so the permission gesture resolves to 'granted'
    // deterministically — Playwright can't click a real OS permission prompt.
    // There is no khef-side toggle or saved setting now: granting permission is
    // the only control, so nothing is PATCHed to the backend.
    await page.addInitScript(() => {
      class FakeNotification {
        static permission: NotificationPermission = 'default'
        static requestPermission() {
          FakeNotification.permission = 'granted'
          return Promise.resolve<NotificationPermission>('granted')
        }
        onclick: (() => void) | null = null
        close() {}
        constructor(_t: string, _o?: unknown) {}
      }
      // @ts-expect-error override for test
      window.Notification = FakeNotification
    })

    await page.goto('/settings/notifications')
    await page.waitForLoadState('networkidle')

    const card = page.locator('section', { hasText: 'Desktop notifications' })
    await expect(card).toBeVisible()

    // 'default' permission → an Enable button is shown.
    const enableBtn = card.locator('button', { hasText: /Enable desktop notifications/i })
    await expect(enableBtn).toBeVisible()
    await enableBtn.click()

    // After granting, the card shows the enabled/granted copy and no Enable button.
    await expect(card).toContainText(/Enabled/i)
    await expect(card.locator('button', { hasText: /Enable desktop notifications/i })).toHaveCount(0)

    await expectNoVisibleErrors(page)
  })

  test('shows blocked copy and no Enable button when permission is denied', async ({ page }) => {
    await page.addInitScript(() => {
      class FakeNotification {
        static permission: NotificationPermission = 'denied'
        static requestPermission() { return Promise.resolve<NotificationPermission>('denied') }
        onclick: (() => void) | null = null
        close() {}
        constructor(_t: string, _o?: unknown) {}
      }
      // @ts-expect-error override for test
      window.Notification = FakeNotification
    })

    await page.goto('/settings/notifications')
    await page.waitForLoadState('networkidle')

    const card = page.locator('section', { hasText: 'Desktop notifications' })
    await expect(card).toBeVisible()
    await expect(card).toContainText(/blocked|denied/i)
    // No Enable button when already hard-denied (browser won't re-prompt).
    await expect(card.locator('button', { hasText: /Enable desktop notifications/i })).toHaveCount(0)

    await expectNoVisibleErrors(page)
  })
})
