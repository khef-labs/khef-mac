import { expect, test, type Page } from '@playwright/test'
import { expectNoVisibleErrors } from './utils/test-helpers'

const SESSION_ID = '78abc035-dcb1-420d-89cd-7617b469e1b6'
const CHUNK_ID = '5158e674-1227-4e17-ab3a-0d3d81bf577d'
const FIRST = 'First answer with **emphasis** and [a link](https://example.com).'
const SECOND = 'Second answer for playback.'

declare global {
  interface Window {
    __speech: {
      texts: string[]
      cancels: number
      pauses: number
      resumes: number
      finish: () => void
      staleFinish: () => void
    }
  }
}

async function setup(page: Page, supported = true) {
  await page.addInitScript((supported) => {
    if (!supported) {
      delete (window as unknown as Record<string, unknown>).speechSynthesis
      return
    }
    const utterances: SpeechSynthesisUtterance[] = []
    Object.defineProperty(window, 'SpeechSynthesisUtterance', {
      configurable: true,
      value: class {
        text: string
        constructor(text: string) { this.text = text }
      },
    })
    window.__speech = {
      texts: [], cancels: 0, pauses: 0, resumes: 0,
      finish: () => utterances.at(-1)?.onend?.(new Event('end') as SpeechSynthesisEvent),
      staleFinish: () => utterances[0]?.onend?.(new Event('end') as SpeechSynthesisEvent),
    }
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: {
        getVoices: () => [{ name: 'Local test voice', voiceURI: 'test', lang: 'en-US', localService: true, default: true }],
        addEventListener() {}, removeEventListener() {},
        speak(utterance: SpeechSynthesisUtterance) {
          utterances.push(utterance)
          window.__speech.texts.push(utterance.text)
        },
        cancel() { window.__speech.cancels++ },
        pause() { window.__speech.pauses++ },
        resume() { window.__speech.resumes++ },
      },
    })
  }, supported)
  const json = (body: unknown) => ({ contentType: 'application/json', body: JSON.stringify(body) })
  await page.route('**/api/kdag/backends', route => route.fulfill(json({ backends: [] })))
  await page.route('**/api/active-sessions*', route => route.fulfill(json({ sessions: [] })))
  await page.route('**/api/sessions/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/summary')) return route.fulfill(json({ summary: null, snapshots: [], job: null, batches: { total: 0, new: 0 } }))
    if (path.endsWith('/context-budget')) return route.fulfill(json({ budget: null }))
    if (path.endsWith('/live-memory')) return route.fulfill(json({ memory: null }))
    if (path.endsWith('/raw')) return route.fulfill(json({ entries: [], total_count: 0 }))
    return route.fulfill(json({
      session: {
        id: path.split('/').at(-1), nickname: 'speechfixture', message_count: 4,
        started_at: '2026-10-24T12:00:00.000Z', ended_at: '2026-10-24T12:01:00.000Z',
        project: { id: '019bfb22-c7f9-7fa8-8383-9da68a0620aa', handle: 'khef', name: 'Khef', display_name: 'Khef' },
        assistant: { handle: 'codex-cli', name: 'Codex CLI' }, status: 'ended',
      },
      chunks: [{ id: CHUNK_ID, chunk_index: 0, message_count: 4,
        content: ['User: Please read this request.', 'Assistant: ' + FIRST, 'Assistant: ' + SECOND,
          'Assistant: ```js\nconst silent = true\n```'].join('\n') }],
    }))
  })
  await page.goto('/sessions/' + SESSION_ID)
  await expect(page.getByText(SECOND, { exact: true })).toBeVisible()
}

function card(page: Page, text: string) {
  return page.locator('[class*="_segment_"]').filter({ hasText: text })
}

test('reads individual turns with pause, resume, stop and exclusive playback', async ({ page }) => {
  await setup(page)
  const first = card(page, 'First answer')
  const second = card(page, SECOND)
  await first.getByRole('button', { name: 'Read aloud', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__speech.texts)).toEqual(['First answer with emphasis and a link.'])
  await first.getByRole('button', { name: 'Pause reading', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__speech.pauses)).toBe(1)
  await first.getByRole('button', { name: 'Resume reading', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__speech.resumes)).toBe(1)

  const beforeSwitch = await page.evaluate(() => window.__speech.cancels)
  await second.getByRole('button', { name: 'Read aloud', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__speech.cancels)).toBe(beforeSwitch + 1)
  await expect.poll(() => page.evaluate(() => window.__speech.texts.at(-1))).toBe(SECOND)
  await page.screenshot({ path: test.info().outputPath('session-speech.png') })
  await expect(first.getByRole('button', { name: 'Read aloud', exact: true })).toBeVisible()
  await page.evaluate(() => window.__speech.staleFinish())
  await expect(second.getByRole('button', { name: 'Pause reading', exact: true })).toBeVisible()
  await second.getByRole('button', { name: 'Stop reading', exact: true }).click()
  await expect(second.getByRole('button', { name: 'Read aloud', exact: true })).toBeVisible()
  await second.getByRole('button', { name: 'Read aloud', exact: true }).click()
  await page.evaluate(() => window.__speech.finish())
  await expect(second.getByRole('button', { name: 'Stop reading', exact: true })).toHaveCount(0)
  await expectNoVisibleErrors(page)
})

test('stops when changing view, filtering the active turn, or navigating sessions', async ({ page }) => {
  await setup(page)
  const second = card(page, SECOND)
  await second.getByRole('button', { name: 'Read aloud', exact: true }).click()
  let cancels = await page.evaluate(() => window.__speech.cancels)
  await page.getByRole('button', { name: 'Raw', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__speech.cancels)).toBeGreaterThan(cancels)
  await page.getByRole('button', { name: 'Parsed', exact: true }).click()
  await second.getByRole('button', { name: 'Read aloud', exact: true }).click()
  cancels = await page.evaluate(() => window.__speech.cancels)
  await page.getByTitle('Hide assistant messages', { exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__speech.cancels)).toBeGreaterThan(cancels)
  await page.getByTitle('Show assistant messages', { exact: true }).click()
  await second.getByRole('button', { name: 'Read aloud', exact: true }).click()
  cancels = await page.evaluate(() => window.__speech.cancels)
  await page.evaluate(() => {
    history.pushState(null, '', '/sessions/22222222-2222-4222-8222-222222222222')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  await expect.poll(() => page.evaluate(() => window.__speech.cancels)).toBeGreaterThan(cancels)
  await expect(page.getByRole('button', { name: 'Stop reading', exact: true })).toHaveCount(0)
  await expectNoVisibleErrors(page)
})

test('code-only turns do not leave playback stuck after switching', async ({ page }) => {
  await setup(page)
  await card(page, SECOND).getByRole('button', { name: 'Read aloud', exact: true }).click()
  await card(page, 'const silent').getByRole('button', { name: 'Read aloud', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Pause reading', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Stop reading', exact: true })).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => window.__speech.texts)).toEqual([SECOND])
  await expectNoVisibleErrors(page)
})

test('hides speech controls when the browser does not support speech', async ({ page }) => {
  await setup(page, false)
  await expect(page.getByRole('button', { name: 'Read aloud', exact: true })).toHaveCount(0)
  await expectNoVisibleErrors(page)
})

test('reading a search result does not open its context or speak other turns', async ({ page }) => {
  await setup(page)
  await page.getByPlaceholder('Search messages...').fill('Second answer')
  await expect(page.getByRole('button', { name: 'Read aloud', exact: true })).toHaveCount(1)
  await page.getByRole('button', { name: 'Read aloud', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__speech.texts)).toEqual([SECOND])
  await expect(page.locator('[class*="_segment_"]')).toHaveCount(1)
  await expectNoVisibleErrors(page)
})

test('leaving the session cancels speech and ignores late completion events', async ({ page }) => {
  await setup(page)
  await card(page, SECOND).getByRole('button', { name: 'Read aloud', exact: true }).click()
  const cancels = await page.evaluate(() => window.__speech.cancels)
  await page.getByRole('link', { name: 'Sessions', exact: true }).first().click()
  await expect.poll(() => page.evaluate(() => window.__speech.cancels)).toBeGreaterThan(cancels)
  await page.evaluate(() => window.__speech.staleFinish())
  await expect.poll(() => page.evaluate(() => window.__speech.texts)).toEqual([SECOND])
  await expectNoVisibleErrors(page)
})

test('memory content retains its read-aloud menu with the shared controls', async ({ page }) => {
  await setup(page)
  const memoryId = '11111111-1111-4111-8111-111111111111'
  await page.route('**/api/memories/' + memoryId + '**', route => {
    const path = new URL(route.request().url()).pathname
    const body = path.endsWith('/snapshots')
      ? { snapshots: [], total: 0, current_snapshot: null }
      : path.endsWith('/relations')
        ? { relations: [] }
        : path.endsWith('/graph')
          ? { nodes: [], edges: [] }
          : path.endsWith('/comments')
            ? { comments: [], total: 0 }
            : { memory: { id: memoryId, title: 'Speech memory', handle: 'speech-memory',
              type: 'user-note', status: 'active', content: 'Read this memory aloud.',
              tags: [], metadata: {}, comments: [],
              created_at: '2026-10-24T12:00:00.000Z', updated_at: '2026-10-24T12:00:00.000Z' } }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) })
  })
  await page.goto('/memories/' + memoryId)
  await page.getByRole('button', { name: 'Read aloud', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__speech.texts)).toEqual(['Read this memory aloud.'])
  await page.getByRole('button', { name: 'Pause', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Resume reading', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__speech.resumes)).toBe(1)
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Read aloud', exact: true })).toBeVisible()
  await expectNoVisibleErrors(page)
})
