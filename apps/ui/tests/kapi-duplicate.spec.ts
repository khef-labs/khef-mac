import { test, expect } from '@playwright/test'

test('Duplicate creates and selects a saved request copy in the same section', async ({ page }) => {
  const collection = { id:'collection',handle:'duplicate-test',name:'Duplicate test' }
  const folder = { id:'folder',collection_id:collection.id,handle:'service',name:'Service',base_url:'{{host}}',default_auth:{kind:'none'} }
  const section = { id:'section',folder_id:folder.id,name:'Checks',parent_id:null,order_index:0 }
  const original = { id:'original',folder_id:folder.id,subfolder_id:section.id,name:'Queue state',method:'GET',path:'/api/kdag/queue',
    query_params:[],headers:[],body_type:'none',body_content:'',body_language:'text',auth_override:null,
    pre_script_content:'',pre_script_language:'javascript',post_script_content:'',post_script_language:'javascript',test_script_content:'',test_script_language:'javascript',order_index:0 }
  const requests = [original]
  let copies = 0
  await page.route('**/api/kapi/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/kapi/collections') return route.fulfill({json:{collections:[collection]}})
    if (path === `/api/kapi/collections/${collection.id}/folders`) return route.fulfill({json:{folders:[folder]}})
    if (path === `/api/kapi/collections/${collection.id}/environments`) return route.fulfill({json:{environments:[]}})
    if (path === `/api/kapi/folders/${folder.id}/sections`) return route.fulfill({json:{sections:[section]}})
    if (path === `/api/kapi/folders/${folder.id}/requests`) return route.fulfill({json:{requests}})
    if (path === '/api/kapi/requests/original/duplicate' && route.request().method()==='POST') {
      copies++
      const copy = {...original,id:'copy',name:'Queue state (copy)',order_index:1}
      requests.push(copy)
      return route.fulfill({status:201,json:{request:copy}})
    }
    return route.fulfill({status:404,json:{error:`Unexpected ${path}`}})
  })
  await page.goto('/kapi/duplicate-test')
  await page.getByTestId('kapi--tree-filter').fill('Queue state')
  await page.getByTestId('kapi--request').filter({hasText:'Queue state'}).click({button:'right'})
  await page.getByRole('button',{name:'Duplicate',exact:true}).click()
  const copy = page.getByTestId('kapi--request').filter({hasText:'Queue state (copy)'})
  await expect(copy).toBeVisible()
  await expect(copy).toHaveClass(/active/)
  expect(copies).toBe(1)
  expect(requests[0]).toEqual(original)
  await page.reload()
  await page.getByTestId('kapi--tree-filter').fill('Queue state')
  await expect(page.getByTestId('kapi--request').filter({hasText:'Queue state (copy)'})).toBeVisible()
})
