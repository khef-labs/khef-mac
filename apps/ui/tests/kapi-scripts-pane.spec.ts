import { test, expect } from '@playwright/test'
import { expectNoVisibleErrors, resolveApiBase } from './utils/test-helpers'

test.describe.configure({ mode: 'serial' })

/**
 * The Scripts tab stacks Pre-request, Post-request, and Test in a fixed-height
 * pane. The first two carry explicit pixel heights from their resizers while
 * Test is flex-sized, so a long pre-request script consumed the whole pane and
 * Test collapsed to just its header and Save button — visible but unusable,
 * with no way to scroll to it.
 */

test.describe('kapi scripts pane', () => {
  test.skip(
    !process.env.KHEF_USE_TEST_ENV,
    'Creates KAPI fixtures — requires the isolated test environment'
  )

  let apiBase = ''
  let collectionId = ''
  const stamp = Date.now()
  const collectionHandle = `e2e-scripts-${stamp}`

  test.beforeAll(async ({ request }) => {
    apiBase = await resolveApiBase(request)

    const colRes = await request.post(`${apiBase}/kapi/collections`, {
      data: { handle: collectionHandle, name: `E2E scripts ${stamp}` },
    })
    expect(colRes.ok()).toBeTruthy()
    collectionId = (await colRes.json()).collection.id

    const folderRes = await request.post(
      `${apiBase}/kapi/collections/${collectionId}/folders`,
      { data: { handle: 'probe', name: 'Probe', base_url: apiBase.replace(/\/$/, '') } }
    )
    expect(folderRes.ok()).toBeTruthy()
    const folderId = (await folderRes.json()).folder.id

    // A 43-line pre-request script, matching the reported case (an OAuth token
    // fetch with caching) that pushed Test off the pane.
    const longPre = Array.from(
      { length: 43 },
      (_, i) => `// pre-request line ${i + 1}`
    ).join('\n')

    const reqRes = await request.post(
      `${apiBase}/kapi/folders/${folderId}/requests`,
      {
        data: {
          name: 'Long scripts',
          method: 'GET',
          path: '/stats',
          pre_script_content: longPre,
          pre_script_language: 'javascript',
          test_script_content: 'khef.expect(khef.response.status === 200, "ok");',
          test_script_language: 'javascript',
        },
      }
    )
    expect(reqRes.ok()).toBeTruthy()
  })

  test.afterAll(async ({ request }) => {
    if (collectionId) {
      const response = await request.delete(`${apiBase}/kapi/collections/${collectionId}`)
      expect(response.ok(), `Failed to delete KAPI test collection ${collectionId}`).toBeTruthy()
    }
  })

  test('keeps the Test editor usable under a long pre-request script', async ({ page }) => {
    await page.goto(`/kapi/${collectionHandle}`)
    await page.waitForLoadState('domcontentloaded')

    await page.locator('[data-testid="kapi--tree-filter"]').fill('Long scripts')
    const row = page.getByText('Long scripts', { exact: true }).last()
    await expect(row).toBeVisible({ timeout: 15000 })
    await row.click()

    await page.locator('[data-testid="kapi--tab-scripts"]').click()
    await expect(page.locator('[data-testid="kapi--script-save-test"]')).toBeVisible({
      timeout: 15000,
    })

    // Note the trailing underscore: the CSS-module suffix distinguishes the
    // section from its own header, which also starts with "scriptSection".
    const testSection = page.locator('[class*="scriptSection_"]').last()
    const box = await testSection.boundingBox()
    expect(box, 'Test section should be laid out').toBeTruthy()
    // Header alone is ~30px; anything near that means the editor collapsed.
    expect(box!.height).toBeGreaterThan(120)

    // The pane scrolls rather than squeezing the sections to fit.
    const scrolls = await testSection.evaluate((el) => {
      const pane = el.parentElement!
      return pane.scrollHeight > pane.clientHeight
    })
    expect(scrolls).toBe(true)

    await expectNoVisibleErrors(page)
  })
})
