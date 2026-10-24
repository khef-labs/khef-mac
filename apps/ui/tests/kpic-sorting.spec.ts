import { expect, test } from '@playwright/test'

const images = [
  {
    name: 'Alpha.png',
    path: '/tmp/kpic-sort/Alpha.png',
    size: 100,
    modified: '2026-09-01T12:00:00.000Z',
    ext: '.png',
    mime: 'image/png',
  },
  {
    name: 'Beta.png',
    path: '/tmp/kpic-sort/Beta.png',
    size: 200,
    modified: '2026-10-01T12:00:00.000Z',
    ext: '.png',
    mime: 'image/png',
  },
  {
    name: 'Gamma.png',
    path: '/tmp/kpic-sort/Gamma.png',
    size: 300,
    modified: '2026-09-15T12:00:00.000Z',
    ext: '.png',
    mime: 'image/png',
  },
]

test('sorts KPic newest first by default and persists alternate modes', async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('kpic-sort-test-seeded')) return
    const state = JSON.parse(localStorage.getItem('khef-state') || '{}')
    state.splashSeen = true
    state.imageBrowser = {
      ...(state.imageBrowser || {}),
      currentPath: '/tmp/kpic-sort',
      view: 'grid',
    }
    delete state.imageBrowser.sortMode
    localStorage.setItem('khef-state', JSON.stringify(state))
    sessionStorage.setItem('kpic-sort-test-seeded', '1')
  })

  await page.route('**/api/image-browser/list*', async (route) => {
    await route.fulfill({ json: { root: '/tmp/kpic-sort', images, truncated: false } })
  })
  await page.route('**/api/image-browser/metadata*', async (route) => {
    const url = new URL(route.request().url())
    const imagePath = url.searchParams.get('path') || images[0].path
    const image = images.find((candidate) => candidate.path === imagePath) || images[0]
    await route.fulfill({
      json: { ...image, width: 1, height: 1, format: 'png' },
    })
  })
  await page.route('**/api/image-browser/file*', async (route) => {
    await route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        'base64'
      ),
    })
  })

  await page.goto('/kpic')
  const sort = page.getByTestId('image-browser--sort')
  const thumbnails = page.getByTestId('image-browser--grid').locator('img')
  const expectOrder = async (expected: string[]) => {
    await expect(thumbnails).toHaveCount(expected.length)
    expect(await thumbnails.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('alt'))))
      .toEqual(expected)
  }

  await expect(sort).toHaveValue('newest')
  await expectOrder(['Beta.png', 'Gamma.png', 'Alpha.png'])

  await sort.selectOption('oldest')
  await expectOrder(['Alpha.png', 'Gamma.png', 'Beta.png'])

  await sort.selectOption('name-asc')
  await expectOrder(['Alpha.png', 'Beta.png', 'Gamma.png'])

  await sort.selectOption('name-desc')
  await expectOrder(['Gamma.png', 'Beta.png', 'Alpha.png'])

  await sort.selectOption('size-desc')
  await expectOrder(['Gamma.png', 'Beta.png', 'Alpha.png'])

  await sort.selectOption('size-asc')
  await expectOrder(['Alpha.png', 'Beta.png', 'Gamma.png'])

  await page.reload()
  await expect(sort).toHaveValue('size-asc')
  await expectOrder(['Alpha.png', 'Beta.png', 'Gamma.png'])
})
