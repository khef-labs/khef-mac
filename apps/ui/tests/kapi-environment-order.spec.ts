import { expect, test } from '@playwright/test'
import { resolveApiBase } from './utils/test-helpers'

test.describe.configure({ mode: 'serial' })

test.describe('KAPI environment ordering', () => {
  let apiBase = ''
  let collectionId = ''
  const stamp = Date.now()
  const collectionHandle = `e2e-environment-order-${stamp}`

  test.beforeAll(async ({ request }) => {
    apiBase = await resolveApiBase(request)
    const collectionResponse = await request.post(`${apiBase}/kapi/collections`, {
      data: { handle: collectionHandle, name: `Environment order ${stamp}` },
    })
    const collectionBody = await collectionResponse.json()
    expect(collectionResponse.ok(), JSON.stringify(collectionBody)).toBeTruthy()
    collectionId = collectionBody.collection.id

    for (const environment of [
      { handle: 'prod', name: 'Prod' },
      { handle: 'local', name: 'Local' },
      { handle: 'labs', name: 'Labs' },
      { handle: 'dev', name: 'Dev' },
      { handle: 'staging', name: 'Staging' },
    ]) {
      const response = await request.post(
        `${apiBase}/kapi/collections/${collectionId}/environments`,
        { data: environment }
      )
      const body = await response.json()
      expect(response.ok(), JSON.stringify(body)).toBeTruthy()
    }
  })

  test.afterAll(async ({ request }) => {
    if (collectionId) await request.delete(`${apiBase}/kapi/collections/${collectionId}`)
  })

  test('defaults to alphabetical order and supports a saved override', async ({ page, request }) => {
    const listResponse = await request.get(
      `${apiBase}/kapi/collections/${collectionId}/environments`
    )
    const listBody = await listResponse.json()
    expect(listResponse.ok(), JSON.stringify(listBody)).toBeTruthy()
    const alphabetical = listBody.environments as Array<{
      id: string
      name: string
    }>
    expect(alphabetical.map((environment) => environment.name)).toEqual([
      'Dev',
      'Labs',
      'Local',
      'Prod',
      'Staging',
    ])

    const byName = new Map(alphabetical.map((environment) => [environment.name, environment.id]))
    const preferredNames = ['Local', 'Dev', 'Staging', 'Labs', 'Prod']
    const orderResponse = await request.put(
      `${apiBase}/kapi/collections/${collectionId}/environments/order`,
      { data: { environment_ids: preferredNames.map((name) => byName.get(name)) } }
    )
    expect(orderResponse.ok()).toBeTruthy()
    expect(
      (await orderResponse.json()).environments.map(
        (environment: { name: string }) => environment.name
      )
    ).toEqual(preferredNames)

    await page.goto(`/kapi/${collectionHandle}`)
    await page.getByTestId('kapi--env-manage').click()
    const names = page.getByTestId('kapi--environment-name')
    await expect(names).toHaveText(preferredNames, { timeout: 15_000 })

    await page.getByRole('button', { name: 'Move Labs up', exact: true }).click()
    await expect(names).toHaveText(['Local', 'Dev', 'Labs', 'Staging', 'Prod'])

    await page.getByTestId('kapi--env-order-reset').click()
    await expect(names).toHaveText(['Dev', 'Labs', 'Local', 'Prod', 'Staging'])
    await expect(page.getByTestId('kapi--env-order-reset')).toHaveCount(0)
  })
})
