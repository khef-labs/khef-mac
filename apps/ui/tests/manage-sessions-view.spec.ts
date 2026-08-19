import { test, expect } from '@playwright/test'
import { expectNoVisibleErrors } from './utils/test-helpers'

// Note: /sessions keeps live/polling connections open, so networkidle never
// settles — wait on concrete selectors instead of load state.

test.describe('Manage Sessions View', () => {
  test('view toggle switches between Browse and Manage', async ({ page }) => {
    await page.goto('/sessions')

    const browseBtn = page.locator('[data-testid="sessions-page--view-browse"]')
    const manageBtn = page.locator('[data-testid="sessions-page--view-manage"]')
    await expect(browseBtn).toBeVisible({ timeout: 15000 })
    await expect(manageBtn).toBeVisible()

    await manageBtn.click()
    expect(page.url()).toContain('view=manage')

    // Manage view shows its filter chips
    await expect(page.locator('[data-testid="manage-view--chip-no-summary"]')).toBeVisible()
    await expect(page.locator('[data-testid="manage-view--chip-no-name"]')).toBeVisible()
    await expect(page.locator('[data-testid="manage-view--chip-stubs"]')).toBeVisible()

    // Back to browse
    await browseBtn.click()
    expect(page.url()).not.toContain('view=manage')

    await expectNoVisibleErrors(page)
  })

  test('deep link with view=manage opens the manage view', async ({ page }) => {
    await page.goto('/sessions?view=manage')

    await expect(page.locator('[data-testid="manage-view--chip-no-summary"]')).toBeVisible({ timeout: 15000 })
    await expect(page.locator('[data-testid="manage-view--count"]')).toBeVisible()

    await expectNoVisibleErrors(page)
  })

  test('legacy view=unnamed deep link still opens the manage view', async ({ page }) => {
    await page.goto('/sessions?view=unnamed')

    await expect(page.locator('[data-testid="manage-view--chip-no-summary"]')).toBeVisible({ timeout: 15000 })
    await expect(page.locator('[data-testid="manage-view--count"]')).toBeVisible()

    await expectNoVisibleErrors(page)
  })

  test('no-summary chip narrows to unsummarized rows and selection drives the action bar', async ({ page }) => {
    await page.goto('/sessions?view=manage')

    await expect(page.locator('[data-testid="manage-view--count"]')).toBeVisible({ timeout: 15000 })

    // No chips are active by default — opt into the no-summary filter
    await page.locator('[data-testid="manage-view--chip-no-summary"]').click()

    // Wait for the fetch to land before counting rows
    const rows = page.locator('[data-testid^="manage-row--"]')
    await rows.first().waitFor({ timeout: 10000 }).catch(() => null)
    const rowCount = await rows.count()
    if (rowCount === 0) {
      test.skip(true, 'No unsummarized sessions in the dev database')
    }

    // With the chip active, every row's summary cell shows the placeholder
    await expect(rows.first().locator('[class*="_summaryEmpty_"]')).toHaveText('No summary')

    // Delete button disabled until something is selected
    const deleteBtn = page.locator('[data-testid="manage-view--delete-selected"]')
    await expect(deleteBtn).toBeDisabled()

    // Select all visible rows — delete button enables and shows the count
    await page.locator('[data-testid="manage-view--select-all"]').check()
    await expect(deleteBtn).toBeEnabled()
    await expect(deleteBtn).toContainText(`(${rowCount})`)

    // Deselect — disabled again
    await page.locator('[data-testid="manage-view--select-all"]').uncheck()
    await expect(deleteBtn).toBeDisabled()

    // Summarize button reflects all-in-view target when nothing is selected
    const summarizeBtn = page.locator('[data-testid="manage-view--summarize"]')
    await expect(summarizeBtn).toContainText('all in view')

    await expectNoVisibleErrors(page)
  })

  test('name filter narrows results and clears', async ({ page }) => {
    await page.goto('/sessions?view=manage')

    const countEl = page.locator('[data-testid="manage-view--count"]')
    await expect(countEl).toBeVisible({ timeout: 15000 })
    await expect(countEl).toHaveText(/\d+ sessions/)

    const rows = page.locator('[data-testid^="manage-row--"]')
    await rows.first().waitFor({ timeout: 10000 }).catch(() => null)
    if (await rows.count() === 0) {
      test.skip(true, 'No sessions in the dev database')
    }

    const parse = (s: string | null) => parseInt((s || '0').replace(/\D/g, ''), 10)
    const before = parse(await countEl.textContent())

    // A string unlikely to match any nickname, summary, or project
    const filterInput = page.locator('[data-testid="manage-view--filter-name"]')
    await filterInput.fill('zzzqqqxxx')

    await expect.poll(async () => parse(await countEl.textContent()), { timeout: 10000 }).toBe(0)
    await expect(rows).toHaveCount(0)

    // Clearing restores the unfiltered count
    await page.locator('[data-testid="manage-view--filter-clear"]').click()
    await expect(filterInput).toHaveValue('')
    await expect.poll(async () => parse(await countEl.textContent()), { timeout: 10000 }).toBe(before)

    await expectNoVisibleErrors(page)
  })

  test('clicking anywhere on a row navigates, but the checkbox still selects', async ({ page }) => {
    await page.goto('/sessions?view=manage')

    await expect(page.locator('[data-testid="manage-view--count"]')).toBeVisible({ timeout: 15000 })

    const rows = page.locator('[data-testid^="manage-row--"]')
    await rows.first().waitFor({ timeout: 10000 }).catch(() => null)
    if (await rows.count() === 0) {
      test.skip(true, 'No sessions in the dev database')
    }

    // Checkbox click selects the row without navigating away
    const firstRow = rows.first()
    await firstRow.locator('input[type="checkbox"]').check()
    await expect(page.locator('[data-testid="manage-view--delete-selected"]')).toBeEnabled()
    expect(page.url()).toContain('view=manage')
    await firstRow.locator('input[type="checkbox"]').uncheck()

    // Clicking a non-interactive cell (the project column) navigates to the session
    await firstRow.locator('[class*="_colProject_"]').click()
    await expect(page).toHaveURL(/\/sessions\/[0-9a-f-]+$/, { timeout: 10000 })

    await expectNoVisibleErrors(page)
  })

  test('column headers sort and toggle direction', async ({ page }) => {
    await page.goto('/sessions?view=manage')

    await expect(page.locator('[data-testid="manage-view--count"]')).toBeVisible({ timeout: 15000 })

    const rows = page.locator('[data-testid^="manage-row--"]')
    await rows.first().waitFor({ timeout: 10000 }).catch(() => null)
    if (await rows.count() < 2) {
      test.skip(true, 'Need at least two sessions to verify ordering')
    }

    // Started is the default sort, descending
    const started = page.locator('[data-testid="manage-view--sort-started_at"]')
    await expect(started).toHaveAttribute('aria-sort', 'descending')

    // Msgs adopts its own default (desc) and orders by message count
    const msgs = page.locator('[data-testid="manage-view--sort-message_count"]')
    await msgs.click()
    await expect(msgs).toHaveAttribute('aria-sort', 'descending')
    await expect(started).toHaveAttribute('aria-sort', 'none')

    const readMsgs = async () => {
      const cells = await rows.locator('[class*="_colMsgs_"]').allTextContents()
      return cells.map(t => parseInt(t.trim() || '0', 10))
    }
    await expect.poll(async () => {
      const counts = await readMsgs()
      return counts.every((n, i) => i === 0 || counts[i - 1] >= n)
    }, { timeout: 10000 }).toBe(true)

    // Re-clicking the active column flips to ascending
    await msgs.click()
    await expect(msgs).toHaveAttribute('aria-sort', 'ascending')
    await expect.poll(async () => {
      const counts = await readMsgs()
      return counts.every((n, i) => i === 0 || counts[i - 1] <= n)
    }, { timeout: 10000 }).toBe(true)

    // Name is a text column, so it defaults to ascending
    const name = page.locator('[data-testid="manage-view--sort-name"]')
    await name.click()
    await expect(name).toHaveAttribute('aria-sort', 'ascending')

    await expectNoVisibleErrors(page)
  })

  test('stub filter narrows to low-message sessions', async ({ page }) => {
    await page.goto('/sessions?view=manage')

    const countEl = page.locator('[data-testid="manage-view--count"]')
    await expect(countEl).toBeVisible({ timeout: 15000 })
    await expect(countEl).toHaveText(/\d+ sessions/)
    const before = await countEl.textContent()

    await page.locator('[data-testid="manage-view--chip-stubs"]').click()

    // Wait for the re-query to land, then compare
    const parse = (s: string | null) => parseInt((s || '0').replace(/\D/g, ''), 10)
    await expect(countEl).toHaveText(/\d+ sessions/)
    await expect
      .poll(async () => parse(await countEl.textContent()), { timeout: 10000 })
      .toBeLessThanOrEqual(parse(before))

    await expectNoVisibleErrors(page)
  })
})
