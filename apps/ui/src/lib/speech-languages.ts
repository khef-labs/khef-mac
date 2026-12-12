export const ARABIC_SCRIPT = 'und-Arab'
const NAMES: Record<string, string> = {
  en: 'English', es: 'Spanish', fa: 'Farsi (Persian)', ko: 'Korean',
  ja: 'Japanese', zh: 'Chinese', ar: 'Arabic', ur: 'Urdu',
}
const ARABIC_LANGUAGES = new Set(['fa', 'ar', 'ur', 'ps', 'ku', 'ckb', 'sd', 'ug'])
export const languageBase = (language: string) => language.toLowerCase().split('-')[0]

export function normalizeReadingLanguage(value: unknown): string {
  return typeof value === 'string' && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(value)
    ? value.toLowerCase() : 'auto'
}

export function languageName(language: string): string {
  const base = languageBase(language)
  if (NAMES[base]) return NAMES[base]
  try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(language) || language }
  catch { return language }
}

export function readingLanguageOptions(voices: Array<{ lang: string }>) {
  return ['auto', ...new Set([...Object.keys(NAMES), ...voices.map(voice => languageBase(voice.lang))])]
    .map(value => ({ value, label: value === 'auto' ? 'Automatic' : languageName(value) }))
}

const SCRIPT_RUN = new RegExp([
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}][\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{M}\p{N} \t，；：、()（）《》「」『』“”‘’,;:—ー-]*(?:[。！？.!?]+)?/u.source,
  /[\p{Script=Arabic}][\p{Script=Arabic}\p{M}\p{N}\u200c\u200d \t،؛,;:—-]*(?:[؟.!?]+)?/u.source,
].join('|'), 'gu')

/** Scripts identify Korean and kana context. Shared Arabic/Latin scripts use
 * an explicit language hint instead of guessing vocabulary or nationality. */
export function speechLanguageRuns(text: string, hint: string) {
  const runs: Array<{ text: string; language: string | null }> = []
  const base = languageBase(hint)
  let leading = ''
  const add = (text: string, language: string | null) => {
    if (!text) return
    if (!/[\p{L}\p{N}]/u.test(text)) {
      if (runs.length) runs[runs.length - 1].text += text
      else leading += text
    } else { runs.push({ text: leading + text, language }); leading = '' }
  }
  const genericLanguage = (value: string) => hint === 'auto'
    || ((ARABIC_LANGUAGES.has(base) || ['ja', 'ko', 'zh'].includes(base)) && /\p{Script=Latin}/u.test(value)) ? null : hint
  const eastAsian = (value: string) => {
    const points = Array.from(value.matchAll(/./gu))
    const definite = (value: string) => /\p{Script=Hangul}/u.test(value) ? 'ko'
      : /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(value) ? 'ja' : null
    let language = points.map(point => definite(point[0])).find(Boolean)
      || (['ja', 'ko', 'zh'].includes(base) ? hint : 'zh')
    let start = 0, startPoint = 0
    for (let index = 0; index < points.length; index++) {
      const next = definite(points[index][0])
      if (!next || next === language) continue
      // An adjacent Han prefix belongs with its definite kana/Hangul context.
      let boundary = index
      while (boundary > startPoint && /\p{Script=Han}/u.test(points[boundary - 1][0])) boundary--
      add(value.slice(start, points[boundary].index), language)
      start = points[boundary].index; startPoint = boundary; language = next
    }
    add(value.slice(start), language)
  }
  let cursor = 0
  for (const match of text.matchAll(SCRIPT_RUN)) {
    const prefix = text.slice(cursor, match.index)
    add(prefix, genericLanguage(prefix))
    if (/\p{Script=Arabic}/u.test(match[0])) add(match[0], ARABIC_LANGUAGES.has(base) ? hint : ARABIC_SCRIPT)
    else eastAsian(match[0])
    cursor = match.index + match[0].length
  }
  const suffix = text.slice(cursor)
  add(suffix, genericLanguage(suffix))
  if (leading) runs.push({ text: leading, language: null })
  return runs
}

export function resolveSpeechVoice(language: string | null, voices: SpeechSynthesisVoice[], selected: SpeechSynthesisVoice | null, hint: string, explicitVoiceUri: string | null) {
  const local = voices.filter(voice => voice.localService)
  const explicit = local.find(voice => voice.voiceURI === explicitVoiceUri)
  const preferred = local.find(voice => voice.voiceURI === selected?.voiceURI)
    || local.find(voice => /^en\b/i.test(voice.lang) && voice.default)
    || local.find(voice => /^en\b/i.test(voice.lang)) || local[0]
  if (language === ARABIC_SCRIPT) {
    if (explicit && ARABIC_LANGUAGES.has(languageBase(explicit.lang))) return { voice: explicit }
    return { error: 'Choose Farsi, Arabic, Urdu, or the appropriate reading language for this passage.' }
  }
  if (!language) return preferred ? { voice: preferred } : { error: 'No local voice is available. Check Text-to-Speech settings, then try again.' }
  const base = languageBase(language)
  const preserveCjk = base === 'zh' && languageBase(hint) !== 'zh' && explicit && ['ja', 'ko'].includes(languageBase(explicit.lang))
  if (preserveCjk) return { voice: explicit }
  const voice = preferred && (languageBase(preferred.lang) === base || preserveCjk) ? preferred
    : local.find(voice => voice.lang.toLowerCase() === language.toLowerCase())
      || local.find(voice => base === 'zh' && /^zh-(CN|Hans)\b/i.test(voice.lang))
      || local.find(voice => languageBase(voice.lang) === base)
  return voice ? { voice } : { error: `No local ${languageName(language)} voice is available to this browser. Add one in system settings, then reload this page.` }
}
