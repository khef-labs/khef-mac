import { expect, test } from '@playwright/test'
import { resolveApiBase } from './utils/test-helpers'

test.describe.configure({ mode: 'serial' })

test.describe('KAPI folder ordering', () => {
  let apiBase = ''
  let collectionId = ''
  const stamp = Date.now()
  const collectionHandle = `e2e-folder-order-${stamp}`

  test.beforeAll(async ({ request }) => {
    apiBase = await resolveApiBase(request)
    const collectionResponse = await request.post(`${apiBase}/kapi/collections`, {
      data: { handle: collectionHandle, name: `Folder order ${stamp}` },
    })
    const collectionBody = await collectionResponse.json()
    expect(collectionResponse.ok(), JSON.stringify(collectionBody)).toBeTruthy()
    collectionId = collectionBody.collection.id

    for (const folder of [
      { handle: 'zebra', name: 'Zebra' },
      { handle: 'alpha', name: 'alpha' },
      { handle: 'middle', name: 'Middle' },
    ]) {
      const response = await request.post(`${apiBase}/kapi/collections/${collectionId}/folders`, {
        data: folder,
      })
      const body = await response.json()
      expect(response.ok(), JSON.stringify(body)).toBeTruthy()
    }
  })

  test.afterAll(async ({ request }) => {
    if (collectionId) await request.delete(`${apiBase}/kapi/collections/${collectionId}`)
  })

  test('lists existing and newly created folders alphabetically', async ({ page, request }) => {
    const response = await request.get(`${apiBase}/kapi/collections/${collectionId}/folders`)
    expect(response.ok()).toBeTruthy()
    expect((await response.json()).folders.map((folder: { name: string }) => folder.name))
      .toEqual(['alpha', 'Middle', 'Zebra'])

    await page.goto(`/kapi/${collectionHandle}`)
    const names = page.getByTestId('kapi--folder-name')
    await expect(names).toHaveCount(3, { timeout: 15_000 })
    await expect(names).toHaveText(['alpha', 'Middle', 'Zebra'])

    await page.getByTestId('kapi--new-folder').click()
    const dialog = page.getByRole('heading', { name: 'New folder' }).locator('..')
    await dialog.locator('input').nth(0).fill('aardvark')
    await dialog.locator('input').nth(1).fill('Aardvark')
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()

    await expect(names).toHaveCount(4)
    await expect(names).toHaveText(['Aardvark', 'alpha', 'Middle', 'Zebra'])
  })
})
