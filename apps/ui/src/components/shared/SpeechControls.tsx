import { Pause, Play, Square, Volume2 } from 'lucide-preact'
import clsx from 'clsx'
import type { UseSpeechSynthesisReturn } from '../../hooks/useSpeechSynthesis'
import styles from './SpeechControls.module.css'
import { SpeechLanguageSelect } from './SpeechLanguageSelect'
import { SpeechRateSelect } from './SpeechRateSelect'

interface SpeechControlsProps {
  tts: Pick<UseSpeechSynthesisReturn, 'isSupported' | 'isSpeaking' | 'isPaused' | 'pause' | 'resume' | 'stop'> & Partial<Pick<UseSpeechSynthesisReturn, 'isPreparing' | 'error' | 'language' | 'setLanguage' | 'voices' | 'rate' | 'setRate'>>
  onRead: () => void
  inline?: boolean
  showLanguage?: boolean
  buttonClass?: string
  activeButtonClass?: string
}

/** Playback UI shared by memory content and individual transcript segments. */
export function SpeechControls({ tts, onRead, inline = false, showLanguage = false, buttonClass, activeButtonClass }: SpeechControlsProps) {
  if (!tts.isSupported) return null
  const playing = tts.isSpeaking && !tts.isPaused
  const label = playing ? 'Pause reading' : tts.isPaused ? 'Resume reading' : 'Read aloud'
  const play = () => tts.isPaused ? tts.resume() : onRead()

  return (
      <div class={clsx(styles.container, inline && styles.inline)} tabIndex={tts.isPreparing ? 0 : undefined} aria-busy={tts.isPreparing || undefined} onClick={(event) => event.stopPropagation()}>
      <button
        type="button"
        class={clsx(styles.button, buttonClass, tts.isSpeaking && [styles.active, activeButtonClass])}
        onClick={() => playing ? tts.pause() : play()}
        title={label}
        aria-label={label}
          disabled={tts.isPreparing}
      >
        {playing ? <Pause size={14} /> : <Volume2 size={14} />}
      </button>
        {inline && showLanguage && tts.setLanguage && tts.language && tts.voices && <SpeechLanguageSelect compact tts={{ ...tts, language: tts.language, setLanguage: tts.setLanguage, voices: tts.voices }} />}
        {inline && showLanguage && tts.setRate && tts.rate !== undefined && <SpeechRateSelect tts={{ rate: tts.rate, setRate: tts.setRate }} />}
        {inline ? tts.isSpeaking && (
        <button type="button" class={styles.button} onClick={tts.stop} title="Stop reading" aria-label="Stop reading">
          <Square size={14} />
        </button>
      ) : (
        <div class={styles.options}>
          <div class={styles.controls}>
            <button type="button" class={clsx(styles.controlButton, !tts.isSpeaking && styles.primary)}
                onClick={play} disabled={playing || tts.isPreparing} title="Play" aria-label="Play">
              <Play size={14} />
            </button>
            <button type="button" class={styles.controlButton} onClick={tts.pause}
                disabled={!tts.isSpeaking || tts.isPaused || tts.isPreparing} title="Pause" aria-label="Pause">
              <Pause size={14} />
            </button>
            <button type="button" class={styles.controlButton} onClick={tts.stop}
              disabled={!tts.isSpeaking} title="Stop" aria-label="Stop">
              <Square size={14} />
            </button>
          </div>
            {tts.setLanguage && tts.language && tts.voices && <SpeechLanguageSelect tts={{ ...tts, language: tts.language, setLanguage: tts.setLanguage, voices: tts.voices }} />}
            {tts.setRate && tts.rate !== undefined && <SpeechRateSelect tts={{ rate: tts.rate, setRate: tts.setRate }} />}
        </div>
      )}
        {tts.error && <span class={styles.error} role="alert">{tts.error}</span>}
    </div>
  )
}
