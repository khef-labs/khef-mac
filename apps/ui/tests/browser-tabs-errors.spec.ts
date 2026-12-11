import { expect, test } from '@playwright/test'
import { topicFixture } from './fixtures/tabs-topics'

for (const endpoint of ['machines', 'latest']) {
  test(`first-load ${endpoint} plain-text gateway failure retries without flashing an error`, async ({
    page,
  }) => {
    const state = await topicFixture(page)
    let calls = 0
    await page.route(`**/api/browser-tabs/${endpoint}**`, async (route) => {
      if (++calls === 1)
        return route.fulfill({
          status: 502,
          contentType: 'text/plain',
          body: 'Bad gateway',
        })
      return route.fallback()
    })
    await page.reload()
    await expect.poll(() => calls).toBe(1)
    // Observe the interval before the automatic retry, rather than only the
    // recovered DOM: the transient failure must not flash a parse/error banner.
    const until = Date.now() + 1000
    while (Date.now() < until) {
      await expect(page.getByRole('alert')).toHaveCount(0)
      await page.waitForTimeout(100)
    }
    await expect.poll(() => calls).toBeGreaterThan(1)
    await expect(
      page.getByRole('button', { name: 'Capture now', exact: true }),
    ).toBeEnabled()
    await expect(page.getByRole('alert')).toHaveCount(0)
    expect(state.writes).toHaveLength(0)
  })

  test(`persistent first-load ${endpoint} gateway failure is understandable and recovers on the next good poll`, async ({
    page,
  }) => {
    const state = await topicFixture(page)
    let failing = true,
      calls = 0
    await page.route(`**/api/browser-tabs/${endpoint}**`, async (route) => {
      calls++
      if (failing)
        return route.fulfill({
          status: 502,
          contentType: 'text/plain',
          body: 'Bad gateway',
        })
      return route.fallback()
    })
    await page.reload()
    await expect(page.getByRole('alert')).toContainText(
      'Tabs is temporarily unavailable (HTTP 502)',
      { timeout: 10000 },
    )
    await expect(page.getByRole('alert')).not.toContainText('Unexpected token')
    expect(calls).toBeGreaterThanOrEqual(2)
    failing = false
    await expect(page.getByRole('alert')).toHaveCount(0, { timeout: 10000 })
    await expect(
      page.getByRole('button', { name: 'Capture now', exact: true }),
    ).toBeEnabled()
    expect(state.writes).toHaveLength(0)
  })
}

test('failed writes surface gateway and structured API errors without automatic replay', async ({
  page,
}) => {
  const state = await topicFixture(page)
  let writes = 0
  await page.route('**/api/browser-tabs/capture', async (route) => {
    writes++
    return writes === 1
      ? route.fulfill({
          status: 502,
          contentType: 'text/plain',
          body: 'Bad gateway',
        })
      : route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({
            error: 'Another capture is already running.',
          }),
        })
  })
  await page.getByRole('button', { name: 'Capture now', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText(
    'Tabs is temporarily unavailable (HTTP 502)',
  )
  const before = state.topicReads
  await expect.poll(() => state.topicReads).toBeGreaterThan(before)
  expect(writes).toBe(1)
  await page.getByRole('button', { name: 'Capture now', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveText(
    'Another capture is already running.',
  )
  expect(writes).toBe(2)
})
