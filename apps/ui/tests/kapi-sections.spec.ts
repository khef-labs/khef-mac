import { expect, test } from '@playwright/test'
import { expectNoVisibleErrors } from './utils/test-helpers'

test('Kapi sections group requests and survive reopening a folder', async ({ page }) => {
  const collection = { id: 'collection-1', handle: 'sections-test', name: 'Services', description: null, allow_insecure_tls: false }
  const folder = { id: 'folder-1', collection_id: collection.id, handle: 'service', name: 'Service API', description: null, base_url: 'http://localhost:3201', default_auth: { kind: 'none' }, openapi_source: null }
  const requests: any[] = [{ id: 'request-1', folder_id: folder.id, subfolder_id: null, name: 'List sessions', method: 'GET', path: '/sessions', query_params: [], headers: [], body_type: 'none', body_content: '', body_language: 'text', auth_override: null, pre_script_content: '', pre_script_language: 'javascript', post_script_content: '', post_script_language: 'javascript', test_script_content: '', test_script_language: 'javascript', order_index: 0 }]
  const sections: any[] = []

  await page.route('**/api/kapi/**', async (route) => {
    const url = new URL(route.request().url()).pathname
    const method = route.request().method()
    const body = route.request().postDataJSON() || {}
    if (url === '/api/kapi/collections' && method === 'GET') return route.fulfill({ json: { collections: [collection] } })
    if (url === `/api/kapi/collections/${collection.id}/folders`) return route.fulfill({ json: { folders: [folder] } })
    if (url === `/api/kapi/collections/${collection.id}/environments`) return route.fulfill({ json: { environments: [] } })
    if (url === `/api/kapi/folders/${folder.id}/requests`) return route.fulfill({ json: { requests } })
    if (url === `/api/kapi/folders/${folder.id}/sections` && method === 'GET') return route.fulfill({ json: { sections } })
    if (url === `/api/kapi/folders/${folder.id}/sections` && method === 'POST') {
      const section = { id: 'section-1', folder_id: folder.id, parent_id: null, name: body.name, order_index: 0 }
      sections.push(section)
      return route.fulfill({ status: 201, json: { section } })
    }
    if (url === '/api/kapi/requests/request-1' && method === 'PATCH') {
      Object.assign(requests[0], body)
      return route.fulfill({ json: { request: requests[0] } })
    }
    if (url === '/api/kapi/sections/section-1' && method === 'DELETE') {
      sections.splice(0, 1)
      requests[0].subfolder_id = null
      return route.fulfill({ status: 204, body: '' })
    }
    return route.fulfill({ status: 404, json: { error: `Unexpected ${method} ${url}` } })
  })

  await page.goto('/kapi/sections-test')
  await expect(page.getByText('List sessions', { exact: true })).toBeVisible()

  await page.getByRole('button', { name: 'New section in Service API' }).click()
  const createDialog = page.getByRole('heading', { name: 'New section' }).locator('..')
  await createDialog.locator('input').fill('Sessions')
  await createDialog.getByRole('button', { name: 'Create' }).click()
  await expect(page.getByTestId('kapi--section')).toContainText('Sessions')

  await page.getByText('List sessions', { exact: true }).click({ button: 'right' })
  await page.getByRole('button', { name: 'Move to section…' }).click()
  await page.locator('#kapi-move-section').selectOption('section-1')
  await page.getByRole('button', { name: 'Move request', exact: true }).click()
  await page.getByTestId('kapi--section').click()
  await expect(page.getByText('List sessions', { exact: true })).toBeHidden()
  await page.getByTestId('kapi--section').click()
  await expect(page.getByText('List sessions', { exact: true })).toBeVisible()

  await page.reload()
  await expect(page.getByTestId('kapi--section')).toContainText('Sessions')
  await expect(page.getByText('List sessions', { exact: true })).toBeVisible()
})

test('Kapi section requests are grouped by method in a stable order', async ({ page }) => {
  const collection = { id: 'collection-methods', handle: 'methods-test', name: 'Services', description: null, allow_insecure_tls: false }
  const folder = { id: 'folder-methods', collection_id: collection.id, handle: 'service', name: 'Service API', description: null, base_url: 'http://localhost:3201', default_auth: { kind: 'none' }, openapi_source: null }
  const section = { id: 'section-methods', folder_id: folder.id, parent_id: null, name: 'Sessions', order_index: 0 }
  const requests = [
    { id: 'post', name: 'Create session', method: 'POST', subfolder_id: section.id },
    { id: 'get-1', name: 'List sessions', method: 'GET', subfolder_id: section.id },
    { id: 'put', name: 'Replace session', method: 'PUT', subfolder_id: section.id },
    { id: 'delete', name: 'Delete session', method: 'DELETE', subfolder_id: section.id },
    { id: 'patch', name: 'Rename session', method: 'PATCH', subfolder_id: section.id },
    { id: 'get-2', name: 'Read session', method: 'GET', subfolder_id: section.id },
    { id: 'loose', name: 'Delete orphan', method: 'DELETE', subfolder_id: null },
    { id: 'loose-post', name: 'Create orphan', method: 'POST', subfolder_id: null },
    { id: 'loose-get', name: 'List orphans', method: 'GET', subfolder_id: null },
  ].map((request, order_index) => ({ ...request, folder_id: folder.id, path: '/sessions', order_index }))

  await page.route('**/api/kapi/**', async (route) => {
    const url = new URL(route.request().url()).pathname
    if (url === '/api/kapi/collections') return route.fulfill({ json: { collections: [collection] } })
    if (url === `/api/kapi/collections/${collection.id}/folders`) return route.fulfill({ json: { folders: [folder] } })
    if (url === `/api/kapi/collections/${collection.id}/environments`) return route.fulfill({ json: { environments: [] } })
    if (url.startsWith('/api/kapi/requests/') && route.request().method() === 'PATCH') {
      const request = requests.find((item) => item.id === url.split('/').pop())!
      Object.assign(request, route.request().postDataJSON())
      return route.fulfill({ json: { request } })
    }
    if (url === `/api/kapi/folders/${folder.id}/requests`) return route.fulfill({ json: { requests: [...requests].sort((a, b) => a.order_index - b.order_index) } })
    if (url === `/api/kapi/folders/${folder.id}/sections`) return route.fulfill({ json: { sections: [section] } })
    return route.fulfill({ status: 404, json: { error: `Unexpected ${url}` } })
  })

  await page.goto('/kapi/methods-test')
  const sectionGroups = page.getByTestId('kapi--section-method-groups').locator('[data-testid^="kapi--method-group-"]')
  const folderGroups = page.getByTestId('kapi--folder-method-groups').locator('[data-testid^="kapi--method-group-"]')
  // The app keeps background connections open; wait on the rendered tree below.
  await expect(sectionGroups).toHaveCount(5)
  for (const [index, method] of ['POST', 'PUT', 'PATCH', 'GET', 'DELETE'].entries()) {
    await expect(sectionGroups.nth(index)).toHaveAttribute('data-testid', `kapi--method-group-${method}`)
  }
  await expect(folderGroups).toHaveCount(3)
  for (const [index, method] of ['POST', 'GET', 'DELETE'].entries()) {
    await expect(folderGroups.nth(index)).toHaveAttribute('data-testid', `kapi--method-group-${method}`)
  }
  const getRows = page.getByTestId('kapi--section-method-groups').getByTestId('kapi--method-group-GET').getByTestId('kapi--request')
  await expect(getRows).toHaveText(['List sessions', 'Read session'])
  await getRows.nth(1).dragTo(getRows.nth(0))
  await expect(getRows).toHaveText(['Read session', 'List sessions'])
  await page.reload()
  // The app keeps background connections open; wait on the rendered tree below.
  await expect(getRows).toHaveText(['Read session', 'List sessions'])
  // A request cannot be dragged into another method or section.
  await getRows.first().dragTo(page.getByText('Create session', { exact: true }))
  await getRows.first().dragTo(page.getByText('List orphans', { exact: true }))
  await expect(getRows).toHaveText(['Read session', 'List sessions'])
  expect(requests.find((item) => item.id === 'get-2')?.subfolder_id).toBe(section.id)
  expect(requests.find((item) => item.id === 'get-2')?.method).toBe('GET')

  await page.getByPlaceholder('Filter defs & requests').fill('Rename session')
  await expect(sectionGroups).toHaveCount(1)
  await expect(sectionGroups.first()).toHaveAttribute('data-testid', 'kapi--method-group-PATCH')
  await expect(page.getByTestId('kapi--folder-method-groups')).toHaveCount(0)
  await expectNoVisibleErrors(page)
})
