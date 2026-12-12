import type { UseSpeechSynthesisReturn } from '../../hooks/useSpeechSynthesis'
import { readingLanguageOptions } from '../../lib/speech-languages'
import styles from './SpeechLanguageSelect.module.css'

type Props = { tts: Pick<UseSpeechSynthesisReturn, 'isSupported' | 'language' | 'setLanguage' | 'voices'>; compact?: boolean }

export function SpeechLanguageSelect({ tts, compact = false }: Props) {
  if (!tts.isSupported) return null
  return <label class={styles.field}>
    {!compact && <span>Language</span>}
    <select aria-label="Reading language" title="Reading language — changing it stops current playback"
      class={compact ? styles.compact : styles.select} value={tts.language}
      onChange={event => tts.setLanguage((event.target as HTMLSelectElement).value)}>
      {readingLanguageOptions(tts.voices).map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  </label>
}
