import { test, expect } from '@playwright/test'
import { expectNoVisibleErrors, dismissSplash } from './utils/test-helpers'

test.describe('Live Messages page', () => {
  test('navigates from Sessions via the Live Messages link', async ({ page }) => {
    await page.goto('/sessions')
    await dismissSplash(page)

    const link = page.locator('[data-testid="sessions-page--live-messages-link"]')
    await expect(link).toBeVisible()
    await link.click()

    await expect(page).toHaveURL(/\/sessions\/live-messages$/)
    await expect(page.locator('[data-testid="live-messages-page"]')).toBeVisible()
    await expectNoVisibleErrors(page)
  })

  test('renders the page with title and a Sessions breadcrumb when opened directly', async ({ page }) => {
    await page.goto('/sessions/live-messages')
    await dismissSplash(page)
    await page.locator('[data-testid="live-messages-page"]').waitFor({ state: 'visible' })

    await expect(page.locator('[data-testid="live-messages-page"]')).toBeVisible()
    await expect(page.locator('[data-testid="live-messages--title"]')).toBeVisible()
    // Breadcrumb back to Sessions (rendered by PageHeader).
    await expect(page.locator('[data-testid="breadcrumb--sessions"]')).toBeVisible()
    await expectNoVisibleErrors(page)
  })

  test('shows an empty state or an inbox list without errors', async ({ page }) => {
    await page.goto('/sessions/live-messages')
    await dismissSplash(page)
    await page.locator('[data-testid="live-messages-page"]').waitFor({ state: 'visible' })

    // Either the empty state copy or at least one inbox row is present — both
    // are valid depending on whether anything is queued in the dev Redis.
    const empty = page.getByText('No pending live messages', { exact: false })
    const anyInbox = page.locator('[data-testid^="live-messages--inbox-"]')
    await expect(async () => {
      const hasEmpty = await empty.isVisible().catch(() => false)
      const inboxCount = await anyInbox.count()
      expect(hasEmpty || inboxCount > 0).toBeTruthy()
    }).toPass({ timeout: 8000 })

    await expectNoVisibleErrors(page)
  })
})

test('shows queued delivery and keeps manual retry queued while the prompt is busy', async ({ page }) => {
  const message = { id: 'waiting-message', from_session_id: 'sender-session', to_session_id: 'target-session', content: 'Review when ready', created_at: new Date().toISOString(), delivery_state: 'queued', delivery_error: 'Waiting for clear prompt.' }
  await page.route('**/api/live-messages', route => route.fulfill({ json: {
    inboxes: [{ to_session_id: 'target-session', to_nickname: 'recipient', to_active: true, to_project_handle: 'khef', count: 1, messages: [message], read: [] }], total_inboxes: 1,
  } }))
  await page.route('**/api/live-messages/target-session/messages/waiting-message/redeliver', route => route.fulfill({ json: { delivered: false, queued: true, delivery_error: 'Waiting for clear prompt.', message } }))
  await page.goto('/sessions/live-messages')
  await dismissSplash(page)
  await expect(page.locator('[data-testid="live-messages--message-waiting-message"]').getByText('Queued — retrying delivery', { exact: true })).toBeVisible()
  await expect(page.getByText('Last attempt: Waiting for clear prompt.', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Re-deliver', exact: true }).click()
  await expect(page.locator('[data-testid="toast"]').getByText('Queued — Waiting for clear prompt.', { exact: true })).toBeVisible()
  await expectNoVisibleErrors(page)
})

test('force delivery requires confirmation and sends the override for one message', async ({ page }) => {
  const message = { id: 'waiting-message', from_session_id: 'sender-session', to_session_id: 'target-session', content: 'Review when ready', created_at: new Date().toISOString(), delivery_state: 'notified' }
  await page.route('**/api/live-messages', route => route.fulfill({ json: {
    inboxes: [{ to_session_id: 'target-session', to_nickname: 'recipient', to_active: true, to_project_handle: 'khef', count: 1, messages: [message], read: [] }], total_inboxes: 1,
  } }))
  let forced = false
  await page.route('**/api/live-messages/target-session/messages/waiting-message/redeliver', route => {
    forced = route.request().postDataJSON()?.force === true
    return route.fulfill({ json: { delivered: true, queued: false, delivery_method: 'iterm', message } })
  })
  await page.goto('/sessions/live-messages')
  await dismissSplash(page)
  await page.getByRole('button', { name: 'Force delivery', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Force delivery' })).toBeVisible()
  await expect(page.getByRole('dialog').getByText('This message was already delivered, so the recipient may see it twice.', { exact: false })).toBeVisible()
  expect(forced).toBe(false)
  await page.getByTestId('confirm-modal--confirm-button').click()
  await expect(page.locator('[data-testid="toast"]').getByText('Force delivered via iterm')).toBeVisible()
  expect(forced).toBe(true)
  await expectNoVisibleErrors(page)
})
