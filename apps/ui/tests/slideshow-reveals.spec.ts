import { test, expect } from '@playwright/test'
import { resolveApiBase, retryOn429 } from './utils/test-helpers'

test('slideshow steps through Markdown reveals and canvas slides', async ({ page, request }) => {
  test.setTimeout(60000)
  const apiBase = await resolveApiBase(request)
  const handle = `slideshow-reveals-${Date.now()}`
  const projectResponse = await retryOn429(() => request.post(`${apiBase}/projects`, {
    data: { handle, name: 'Slideshow reveal test' },
  }))
  expect(projectResponse.ok()).toBeTruthy()
  const projectId = (await projectResponse.json()).project.id as string

  try {
    const markdownResponse = await retryOn429(() => request.post(`${apiBase}/projects/${projectId}/memories`, {
      data: {
        handle: 'markdown-slide', title: 'Markdown slide', type: 'context',
        content: 'First point\n\n<!-- khef-reveal -->\n\nSecond point',
      },
    }))
    expect(markdownResponse.ok()).toBeTruthy()
    const markdownId = (await markdownResponse.json()).memory.id as string

    await page.goto(`/memories/${markdownId}`)
    await expect(page.getByRole('heading', { name: 'Markdown slide' })).toBeVisible()
    await page.keyboard.press('f')
    await page.getByRole('button', { name: 'Enter', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Slideshow' })
    await expect(dialog.getByText('First point')).toBeVisible()
    await expect(dialog.getByText('Second point')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Next step or slide' }).click()
    await expect(dialog.getByText('Second point')).toBeVisible()
    await page.keyboard.press('ArrowLeft')
    await expect(dialog.getByText('Second point')).toHaveCount(0)
    await page.keyboard.press('Escape')

    const canvasResponse = await retryOn429(() => request.post(`${apiBase}/projects/${projectId}/memories`, {
      data: {
        handle: 'canvas-deck', title: 'Canvas deck', type: 'canvas',
        content: '<!doctype html><html><body><section data-khef-slide>One<a href="/" target="_blank" rel="noopener noreferrer">Open link</a><div data-khef-reveal>One detail</div></section><section data-khef-slide>Two<div data-khef-reveal>Two detail</div></section></body></html>',
      },
    }))
    expect(canvasResponse.ok()).toBeTruthy()
    const canvasId = (await canvasResponse.json()).memory.id as string

    await page.goto(`/memories/${canvasId}`)
    await expect(page.getByRole('heading', { name: 'Canvas deck' })).toBeVisible()
    await page.keyboard.press('f')
    await page.getByRole('button', { name: 'Enter', exact: true }).click()
    const canvasDialog = page.getByRole('dialog', { name: 'Slideshow' })
    const frame = canvasDialog.frameLocator('iframe[title="Canvas content"]')
    await expect(frame.locator('[data-khef-slide].khef-active-slide')).toContainText('One')
    const popupPromise = page.waitForEvent('popup')
    await frame.getByRole('link', { name: 'Open link' }).click()
    const popup = await popupPromise
    const appOrigin = new URL(page.url()).origin
    await expect(popup).toHaveURL(`${appOrigin}/`)
    expect(await popup.evaluate(() => window.origin)).toBe(appOrigin)
    await popup.close()
    await expect(frame.locator('[data-khef-reveal].khef-revealed')).toHaveCount(0)
    await canvasDialog.getByRole('button', { name: 'Next step or slide' }).click()
    await expect(frame.locator('[data-khef-reveal].khef-revealed')).toContainText('One detail')
    await canvasDialog.getByRole('button', { name: 'Next step or slide' }).click()
    await expect(frame.locator('[data-khef-slide].khef-active-slide')).toContainText('Two')
    await frame.locator('body').click({ position: { x: 4, y: 4 } })
    await page.keyboard.press('ArrowRight')
    await expect(frame.locator('[data-khef-reveal].khef-revealed')).toContainText('Two detail')
    await page.keyboard.press('ArrowLeft')
    await expect(frame.locator('[data-khef-reveal].khef-revealed')).toHaveCount(0)
    await canvasDialog.getByRole('button', { name: 'Previous step or slide' }).click()
    await expect(frame.locator('[data-khef-slide].khef-active-slide')).toContainText('One')

  } finally {
    await retryOn429(() => request.delete(`${apiBase}/projects/${projectId}`))
  }
})

test('slideshow keeps the outgoing canvas visible until the next memory loads', async ({ page, request }) => {
  const apiBase = await resolveApiBase(request)
  const handle = `slideshow-handoff-${Date.now()}`
  const projectResponse = await retryOn429(() => request.post(`${apiBase}/projects`, {
    data: { handle, name: 'Slideshow handoff test' },
  }))
  expect(projectResponse.ok()).toBeTruthy()
  const projectId = (await projectResponse.json()).project.id as string

  try {
    const ids: string[] = []
    for (const [index, name] of ['First', 'Second'].entries()) {
      const response = await retryOn429(() => request.post(`${apiBase}/projects/${projectId}/memories`, {
        data: {
          handle: `${name.toLowerCase()}-canvas`, title: `${name} canvas`, type: 'canvas',
          content: `<!doctype html><html><body style="background:#102040;color:white"><section data-khef-slide><h1>${name} canvas</h1></section></body></html>`,
        },
      }))
      expect(response.ok()).toBeTruthy()
      const memoryId = (await response.json()).memory.id as string
      ids.push(memoryId)
      await retryOn429(() => request.put(`${apiBase}/memories/${memoryId}/metadata/slide-order`, {
        data: { value: String(index) },
      }))
    }

    await page.goto(`/projects/${projectId}`)
    await page.getByTestId('sort-bar--slide_order').click()
    await page.getByTestId(`memory-card--${ids[0]}`).click()
    await expect(page.getByTestId('nav-position')).toHaveText('1 of 2')
    await page.keyboard.press('f')
    await page.getByRole('button', { name: 'Enter', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Slideshow' })
    await expect(dialog.frameLocator('iframe').locator('h1')).toHaveText('First canvas')

    await page.route(`**/api/memories/${ids[1]}*`, async route => {
      await new Promise(resolve => setTimeout(resolve, 500))
      await route.continue()
    })
    await dialog.getByRole('button', { name: 'Next step or slide' }).click()
    await expect(dialog.locator('[class*="slideshowPaneActive"] iframe')).toBeVisible()
    await expect(dialog.frameLocator('[class*="slideshowPaneActive"] iframe').locator('h1')).toHaveText('First canvas')
    await expect(dialog).toContainText('1/2')
    await expect(page).toHaveURL(new RegExp(ids[1]))
    const activeFrame = dialog.frameLocator('[class*="slideshowPaneActive"] iframe')
    await expect(activeFrame.locator('h1')).toHaveText('Second canvas')
    await expect(activeFrame.locator('body')).toHaveClass(/khef-content-enter/)
    await expect(activeFrame.locator('h1')).toHaveCSS('animation-name', /khef-content-fade/)
    await expect(activeFrame.locator('section')).toHaveCSS('animation-name', 'none')
    await expect(dialog).toContainText('2/2')
  } finally {
    await retryOn429(() => request.delete(`${apiBase}/projects/${projectId}`))
  }
})

test('mixed canvas and Markdown slides keep one frame through both handoffs', async ({ page, request }) => {
  const apiBase = await resolveApiBase(request)
  const handle = `slideshow-mixed-${Date.now()}`
  const projectResponse = await retryOn429(() => request.post(`${apiBase}/projects`, {
    data: { handle, name: 'Mixed slideshow test' },
  }))
  expect(projectResponse.ok()).toBeTruthy()
  const projectId = (await projectResponse.json()).project.id as string

  try {
    const ids: string[] = []
    for (const [index, [type, title]] of ([
      ['canvas', 'First canvas'], ['context', 'Markdown middle'], ['canvas', 'Last canvas'],
    ] as const).entries()) {
      const content = type === 'canvas'
        ? `<!doctype html><html><body style="background:#102040;color:white"><section data-khef-slide><h1>${title}</h1></section></body></html>`
        : '# Markdown middle\n\nMiddle content'
      const response = await retryOn429(() => request.post(`${apiBase}/projects/${projectId}/memories`, {
        data: { handle: `mixed-${index}`, title, type, content },
      }))
      expect(response.ok()).toBeTruthy()
      const id = (await response.json()).memory.id as string
      ids.push(id)
      await retryOn429(() => request.put(`${apiBase}/memories/${id}/metadata/slide-order`, {
        data: { value: String(index) },
      }))
    }

    await page.goto(`/projects/${projectId}`)
    await page.getByTestId('sort-bar--slide_order').click()
    await page.getByTestId(`memory-card--${ids[0]}`).click()
    await page.getByRole('heading', { name: 'First canvas' }).click()
    await page.keyboard.press('f')
    await page.getByRole('button', { name: 'Enter', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Slideshow' })
    const surface = dialog.locator('[class*="slideshowSurface"]')
    const initialWidth = (await surface.boundingBox())!.width
    await expect(dialog.frameLocator('iframe').locator('h1')).toHaveText('First canvas')

    await page.route(`**/api/memories/${ids[1]}*`, async route => {
      await new Promise(resolve => setTimeout(resolve, 500))
      await route.continue()
    })
    await dialog.getByRole('button', { name: 'Next step or slide' }).click()
    await expect(page).toHaveURL(new RegExp(ids[1]))
    await expect(dialog.locator('[class*="slideshowPaneActive"]')).not.toHaveClass(/slideshowPaneCrossfade/)
    await expect(dialog.locator('[class*="slideshowPaneActive"]')).toContainText('Middle content')
    await expect.poll(async () => (await surface.boundingBox())!.width).toBe(initialWidth)
    await expect(dialog.locator('[class*="slideshowPaneActive"]')).toHaveClass(/slideshowMarkdownPane/)
    await expect(dialog.locator('iframe')).toHaveCount(0)

    await dialog.getByRole('button', { name: 'Next step or slide' }).click()
    await expect(page).toHaveURL(new RegExp(ids[2]))
    await expect(dialog.frameLocator('[class*="slideshowPaneActive"] iframe').locator('h1')).toHaveText('Last canvas')
    await expect.poll(async () => (await surface.boundingBox())!.width).toBe(initialWidth)
  } finally {
    await retryOn429(() => request.delete(`${apiBase}/projects/${projectId}`))
  }
})

test('canvas slide arrow navigation works after refresh while the iframe has focus', async ({ page, request }) => {
  const apiBase = await resolveApiBase(request)
  const handle = `canvas-page-arrows-${Date.now()}`
  const projectResponse = await retryOn429(() => request.post(`${apiBase}/projects`, {
    data: { handle, name: 'Canvas page arrow test' },
  }))
  expect(projectResponse.ok()).toBeTruthy()
  const projectId = (await projectResponse.json()).project.id as string

  try {
    const ids: string[] = []
    for (const [index, name] of ['First', 'Second'].entries()) {
      const response = await retryOn429(() => request.post(`${apiBase}/projects/${projectId}/memories`, {
        data: {
          handle: `${name.toLowerCase()}-canvas`, title: `${name} canvas`, type: 'canvas',
          content: `<!doctype html><html><body><section data-khef-slide><h1>${name} canvas</h1><input aria-label="Slide input"></section></body></html>`,
        },
      }))
      expect(response.ok()).toBeTruthy()
      const memoryId = (await response.json()).memory.id as string
      ids.push(memoryId)
      const orderResponse = await retryOn429(() => request.put(`${apiBase}/memories/${memoryId}/metadata/slide-order`, {
        data: { value: String(index) },
      }))
      expect(orderResponse.ok()).toBeTruthy()
    }

    await page.goto(`/projects/${projectId}`)
    await page.getByTestId('sort-bar--slide_order').click()
    await page.getByTestId(`memory-card--${ids[0]}`).click()
    await expect(page.getByTestId('nav-position')).toHaveText('1 of 2')
    await page.reload()
    await expect(page.getByTestId('nav-position')).toHaveText('1 of 2')
    await expect(page.frameLocator('iframe[title="Canvas content"]').locator('h1')).toHaveText('First canvas')
    const frame = page.frameLocator('iframe[title="Canvas content"]')
    await frame.getByRole('textbox', { name: 'Slide input' }).focus()
    await page.keyboard.press('ArrowRight')
    await expect(page).toHaveURL(new RegExp(ids[0]))
    await frame.locator('h1').click()
    await page.keyboard.press('ArrowRight')
    await expect(page).toHaveURL(new RegExp(ids[1]))
    await page.frameLocator('iframe[title="Canvas content"]').locator('h1').click()
    await page.keyboard.press('ArrowLeft')
    await expect(page).toHaveURL(new RegExp(ids[0]))
  } finally {
    await retryOn429(() => request.delete(`${apiBase}/projects/${projectId}`))
  }
})
