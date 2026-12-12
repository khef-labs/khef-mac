import { test, expect } from '@playwright/test'
import { resolveApiBase, retryOn429 } from './utils/test-helpers'

test('narration follows repeated vocabulary without jumping to another paragraph', async ({ page, request }) => {
  test.setTimeout(60000)
  await page.addInitScript(() => {
    let utterance: SpeechSynthesisUtterance | null = null
    Object.defineProperty(window, 'SpeechSynthesisUtterance', {
      configurable: true,
      value: class { constructor(public text: string) {} },
    })
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: {
        getVoices: () => [{ name: 'Local test voice', voiceURI: 'test', lang: 'en-US', localService: true, default: true }],
        addEventListener() {}, removeEventListener() {}, cancel() {}, pause() {}, resume() {},
        speak(next: SpeechSynthesisUtterance) { utterance = next },
      },
    })
    ;(window as any).__narration = {
      text: () => utterance?.text || '',
      boundary: (phrase: string) => {
        const charIndex = utterance?.text.indexOf(phrase) ?? -1
        if (charIndex < 0) throw new Error(`Missing spoken phrase: ${phrase}`)
        utterance?.onboundary?.({ name: 'word', charIndex } as SpeechSynthesisEvent)
      },
    }
  })

  const apiBase = await resolveApiBase(request)
  const handle = `narration-highlight-${Date.now()}`
  const projectResponse = await retryOn429(() => request.post(`${apiBase}/projects`, {
    data: { handle, name: 'Narration highlight test' },
  }))
  expect(projectResponse.ok()).toBeTruthy()
  const projectId = (await projectResponse.json()).project.id as string

  try {
    const content = [
      'Ember stone book canvas river drift beside the first wall.',
      'A quiet interlude separates the two passages clearly.',
      'Ember canvas stone book river flows beyond the second wall.',
    ].join('\n\n')
    const memoryResponse = await retryOn429(() => request.post(`${apiBase}/projects/${projectId}/memories`, {
        data: { handle: 'narration-memory', title: 'Narration memory', type: 'context', parent_type: 'knowledge', content },
    }))
    expect(memoryResponse.ok()).toBeTruthy()
    const memoryId = (await memoryResponse.json()).memory.id as string

    await page.goto(`/memories/${memoryId}`)
    const paragraphs = page.getByTestId('memory-page--content-markdown').locator('p')
    await expect(paragraphs).toHaveCount(3)
    await page.getByRole('button', { name: 'Read aloud' }).click()
    await expect.poll(() => page.evaluate(() => (window as any).__narration.text())).toContain('Ember canvas stone')

    await page.evaluate(() => (window as any).__narration.boundary('Ember stone book'))
    await expect(paragraphs.nth(0)).toHaveAttribute('data-tts-active', 'true')
    await page.evaluate(() => (window as any).__narration.boundary('Ember canvas stone'))
    await expect(paragraphs.nth(2)).toHaveAttribute('data-tts-active', 'true')
    await expect(paragraphs.nth(0)).not.toHaveAttribute('data-tts-active', 'true')
    await page.evaluate(() => (window as any).__narration.boundary('canvas stone book river'))
    await expect(paragraphs.nth(2)).toHaveAttribute('data-tts-active', 'true')
  } finally {
    await retryOn429(() => request.delete(`${apiBase}/projects/${projectId}`))
  }
})
