import { test, expect } from '@playwright/test'
import { expectNoVisibleErrors, resolveApiBase } from './utils/test-helpers'

test.describe.configure({ mode: 'serial' })

/**
 * Post-request scripts write env vars, and the runner persists them to the
 * run's environment before responding. The env-var effect in KapiPage is keyed
 * on the environment id, so an in-place write never re-triggers it — KapiPage
 * refetches explicitly after a run instead.
 *
 * Covers:
 * - A post-script write shows up in the Env tab without a reload or an
 *   environment switch (the regression this spec exists for)
 * - The Env tab's variable count reflects a newly created var
 * - A var that was already marked secret stays masked after a script
 *   overwrites it, rather than being downgraded to a visible plaintext value
 */

test.describe('kapi env vars refresh after a post-script write', () => {
  let apiBase = ''
  let collectionId = ''
  let requestId = ''
  let envId = ''
  const stamp = Date.now()
  const collectionHandle = `e2e-envrefresh-${stamp}`

  test.beforeAll(async ({ request }) => {
    apiBase = await resolveApiBase(request)

    // The request targets the API's own /stats endpoint under the resolved API
    // base — a stable JSON body the post script can extract a value from
    // without depending on any external service. Deriving a host by stripping
    // /api is wrong here: resolveApiBase often returns the UI proxy, whose own
    // /health is a 2-byte "ok" rather than JSON.
    const healthBase = apiBase.replace(/\/$/, '')

    const colRes = await request.post(`${apiBase}/kapi/collections`, {
      data: { handle: collectionHandle, name: `E2E env refresh ${stamp}` },
    })
    expect(colRes.ok()).toBeTruthy()
    collectionId = (await colRes.json()).collection.id

    const folderRes = await request.post(
      `${apiBase}/kapi/collections/${collectionId}/folders`,
      {
        data: {
          handle: 'health',
          name: 'Health',
          base_url: healthBase,
        },
      }
    )
    expect(folderRes.ok()).toBeTruthy()
    const folderId = (await folderRes.json()).folder.id

    const envRes = await request.post(
      `${apiBase}/kapi/collections/${collectionId}/environments`,
      { data: { handle: 'e2e', name: 'E2E', is_active: true } }
    )
    expect(envRes.ok()).toBeTruthy()
    envId = (await envRes.json()).environment.id

    // Pre-existing secret. The post script overwrites it, which must not
    // downgrade it to plaintext.
    const secretRes = await request.post(
      `${apiBase}/kapi/environments/${envId}/vars`,
      { data: { key: 'kept_secret', value: 'before', is_secret: true } }
    )
    expect(secretRes.ok()).toBeTruthy()

    // Post script writes one brand-new var and overwrites the secret one.
    const reqRes = await request.post(
      `${apiBase}/kapi/folders/${folderId}/requests`,
      {
        data: {
          name: 'Health',
          method: 'GET',
          path: '/stats',
          post_script_content:
            'const body = JSON.parse(khef.response.body);\n' +
            'env.health_status = typeof body.memories.total === "number" ? "ok" : "unexpected";\n' +
            'env.kept_secret = "rotated";',
        },
      }
    )
    expect(reqRes.ok()).toBeTruthy()
    requestId = (await reqRes.json()).request.id
  })

  test.afterAll(async ({ request }) => {
    if (collectionId) {
      await request.delete(`${apiBase}/kapi/collections/${collectionId}`)
    }
  })

  test('Env tab shows a script-written value without a reload', async ({ page }) => {
    // networkidle never settles on this page — the app holds a persistent
    // event stream open — so wait on the seeded row instead.
    await page.goto(`/kapi/${collectionHandle}`)
    await page.waitForLoadState('domcontentloaded')

    // Select the seeded request, then open the Env tab and confirm the var the
    // script will write does not exist yet.
    const requestRow = page.getByText('Health', { exact: true }).last()
    await expect(requestRow).toBeVisible({ timeout: 15000 })
    await requestRow.click()
    await page.locator('[data-testid="kapi--tab-env"]').click()
    await expect(
      page.locator('[data-testid="kapi--var-value--health_status"]')
    ).toHaveCount(0)
    await expect(
      page.locator('[data-testid="kapi--var-secret--kept_secret"]')
    ).toBeVisible()

    await page.locator('[data-testid="kapi--send"]').click()

    // The refetch happens after the run resolves; the new var appears with the
    // value pulled out of the response body — no reload, no env switch.
    await expect(
      page.locator('[data-testid="kapi--var-value--health_status"]')
    ).toHaveValue('ok', { timeout: 15000 })

    // The pre-existing secret was overwritten by the same script and must
    // still render masked rather than exposing the new plaintext value.
    await expect(
      page.locator('[data-testid="kapi--var-secret--kept_secret"]')
    ).toBeVisible()
    await expect(
      page.locator('[data-testid="kapi--var-value--kept_secret"]')
    ).toHaveCount(0)

    // The tab's count badge reflects the added variable.
    await expect(page.locator('[data-testid="kapi--tab-env"]')).toContainText('2')

    await expectNoVisibleErrors(page)
  })
})
