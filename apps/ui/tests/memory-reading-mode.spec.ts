import { test, expect } from '@playwright/test'
import { resolveApiBase, retryOn429 } from './utils/test-helpers'

test('reading mode supports outline, focus, text controls, and resumes position', async ({ page, request }) => {
  test.setTimeout(60000)
  const apiBase = await resolveApiBase(request)
  const handle = `reading-mode-${Date.now()}`
  const projectResponse = await retryOn429(() => request.post(`${apiBase}/projects`, {
    data: { handle, name: 'Reading mode test' },
  }))
  expect(projectResponse.ok(), `${projectResponse.status()} ${await projectResponse.text()}`).toBeTruthy()
  const projectId = (await projectResponse.json()).project.id as string

  try {
    const content = ['# Introduction', 'A long memory for reading.']
    for (let index = 1; index <= 12; index++) {
      content.push(`## Section ${index}`, (`Paragraph ${index} with enough text to scroll through comfortably. `).repeat(12))
    }
    const memoryResponse = await retryOn429(() => request.post(`${apiBase}/projects/${projectId}/memories`, {
      data: { handle: 'long-memory', title: 'Long memory', type: 'context', content: content.join('\n\n') },
    }))
    expect(memoryResponse.ok()).toBeTruthy()
    const memoryId = (await memoryResponse.json()).memory.id as string

    await page.goto(`/memories/${memoryId}`)
    await page.getByTestId('memory-page--read').click()
    const dialog = page.getByRole('dialog', { name: 'Reading mode' })
    const scroller = dialog.getByTestId('reading-scroll')
    await expect(dialog.getByRole('navigation', { name: 'Reading outline' })).toBeVisible()
    await dialog.getByRole('button', { name: 'Section 10' }).click()
    await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(100)
    await dialog.getByRole('button', { name: 'Increase text size' }).click()
    await expect(dialog.locator('article')).toHaveCSS('font-size', '20px')
    await dialog.getByRole('combobox', { name: 'Reading width' }).selectOption('wide')
    await expect(dialog.locator('article')).toHaveClass(/wide/)
    await scroller.evaluate(element => { element.scrollTop = 700 })
    await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(600)
    const savedPosition = await scroller.evaluate(element => element.scrollTop)
    await expect.poll(() => page.evaluate(id => Number(localStorage.getItem(`khef-reading-position:${id}`)), memoryId)).toBeGreaterThan(600)
    await dialog.getByRole('button', { name: 'Focus' }).click()
    await expect(dialog.getByRole('navigation', { name: 'Reading outline' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(dialog.getByRole('navigation', { name: 'Reading outline' })).toBeVisible()
    await dialog.getByRole('button', { name: 'Close reading mode' }).click()
    await expect(dialog).toHaveCount(0)

    await page.getByTestId('memory-page--read').click()
    await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(savedPosition - 100)
    await expect(dialog.locator('article')).toHaveCSS('font-size', '20px')
  } finally {
    await retryOn429(() => request.delete(`${apiBase}/projects/${projectId}`))
  }
})
