import { expect, type Page } from '@playwright/test'

export const fixtureVoices = [
  { name: 'Local fixture', voiceURI: 'fixture', lang: 'en-US', localService: true, default: true },
  { name: 'Local Chinese', voiceURI: 'fixture-zh', lang: 'zh-CN', localService: true, default: false },
  { name: 'Local Japanese', voiceURI: 'fixture-ja', lang: 'ja-JP', localService: true, default: false },
  { name: 'Local Korean', voiceURI: 'fixture-ko', lang: 'ko-KR', localService: true, default: false },
  { name: 'Local Farsi', voiceURI: 'fixture-fa', lang: 'fa-IR', localService: true, default: false },
  { name: 'Local Spanish', voiceURI: 'fixture-es', lang: 'es-ES', localService: true, default: false },
  { name: 'Local Arabic', voiceURI: 'fixture-ar', lang: 'ar-SA', localService: true, default: false },
  { name: 'Local Urdu', voiceURI: 'fixture-ur', lang: 'ur-PK', localService: true, default: false },
]
export async function installNarration(page: Page, voices = fixtureVoices) {
  await page.addInitScript((voices) => {
    const utterances: SpeechSynthesisUtterance[] = []
    Object.defineProperty(window, 'SpeechSynthesisUtterance', { configurable: true, value: class { constructor(public text: string) {} } })
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: {
        getVoices: () => voices,
      addEventListener() {}, removeEventListener() {}, cancel() {}, pause() {}, resume() {},
      speak(utterance: SpeechSynthesisUtterance) { utterances.push(utterance) },
    } })
    ;(window as any).__narration = {
      texts: () => utterances.map(value => value.text),
        rates: () => utterances.map(value => value.rate),
        configs: () => utterances.map(value => ({ text: value.text, lang: value.lang, voice: value.voice?.voiceURI })),
      event: (kind: string, index: number, utteranceIndex = utterances.length - 1) => {
        const utterance = utterances[utteranceIndex]
        if (kind === 'word') utterance.onboundary?.({ name: 'word', charIndex: index } as SpeechSynthesisEvent)
        if (kind === 'end') utterance.onend?.({} as SpeechSynthesisEvent)
        if (kind === 'error') utterance.onerror?.({ error: 'synthesis-failed' } as SpeechSynthesisErrorEvent)
      },
    }
  }, voices)
}

export const narrationTexts = (page: Page) => page.evaluate(() => (window as any).__narration.texts() as string[])
export const speechEvent = (page: Page, kind: string, index = 0, utterance?: number) => page.evaluate(({ kind, index, utterance }) => (window as any).__narration.event(kind, index, utterance), { kind, index, utterance })
export const highlightedWord = (page: Page) => page.evaluate(() => {
  const highlight = (CSS as any).highlights?.get('khef-tts-word')
  const ranges = highlight ? [...highlight] as Range[] : []
  return ranges.map(range => ({ text: range.toString(), parent: range.startContainer.parentElement?.tagName,
    connected: range.startContainer.isConnected, offset: range.startOffset }))
})
export async function expectWord(page: Page, text: string, parent?: string) {
  await expect.poll(() => highlightedWord(page)).toMatchObject([{ text, ...(parent ? { parent } : {}), connected: true }])
}
