import { expect, test } from '@playwright/test'

const root = '/tmp/kpic-gallery'
const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

test('Kpic browses many folders in a searchable drawer and offers Trash-backed shrink', async ({ page }) => {
  await page.addInitScript((initialRoot) => {
    const state = JSON.parse(localStorage.getItem('khef-state') || '{}')
    state.splashSeen = true
    state.imageBrowser = { ...(state.imageBrowser || {}), currentPath: initialRoot, view: 'single', folderFavorites: [initialRoot], folderRecents: [initialRoot] }
    localStorage.setItem('khef-state', JSON.stringify(state))
  }, root)
  await page.route('**/api/image-browser/folders*', async (route) => {
    const requested = new URL(route.request().url()).searchParams.get('path') || root
    if (requested === '/Users/test/Pictures') {
      await route.fulfill({ json: { root: requested, folders: [{ path: requested, parent: null, name: 'Pictures' }, { path: `${requested}/Albums`, parent: requested, name: 'Albums' }], truncated: false } })
      return
    }
    const folders = [{ path: root, parent: null, name: 'kpic-gallery' }]
    for (let i = 1; i <= 35; i++) folders.push({ path: `${root}/Folder ${i}`, parent: root, name: `Folder ${i}` })
    folders.push({ path: `${root}/Design`, parent: root, name: 'Design' })
    folders.push({ path: `${root}/Design/Mockups`, parent: `${root}/Design`, name: 'Mockups' })
    await route.fulfill({ json: { root, folders, truncated: false } })
  })
  await page.route('**/api/image-browser/list*', async (route) => {
    const requested = new URL(route.request().url()).searchParams.get('path') || root
    const dir = requested === '~/Pictures' ? '/Users/test/Pictures' : requested
    await route.fulfill({ json: { root: dir, truncated: false, images: [{ name: 'Large.png', path: `${dir}/Large.png`, size: 250000, modified: '2026-10-16T10:00:00Z', ext: '.png', mime: 'image/png' }] } })
  })
  await page.route('**/api/image-browser/metadata*', async (route) => {
    await route.fulfill({ json: { path: `${root}/Large.png`, name: 'Large.png', size: 250000, modified: '2026-10-16T10:00:00Z', mime: 'image/png', width: 2560, height: 1440, format: 'png' } })
  })
  await page.route('**/api/image-browser/file*', async (route) => { await route.fulfill({ contentType: 'image/png', body: imageBytes }) })
  let shrinkBody: any
  let saveBody: any
  await page.route('**/api/image-browser/save-as-memory', async (route) => {
    saveBody = route.request().postDataJSON()
    await route.fulfill({ json: { memory: { id: '01a146a0-c8ad-7d2a-9894-67e4227bf9ae', title: saveBody.title, project_id: 'user-id', handle: 'large-png', type: 'reference' }, file: { id: 'file-id', url: '/api/files/file-id', mime_type: 'image/png', size: 250000, converted: false } } })
  })
  await page.route('**/api/image-browser/shrink', async (route) => {
    shrinkBody = route.request().postDataJSON()
    await route.fulfill({ json: { path: shrinkBody.path, originalSize: 250000, size: 120000, trashedPath: '/Users/test/.Trash/Large.png' } })
  })

  await page.goto('/kpic')
  const zoomControls = page.getByTestId('image-browser--zoom-controls')
  await expect(zoomControls.getByRole('button', { name: 'Reset zoom' })).toHaveText('50%')
  await zoomControls.getByRole('button', { name: 'Fit to screen' }).click()
  await expect(zoomControls.getByRole('button', { name: 'Reset zoom' })).toHaveText('100%')
  const filmstripImage = page.getByTestId('image-browser--single').locator('button[aria-label="Show Large.png"] img')
  await expect(filmstripImage).toHaveAttribute('src', /thumb=1/)
  await expect(filmstripImage).toHaveClass(/loaded/)
  const viewerHeader = await page.getByTestId('kpic-viewer-header').boundingBox()
  const canvas = await page.getByTestId('image-browser--canvas').boundingBox()
  expect(viewerHeader).not.toBeNull()
  expect(canvas).not.toBeNull()
  expect(viewerHeader!.y + viewerHeader!.height).toBeLessThanOrEqual(canvas!.y)
  const bottomGap = await page.evaluate(() => {
    const pageRoot = document.querySelector('[data-testid="image-browser-page"]')!.getBoundingClientRect()
    const actions = document.querySelector('[data-testid="kpic-actionbar"]')!.getBoundingClientRect()
    return Math.round(pageRoot.bottom - actions.bottom)
  })
  expect(bottomGap).toBe(0)
  await page.getByRole('button', { name: 'More image actions' }).click()
  await expect(page.getByRole('button', { name: 'Keyboard shortcuts' })).toBeVisible()
  await page.getByTestId('image-browser--canvas').click({ position: { x: 100, y: 100 } })
  await expect(page.getByRole('button', { name: 'Keyboard shortcuts' })).toBeHidden()
  await page.getByTestId('image-browser--open-folder').click()
  const drawer = page.getByTestId('kpic-folder-drawer')
  await expect(drawer).toBeVisible()
  await expect(drawer.getByText('38 folders')).toBeVisible()
  await drawer.getByRole('tab', { name: 'Favorite folders' }).click()
  await expect(drawer.getByText('Favorite folders', { exact: true })).toBeVisible()
  await drawer.getByRole('tab', { name: 'Recent folders' }).click()
  await expect(drawer.getByText('Recent folders', { exact: true })).toBeVisible()
  await drawer.getByRole('tab', { name: 'Browse' }).click()
  await drawer.getByRole('searchbox', { name: 'Find a folder' }).fill('Mockups')
  await expect(drawer.getByRole('button', { name: `Open ${root}/Design/Mockups` })).toBeVisible()
  await drawer.getByRole('button', { name: `Open ${root}/Design/Mockups` }).click()
  await expect(page.getByTestId('image-browser--open-folder')).toContainText('Mockups')
  await page.getByRole('button', { name: 'Up to parent folder' }).click()
  await expect(page.getByTestId('image-browser--open-folder')).toContainText('Design')

  await page.getByTestId('image-browser--shrink').click()
  const dialog = page.getByTestId('kpic-shrink-dialog')
  await expect(dialog).toBeVisible()
  await dialog.getByLabel('Output').selectOption('1600')
  await dialog.getByText('Replace original').click()
  await expect(dialog.getByText('The original moves to Trash.')).toBeVisible()
  await dialog.getByRole('button', { name: 'Replace image' }).click()
  expect(shrinkBody).toEqual({ path: `${root}/Design/Large.png`, mode: '1600', disposition: 'replace' })
  await expect(dialog).toBeHidden()
  await page.getByTestId('image-browser--open-folder').click()
  await page.getByRole('button', { name: 'Open another folder' }).click()
  await expect(page.getByTestId('folder-picker')).toBeVisible()
  await page.getByTestId('folder-picker--input').fill('~/Pictures')
  await page.getByTestId('folder-picker--input').press('Enter')
  await expect(page.getByTestId('image-browser--open-folder')).toContainText('Pictures')
  await page.getByTestId('image-browser--open-folder').click()
  await expect(page.getByTestId('kpic-folder-drawer').getByRole('button', { name: 'Open /Users/test/Pictures/Albums' })).toBeVisible()
  await page.getByRole('button', { name: 'Close folders' }).click()
  await page.getByTestId('image-browser--save-as-memory').click()
  const saveDialog = page.getByTestId('kpic-save-dialog')
  await expect(saveDialog).toBeVisible()
  await expect(saveDialog.getByLabel('Project')).toHaveValue('user')
  expect(saveBody).toBeUndefined()
  await saveDialog.getByLabel('Title').fill('Picture to remember')
  await saveDialog.getByRole('button', { name: 'Save memory' }).click()
  expect(saveBody).toEqual({ path: '/Users/test/Pictures/Large.png', project_id: 'user', title: 'Picture to remember' })
  await expect(saveDialog.getByText('Saved as memory')).toBeVisible()
  await expect(saveDialog.getByRole('link', { name: 'Open memory' })).toHaveAttribute('href', '/memories/01a146a0-c8ad-7d2a-9894-67e4227bf9ae')
})
