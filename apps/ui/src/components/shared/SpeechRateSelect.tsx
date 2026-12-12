import type { UseSpeechSynthesisReturn } from '../../hooks/useSpeechSynthesis'
import styles from './SpeechRateSelect.module.css'

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2]

export function SpeechRateSelect({ tts }: { tts: Pick<UseSpeechSynthesisReturn, 'rate' | 'setRate'> }) {
  return (
    <label class={styles.field}>
      <span>Speed</span>
      <select
        class={styles.select}
        aria-label="Reading speed"
        value={tts.rate}
        onChange={event => tts.setRate(Number(event.currentTarget.value))}
      >
        {!SPEEDS.includes(tts.rate) && <option value={tts.rate}>{tts.rate}×</option>}
        {SPEEDS.map(speed => <option key={speed} value={speed}>{speed}×</option>)}
      </select>
    </label>
  )
}
