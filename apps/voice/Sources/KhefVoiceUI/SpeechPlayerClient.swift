import AVFoundation
import Foundation
import KhefVoiceCore

/// Speaks replies with `AVSpeechSynthesizer`.
///
/// On-device by default, which matches the privacy stance the rest of the app
/// already takes: `SpeechRecognizerClient` requires on-device recognition, and
/// the khef UI's TTS deliberately filters out cloud voices.
public final class SpeechPlayerClient: NSObject, SpeechPlaying {

    /// How fast replies are spoken, on `AVSpeechUtterance`'s 0...1 scale.
    ///
    /// Below the system default (0.5), which reads agent replies faster than
    /// is comfortable to follow — these are paragraphs of technical prose, not
    /// short notifications. Persisted so Phase 5 can put a control on it
    /// without changing where the value lives.
    public static let defaultRate: Float = 0.45
    private static let rateKey = "voice.speechRate"

    /// Clamped to the platform's supported range; a value outside it is
    /// silently ignored by AVSpeechUtterance, which would look like the
    /// setting doing nothing.
    ///
    /// Clamping happens in `set`, BEFORE storage. Doing it in `didSet` by
    /// reassigning meant the corrected value was never persisted: the
    /// re-entrant pass saw its own new value and the outer frame had already
    /// returned, so the write was skipped entirely.
    public var rate: Float {
        get { storedRate }
        set {
            storedRate = Self.clamp(newValue)
            defaults.set(storedRate, forKey: Self.rateKey)
        }
    }

    private var storedRate: Float

    private static func clamp(_ value: Float) -> Float {
        min(max(value, AVSpeechUtteranceMinimumSpeechRate), AVSpeechUtteranceMaximumSpeechRate)
    }

    private let defaults: UserDefaults
    private let synthesizer = AVSpeechSynthesizer()
    /// Completion keyed to the utterance that owns it.
    ///
    /// Keeping a single `onFinish` let a cancelled utterance's delegate callback
    /// consume the SUCCESSOR's completion while the new audio was still playing,
    /// ending playback state early. Identity is the fix.
    private var current: (utterance: AVSpeechUtterance, onFinish: @Sendable () -> Void)?

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        // `object(forKey:)` distinguishes "never set" from a stored 0.0, which
        // `float(forKey:)` alone would read as a valid (silent) rate.
        if let stored = defaults.object(forKey: Self.rateKey) as? Float {
            self.storedRate = Self.clamp(stored)
        } else {
            self.storedRate = Self.defaultRate
        }
        super.init()
        synthesizer.delegate = self
    }

    public var isSpeaking: Bool { synthesizer.isSpeaking }

    public var isPaused: Bool { synthesizer.isPaused }

    /// Character offsets within the prepared utterance, as speech advances.
    public var onProgress: ((Int) -> Void)?

    @discardableResult
    public func pause() -> Bool {
        // `.word` rather than `.immediate`: pausing mid-word clips the audio
        // and resumes with half a syllable.
        guard synthesizer.isSpeaking else { return false }
        return synthesizer.pauseSpeaking(at: .word)
    }

    @discardableResult
    public func resume() -> Bool {
        guard synthesizer.isPaused else { return false }
        return synthesizer.continueSpeaking()
    }

    public func speak(_ text: String, onFinish: @escaping @Sendable () -> Void) {
        let spoken = SpeechText.prepare(text)
        guard !spoken.isEmpty else {
            // Nothing speakable — a reply that was only a code block, say.
            // Report completion so the caller does not wait on silence.
            onFinish()
            return
        }

        // The caller (SpeechQueue) speaks sequentially and never overlaps, so
        // this should not be interrupting anything. Stop defensively anyway,
        // and drop the old completion WITHOUT firing it — its owner is gone.
        // A PAUSED utterance still owns the synthesizer: `isSpeaking` is false
        // while `isPaused` is true. Checking only `isSpeaking` left the old
        // utterance parked, so the replacement queued behind it and playback
        // wedged.
        if synthesizer.isSpeaking || synthesizer.isPaused {
            current = nil
            synthesizer.stopSpeaking(at: .immediate)
        }

        let utterance = AVSpeechUtterance(string: spoken)
        utterance.rate = rate
        current = (utterance, onFinish)
        synthesizer.speak(utterance)
    }

    public func stop() {
        let pending = current
        current = nil
        // Same reason as `speak`: stop must also release a PAUSED utterance,
        // or explicit Stop / mute / delete leaves it parked forever.
        if synthesizer.isSpeaking || synthesizer.isPaused {
            synthesizer.stopSpeaking(at: .immediate)
        }
        // Settle now rather than waiting on didCancel, which arrives
        // asynchronously and may land after the UI has moved on.
        pending?.onFinish()
    }

    /// Settle only if the callback still belongs to this utterance.
    private func finish(_ utterance: AVSpeechUtterance) {
        guard let pending = current, pending.utterance === utterance else { return }
        current = nil
        pending.onFinish()
    }
}

extension SpeechPlayerClient: AVSpeechSynthesizerDelegate {
    /// Speech reached `characterRange` within the utterance string.
    ///
    /// The range indexes the PREPARED text (what the synthesizer was given),
    /// which is why the reply list displays that rather than raw markdown.
    public func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer,
        willSpeakRangeOfSpeechString characterRange: NSRange,
        utterance: AVSpeechUtterance
    ) {
        guard let pending = current, pending.utterance === utterance else { return }
        onProgress?(characterRange.location + characterRange.length)
    }

    public func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer,
        didFinish utterance: AVSpeechUtterance
    ) {
        finish(utterance)
    }

    public func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer,
        didCancel utterance: AVSpeechUtterance
    ) {
        finish(utterance)
    }
}
