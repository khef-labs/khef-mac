import { test, expect } from '@playwright/test'
import { expectNoVisibleErrors, resolveApiBase } from './utils/test-helpers'

test.describe.configure({ mode: 'serial' })

/**
 * The kapi response pane used to render nothing useful until a request had been
 * sent: the Tests tab greyed out with no results, and response headers had no
 * home at all.
 *
 * Covers:
 * - After a run, Tests reports pass/total and lists each assertion
 * - Response headers render in their own tab with a count badge
 */

test.describe('kapi response pane tabs', () => {
  let apiBase = ''
  let collectionId = ''
  const stamp = Date.now()
  const collectionHandle = `e2e-resptabs-${stamp}`

  test.beforeAll(async ({ request }) => {
    apiBase = await resolveApiBase(request)
    // Target the API's own /stats endpoint — a stable JSON body with real
    // response headers, no external service needed.
    const base = apiBase.replace(/\/$/, '')

    const colRes = await request.post(`${apiBase}/kapi/collections`, {
      data: { handle: collectionHandle, name: `E2E resp tabs ${stamp}` },
    })
    expect(colRes.ok()).toBeTruthy()
    collectionId = (await colRes.json()).collection.id

    const folderRes = await request.post(
      `${apiBase}/kapi/collections/${collectionId}/folders`,
      { data: { handle: 'probe', name: 'Probe', base_url: base } }
    )
    expect(folderRes.ok()).toBeTruthy()
    const folderId = (await folderRes.json()).folder.id

    const reqRes = await request.post(
      `${apiBase}/kapi/folders/${folderId}/requests`,
      {
        data: {
          name: 'Stats probe',
          method: 'GET',
          path: '/stats',
          test_script_content:
            'const body = JSON.parse(khef.response.body);\n' +
            'khef.expect(khef.response.status === 200, "status is 200");\n' +
            'khef.expect(typeof body.memories.total === "number", "memories.total is a number");',
          test_script_language: 'javascript',
        },
      }
    )
    expect(reqRes.ok()).toBeTruthy()

    // A request that cannot connect: the run records a transport error and no
    // response headers, which is the case the Headers empty state covers.
    // Created directly in its own folder — folder_id is not patchable.
    const deadFolderRes = await request.post(
      `${apiBase}/kapi/collections/${collectionId}/folders`,
      // Port 1 is reserved; nothing listens there.
      { data: { handle: 'dead', name: 'Dead', base_url: 'http://127.0.0.1:1' } }
    )
    expect(deadFolderRes.ok()).toBeTruthy()
    const deadFolderId = (await deadFolderRes.json()).folder.id

    const deadRes = await request.post(
      `${apiBase}/kapi/folders/${deadFolderId}/requests`,
      { data: { name: 'Dead endpoint', method: 'GET', path: '/nope' } }
    )
    expect(deadRes.ok()).toBeTruthy()
  })

  test.afterAll(async ({ request }) => {
    if (collectionId) {
      await request.delete(`${apiBase}/kapi/collections/${collectionId}`)
    }
  })

  test('reports tests and renders response headers after a run', async ({ page }) => {
    // networkidle never settles here — the app holds an event stream open — so
    // wait on the seeded row instead.
    await page.goto(`/kapi/${collectionHandle}`)
    await page.waitForLoadState('domcontentloaded')

    // Folder expansion persists across loads, so filter the tree instead of
    // toggling folders — the filter surfaces matching requests either way.
    await page.locator('[data-testid="kapi--tree-filter"]').fill('Stats probe')
    const row = page.getByText('Stats probe', { exact: true }).last()
    await expect(row).toBeVisible({ timeout: 15000 })
    await row.click()

    // The response pane has no tabs before a run — the request's test script is
    // visible (and editable) in the Scripts tab instead.
    await expect(page.getByText('Press Send to execute this request.')).toBeVisible({
      timeout: 10000,
    })

    await page.locator('[data-testid="kapi--send"]').click()

    // Tests tab reports the pass count and lists each assertion.
    const testsTab = page.locator('[data-testid="kapi--response-tab-tests"]')
    await expect(testsTab).toContainText('2/2', { timeout: 20000 })
    await testsTab.click()
    await expect(page.getByText('status is 200')).toBeVisible()
    await expect(page.getByText('memories.total is a number')).toBeVisible()

    // Headers tab is enabled and renders the response headers.
    const headersTab = page.locator('[data-testid="kapi--response-tab-headers"]')
    await expect(headersTab).toBeEnabled()
    await headersTab.click()
    await expect(page.locator('[class*="respHeadersTable"]')).toBeVisible()
    await expect(page.getByText('content-type', { exact: true })).toBeVisible()

    await expectNoVisibleErrors(page)
  })

  test('Headers tab is reachable with an empty state when a run has no headers', async ({ page }) => {
    await page.goto(`/kapi/${collectionHandle}`)
    await page.waitForLoadState('domcontentloaded')

    await page.locator('[data-testid="kapi--tree-filter"]').fill('Dead endpoint')
    const deadRow = page.getByText('Dead endpoint', { exact: true }).last()
    await expect(deadRow).toBeVisible({ timeout: 15000 })
    await deadRow.click()

    await page.locator('[data-testid="kapi--send"]').click()

    // A transport error still produces a run, so the tabs render — and Headers
    // stays clickable rather than greying out.
    const headersTab = page.locator('[data-testid="kapi--response-tab-headers"]')
    await expect(headersTab).toBeEnabled({ timeout: 30000 })
    await headersTab.click()
    await expect(page.getByText('No response headers recorded.')).toBeVisible()
  })
})
