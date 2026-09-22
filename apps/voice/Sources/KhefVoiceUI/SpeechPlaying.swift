import Foundation

/// The playback surface `VoicePanelViewModel` depends on.
///
/// A protocol for the same reason `SpeechRecognizing` is one: `AVSpeechSynthesizer`
/// drives real audio hardware and cannot run in a test process. Without this seam
/// the playback lifecycle — what gets spoken, what happens when the user cancels
/// mid-sentence, what the mute toggle suppresses — would be untestable, and this
/// project has already shown what untestable lifecycle code costs.
public protocol SpeechPlaying: AnyObject {
    /// True while audio is actually being produced.
    var isSpeaking: Bool { get }

    /// Speak `text`. `onFinish` fires when the utterance completes OR is stopped.
    ///
    /// Callers must not overlap: SpeechQueue speaks sequentially in arrival
    /// order and starts the next entry only after the previous completion.
    /// Implementations may stop an in-flight utterance defensively, but that is
    /// a safety net, not the contract.
    func speak(_ text: String, onFinish: @escaping @Sendable () -> Void)

    /// Stop immediately. Safe to call when nothing is speaking.
    ///
    /// Stopping DISCARDS the utterance. `onFinish` fires and the reply is gone
    /// from the speak queue — that is the Phase 4 contract for Mute, explicit
    /// Stop, and selecting another reply.
    func stop()

    /// True while an utterance is held at a position, not finished.
    var isPaused: Bool { get }

    /// Hold the current utterance where it is. Returns whether the request
    /// was accepted.
    ///
    /// Distinct from `stop()`: the utterance survives and `onFinish` does NOT
    /// fire, so the caller's completion still belongs to it. Opening the
    /// microphone pauses rather than stops, so the reply can be resumed on
    /// request — it never resumes on its own.
    ///
    /// The return value matters because `pauseSpeaking(at: .word)` completes at
    /// the next word boundary: reading `isPaused` straight after the call can
    /// observe the pre-pause state, so a UI driven by that read would lie.
    @discardableResult
    func pause() -> Bool

    /// Continue a paused utterance. Returns whether the request was accepted.
    @discardableResult
    func resume() -> Bool

    /// Called as speech advances, with the character offset reached within the
    /// PREPARED text. Drives progress and the sentence highlight.
    ///
    /// Offsets index the string handed to the synthesizer, not the raw reply —
    /// see `SpeechText.Preparation`.
    var onProgress: ((Int) -> Void)? { get set }
}
