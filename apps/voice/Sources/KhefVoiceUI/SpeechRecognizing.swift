import Foundation

/// The speech-capture surface `VoicePanelViewModel` depends on.
///
/// Exists so the view model can be constructed in tests. `SpeechRecognizerClient`
/// imports Speech and AVFoundation and drives real microphone hardware, which
/// makes it unusable in a test process — and leaving it concrete is what kept the
/// production lifecycle unverifiable while coordinator tests passed around it.
///
/// Main-actor isolated because its only caller, `VoicePanelViewModel`, is, and so
/// is `SpeechRecognizerClient`. A nonisolated protocol made that conformance cross
/// actors, which Swift 6 language mode rejects as a possible data race.
@MainActor
public protocol SpeechRecognizing: AnyObject {
    /// Begin capture. `onUpdate` receives the accumulated transcript, `onLevel`
    /// receives audio levels for the meter.
    func startRecording(
        onUpdate: @escaping (String) -> Void,
        onLevel: @escaping (Float) -> Void
    ) async throws

    /// Stop capture and return the final transcript.
    func stopRecording() async throws -> String

    /// Insert a paragraph break into the in-progress transcript.
    func insertBreak()
}

extension SpeechRecognizerClient: SpeechRecognizing {}
