import { expect, test, type Page } from '@playwright/test'
import { expectNoVisibleErrors } from './utils/test-helpers'
import { expectWord, highlightedWord, fixtureVoices } from './utils/narration'

const SESSION_ID = '00000000-0000-7000-8000-f5965e638a77'
const CHUNK_ID = '00000000-0000-7000-8000-4c871bc9c789'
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
      boundary: (index: number, utterance?: number) => void
      configs: () => Array<{ text: string; voice?: string; lang: string }>
        rates: () => number[]
    }
  }
}

async function setup(page: Page, supported = true, turns?: string[], voices = fixtureVoices) {
  await page.addInitScript(({ supported, voices }) => {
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
      boundary: (charIndex: number, index = utterances.length - 1) => utterances[index]?.onboundary?.({ name: 'word', charIndex } as SpeechSynthesisEvent),
      configs: () => utterances.map(utterance => ({ text: utterance.text, voice: utterance.voice?.voiceURI, lang: utterance.lang })),
        rates: () => utterances.map(utterance => utterance.rate),
    }
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: {
          getVoices: () => voices,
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
  }, { supported, voices })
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
        project: { id: '00000000-0000-7000-8000-d8e010a2a2c0', handle: 'khef', name: 'Khef', display_name: 'Khef' },
        assistant: { handle: 'codex-cli', name: 'Codex CLI' }, status: 'ended',
      },
      chunks: [{ id: CHUNK_ID, chunk_index: 0, message_count: 4,
          content: (turns || ['User: Please read this request.', 'Assistant: ' + FIRST, 'Assistant: ' + SECOND,
            'Assistant: ```js\nconst silent = true\n```']).join('\n') }],
    }))
  })
  await page.goto('/sessions/' + SESSION_ID)
  if (!turns) await expect(page.getByText(SECOND, { exact: true })).toBeVisible()
}

function card(page: Page, text: string) {
  return page.locator('[class*="_segment_"]').filter({ hasText: text })
}

test('session speed control preserves turn scope, current word and next-turn speed', async ({ page }) => {
  await setup(page)
  const first = card(page, 'First answer')
  const second = card(page, SECOND)
  await first.getByRole('button', { name: 'Read aloud', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__speech.texts.length)).toBe(1)
  await page.evaluate(() => window.__speech.boundary(6))
  await expectWord(page, 'answer')
  await page.getByRole('combobox', { name: 'Reading speed', exact: true }).selectOption('1.25')
  await expect.poll(() => page.evaluate(() => window.__speech.rates())).toEqual([1, 1.25])
  expect(await page.evaluate(() => window.__speech.texts.at(-1))).toBe('answer with emphasis and a link.')
  await page.evaluate(() => window.__speech.boundary(0))
  await expectWord(page, 'answer')
  await expect(first.locator('[data-tts-active]')).toHaveCount(1)
  await expect(second.locator('[data-tts-active]')).toHaveCount(0)
  await second.getByRole('button', { name: 'Read aloud', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__speech.texts.at(-1))).toBe(SECOND)
  await expect.poll(() => page.evaluate(() => window.__speech.rates().at(-1))).toBe(1.25)
})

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
  await page.evaluate(() => window.__speech.boundary(7))
  await expectWord(page, 'answer')
  await expect(page.locator('[data-tts-segment] [data-tts-word-active]')).toHaveCount(1)
  await expect(page.locator('[class*="_segment_"]')).toHaveCount(1)
  await expectNoVisibleErrors(page)
})

test('word ranges belong to the playing turn and reject stale and paused events', async ({ page }) => {
  await setup(page)
  const first = card(page, 'First answer'), second = card(page, SECOND)
  await first.getByRole('button', { name: 'Read aloud', exact: true }).click()
  expect(await highlightedWord(page)).toEqual([])
  await page.evaluate(() => window.__speech.boundary(6))
  await expectWord(page, 'answer')
  await expect(first.locator('[data-tts-word-active]')).toHaveCount(1)
  await first.getByRole('button', { name: 'Pause reading', exact: true }).click()
  await page.evaluate(() => window.__speech.boundary(18))
  await expectWord(page, 'answer')
  await first.getByRole('button', { name: 'Resume reading', exact: true }).click()
  await page.evaluate(() => window.__speech.boundary(18))
  await expectWord(page, 'emphasis', 'STRONG')
  await second.getByRole('button', { name: 'Read aloud', exact: true }).click()
  await expect.poll(() => highlightedWord(page)).toEqual([])
  await page.evaluate(() => window.__speech.boundary(6, 0))
  await expect.poll(() => highlightedWord(page)).toEqual([])
  await page.evaluate(() => window.__speech.boundary(7))
  await expectWord(page, 'answer')
  await expect(second.locator('[data-tts-word-active]')).toHaveCount(1)
  await expect(first.locator('[data-tts-active]')).toHaveCount(0)
  await page.getByTitle('Hide assistant messages', { exact: true }).click()
  await expect.poll(() => highlightedWord(page)).toEqual([])
})

test('virtualized playing segment clears detached ranges and rebinds on remount', async ({ page }) => {
  const turns = Array.from({ length: 100 }, (_, i) => `Assistant: Turn ${i} has familiar echo words. ${'More readable text. '.repeat(10)}`)
  await setup(page, true, turns)
  await expect(page.locator('[data-tts-segment]').first()).toBeVisible()
  const segment = page.locator('[data-tts-segment]').first()
  const key = await segment.getAttribute('data-tts-segment')
  await segment.getByRole('button', { name: 'Read aloud', exact: true }).click()
  const offset = await page.evaluate(() => window.__speech.texts[0].indexOf('echo'))
  await page.evaluate(index => window.__speech.boundary(index), offset)
  await expectWord(page, 'echo')
  await segment.evaluate(el => {
    let scroller = el.parentElement!
    while (scroller.parentElement && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement
    ;(window as any).__narrationScroller = scroller
    ;(window as any).__narrationScrollTop = scroller.scrollTop
    scroller.scrollTop = scroller.scrollHeight
  })
  const active = page.locator(`[data-tts-segment="${key}"]`)
  await expect(active).toHaveCount(0)
  await expect.poll(() => highlightedWord(page)).toEqual([])
  await page.evaluate(() => { (window as any).__narrationScroller.scrollTop = (window as any).__narrationScrollTop })
  await expect(active).toHaveCount(1)
  await expectWord(page, 'echo')
  await expect(active.locator('[data-tts-word-active]')).toHaveCount(1)
  await page.getByRole('button', { name: 'Raw', exact: true }).click()
  await expect.poll(() => highlightedWord(page)).toEqual([])
})

test('selected occurrence starts narration in that turn without speaking its prefix', async ({ page }) => {
  const text = 'Repeat echo once, then echo again.'
  await setup(page, true, [`Assistant: ${text}`, `Assistant: ${text}`])
  const turns = page.locator('[data-tts-segment]')
  await expect(turns).toHaveCount(2)
  await turns.nth(0).getByRole('button', { name: 'Read aloud', exact: true }).click()
  const selected = turns.nth(1)
  await selected.locator('[data-tts-content] p').evaluate(el => {
    const node = el.firstChild!
    const start = node.textContent!.lastIndexOf('echo')
    // Backwards selection beginning inside the word must keep this occurrence.
    getSelection()!.setBaseAndExtent(node, start + 4, node, start + 1)
  })
  const action = selected.getByRole('button', { name: 'Read from here', exact: true })
  await expect(action).toBeVisible()
  await action.focus()
  await page.keyboard.press('Enter')
  await expect.poll(() => page.evaluate(() => window.__speech.texts.at(-1))).toBe('echo again.')
  await page.evaluate(() => window.__speech.boundary(0, 0))
  await expect.poll(() => highlightedWord(page)).toEqual([])
  await page.evaluate(() => window.__speech.boundary(0))
  await expectWord(page, 'echo')
  const offset = await selected.locator('p').evaluate(el => {
    const range = [...(CSS as any).highlights.get('khef-tts-word')][0] as Range
    return { actual: range.startOffset, expected: el.textContent!.lastIndexOf('echo') }
  })
  expect(offset.actual).toBe(offset.expected)
  await expect(turns.nth(0).locator('[data-tts-active]')).toHaveCount(0)
})

test('search selection can start at a word without opening context', async ({ page }) => {
  await setup(page)
  await page.getByPlaceholder('Search messages...').fill('Second answer')
  const segment = page.locator('[data-tts-segment]')
  await expect(segment).toHaveCount(1)
  const drag = await segment.locator('[data-tts-content]').evaluate(el => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = node.textContent?.indexOf('playback') ?? -1
      if (index >= 0) {
        const range = document.createRange(); range.setStart(node, index); range.setEnd(node, index + 8)
        const rect = range.getBoundingClientRect()
        return { left: rect.left + 0.1, right: rect.right - 0.1, y: rect.top + rect.height / 2 }
      }
    }
    throw new Error('Missing playback word')
  })
  await page.mouse.move(drag.left, drag.y)
  await page.mouse.down()
  await page.mouse.move(drag.right, drag.y, { steps: 8 })
  await page.mouse.up()
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toContain('play')
  await expect(segment.getByRole('button', { name: 'Read from here', exact: true })).toBeVisible()
  await page.screenshot({ path: '../../shadow/tts-session-read-from.png' })
  await segment.getByRole('button', { name: 'Read from here', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.__speech.texts.at(-1))).toBe('playback.')
  await expect(segment).toHaveCount(1)
  await page.evaluate(() => window.__speech.boundary(0))
  await expectWord(page, 'playback')
})

test('selections across turns and skipped code offer no read-from action', async ({ page }) => {
  await setup(page)
  await page.locator('[data-tts-content]').evaluateAll(elements => {
    const range = document.createRange(); range.setStart(elements[0], 0); range.setEnd(elements[1], 1)
    getSelection()!.removeAllRanges(); getSelection()!.addRange(range)
  })
  expect(await page.evaluate(() => getSelection()?.isCollapsed)).toBe(false)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await expect(page.getByRole('button', { name: 'Read from here', exact: true })).toHaveCount(0)
  await card(page, 'const silent').locator('code').evaluate(el => {
    const range = document.createRange(); range.selectNodeContents(el)
    getSelection()!.removeAllRanges(); getSelection()!.addRange(range)
  })
  await expect(page.getByRole('button', { name: 'Read from here', exact: true })).toHaveCount(0)
})

for (const japanese of [false, true]) {
  test(`selected CJK word preserves ${japanese ? 'Japanese context before kanji' : 'Chinese language and source offsets'}`, async ({ page }) => {
    const text = japanese ? 'かな、漢字' : 'English first. 中文文字 English last.'
    const word = japanese ? '漢字' : '文字'
    await setup(page, true, [`Assistant: ${text}`])
    const segment = page.locator('[data-tts-segment]')
    await segment.getByRole('button', { name: 'Read aloud', exact: true }).click()
    await segment.locator('p').evaluate((el, word) => {
      const node = el.firstChild!, index = node.textContent!.indexOf(word)
      const range = document.createRange(); range.setStart(node, index); range.setEnd(node, index + word.length)
      getSelection()!.removeAllRanges(); getSelection()!.addRange(range)
    }, word)
    await segment.getByRole('button', { name: 'Read from here', exact: true }).click()
    await expect.poll(() => page.evaluate(() => window.__speech.configs().at(-1))).toEqual({ text: word, lang: japanese ? 'ja-JP' : 'zh-CN', voice: japanese ? 'fixture-ja' : 'fixture-zh' })
    await page.evaluate(() => window.__speech.boundary(0))
    await expectWord(page, word)
    if (!japanese) {
      await page.evaluate(() => window.__speech.finish())
      await expect.poll(() => page.evaluate(() => window.__speech.configs().at(-1))).toEqual({ text: 'English last.', lang: 'en-US', voice: 'fixture' })
    }
  })
}

test('missing Chinese voice reports one error on the requesting turn', async ({ page }) => {
  await setup(page, true, ['Assistant: 中文', 'Assistant: English remains available.'], [fixtureVoices[0]])
  const target = card(page, '中文')
  await target.getByRole('button', { name: 'Read aloud', exact: true }).click()
  await expect(page.getByRole('alert')).toHaveCount(1)
  await expect(target.getByRole('alert')).toContainText('No local Chinese voice')
  expect(await page.evaluate(() => window.__speech.texts)).toEqual([])
})

for (const sample of [
  { language: 'fa', text: 'English first. سَلام می\u200cروم دنیا، دنیا. English last.', word: 'دنیا', tail: 'دنیا.', voice: 'fixture-fa', lang: 'fa-IR' },
  { language: 'es', text: 'Hola, café y corazón.', word: 'corazón', tail: 'corazón.', voice: 'fixture-es', lang: 'es-ES' },
  { language: 'auto', text: '한국(韓國) 사람', word: '韓國', tail: '韓國) 사람', voice: 'fixture-ko', lang: 'ko-KR' },
]) {
  test(`selected text uses ${sample.language} hint with exact source offsets`, async ({ page }) => {
    await setup(page, true, [`Assistant: ${sample.text}`])
    await page.getByRole('combobox', { name: 'Reading language', exact: true }).selectOption(sample.language)
    const segment = page.locator('[data-tts-segment]')
    await segment.locator('p').evaluate((el, word) => {
      const node = el.firstChild!, index = node.textContent!.lastIndexOf(word)
      getSelection()!.setBaseAndExtent(node, index + word.length, node, index)
    }, sample.word)
    await segment.getByRole('button', { name: 'Read from here', exact: true }).click()
    await expect.poll(() => page.evaluate(() => window.__speech.configs().at(-1))).toEqual({ text: sample.tail, voice: sample.voice, lang: sample.lang })
    await page.evaluate(() => window.__speech.boundary(0))
    await expectWord(page, sample.word)
    const offset = await segment.locator('p').evaluate(el => {
      const range = [...(CSS as any).highlights.get('khef-tts-word')][0] as Range
      return range.startOffset
    })
    expect(offset).toBe(sample.text.lastIndexOf(sample.word))
  })
}

test('changing language invalidates a pending selected-text playback', async ({ page }) => {
  await setup(page)
  const segment = card(page, SECOND)
  await segment.locator('p').evaluate(el => {
    const node = el.firstChild!, index = node.textContent!.indexOf('playback')
    const range = document.createRange(); range.setStart(node, index); range.setEnd(node, index + 8)
    getSelection()!.removeAllRanges(); getSelection()!.addRange(range)
  })
  const action = segment.getByRole('button', { name: 'Read from here', exact: true })
  await expect(action).toBeVisible()
  await page.clock.install()
  // Both UI events run in one task: the 100ms seek cannot fire between them,
  // even on a busy machine or when browser transport takes longer than 100ms.
  await action.evaluate(button => {
    (button as HTMLButtonElement).click()
    if (window.__speech.texts.length) throw new Error('Expected seek to still be pending')
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="Reading language"]')!
    select.value = 'es'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await page.clock.fastForward(500)
  expect(await page.evaluate(() => window.__speech.texts)).toEqual([])
  await expect.poll(() => highlightedWord(page)).toEqual([])
})

for (const disjoint of [false, true]) {
  test(`clipped search selection retains the exact repeated occurrence (${disjoint ? 'disjoint windows' : 'single window'})`, async ({ page }) => {
    const text = 'echo '.repeat(200) + 'needleA middle ' + (disjoint ? 'echo '.repeat(200) + 'needleB closing' : 'closing')
    await setup(page, true, [`Assistant: ${text}`])
    await page.getByPlaceholder('Search messages...').fill(disjoint ? 'needleA needleB' : 'needleA')
    const segment = page.locator('[data-tts-segment]')
    const windows = segment.locator('[data-tts-source-start]')
    await expect(windows).toHaveCount(disjoint ? 2 : 1)
    const offset = await windows.last().evaluate(el => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const start = node.textContent!.indexOf('echo')
        if (start < 0) continue
        const range = document.createRange(); range.setStart(node, start); range.setEnd(node, start + 4)
        getSelection()!.removeAllRanges(); getSelection()!.addRange(range)
        return Number((el as HTMLElement).dataset.ttsSourceStart) + start
      }
      throw new Error('Missing visible echo')
    })
    await segment.getByRole('button', { name: 'Read from here', exact: true }).click()
    await expect.poll(() => page.evaluate(() => window.__speech.texts.at(-1))).toBe(text.slice(offset))
    await page.evaluate(() => window.__speech.boundary(0))
    await expectWord(page, 'echo')
    await expect(segment).toHaveCount(1)
    if (disjoint) expect(await page.evaluate(() => window.__speech.texts.at(-1))).not.toContain('needleA')
  })
}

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
