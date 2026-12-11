import { test, expect } from '@playwright/test'

const MEMORY_ID = '00000000-0000-7000-8000-3b5df13ec24d'

test('reading mode supports audio, outline, focus, text controls, and resumes position', async ({ page }) => {
  const content = ['# Introduction', 'A long memory for reading.']
  for (let index = 1; index <= 12; index++) {
    content.push(`## Section ${index}`, (`Paragraph ${index} with enough text to scroll through comfortably. `).repeat(12))
  }
  const memory = {
    id: MEMORY_ID,
    project_id: null,
    handle: 'long-memory',
    title: 'Long memory',
    type: 'context',
    status: 'active',
    content: content.join('\n\n'),
    tags: [],
    created_at: '2026-11-13T00:00:00Z',
    updated_at: '2026-11-13T00:00:00Z',
  }

  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === `/api/memories/${MEMORY_ID}`) return route.fulfill({ json: { memory } })
    if (path === '/api/projects') return route.fulfill({ json: { projects: [] } })
    if (path === '/api/agent-questions') return route.fulfill({ json: { questions: [] } })
    if (path === '/api/mcp-servers/health') return route.fulfill({ json: { assistants: [] } })
    if (path === '/api/collections') return route.fulfill({ json: { collections: [] } })
    if (path === `/api/memories/${MEMORY_ID}/relations/graph`) return route.fulfill({ json: { nodes: [], edges: [] } })
    if (path === `/api/memories/${MEMORY_ID}/comments`) return route.fulfill({ json: { comments: [] } })
    return route.fulfill({ json: {} })
  })
  await page.addInitScript(() => {
    let utterance: SpeechSynthesisUtterance | null = null
    let pauses = 0
    let resumes = 0
    Object.defineProperty(window, 'SpeechSynthesisUtterance', {
      configurable: true,
      value: class { constructor(public text: string) {} },
    })
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: {
        getVoices: () => [{ name: 'Local test voice', voiceURI: 'test', lang: 'en-US', localService: true, default: true }],
        addEventListener() {}, removeEventListener() {}, cancel() {},
        pause() { pauses++ }, resume() { resumes++ },
        speak(next: SpeechSynthesisUtterance) { utterance = next },
      },
    })
    ;(window as any).__readingSpeech = {
      text: () => utterance?.text || '',
      pauses: () => pauses,
      resumes: () => resumes,
      boundary: (phrase: string) => {
        const charIndex = utterance?.text.indexOf(phrase) ?? -1
        if (charIndex < 0) throw new Error(`Missing spoken phrase: ${phrase}`)
        utterance?.onboundary?.({ name: 'word', charIndex } as SpeechSynthesisEvent)
      },
    }
  })

  await page.goto(`/memories/${MEMORY_ID}`)
  await page.getByTestId('memory-page--read').click()
  const dialog = page.getByRole('dialog', { name: 'Reading mode' })
  const scroller = dialog.getByTestId('reading-scroll')
  const audio = dialog.getByRole('group', { name: 'Audio playback' })

  await audio.getByRole('button', { name: 'Read aloud' }).click()
  await expect.poll(() => page.evaluate(() => (window as any).__readingSpeech.text())).toContain('A long memory for reading.')
  await page.evaluate(() => (window as any).__readingSpeech.boundary('A long memory for reading.'))
  await expect(dialog.locator('article p').first()).toHaveAttribute('data-tts-active', 'true')
  await audio.getByRole('button', { name: 'Pause reading' }).click()
  await expect.poll(() => page.evaluate(() => (window as any).__readingSpeech.pauses())).toBe(1)
  await audio.getByRole('button', { name: 'Resume reading' }).click()
  await expect.poll(() => page.evaluate(() => (window as any).__readingSpeech.resumes())).toBe(1)
  await audio.getByRole('button', { name: 'Stop reading' }).click()
  await expect(dialog.locator('article [data-tts-active]')).toHaveCount(0)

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
  await expect.poll(() => page.evaluate(id => Number(localStorage.getItem(`khef-reading-position:${id}`)), MEMORY_ID)).toBeGreaterThan(600)
  await dialog.getByRole('button', { name: 'Focus' }).click()
  await expect(dialog.getByRole('navigation', { name: 'Reading outline' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(dialog.getByRole('navigation', { name: 'Reading outline' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Close reading mode' }).click()
  await expect(dialog).toHaveCount(0)

  await page.getByTestId('memory-page--read').click()
  await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBeGreaterThan(savedPosition - 100)
  await expect(dialog.locator('article')).toHaveCSS('font-size', '20px')
  await audio.getByRole('button', { name: 'Read aloud' }).click()
  await dialog.getByRole('button', { name: 'Close reading mode' }).click()
  await expect(page.getByRole('button', { name: 'Pause reading' })).toBeVisible()
  await page.getByTestId('memory-page--read').click()
  await expect(audio.getByRole('button', { name: 'Pause reading' })).toBeVisible()
  await audio.getByRole('button', { name: 'Stop reading' }).click()
})
