import { expect, test, type Page } from '@playwright/test'
import { installNarration, fixtureVoices, narrationTexts, speechEvent, highlightedWord, expectWord } from './utils/narration'

const ID = '00000000-0000-7000-8000-00000000aa01'
async function setup(page: Page, content: string, reading: boolean, voices = fixtureVoices, expectPlayback = true) {
  await installNarration(page, voices)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === `/api/memories/${ID}`) return route.fulfill({ json: { memory: {
      id: ID, title: 'Narration fixture', handle: 'narration', type: 'user-note', content,
      tags: [], metadata: {}, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
    } } })
    if (path === '/api/projects') return route.fulfill({ json: { projects: [] } })
    if (path === '/api/agent-questions') return route.fulfill({ json: { questions: [] } })
    if (path === '/api/mcp-servers/health' || path === '/api/assistants') return route.fulfill({ json: { assistants: [] } })
    if (path === '/api/settings') return route.fulfill({ json: { settings: {} } })
    if (path === '/api/sessions/counts') return route.fulfill({ json: { counts: [] } })
    if (path.endsWith('/relations/graph')) return route.fulfill({ json: { nodes: [], edges: [] } })
    if (path.endsWith('/comments')) return route.fulfill({ json: { comments: [], total: 0 } })
    if (path === '/api/collections') return route.fulfill({ json: { collections: [] } })
    return route.fulfill({ json: {} })
  })
  await page.goto(`/memories/${ID}`)
  await expect(page.getByTestId('memory-page--content-markdown')).toBeVisible()
  if (reading) await page.getByTestId('memory-page--read').click()
  const root = reading ? page.getByRole('dialog', { name: 'Reading mode' }) : page.getByTestId('memory-page--content-markdown')
  const controls = reading ? root.getByRole('group', { name: 'Audio playback' }) : page
  await controls.getByRole('button', { name: 'Read aloud', exact: true }).click()
  if (expectPlayback) await expect.poll(() => narrationTexts(page)).not.toEqual([])
  return { root, controls }
}

for (const reading of [false, true]) {
  const view = reading ? 'reading mode' : 'memory page'
    test(`${view}: speed changes keep the current word, language transitions and paused state`, async ({ page }) => {
      const { controls } = await setup(page, 'Alpha beta gamma. 中文文字 English finish.', reading)
      const rates = () => page.evaluate(() => (window as any).__narration.rates())
      await speechEvent(page, 'word', 6)
      await expectWord(page, 'beta')
      if (!reading) await controls.getByRole('button', { name: 'Pause reading', exact: true }).hover()
      await controls.getByRole('combobox', { name: 'Reading speed', exact: true }).selectOption('1.5')
      await expect.poll(() => narrationTexts(page)).toEqual(['Alpha beta gamma.', 'beta gamma.'])
      await expect.poll(rates).toEqual([1, 1.5])
      await speechEvent(page, 'end', 0, 0)
      await speechEvent(page, 'error', 0, 0)
      await speechEvent(page, 'word', 0)
      await expectWord(page, 'beta')
      await speechEvent(page, 'end')
      await expect.poll(async () => (await rates()).at(-1)).toBe(1.5)
      await expect.poll(async () => (await narrationTexts(page)).at(-1)).toBe('中文文字')
      await speechEvent(page, 'end')
      await speechEvent(page, 'word', 8)
      await expectWord(page, 'finish')
      await controls.getByRole('button', { name: 'Pause reading', exact: true }).click()
      const count = (await narrationTexts(page)).length
      if (!reading) await controls.getByRole('button', { name: 'Resume reading', exact: true }).hover()
      await controls.getByRole('combobox', { name: 'Reading speed', exact: true }).selectOption('0.75')
      await expect(controls.getByRole('button', { name: 'Resume reading', exact: true })).toBeVisible()
      expect((await narrationTexts(page)).length).toBe(count)
      await controls.getByRole('button', { name: 'Resume reading', exact: true }).click()
      await expect.poll(async () => (await narrationTexts(page)).at(-1)).toBe('finish.')
      await expect.poll(async () => (await rates()).at(-1)).toBe(0.75)
      await speechEvent(page, 'word', 0)
      await expectWord(page, 'finish')
      await page.reload()
      await page.getByRole('button', { name: 'Read aloud', exact: true }).hover()
      await expect(page.getByRole('combobox', { name: 'Reading speed', exact: true })).toHaveValue('0.75')
      await page.getByRole('button', { name: 'Read aloud', exact: true }).click()
      await expect.poll(async () => (await rates())[0]).toBe(0.75)
    })

  test(`${view}: Korean Hangul and Hanja use Korean between English passages`, async ({ page }) => {
    await setup(page, 'English first. 한국(韓國) 사람 English last.', reading, fixtureVoices.filter(voice => voice.lang !== 'zh-CN'))
    await speechEvent(page, 'end')
    const configs = () => page.evaluate(() => (window as any).__narration.configs())
    await expect.poll(async () => (await configs()).at(-1)).toEqual({ text: '한국(韓國) 사람', voice: 'fixture-ko', lang: 'ko-KR' })
    await speechEvent(page, 'word', '한국(韓國) 사람'.indexOf('사람'))
    await expectWord(page, '사람')
    await speechEvent(page, 'end')
    await expect.poll(async () => (await configs()).at(-1)).toEqual({ text: 'English last.', voice: 'fixture', lang: 'en-US' })
  })

  test(`${view}: Farsi hint preserves RTL offsets and English voice transitions`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('khef-state', JSON.stringify({ splashSeen: true, tts: { language: 'fa', voiceUri: 'fixture', rate: 1 } })))
    const phrase = 'سَلام می\u200cروم دنیا.'
    await setup(page, `English first. ${phrase} English last.`, reading)
    const configs = () => page.evaluate(() => (window as any).__narration.configs())
    expect((await configs())[0]).toEqual({ text: 'English first.', voice: 'fixture', lang: 'en-US' })
    await speechEvent(page, 'end')
    await expect.poll(async () => (await configs()).at(-1)).toEqual({ text: phrase, voice: 'fixture-fa', lang: 'fa-IR' })
    await speechEvent(page, 'word', phrase.indexOf('دنیا'))
    await expectWord(page, 'دنیا')
    await page.screenshot({ path: `../../shadow/tts-farsi-${reading ? 'reading' : 'memory'}.png` })
    await speechEvent(page, 'end')
    await expect.poll(async () => (await configs()).at(-1)).toEqual({ text: 'English last.', voice: 'fixture', lang: 'en-US' })
  })

  test(`${view}: Spanish language choice stops old speech and survives reload`, async ({ page }) => {
    const { controls } = await setup(page, 'Hola, café. Acción y corazón.', reading)
    await speechEvent(page, 'word', 0)
    await expectWord(page, 'Hola')
    if (!reading) await controls.getByRole('button', { name: 'Pause reading', exact: true }).hover()
    await controls.getByRole('combobox', { name: 'Reading language', exact: true }).selectOption('es')
    await expect.poll(() => highlightedWord(page)).toEqual([])
    await speechEvent(page, 'word', 0, 0)
    await expect.poll(() => highlightedWord(page)).toEqual([])
    await controls.getByRole('button', { name: 'Read aloud', exact: true }).click()
    await expect.poll(() => page.evaluate(() => (window as any).__narration.configs().at(-1))).toEqual({ text: 'Hola, café. Acción y corazón.', voice: 'fixture-es', lang: 'es-ES' })
    await speechEvent(page, 'word', 'Hola, café. '.length)
    await expectWord(page, 'Acción')
    await page.reload()
    await page.getByRole('button', { name: 'Read aloud', exact: true }).click()
    await expect.poll(() => page.evaluate(() => (window as any).__narration.configs().at(-1).lang)).toBe('es-ES')
  })
  test(`${view}: English to Chinese to English uses local voices and exact boundaries`, async ({ page }) => {
    await setup(page, 'English start. 中文文字 English finish.', reading)
    const configs = () => page.evaluate(() => (window as any).__narration.configs())
    await expect.poll(configs).toEqual([{ text: 'English start.', voice: 'fixture', lang: 'en-US' }])
    await speechEvent(page, 'end')
    await expect.poll(async () => (await configs()).at(-1)).toEqual({ text: '中文文字', voice: 'fixture-zh', lang: 'zh-CN' })
    await speechEvent(page, 'word', 0)
    await expectWord(page, '中文')
    await speechEvent(page, 'word', 2)
    await expectWord(page, '文字')
    await speechEvent(page, 'end')
    await expect.poll(async () => (await configs()).at(-1)).toEqual({ text: 'English finish.', voice: 'fixture', lang: 'en-US' })
    await speechEvent(page, 'word', 0, 1)
    await expect.poll(() => highlightedWord(page)).toEqual([])
    await speechEvent(page, 'word', 0)
    await expectWord(page, 'English')
  })
  test(`${view}: repeated words, inline markup, Unicode, pause and cleanup`, async ({ page }) => {
    const { root, controls } = await setup(page, 'Ember **echo** [echo](https://example.com) echo.\n\n> A nested café 👩‍💻 İSTANBUL 中文 passage.', reading)
    expect(await highlightedWord(page)).toEqual([]) // chunk start is not word zero
    await expect(root.locator('[data-tts-active]')).toHaveCount(1)
    const text = (await narrationTexts(page))[0]
    await speechEvent(page, 'word', text.indexOf('echo'))
    await expectWord(page, 'echo', 'STRONG')
    await root.getByRole('link', { name: 'echo', exact: true }).focus()
    const second = text.indexOf('echo', text.indexOf('echo') + 1)
    await speechEvent(page, 'word', second)
    await expectWord(page, 'echo', 'A')
    await expect(root.getByRole('link', { name: 'echo', exact: true })).toBeFocused()
    await controls.getByRole('button', { name: 'Pause reading', exact: true }).click()
    await speechEvent(page, 'word', text.indexOf('café'))
    await expectWord(page, 'echo', 'A')
    await controls.getByRole('button', { name: 'Resume reading', exact: true }).click()
    await speechEvent(page, 'word', text.indexOf('café'))
    await expectWord(page, 'café')
    for (const theme of ['light', 'dark']) {
      await page.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme)
      await page.screenshot({ path: `../../shadow/tts-${reading ? 'reading' : 'memory'}-${theme}.png` })
    }
    await speechEvent(page, 'word', text.indexOf('İSTANBUL'))
    await expectWord(page, 'İSTANBUL')
    const selection = await root.locator('p').first().evaluate(el => {
      const range = document.createRange(); range.selectNodeContents(el)
      const selection = getSelection()!; selection.removeAllRanges(); selection.addRange(range)
      return selection.toString()
    })
    await speechEvent(page, 'word', text.indexOf('café'))
    expect(await page.evaluate(() => getSelection()?.toString())).toBe(selection)
    const link = root.getByRole('link', { name: 'echo', exact: true })
    await link.evaluate(el => { el.setAttribute('href', '#narration-link'); el.setAttribute('target', '_self') })
    const plays = (await narrationTexts(page)).length
    await link.click()
    expect((await narrationTexts(page)).length).toBe(plays)
    await speechEvent(page, 'end')
    await expect.poll(async () => (await narrationTexts(page)).at(-1)).toBe('中文')
    await speechEvent(page, 'word', 0)
    await expectWord(page, '中文')
    await speechEvent(page, 'error')
    await expect.poll(() => highlightedWord(page)).toEqual([])
    await expect(root.locator('[data-tts-active]')).toHaveCount(0)
    await speechEvent(page, 'word', 0, 0)
    await expect.poll(() => highlightedWord(page)).toEqual([])
  })

  test(`${view}: line breaks and table cells keep separate word ranges`, async ({ page }) => {
    await setup(page, 'alpha  \nbeta.\n\n| Left | Right |\n| --- | --- |\n| gamma | delta |', reading)
    const text = (await narrationTexts(page))[0]
    await speechEvent(page, 'word', text.indexOf('alpha'))
    await expectWord(page, 'alpha', 'P')
    await speechEvent(page, 'word', text.indexOf('beta'))
    await expectWord(page, 'beta', 'P')
    await speechEvent(page, 'word', text.indexOf('gamma'))
    await expectWord(page, 'gamma', 'TD')
    await speechEvent(page, 'word', text.indexOf('delta'))
    await expectWord(page, 'delta', 'TD')
  })

  test(`${view}: Read from here selects the second identical paragraph`, async ({ page }) => {
    const { root } = await setup(page, 'Repeated amber echo sentence.\n\nRepeated amber echo sentence.', reading)
    await root.locator('p').nth(1).click()
    await expect.poll(async () => (await narrationTexts(page)).length).toBe(2)
    await speechEvent(page, 'word', 0)
    await expectWord(page, 'Repeated')
    expect(await root.locator('p').nth(1).getAttribute('data-tts-active')).toBe('true')
    await expect(root.locator('p').nth(0)).not.toHaveAttribute('data-tts-active')
    await speechEvent(page, 'end')
    await expect.poll(() => highlightedWord(page)).toEqual([])
  })

  test(`${view}: chunk offsets, late events and scrolling inside one paragraph`, async ({ page }) => {
    const { root } = await setup(page, ('Amber stone echo river. ').repeat(360), reading)
    const text = (await narrationTexts(page))[0]
    await speechEvent(page, 'word', 0)
    await expectWord(page, 'Amber')
    const before = await page.evaluate(() => ({ y: scrollY, boxes: [...document.querySelectorAll('*')].filter(el => el.scrollTop > 0).map(el => el.scrollTop) }))
    await speechEvent(page, 'word', text.indexOf('stone'))
    await expectWord(page, 'stone')
    expect(await page.evaluate(() => ({ y: scrollY, boxes: [...document.querySelectorAll('*')].filter(el => el.scrollTop > 0).map(el => el.scrollTop) }))).toEqual(before)
    await speechEvent(page, 'word', text.lastIndexOf('river'))
    await expectWord(page, 'river')
    await expect.poll(() => page.evaluate(() => {
      const range = [...(CSS as any).highlights.get('khef-tts-word')][0] as Range
      const rect = range.getBoundingClientRect()
      let container = range.startContainer.parentElement!
      while (container.parentElement && !(container.scrollHeight > container.clientHeight && /auto|scroll/.test(getComputedStyle(container).overflowY))) container = container.parentElement
      const viewport = container.getBoundingClientRect()
      return rect.top >= Math.max(0, viewport.top) && rect.bottom <= Math.min(innerHeight, viewport.bottom)
    })).toBe(true)
    await speechEvent(page, 'end')
    await expect.poll(async () => (await narrationTexts(page)).length).toBe(2)
    await expect.poll(() => highlightedWord(page)).toEqual([])
    await speechEvent(page, 'word', 0, 0) // same-generation event from previous chunk
    await expect.poll(() => highlightedWord(page)).toEqual([])
    await speechEvent(page, 'word', 0)
    await expect.poll(() => highlightedWord(page)).not.toEqual([])
    const prefix = await root.locator('p').evaluate(el => {
      const active = [...(CSS as any).highlights.get('khef-tts-word')][0] as Range
      const prefix = document.createRange(); prefix.setStart(el, 0); prefix.setEnd(active.startContainer, active.startOffset)
      return prefix.toString().length
    })
    expect(prefix).toBeGreaterThan(4500)
  })
}

test('word range moves between views and is cleared on stop and navigation', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.stack || error.message))
  await setup(page, 'A familiar echo word.', false)
  await speechEvent(page, 'word', 11)
  await expectWord(page, 'echo')
  await page.getByTestId('memory-page--read').click()
  await expect.poll(() => page.evaluate(() => {
    const range = [...(CSS as any).highlights.get('khef-tts-word')][0] as Range
    return !!range.startContainer.parentElement?.closest('[data-testid="memory-reading-mode"]')
  })).toBe(true)
  await page.getByRole('button', { name: 'Close reading mode' }).click()
  await expectWord(page, 'echo')
  await page.getByRole('button', { name: 'Pause reading', exact: true }).hover()
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect.poll(() => highlightedWord(page)).toEqual([])
  await page.getByRole('button', { name: 'Read aloud', exact: true }).click()
  await speechEvent(page, 'word', 0)
  await page.getByRole('link', { name: 'Sessions', exact: true }).first().click()
  await expect(page).toHaveURL(/\/sessions$/)
  await expect(page.getByTestId('memory-page--content-markdown')).toHaveCount(0)
  await expect.poll(() => highlightedWord(page)).toEqual([])
  expect(errors).toEqual([])
})

test('unsupported Custom Highlight uses the block cue without changing DOM text', async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(CSS, 'highlights', { value: undefined, configurable: true }))
  const { root } = await setup(page, 'An amber echo remains readable.', false)
  const before = await root.innerHTML()
  await speechEvent(page, 'word', 9)
  await expect(root.locator('p')).toHaveAttribute('data-tts-active', 'true')
  await expect.poll(() => highlightedWord(page)).toEqual([])
  expect((await root.innerHTML()).replace(/ data-tts-active="true"/g, '')).toBe(before.replace(/ data-tts-active="true"/g, ''))
})

test('ambiguous duplicate rendering drops the word range rather than choosing an occurrence', async ({ page }) => {
  const { root } = await setup(page, 'Ambiguous echo words.', false)
  await speechEvent(page, 'word', 0)
  await expectWord(page, 'Ambiguous')
  await root.evaluate(el => {
    const copy = el.querySelector('p')!.cloneNode(true) as Element
    copy.removeAttribute('data-tts-active'); copy.removeAttribute('data-tts-word-active')
    el.appendChild(copy)
  })
  await expect.poll(() => highlightedWord(page)).toEqual([])
})

test('Markdown playback skips fenced code and ranges can cross inline nodes', async ({ page }) => {
  const { root } = await setup(page, '```text\ncooperate ignored\n```\n\n**co**operate carefully.', false)
  expect((await narrationTexts(page))[0]).toBe('cooperate carefully.')
  await speechEvent(page, 'word', 0)
  await expectWord(page, 'cooperate', 'STRONG')
  await expect(root.locator('pre')).not.toHaveAttribute('data-tts-active')
})

test('Stop cancels a pending speed change restart', async ({ page }) => {
  const { controls } = await setup(page, 'Alpha beta gamma.', true)
  await speechEvent(page, 'word', 6)
  await page.clock.install()
  await controls.evaluate(root => {
    const select = root.querySelector<HTMLSelectElement>('select[aria-label="Reading speed"]')!
    select.value = '2'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    root.querySelector<HTMLButtonElement>('button[aria-label="Stop reading"]')!.click()
  })
  await page.clock.fastForward(500)
  expect(await narrationTexts(page)).toHaveLength(1)
  await expect.poll(() => highlightedWord(page)).toEqual([])
  await expect(controls.getByRole('button', { name: 'Read aloud', exact: true })).toBeVisible()
})

test('reading mode can restart from a narrated code block', async ({ page }) => {
  const { root } = await setup(page, 'First paragraph.\n\n```text\ncodeword repeated\n```\n\nLast paragraph.', true)
  await root.locator('pre').click()
  await expect.poll(async () => (await narrationTexts(page)).length).toBe(2)
  expect((await narrationTexts(page))[1]).toMatch(/^codeword/)
  await speechEvent(page, 'word', 0)
  await expectWord(page, 'codeword')
  await expect(root.locator('pre')).toHaveAttribute('data-tts-active', 'true')
})

test('Chinese and Japanese paragraphs use separate language runs', async ({ page }) => {
  await setup(page, '你好。\n\nこんにちは。', false)
  const configs = () => page.evaluate(() => (window as any).__narration.configs())
  await expect.poll(configs).toEqual([{ text: '你好。', voice: 'fixture-zh', lang: 'zh-CN' }])
  await speechEvent(page, 'end')
  await expect.poll(async () => (await configs()).at(-1)).toEqual({ text: 'こんにちは。', voice: 'fixture-ja', lang: 'ja-JP' })
})

test('selected Japanese voice is preserved for Han characters', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('khef-state', JSON.stringify({ splashSeen: true, tts: { voiceUri: 'fixture-ja', rate: 1 } })))
  await setup(page, '日本語', false)
  await expect.poll(() => page.evaluate(() => (window as any).__narration.configs())).toEqual([{ text: '日本語', voice: 'fixture-ja', lang: 'ja-JP' }])
})

test('missing local Chinese voice stops before submitting Chinese to any engine', async ({ page }) => {
  const voices = [fixtureVoices[0], { ...fixtureVoices[1], localService: false }]
  await setup(page, 'English first. 中文 English later.', false, voices)
  await speechEvent(page, 'end')
  await expect(page.getByRole('alert')).toContainText('No local Chinese voice')
  expect(await narrationTexts(page)).toEqual(['English first.'])
  await expect.poll(() => highlightedWord(page)).toEqual([])
})

test('network-only voices are not used as an implicit browser default', async ({ page }) => {
  await setup(page, 'Local playback only.', false, fixtureVoices.map(voice => ({ ...voice, localService: false })), false)
  await expect(page.getByRole('alert')).toContainText('No local voice')
  expect(await narrationTexts(page)).toEqual([])
})

test('Text-to-Speech settings offers all local languages', async ({ page }) => {
  await setup(page, 'Voice settings fixture.', false)
  await page.goto('/settings/tts')
  const voice = page.getByLabel('Voice', { exact: true })
  await expect(voice.locator('option')).toHaveCount(fixtureVoices.length)
  await voice.selectOption('fixture-zh')
  await expect(voice).toHaveValue('fixture-zh')
  await expect(voice.locator('option:checked')).toContainText('zh-CN')
})

for (const reverse of [false, true]) {
  test(`Arabic script does not guess from installed voice order (${reverse})`, async ({ page }) => {
    const voices = fixtureVoices.filter(voice => ['fa-IR', 'ar-SA'].includes(voice.lang))
    await setup(page, 'سلام دنیا.', false, reverse ? voices.reverse() : voices, false)
    await expect(page.getByRole('alert')).toContainText('Choose Farsi, Arabic, Urdu')
    expect(await narrationTexts(page)).toEqual([])
  })
}

test('an explicitly selected Farsi voice resolves Arabic script in Automatic mode', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('khef-state', JSON.stringify({ splashSeen: true, tts: { language: 'auto', voiceUri: 'fixture-fa', rate: 1 } })))
  await setup(page, 'سلام دنیا.', false)
  await expect.poll(() => page.evaluate(() => (window as any).__narration.configs().at(-1))).toEqual({ text: 'سلام دنیا.', voice: 'fixture-fa', lang: 'fa-IR' })
})

for (const language of ['fa', 'es', 'ko']) {
  test(`missing local ${language} voice never uses another language or remote voice`, async ({ page }) => {
    await page.addInitScript(language => localStorage.setItem('khef-state', JSON.stringify({ splashSeen: true, tts: { language, voiceUri: 'fixture', rate: 1 } })), language)
    const text = language === 'fa' ? 'سلام دنیا.' : language === 'ko' ? '한국(韓國) 사람' : 'Hola, corazón.'
    await setup(page, text, false, fixtureVoices.map(voice => voice.lang.startsWith(language) ? { ...voice, localService: false } : voice), false)
    await expect(page.getByRole('alert')).toContainText('No local')
    expect(await narrationTexts(page)).toEqual([])
  })
}

test('reading-language control stays within the narrow reading toolbar', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { root, controls } = await setup(page, '# A short heading\n\nA narrow reading fixture.', true)
  await expect(controls.getByRole('combobox', { name: 'Reading language' })).toBeVisible()
  await expect(controls.getByRole('combobox', { name: 'Reading speed' })).toBeVisible()
  const toolbar = await root.locator('header').boundingBox(), outline = await root.getByRole('navigation', { name: 'Reading outline' }).boundingBox()
  expect(toolbar && outline).toBeTruthy()
  expect(outline!.y).toBeGreaterThanOrEqual(toolbar!.y + toolbar!.height)
  await root.getByRole('button', { name: 'Hide outline', exact: true }).click()
  expect(await root.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await page.screenshot({ path: '../../shadow/tts-language-narrow.png' })
})

test('settings preview follows the reading language and reports unavailable voices', async ({ page }) => {
  await setup(page, 'Settings preview.', false, fixtureVoices.filter(voice => voice.lang !== 'ar-SA'))
  await page.goto('/settings/tts')
  const language = page.getByRole('combobox', { name: 'Reading language', exact: true })
  await language.selectOption('fa')
  await page.getByRole('button', { name: 'Play Sample', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).__narration.configs().at(-1))).toEqual({ text: 'سلام دنیا.', voice: 'fixture-fa', lang: 'fa-IR' })
  await language.selectOption('ar')
  await page.getByRole('button', { name: 'Play Sample', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('No local Arabic voice')
  expect(await narrationTexts(page)).toEqual(['سلام دنیا.'])
})

test('Automatic settings preview uses a known sample language without changing document hints', async ({ page }) => {
  await setup(page, 'سلام دنیا.', false, fixtureVoices.filter(voice => ['fa-IR', 'ar-SA'].includes(voice.lang)), false)
  await expect(page.getByRole('alert')).toContainText('Choose Farsi')
  await page.goto('/settings/tts')
  const language = page.getByRole('combobox', { name: 'Reading language', exact: true })
  await expect(language).toHaveValue('auto')
  await page.getByRole('button', { name: 'Play Sample', exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).__narration.configs().at(-1))).toEqual({ text: 'سلام دنیا.', voice: 'fixture-fa', lang: 'fa-IR' })
  await expect(language).toHaveValue('auto')
  await page.goto(`/memories/${ID}`)
  await page.getByRole('button', { name: 'Read aloud', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('Choose Farsi')
  expect(await narrationTexts(page)).toEqual([])
})

for (const [text, first, second] of [
  ['안녕하세요、こんにちは', 'ko-KR', 'ja-JP'],
  ['こんにちは、안녕하세요', 'ja-JP', 'ko-KR'],
  ['한국 日本語こんにちは', 'ko-KR', 'ja-JP'],
]) {
  test(`adjacent scripts switch language without losing Han context: ${text}`, async ({ page }) => {
    await setup(page, text, false)
    await expect.poll(() => page.evaluate(() => (window as any).__narration.configs()[0].lang)).toBe(first)
    await speechEvent(page, 'end')
    await expect.poll(() => page.evaluate(() => (window as any).__narration.configs().at(-1).lang)).toBe(second)
    expect((await narrationTexts(page)).join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''))
  })
}
