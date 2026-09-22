import Combine
import XCTest
@testable import KhefVoiceCore
@testable import KhefVoiceUI

/// Playback driven through the REAL transport: send, poll, reply, speak.
///
/// Every other playback test injects replies straight into the view model,
/// which is why `startRecording()` deleting the exchange server-side passed 107
/// green tests and then failed in Roger's hands. Those tests proved the queue's
/// logic; none of them proved a reply could survive the trip.
///
/// So these drive `send()` and let the poll loop deliver, asserting on what the
/// backend actually received.
@MainActor
final class VoicePanelProductionPathTests: XCTestCase {

    /// Records what was spoken. `SilentPlayer` completes instantly, which is
    /// right for lifecycle tests but cannot show whether audio STARTED.
    final class RecordingPlayer: SpeechPlaying, @unchecked Sendable {
        private(set) var spoken: [String] = []
        var isSpeaking = false
        private var pending: (@Sendable () -> Void)?
        private(set) var speakCount = 0
        private var waiters: [(target: Int, fulfill: () -> Void)] = []

        /// Check-then-register, drained synchronously on the increment.
        func whenSpeakCount(atLeast target: Int, fulfill: @escaping () -> Void) {
            if speakCount >= target { fulfill(); return }
            waiters.append((target, fulfill))
        }

        func speak(_ text: String, onFinish: @escaping @Sendable () -> Void) {
            spoken.append(text)
            isSpeaking = true
            pending = onFinish
            speakCount += 1
            let eligible = waiters.filter { speakCount >= $0.target }
            waiters.removeAll { speakCount >= $0.target }
            for w in eligible { w.fulfill() }
        }

        /// Complete the utterance as the synthesizer would.
        func finish() {
            isSpeaking = false
            let handler = pending
            pending = nil
            handler?()
        }

        /// Pause holds the utterance: the completion is NOT fired, because the
        /// reply is still current and will resume from here.
        private(set) var pauseCount = 0
        private(set) var stopCount = 0
        var isPaused = false
        var onProgress: ((Int) -> Void)?

        @discardableResult
        func pause() -> Bool {
            guard isSpeaking else { return false }
            isPaused = true
            isSpeaking = false
            pauseCount += 1
            return true
        }

        @discardableResult
        func resume() -> Bool {
            guard isPaused else { return false }
            isPaused = false
            isSpeaking = true
            return true
        }

        /// Drive the progress callback as the synthesizer would.
        func reportProgress(_ offset: Int) { onProgress?(offset) }

        /// Hold the completion instead of firing it on stop, so a test can
        /// fire it AFTER a replacement has already begun.
        var deferStopCallback = false
        private var heldCallback: (@Sendable () -> Void)?

        var hasHeldCallback: Bool { heldCallback != nil }

        func fireHeldCallback() {
            let handler = heldCallback
            heldCallback = nil
            handler?()
        }

        func stop() {
            stopCount += 1
            isSpeaking = false
            // A paused utterance still owns the synthesizer; stop must release
            // it or the successor queues behind a parked one.
            isPaused = false
            let handler = pending
            pending = nil
            if deferStopCallback {
                heldCallback = handler
            } else {
                handler?()
            }
        }
    }

    /// Holds every timed transition until the test releases it.
    ///
    /// Asserting a timeout by waiting for it is the vacuous-synchronization
    /// shape this suite keeps hitting: the test passes on a slow machine for
    /// the wrong reason. Here the delay never elapses on its own.
    actor ManualScheduler {
        private var waiters: [CheckedContinuation<Void, Never>] = []
        private let arrived = SignalChannel()

        /// Passed to the view model as its delay primitive.
        func wait(_ seconds: TimeInterval) async {
            await arrived.send()
            await withCheckedContinuation { waiters.append($0) }
        }

        /// Suspend until at least one timed transition is pending.
        func waitUntilScheduled() async { await arrived.next() }

        /// Let every pending transition fire.
        func fire() {
            let pending = waiters
            waiters.removeAll()
            for w in pending { w.resume() }
        }
    }

    /// A player whose `pause()` always fails, as AVSpeechSynthesizer can when
    /// it has no utterance to pause at a word boundary.
    final class UnpausablePlayer: SpeechPlaying, @unchecked Sendable {
        private(set) var spoken: [String] = []
        private(set) var stopCount = 0
        private(set) var speakCount = 0
        var isSpeaking = false
        var isPaused = false
        var onProgress: ((Int) -> Void)?
        private var pending: (@Sendable () -> Void)?
        private var waiters: [(target: Int, fulfill: () -> Void)] = []

        func whenSpeakCount(atLeast target: Int, fulfill: @escaping () -> Void) {
            if speakCount >= target { fulfill(); return }
            waiters.append((target, fulfill))
        }

        func speak(_ text: String, onFinish: @escaping @Sendable () -> Void) {
            spoken.append(text)
            isSpeaking = true
            pending = onFinish
            speakCount += 1
            let eligible = waiters.filter { speakCount >= $0.target }
            waiters.removeAll { speakCount >= $0.target }
            for w in eligible { w.fulfill() }
        }

        func stop() {
            stopCount += 1
            isSpeaking = false
            isPaused = false
            let handler = pending
            pending = nil
            handler?()
        }

        @discardableResult func pause() -> Bool { false }
        @discardableResult func resume() -> Bool { false }
    }

    private func session(_ nickname: String) -> ActiveSession {
        ActiveSession(
            id: "session-\(nickname)",
            nickname: nickname,
            project: SessionProject(id: "p", name: "khef", handle: "khef", displayName: "khef"),
            assistant: SessionAssistant(id: "a", handle: "claude-code", name: "Claude Code"),
            status: "active",
            terminalSessionID: nil,
            capabilities: SessionCapabilities(
                voiceReply: VoiceReplyCapability(version: 1, signal: "prompt-stop-hooks")
            )
        )
    }

    private func reply(
        _ id: String,
        _ content: String,
        exchangeID: String = "ex1"
    ) -> VoiceReply {
        VoiceReply(
            id: id,
            exchangeID: exchangeID,
            targetSessionID: "session-nonah",
            targetLabel: "nonah",
            content: content,
            createdAt: nil
        )
    }

    /// A reference box so the injected clock closure can read it without
    /// capturing main-actor state.
    final class Clock: @unchecked Sendable {
        var now = Date()
    }
    private func makeViewModel(sessions: [ActiveSession]? = nil) async -> (
        VoicePanelViewModel,
        VoicePanelViewModelLifecycleTests.RecordingBackend,
        RecordingPlayer,
        VoicePanelViewModelLifecycleTests.PollTicker,
        Clock
    ) {
        let backend = VoicePanelViewModelLifecycleTests.RecordingBackend()
        await backend.setSessions(sessions ?? [session("nonah")])
        let player = RecordingPlayer()
        let ticker = VoicePanelViewModelLifecycleTests.PollTicker()
        let clock = Clock()
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }

        let vm = VoicePanelViewModel(
            apiClient: backend,
            speechClient: VoicePanelViewModelLifecycleTests.StubSpeech(),
            speechPlayer: player,
            waitBetweenPolls: { await ticker.wait() },
            defaults: defaults,
            now: { [clock] in clock.now }
        )
        await vm.refreshSessions()
        return (vm, backend, player, ticker, clock)
    }

    /// Put the view model into `.awaiting` with a live poll loop.
    private func sendAndAwait(
        _ vm: VoicePanelViewModel,
        _ ticker: VoicePanelViewModelLifecycleTests.PollTicker
    ) async {
        vm.transcript = "a question"
        // A one-session refresh auto-selects that session. Assign the intended
        // selection rather than calling the UI toggle, which would deselect it.
        vm.selectedTargets = ["nonah"]
        vm.send()
        await vm.sendTask?.value
        await awaitPollParked(ticker)
    }

    private func awaitPollParked(
        _ ticker: VoicePanelViewModelLifecycleTests.PollTicker
    ) async {
        let parked = expectation(description: "reply poll parks")
        Task {
            await ticker.waitUntilParked()
            parked.fulfill()
        }
        await fulfillment(of: [parked], timeout: 3)
    }

    private func awaitSpeakCount(_ player: RecordingPlayer, _ target: Int) async {
        let met = expectation(description: "speakCount reaches \(target)")
        player.whenSpeakCount(atLeast: target) { met.fulfill() }
        await fulfillment(of: [met], timeout: 3)
    }

    /// Event-driven state observation. The initial check and subscription both
    /// run on the main actor, so a transition cannot slip between them.
    private func awaitState(_ vm: VoicePanelViewModel, _ expected: VoiceComposerState) async {
        if vm.state == expected { return }
        let met = expectation(description: "state becomes \(expected)")
        var observation: AnyCancellable?
        observation = vm.$state.sink {
            guard $0 == expected else { return }
            met.fulfill()
            observation?.cancel()
        }
        await fulfillment(of: [met], timeout: 3)
        observation?.cancel()
    }

    /// A matching reply ends the active wait, so awaiting the production task
    /// is an exact witness that the released tick completed its poll cycle.
    private func tickToCompletion(
        _ vm: VoicePanelViewModel,
        _ ticker: VoicePanelViewModelLifecycleTests.PollTicker
    ) async {
        let task = vm.replyPollTaskForTesting
        XCTAssertNotNil(task, "a production poll must own the exchange")
        await ticker.tick()
        let completed = expectation(description: "reply poll completes")
        Task {
            await task?.value
            completed.fulfill()
        }
        await fulfillment(of: [completed], timeout: 3)
    }

    // MARK: - 1. Recording must not cancel an outstanding exchange

    /// The bug Roger hit: `startRecording()` sent DELETE /exchanges/<id>, so a
    /// reply produced while the mic was live had nowhere to land.
    func testStartRecordingDoesNotCancelTheOutstandingExchange() async throws {
        let (vm, backend, _, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)
        // Sending shows "Sent" briefly before the wait, but polling has already
        // started — the exchange is live regardless of what is displayed.
        XCTAssertEqual(vm.state, .sent)

        vm.startRecording()
        XCTAssertEqual(vm.state, .recording)

        let cancelled = await backend.cancelled
        XCTAssertTrue(cancelled.isEmpty, "recording must not release the exchange")

        // The poll is still alive: it delivers a reply that arrives afterwards.
        // Asserting on the private task handle would test the mechanism; this
        // tests the property that matters.
        await backend.setReplies([reply("r1", "Still delivered.")])
        await tickToCompletion(vm, ticker)
        XCTAssertEqual(vm.replies.map(\.id), ["r1"], "the poll kept running")
        XCTAssertEqual(vm.state, .recording)
    }

    // MARK: - 2. A reply arriving while recording is deferred, not spoken

    func testAReplyArrivingWhileRecordingIsHeldAndComposerStaysRecording() async throws {
        let (vm, backend, player, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)

        vm.startRecording()
        XCTAssertEqual(vm.state, .recording)
        vm.transcript = "mid-dictation text"

        // The agent answers while the microphone is open.
        await backend.setReplies([reply("r1", "Deferred answer.")])
        await tickToCompletion(vm, ticker)

        XCTAssertEqual(player.speakCount, 0, "no audio while the mic is live")
        XCTAssertEqual(vm.state, .recording, "the poll must not steal the composer")
        XCTAssertEqual(vm.transcript, "mid-dictation text", "transcript untouched")
        XCTAssertEqual(vm.replies.map(\.id), ["r1"], "but the reply is retained")
    }

    // MARK: - 3. Stopping the recording releases the deferred reply

    func testStoppingTheRecordingSpeaksTheDeferredReplyAndRestoresReview() async throws {
        let (vm, backend, player, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)

        vm.startRecording()
        await backend.setReplies([reply("r1", "Deferred answer.")])
        await tickToCompletion(vm, ticker)
        XCTAssertEqual(player.speakCount, 0)

        vm.stopRecording()
        await awaitSpeakCount(player, 1)
        XCTAssertEqual(player.spoken, ["Deferred answer."], "it speaks once the mic is down")
        XCTAssertEqual(vm.state, .playing)

        player.finish()
        await awaitState(vm, .review)
        XCTAssertEqual(vm.state, .review, "playback restores the review state")
    }

    // MARK: - 4. A completion arriving in `.review` must not force `.sent`

    func testACompletionWhileInReviewDoesNotForceSent() async throws {
        let (vm, backend, player, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)

        // Reach `.review` via a recording, with the exchange still outstanding.
        vm.startRecording()
        vm.stopRecording()
        await awaitState(vm, .review)
        XCTAssertEqual(vm.state, .review)
        vm.transcript = "reviewed text"

        await backend.setReplies([reply("r1", "Late answer.")])
        await tickToCompletion(vm, ticker)

        XCTAssertNotEqual(vm.state, .sent, "the poll no longer owns the composer")
        XCTAssertEqual(vm.transcript, "reviewed text", "transcript untouched")
        XCTAssertEqual(vm.state, .playing)
        player.finish()
        await awaitState(vm, .review)
        XCTAssertEqual(vm.state, .review)
    }

    // MARK: - 5. Outcome handling must not overwrite `.playing`

    /// `handleSurfacedReplies` used to run BEFORE the outcome switch, so
    /// playback set `.playing` and the switch immediately overwrote it.
    func testCompletionWithASurfacedReplyLeavesStatePlaying() async throws {
        let (vm, backend, player, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)

        await backend.setReplies([reply("r1", "Answer.")])
        await tickToCompletion(vm, ticker)
        await awaitSpeakCount(player, 1)

        XCTAssertEqual(vm.state, .playing, "playback owns the state, not the outcome switch")
    }

    // MARK: - 6. Explicit cancel still releases the exchange

    func testCancelAwaitingStillReleasesTheExchange() async throws {
        let (vm, backend, _, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)

        vm.cancelAwaiting()
        await backend.waitForCancel()

        let cancelled = await backend.cancelled
        XCTAssertFalse(cancelled.isEmpty, "explicit cancel is still an abandon")
    }

    func testDiscardStillReleasesTheExchange() async throws {
        let (vm, backend, _, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)

        vm.resetComposer()
        await backend.waitForCancel()

        let cancelled = await backend.cancelled
        XCTAssertEqual(cancelled, ["ex1"])
        XCTAssertEqual(vm.state, .idle)
    }

    /// A partial batch can cross the cutoff while also surfacing a reply. The
    /// give-up outcome must settle the remaining exchange BEFORE playback takes
    /// ownership of the visible state.
    func testGiveUpWithASurfacedReplyLeavesStatePlaying() async throws {
        let targets = [session("minna"), session("nonah")]
        let (vm, backend, player, ticker, clock) = await makeViewModel(sessions: targets)
        vm.transcript = "a question"
        vm.selectedTargets = ["minna", "nonah"]
        vm.send()
        await vm.sendTask?.value
        await awaitPollParked(ticker)
        let created = await backend.created
        XCTAssertEqual(created.count, 2)

        await backend.setReplies([reply("r1", "Partial answer.", exchangeID: "ex1")])
        clock.now = clock.now.addingTimeInterval(901)
        await tickToCompletion(vm, ticker)
        await awaitSpeakCount(player, 1)

        XCTAssertEqual(vm.state, .playing)
        let cancelled = await backend.cancelled
        XCTAssertEqual(cancelled, ["ex2"])
    }

    // MARK: - 7. A slow wait must not overwrite the recording status

    /// The 120s "Still working…" cue is composer presentation, so it must not
    /// fire while the user is dictating. The clock is injected rather than
    /// slept through.
    func testASlowWaitDoesNotOverwriteTheRecordingStatus() async throws {
        let (vm, _, _, ticker, clock) = await makeViewModel()
        await sendAndAwait(vm, ticker)

        vm.startRecording()
        let recordingStatus = vm.statusMessage

        // Cross the still-working threshold while the mic is live.
        clock.now = clock.now.addingTimeInterval(200)
        await ticker.tick()
        // A keep-waiting cycle parks again after applying its result. This is
        // the completion witness; waiting for `.recording` to change would test
        // the opposite of the required behavior and hang on success.
        await awaitPollParked(ticker)

        XCTAssertEqual(vm.state, .recording, "still recording")
        XCTAssertEqual(vm.statusMessage, recordingStatus, "status stays recording-owned")
    }

    // MARK: - Per-target awaiting identity

    /// A chip must stop spinning when ITS target replies, not when some target
    /// replies. `pendingCount` cannot express this: with two targets and one
    /// reply in, a count of 1 is equally true of both chips and wrong for one.
    func testOnlyTheRepliedTargetStopsAwaiting() async throws {
        let (vm, backend, _, ticker, _) = await makeViewModel(
            sessions: [session("nonah"), session("lilla")]
        )

        vm.transcript = "a question for both"
        // Set the selection directly: `selectSession` TOGGLES, and
        // `refreshSessions` has already auto-selected the first session, so
        // calling it for both targets would switch one of them back off.
        vm.selectedTargets = ["nonah", "lilla"]
        vm.send()
        await vm.sendTask?.value
        await ticker.waitUntilParked()

        XCTAssertEqual(vm.awaitingTargetLabels.count, 2, "both spinning at first")

        // Reply to a KNOWN target's exchange. Asserting only that one label
        // disappeared would pass even if the wrong chip stopped spinning, so
        // the backend records which target each exchange belongs to.
        let created = await backend.created
        let targets = await backend.exchangeTargets
        let answeredExchange = try XCTUnwrap(created.first)
        let answeredLabel = try XCTUnwrap(targets[answeredExchange])
        let silentLabel = try XCTUnwrap(
            vm.awaitingTargetLabels.first { $0 != answeredLabel }
        )
        let answered = VoiceReply(
            id: "r-answered",
            exchangeID: answeredExchange,
            targetSessionID: "session-x",
            targetLabel: nil,
            content: "Answered.",
            createdAt: nil
        )
        await backend.setReplies([answered])
        await ticker.tick()
        // The poll parking again is the witness that this cycle applied its
        // result. A @Published sink can miss the change when the value settles
        // before the observer registers.
        await awaitPollParked(ticker)

        XCTAssertFalse(
            vm.isAwaitingReply(from: answeredLabel),
            "the target that actually replied stops spinning"
        )
        XCTAssertTrue(
            vm.isAwaitingReply(from: silentLabel),
            "and the silent one keeps spinning — a swapped label would fail here"
        )
    }

    /// A chip must stop spinning when its exchange resolves by GIVE-UP too, not
    /// only by a reply.
    ///
    /// This is an ordering hazard: `.complete` and `.giveUp` clear `pending`
    /// inside the outcome switch, so `pendingLabels` has to be read AFTER it.
    /// Reading before leaves every chip spinning forever on a give-up.
    func testGivingUpClearsEveryAwaitingLabel() async throws {
        let (vm, _, _, ticker, clock) = await makeViewModel(
            sessions: [session("nonah"), session("lilla")]
        )

        vm.transcript = "a question for both"
        vm.selectedTargets = ["nonah", "lilla"]
        vm.send()
        await vm.sendTask?.value
        await ticker.waitUntilParked()
        XCTAssertEqual(vm.awaitingTargetLabels.count, 2, "both spinning")

        // Past the give-up horizon with neither target answering.
        clock.now = clock.now.addingTimeInterval(901)
        // A give-up ENDS the poll rather than parking it, so the park witness
        // would hang. This awaits the loop actually finishing.
        await tickToCompletion(vm, ticker)

        XCTAssertTrue(
            vm.awaitingTargetLabels.isEmpty,
            "giving up must stop every spinner, not leave them running forever"
        )
    }

    // MARK: - History and playback wiring

    /// Pause-on-record, still paused after the mic stops, manual resume of the
    /// SAME reply. The whole point of pause over interrupt.
    func testRecordingPausesAndOnlyAManualResumeContinues() async throws {
        let (vm, backend, player, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)
        await backend.setReplies([reply("r1", "A long answer to interrupt.")])
        await ticker.tick()
        await awaitSpeakCount(player, 1)

        vm.startRecording()
        await awaitState(vm, .recording)
        XCTAssertEqual(player.pauseCount, 1, "the mic pauses rather than stopping")
        XCTAssertEqual(player.stopCount, 0, "nothing was discarded")
        XCTAssertTrue(vm.playback?.isPaused == true)

        vm.stopRecording()
        await awaitState(vm, .review)
        XCTAssertTrue(vm.playback?.isPaused == true, "stopping the mic must NOT auto-resume")
        XCTAssertEqual(player.speakCount, 1, "and must not re-speak")

        vm.resumePlayback()

        XCTAssertFalse(vm.playback?.isPaused == true, "the same reply continues")
        XCTAssertEqual(vm.playback?.replyID, "r1")
        XCTAssertEqual(player.speakCount, 1, "resumed, not restarted")
    }

    /// A paused utterance still owns the synthesizer. If stop only released a
    /// SPEAKING one, the paused reply stayed parked and the next reply queued
    /// behind it — playback wedges with no visible cause.
    func testStoppingReleasesAPausedUtterance() async throws {
        let (vm, backend, player, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)
        await backend.setReplies([reply("r1", "First.")])
        await ticker.tick()
        await awaitSpeakCount(player, 1)

        vm.startRecording()
        await awaitState(vm, .recording)
        XCTAssertTrue(vm.playback?.isPaused == true, "precondition: paused, not stopped")

        vm.stopSpeaking()

        XCTAssertFalse(player.isPaused, "stop must release the paused utterance")
        XCTAssertNil(vm.playback, "and clear playback state")
    }

    /// A reply delivered through the real transport lands in history, and
    /// progress reported by the player marks it heard.
    func testAReplyIsInsertedIntoHistoryAndMarkedHeardByProgress() async throws {
        let (vm, backend, player, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)
        await backend.setReplies([reply("r1", "An answer.")])
        await ticker.tick()
        await awaitSpeakCount(player, 1)

        XCTAssertEqual(vm.history.entries.map(\.id), ["r1"], "history is the retention authority")
        XCTAssertFalse(vm.history.entry(id: "r1")!.isHeard, "not heard yet")

        // Drive progress past the threshold as the synthesizer would.
        player.reportProgress(9_999)
        await settleMainActor()

        XCTAssertTrue(vm.history.entry(id: "r1")!.isHeard, "progress marks it heard")
    }

    /// A reply arriving while the mic is live records WHY it was not spoken.
    func testAReplyArrivingWhileRecordingRecordsTheReason() async throws {
        let (vm, backend, _, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)

        vm.startRecording()
        await awaitState(vm, .recording)
        await backend.setReplies([reply("r1", "Deferred.")])
        // The only exchange resolves, so the poll COMPLETES rather than
        // parking; waiting for a park would hang.
        await tickToCompletion(vm, ticker)

        XCTAssertEqual(
            vm.history.entry(id: "r1")?.unheardReason, .recording,
            "the gate in force at arrival is what gets recorded"
        )
    }

    /// Let already-scheduled main-actor work run. Only for asserting a
    /// non-event or draining a callback, never as a success signal.
    private func settleMainActor() async {
        let ran = expectation(description: "main-actor work ran")
        Task { @MainActor in ran.fulfill() }
        await fulfillment(of: [ran], timeout: 3)
    }

    // MARK: - Blocker coverage (nonah re-review)

    /// P1-1: a RESUMED reply must settle when it finishes.
    ///
    /// Pausing used to retire the generation, so the still-live utterance's
    /// completion was rejected as stale when it eventually finished: the queue
    /// slot stayed occupied, nothing was marked heard, playback never cleared,
    /// and a queued successor never ran. The old resume test stopped before
    /// finish, so it passed.
    func testAResumedReplySettlesOnFinishAndAdvancesTheQueue() async throws {
        let (vm, backend, player, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)
        await backend.setReplies([
            reply("r1", "First answer."),
            reply("r2", "Second answer."),
        ])
        await ticker.tick()
        await awaitSpeakCount(player, 1)

        vm.startRecording()
        await awaitState(vm, .recording)
        vm.stopRecording()
        await awaitState(vm, .review)
        vm.resumePlayback()
        XCTAssertEqual(vm.state, .playing, "resume re-enters playing")

        // The utterance finally finishes.
        player.finish()
        await awaitSpeakCount(player, 2)

        XCTAssertTrue(vm.history.entry(id: "r1")!.isHeard, "the finished reply is heard")
        XCTAssertEqual(player.spoken.last, "Second answer.", "and the successor runs")
    }

    /// P1-1b: resume must be refused while the microphone is live.
    func testResumeIsRefusedWhileRecording() async throws {
        let (vm, backend, player, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)
        await backend.setReplies([reply("r1", "An answer.")])
        await ticker.tick()
        await awaitSpeakCount(player, 1)

        vm.startRecording()
        await awaitState(vm, .recording)

        vm.resumePlayback()

        XCTAssertTrue(vm.playback?.isPaused == true, "still paused")
        XCTAssertEqual(vm.state, .recording, "and still recording")
    }

    /// P1-2: history is the retention authority, so a reply IT preserved must
    /// be replayable even though a chronological window would have dropped it.
    func testAReplyPreservedByHeardFirstEvictionCanStillBeReplayed() async throws {
        let (vm, backend, player, _, _) = await makeViewModel()

        // Recovery rather than a send: these replies arrive outside any wait,
        // so a single exchange completing would stop the poll after the first.
        vm.speakReplies = false
        await backend.setReplies([reply("old", "Oldest, never heard.")])
        await vm.recoverPendingReplies()
        XCTAssertFalse(vm.history.entry(id: "old")!.isHeard, "arrived muted")

        // Five more arrive unmuted and are each played to completion, so they
        // become heard through the real progress path.
        vm.speakReplies = true
        var batch = [reply("old", "Oldest, never heard.")]
        for i in 1...5 {
            batch.append(reply("h\(i)", "Heard \(i)."))
            await backend.setReplies(batch)
            await vm.recoverPendingReplies()
            await awaitSpeakCount(player, i)
            player.finish()
            await settleMainActor()
        }

        XCTAssertNotNil(
            vm.history.entry(id: "old"),
            "heard-first eviction preserved the unheard reply over the heard ones"
        )

        let spokenBefore = player.speakCount
        vm.replay(reply("old", "Oldest, never heard."))

        XCTAssertEqual(player.speakCount, spokenBefore + 1, "Play actually starts it")
        XCTAssertEqual(player.spoken.last, "Oldest, never heard.")
    }

    /// P1-3a: deleting the reply being spoken must settle the composer, not
    /// leave it stuck in `.playing` with no playback.
    func testDeletingTheCurrentReplySettlesTheComposer() async throws {
        let (vm, backend, player, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)
        await backend.setReplies([reply("r1", "An answer.")])
        await ticker.tick()
        await awaitSpeakCount(player, 1)
        XCTAssertEqual(vm.state, .playing)

        vm.deleteReply(id: "r1")

        XCTAssertNil(vm.playback, "playback cleared")
        XCTAssertNotEqual(vm.state, .playing, "and the composer is no longer stuck playing")
    }

    /// P1-3b: a deleted reply that was only QUEUED must never speak.
    func testAQueuedReplyThatIsDeletedNeverSpeaks() async throws {
        let (vm, backend, player, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)
        await backend.setReplies([
            reply("r1", "Speaking now."),
            reply("r2", "Should never be spoken."),
        ])
        await ticker.tick()
        await awaitSpeakCount(player, 1)

        vm.deleteReply(id: "r2")          // queued, not current
        player.finish()                    // r1 completes; r2 would be next
        await settleMainActor()

        XCTAssertFalse(
            player.spoken.contains("Should never be spoken."),
            "a deleted reply must not autoplay later"
        )
    }

    /// P1-4: a burst larger than capacity must speak every reply, and each one
    /// must have a history row while it does.
    func testASixReplyBurstSpeaksEveryReplyWithAHistoryRow() async throws {
        let (vm, backend, player, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)

        let burst = (1...6).map { reply("r\($0)", "Reply \($0).") }
        await backend.setReplies(burst)
        await ticker.tick()
        await awaitSpeakCount(player, 1)

        // Drain the queue, checking each utterance has a row to report into.
        for _ in 1...6 {
            if let current = vm.playback?.replyID {
                XCTAssertNotNil(
                    vm.history.entry(id: current),
                    "the reply being spoken always has a history row"
                )
            }
            player.finish()
            await settleMainActor()
        }

        XCTAssertEqual(player.speakCount, 6, "speak-all is preserved for a burst over capacity")
        XCTAssertLessThanOrEqual(
            vm.history.entries.count, ReplyHistory.capacity,
            "and capacity is restored once the burst settles"
        )
    }

    // MARK: - Protection-release and pause-failure branches

    /// When pause is REFUSED, audio is still live. Bumping the generation alone
    /// would open the microphone over it and leave the queue slot occupied
    /// forever, so the fallback is the proven stop path.
    func testRecordingFallsBackToStopWhenPauseIsRefused() async throws {
        let backend = VoicePanelViewModelLifecycleTests.RecordingBackend()
        await backend.setSessions([session("nonah")])
        let player = UnpausablePlayer()
        let ticker = VoicePanelViewModelLifecycleTests.PollTicker()
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }

        let vm = VoicePanelViewModel(
            apiClient: backend,
            speechClient: VoicePanelViewModelLifecycleTests.StubSpeech(),
            speechPlayer: player,
            waitBetweenPolls: { await ticker.wait() },
            defaults: defaults
        )
        await vm.refreshSessions()
        vm.transcript = "a question"
        vm.send()
        await vm.sendTask?.value
        await ticker.waitUntilParked()

        await backend.setReplies([reply("r1", "Still speaking.")])
        await ticker.tick()
        let started = expectation(description: "speaking")
        player.whenSpeakCount(atLeast: 1) { started.fulfill() }
        await fulfillment(of: [started], timeout: 3)

        vm.startRecording()
        await awaitState(vm, .recording)

        XCTAssertEqual(player.stopCount, 1, "audio is stopped, not left live under the mic")
        XCTAssertFalse(player.isSpeaking, "no overlap with the microphone")
        XCTAssertNil(vm.playback, "no stale playback state")
    }

    /// A muted burst over capacity: every reply is protected on insert, then
    /// `clearPending` removes all of that protection at once with nothing
    /// having finished. History must come back to capacity.
    func testAMutedBurstOverCapacityIsReconciledToCapacity() async throws {
        let (vm, backend, player, _, _) = await makeViewModel()
        vm.speakReplies = false

        await backend.setReplies((1...6).map { reply("r\($0)", "Reply \($0).") })
        await vm.recoverPendingReplies()
        await settleMainActor()

        XCTAssertEqual(player.speakCount, 0, "muted throughout")
        XCTAssertLessThanOrEqual(
            vm.history.entries.count, ReplyHistory.capacity,
            "protection was cleared with nothing finishing, so history must reconcile"
        )
    }

    /// Muting DURING an oversized burst releases current and queued protection
    /// together — the multi-victim case a single-eviction pass cannot fix.
    func testMutingDuringAnOversizedBurstReconcilesToCapacity() async throws {
        let (vm, backend, player, _, _) = await makeViewModel()

        await backend.setReplies((1...8).map { reply("r\($0)", "Reply \($0).") })
        await vm.recoverPendingReplies()
        await awaitSpeakCount(player, 1)
        XCTAssertGreaterThan(
            vm.history.entries.count, ReplyHistory.capacity,
            "precondition: deferred eviction is holding the burst"
        )

        vm.speakReplies = false          // mute: drops the whole backlog
        await settleMainActor()

        XCTAssertLessThanOrEqual(
            vm.history.entries.count, ReplyHistory.capacity,
            "several protections lifted at once must all be reconciled"
        )
    }

    /// The unknown-delete no-op must hold through the view model, not just
    /// inside ReplyHistory — `speechQueue.remove` records an ACK obligation
    /// even for an id that was never retained.
    func testDeletingAnUnknownIDThroughTheViewModelIsANoOp() async throws {
        let (vm, backend, player, ticker, _) = await makeViewModel()
        await sendAndAwait(vm, ticker)
        await backend.setReplies([reply("r1", "An answer.")])
        await ticker.tick()
        await awaitSpeakCount(player, 1)
        let before = vm.history.entries.map(\.id)

        vm.deleteReply(id: "never-existed")
        // Settle r1 so any ACK obligation the queue holds is flushed.
        player.finish()
        await settleMainActor()
        await vm.ackTaskForTesting?.value

        XCTAssertEqual(vm.history.entries.map(\.id), before, "history untouched")

        // The discriminating assertion: `speechQueue.remove` records a
        // delivered/ACK obligation for whatever id it is handed, including one
        // that was never retained. Without the guard the app would try to
        // acknowledge a reply the server never sent.
        let acked = await backend.acked
        XCTAssertFalse(
            acked.contains("never-existed"),
            "an unknown id must never acquire an ACK obligation"
        )
        XCTAssertEqual(acked, ["r1"], "only the real reply is acknowledged")
    }

    // MARK: - 5b behaviors

    /// Build a view model whose timed transitions the test controls.
    /// Like `makeScheduledViewModel`, plus a settable clock. Separate rather
    /// than a sixth tuple element on the common factory, which a dozen tests
    /// already destructure.
    private func makeClockedViewModel(
        sessions: [ActiveSession]? = nil
    ) async -> (
        VoicePanelViewModel,
        VoicePanelViewModelLifecycleTests.RecordingBackend,
        VoicePanelViewModelLifecycleTests.PollTicker,
        Clock
    ) {
        let backend = VoicePanelViewModelLifecycleTests.RecordingBackend()
        await backend.setSessions(sessions ?? [session("nonah")])
        let ticker = VoicePanelViewModelLifecycleTests.PollTicker()
        let clock = Clock()
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }

        let vm = VoicePanelViewModel(
            apiClient: backend,
            speechClient: VoicePanelViewModelLifecycleTests.StubSpeech(),
            speechPlayer: RecordingPlayer(),
            waitBetweenPolls: { await ticker.wait() },
            defaults: defaults,
            now: { [clock] in clock.now }
        )
        await vm.refreshSessions()
        return (vm, backend, ticker, clock)
    }

    private func makeScheduledViewModel(
        sessions: [ActiveSession]? = nil
    ) async -> (
        VoicePanelViewModel,
        VoicePanelViewModelLifecycleTests.RecordingBackend,
        RecordingPlayer,
        VoicePanelViewModelLifecycleTests.PollTicker,
        ManualScheduler
    ) {
        let backend = VoicePanelViewModelLifecycleTests.RecordingBackend()
        await backend.setSessions(sessions ?? [session("nonah")])
        let player = RecordingPlayer()
        let ticker = VoicePanelViewModelLifecycleTests.PollTicker()
        let scheduler = ManualScheduler()
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }

        let vm = VoicePanelViewModel(
            apiClient: backend,
            speechClient: VoicePanelViewModelLifecycleTests.StubSpeech(),
            speechPlayer: player,
            waitBetweenPolls: { await ticker.wait() },
            defaults: defaults,
            after: { [scheduler] seconds in await scheduler.wait(seconds) }
        )
        await vm.refreshSessions()
        return (vm, backend, player, ticker, scheduler)
    }

    /// Deleting opens an undo window; the row is restored in place and the
    /// window is cancelled, so a later expiry cannot re-delete it.
    func testUndoRestoresTheRowAndCancelsTheWindow() async throws {
        let (vm, backend, player, ticker, scheduler) = await makeScheduledViewModel()
        await sendAndAwait(vm, ticker)
        await backend.setReplies([reply("r1", "An answer.")])
        await ticker.tick()
        await awaitSpeakCount(player, 1)

        vm.deleteReply(id: "r1")
        await scheduler.waitUntilScheduled()
        XCTAssertTrue(vm.history.entry(id: "r1")!.isPendingDeletion, "showing the undo strip")

        vm.undoDelete()
        XCTAssertFalse(vm.history.entry(id: "r1")!.isPendingDeletion, "restored in place")

        // The expiry that was already scheduled must not remove it now.
        await scheduler.fire()
        await settleMainActor()
        XCTAssertNotNil(vm.history.entry(id: "r1"), "a cancelled window cannot re-delete")
    }

    /// Letting the window expire commits the deletion.
    func testTheUndoWindowExpiringCommitsTheDeletion() async throws {
        let (vm, backend, player, ticker, scheduler) = await makeScheduledViewModel()
        await sendAndAwait(vm, ticker)
        await backend.setReplies([reply("r1", "An answer.")])
        await ticker.tick()
        await awaitSpeakCount(player, 1)

        vm.deleteReply(id: "r1")
        await scheduler.waitUntilScheduled()
        XCTAssertNotNil(vm.history.entry(id: "r1"), "still restorable")

        await scheduler.fire()
        await settleMainActor()

        XCTAssertNil(vm.history.entry(id: "r1"), "gone once the window closes")
    }

    /// "Play unheard" speaks the backlog oldest first.
    func testPlayUnheardSpeaksEveryUnheardReplyOldestFirst() async throws {
        let (vm, backend, player, _, _) = await makeScheduledViewModel()

        // Three arrive while muted, so none are heard.
        vm.speakReplies = false
        await backend.setReplies([
            reply("r1", "First."), reply("r2", "Second."), reply("r3", "Third."),
        ])
        await vm.recoverPendingReplies()
        await settleMainActor()
        XCTAssertEqual(player.speakCount, 0)

        vm.speakReplies = true
        vm.playUnheard()
        await awaitSpeakCount(player, 1)

        // Each completion pulls the next.
        for _ in 1...2 {
            player.finish()
            await settleMainActor()
        }

        XCTAssertEqual(
            player.spoken, ["First.", "Second.", "Third."],
            "the whole backlog, oldest first"
        )
    }

    /// Pressing play on a specific row abandons a run in progress.
    ///
    /// FOUR replies, so the run still has entries pending when the row is
    /// chosen: with three, the queue drains on its own before `replay` is
    /// called and the cancellation never runs.
    func testPlayingASpecificRowCancelsTheUnheardRun() async throws {
        let (vm, backend, player, _, _) = await makeScheduledViewModel()
        vm.speakReplies = false
        await backend.setReplies([
            reply("r1", "First."), reply("r2", "Second."),
            reply("r3", "Third."), reply("r4", "Fourth."),
        ])
        await vm.recoverPendingReplies()
        await settleMainActor()

        vm.speakReplies = true
        vm.playUnheard()
        await awaitSpeakCount(player, 1)
        XCTAssertEqual(vm.unheardQueue.count, 3, "three still queued behind the first")

        // Choose a row WHILE the run is mid-flight. Per DESIGN_SPEC 6.1 the
        // chosen row REPLACES what is speaking and starts from zero — it is not
        // refused because the synthesizer is busy.
        vm.replay(reply("r4", "Fourth."))
        await awaitSpeakCount(player, 2)

        XCTAssertEqual(player.spoken.last, "Fourth.", "the chosen row replaced the current one")
        XCTAssertTrue(vm.unheardQueue.isEmpty, "and abandoned the run")

        // The replaced utterance's completion must not resurrect the run.
        player.finish()
        await settleMainActor()

        XCTAssertEqual(
            player.spoken, ["First.", "Fourth."],
            "Second and Third never played: the run stopped at the choice"
        )
    }

    /// The prompt shown while waiting is the one that was SENT, not whatever
    /// the composer holds now.
    func testTheSentPromptIsRetainedWhileANewOneIsDictated() async throws {
        let (vm, _, _, ticker, _) = await makeScheduledViewModel()
        vm.transcript = "the original question"
        vm.send()
        await vm.sendTask?.value
        await ticker.waitUntilParked()

        XCTAssertEqual(vm.lastSentPrompt, "the original question")

        // Start composing a replacement while the first is still unanswered.
        vm.transcript = "a different question"

        XCTAssertEqual(
            vm.lastSentPrompt, "the original question",
            "the quote line must not follow the live transcript"
        )
    }

    /// Sent is transient when nothing will reply.
    func testSentReturnsToIdleAfterItsWindow() async throws {
        let codex = ActiveSession(
            id: "session-codex",
            nickname: "codey",
            project: SessionProject(id: "p", name: "khef", handle: "khef", displayName: "khef"),
            assistant: SessionAssistant(id: "a", handle: "codex-cli", name: "Codex"),
            status: "active",
            terminalSessionID: nil
        )
        let (vm, _, _, _, scheduler) = await makeScheduledViewModel(sessions: [codex])
        vm.transcript = "a question"
        vm.selectedTargets = ["codey"]

        vm.send()
        await vm.sendTask?.value
        XCTAssertEqual(vm.state, .sent, "a target that cannot reply goes straight to sent")

        await scheduler.waitUntilScheduled()
        await scheduler.fire()
        await settleMainActor()

        XCTAssertEqual(vm.state, .idle, "and does not stay there")
    }

    // MARK: - Blocker coverage (5b behavior review)

    /// DESIGN_SPEC 6.1: one reply plays at a time, and pressing play on another
    /// row stops the current one and starts the new one from zero.
    func testChoosingARowReplacesTheCurrentUtterance() async throws {
        let (vm, backend, player, _, _) = await makeScheduledViewModel()
        vm.speakReplies = false
        await backend.setReplies([reply("r1", "First."), reply("r2", "Second.")])
        await vm.recoverPendingReplies()
        await settleMainActor()
        vm.speakReplies = true

        vm.replay(reply("r1", "First."))
        await awaitSpeakCount(player, 1)
        XCTAssertEqual(vm.playback?.replyID, "r1")

        vm.replay(reply("r2", "Second."))
        await awaitSpeakCount(player, 2)

        XCTAssertEqual(player.spoken, ["First.", "Second."], "started from zero, not refused")
        XCTAssertEqual(vm.playback?.replyID, "r2", "the new row owns playback")
    }

    /// The replaced utterance's completion must not settle the replacement.
    func testAReplacedUtterancesCompletionDoesNotSettleTheNewOne() async throws {
        let (vm, backend, player, _, _) = await makeScheduledViewModel()
        vm.speakReplies = false
        await backend.setReplies([reply("r1", "First."), reply("r2", "Second.")])
        await vm.recoverPendingReplies()
        await settleMainActor()
        vm.speakReplies = true

        vm.replay(reply("r1", "First."))
        await awaitSpeakCount(player, 1)
        player.deferStopCallback = true          // hold the stop completion
        vm.replay(reply("r2", "Second."))
        await awaitSpeakCount(player, 2)

        // Fire the stale completion from the utterance that was replaced.
        player.deferStopCallback = false
        player.fireHeldCallback()
        await settleMainActor()

        XCTAssertEqual(vm.playback?.replyID, "r2", "the replacement is still current")
        XCTAssertFalse(
            vm.history.entry(id: "r2")!.isHeard,
            "a stale completion must not mark the replacement heard"
        )
    }

    /// Play Unheard during live playback must not strand a queue that nothing
    /// owns: the assignment used to happen before the synthesizer was free.
    func testPlayUnheardDuringPlaybackStopsTheCurrentReplyAndRuns() async throws {
        let (vm, backend, player, _, _) = await makeScheduledViewModel()
        vm.speakReplies = false
        await backend.setReplies([
            reply("r1", "First."), reply("r2", "Second."), reply("r3", "Third."),
        ])
        await vm.recoverPendingReplies()
        await settleMainActor()
        vm.speakReplies = true

        // Something is already speaking when the button is pressed.
        vm.replay(reply("r3", "Third."))
        await awaitSpeakCount(player, 1)

        vm.playUnheard()
        await awaitSpeakCount(player, 2)

        XCTAssertNotNil(vm.playback, "the run actually started")
        XCTAssertEqual(player.spoken.last, "First.", "oldest unheard first")
        XCTAssertFalse(
            vm.unheardQueue.isEmpty && vm.playback == nil,
            "no stranded queue with nothing owning it"
        )
    }

    /// The quote line records the prompt as it was AT SEND, even when the
    /// editor changes while the send is in flight.
    func testTheQuoteRecordsThePromptAtSendNotAtCompletion() async throws {
        let backend = VoicePanelViewModelLifecycleTests.RecordingBackend()
        await backend.setSessions([session("nonah")])
        let ticker = VoicePanelViewModelLifecycleTests.PollTicker()
        let suite = UUID().uuidString
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }

        let vm = VoicePanelViewModel(
            apiClient: backend,
            speechClient: VoicePanelViewModelLifecycleTests.StubSpeech(),
            speechPlayer: RecordingPlayer(),
            waitBetweenPolls: { await ticker.wait() },
            defaults: defaults
        )
        await vm.refreshSessions()

        await backend.enableExchangeGate()
        vm.transcript = "the original question"
        vm.send()
        await backend.waitForExchangeStart()

        // The user starts dictating a replacement while the send is in flight.
        vm.transcript = "a completely different question"
        await backend.releaseExchange()
        await vm.sendTask?.value

        XCTAssertEqual(
            vm.lastSentPrompt, "the original question",
            "the quote must not pick up an edit made during the send"
        )
    }

    /// Sent is transient and leads to waiting when a reply is expected.
    func testSentBecomesAwaitingAfterItsWindow() async throws {
        let (vm, _, _, ticker, scheduler) = await makeScheduledViewModel()
        vm.transcript = "a question"
        vm.send()
        await vm.sendTask?.value

        XCTAssertEqual(vm.state, .sent, "delivery is acknowledged first")
        // Polling must NOT wait for the display window.
        await ticker.waitUntilParked()

        await scheduler.waitUntilScheduled()
        await scheduler.fire()
        await settleMainActor()

        XCTAssertEqual(vm.state, .awaiting, "then the wait begins")
    }

    // MARK: - Open-gate compositions (manual playback vs the automatic queue)

    /// Choosing a QUEUED successor must not make it speak twice.
    ///
    /// Earlier tests built history while muted, so `pending` was already empty
    /// and manual playback never met the automatic queue. With the gate open,
    /// r1 speaks while r2 and r3 wait — choosing r3 has to take it out of the
    /// queue, or the drain speaks it again afterwards.
    func testChoosingAQueuedReplyDoesNotSpeakItTwice() async throws {
        let (vm, backend, player, ticker, _) = await makeScheduledViewModel()
        await sendAndAwait(vm, ticker)
        await backend.setReplies([
            reply("r1", "One."), reply("r2", "Two."), reply("r3", "Three."),
        ])
        await ticker.tick()
        await awaitSpeakCount(player, 1)
        XCTAssertEqual(player.spoken, ["One."], "r1 is current; r2 and r3 are queued")

        vm.replay(reply("r3", "Three."))
        await awaitSpeakCount(player, 2)

        // Drain everything that remains.
        for _ in 1...4 {
            player.finish()
            await settleMainActor()
        }

        XCTAssertEqual(
            player.spoken.filter { $0 == "Three." }.count, 1,
            "the chosen reply is spoken once, not again by the drain"
        )
        XCTAssertEqual(
            Set(player.spoken), ["One.", "Two.", "Three."],
            "and every reply is still heard"
        )

        await vm.ackTaskForTesting?.value
        let acked = await backend.acked
        XCTAssertEqual(Set(acked), ["r1", "r2", "r3"], "all three still acknowledged")
    }

    /// Play Unheard during automatic playback must not replay the queue twice.
    func testPlayUnheardDuringAutomaticPlaybackSpeaksEachReplyOnce() async throws {
        let (vm, backend, player, ticker, _) = await makeScheduledViewModel()
        await sendAndAwait(vm, ticker)
        await backend.setReplies([
            reply("r1", "One."), reply("r2", "Two."), reply("r3", "Three."),
        ])
        await ticker.tick()
        await awaitSpeakCount(player, 1)

        vm.playUnheard()
        await awaitSpeakCount(player, 2)

        for _ in 1...5 {
            player.finish()
            await settleMainActor()
        }

        // r1 was CURRENT and still unheard when the button was pressed, so the
        // run deliberately restarts it from the beginning — that is what "play
        // the unheard backlog" means, and it is the reply the user had only
        // partly heard. It speaks twice in total: once automatically, once as
        // the first entry of the run.
        XCTAssertEqual(player.spoken.filter { $0 == "One." }.count, 2, "restarted by the run")

        // The queued ones must NOT double: the run took ownership of them, so
        // the automatic drain has nothing left to speak.
        for text in ["Two.", "Three."] {
            XCTAssertEqual(
                player.spoken.filter { $0 == text }.count, 1,
                "\(text) spoken once — the run owns it, the drain does not repeat it"
            )
        }

        await vm.ackTaskForTesting?.value
        let acked = await backend.acked
        XCTAssertEqual(Set(acked), ["r1", "r2", "r3"], "every reply still acknowledged")
    }

    /// Play Unheard with nothing unheard must be a no-op, not a stop.
    func testPlayUnheardWithNoBacklogLeavesPlaybackAlone() async throws {
        let (vm, backend, player, ticker, _) = await makeScheduledViewModel()
        await sendAndAwait(vm, ticker)
        await backend.setReplies([reply("r1", "The only reply.")])
        await ticker.tick()
        await awaitSpeakCount(player, 1)

        // Push it past the heard threshold, so nothing is unheard any more.
        player.reportProgress(9_999)
        await settleMainActor()
        XCTAssertTrue(vm.history.entry(id: "r1")!.isHeard)

        vm.playUnheard()

        XCTAssertNotNil(vm.playback, "the current reply keeps playing")
        XCTAssertEqual(vm.state, .playing, "and the composer is not stranded")
        XCTAssertEqual(player.speakCount, 1, "nothing new started")
    }

    // MARK: - Fast replies inside the delivery-confirmation window

    /// A reply that completes the exchange during the 1.5s window must not
    /// leave the panel parked on "waiting" with nothing pending.
    func testAnExchangeCompletingInsideTheSentWindowDoesNotEndUpWaiting() async throws {
        let (vm, backend, player, ticker, scheduler) = await makeScheduledViewModel()
        vm.speakReplies = false                  // muted: no playback to confuse it
        vm.transcript = "a question"
        vm.send()
        await vm.sendTask?.value
        XCTAssertEqual(vm.state, .sent)

        // The reply lands before the confirmation window closes.
        await backend.setReplies([reply("r1", "Immediate.")])
        await tickToCompletion(vm, ticker)

        // INSIDE the window, before the presentation timer fires: the poll owns
        // the composer here too, so the arrival replaces the send confirmation
        // text. Asserting after the timer cannot see this — `applyStatus`
        // overwrites it either way.
        XCTAssertFalse(
            vm.statusMessage.hasPrefix("Sent to"),
            "the reply replaced the send confirmation while the window was open"
        )

        await scheduler.waitUntilScheduled()
        await scheduler.fire()
        await settleMainActor()

        XCTAssertEqual(player.speakCount, 0, "muted")
        XCTAssertNotEqual(
            vm.state, .awaiting,
            "the exchange already resolved — waiting would never end"
        )

    }

    /// A fast reply that is PLAYING across the window boundary must restore a
    /// non-waiting state when it finishes, not the stale confirmation.
    func testAFastReplyPlayingAcrossTheWindowRestoresANonWaitingState() async throws {
        let (vm, backend, player, ticker, scheduler) = await makeScheduledViewModel()
        vm.transcript = "a question"
        vm.send()
        await vm.sendTask?.value

        await backend.setReplies([reply("r1", "Immediate.")])
        await tickToCompletion(vm, ticker)
        await awaitSpeakCount(player, 1)
        XCTAssertEqual(vm.state, .playing, "speech started inside the window")

        await scheduler.waitUntilScheduled()
        await scheduler.fire()
        await settleMainActor()

        player.finish()
        await settleMainActor()

        // State and status must move TOGETHER. Restoring the state alone left
        // pairs like `.idle` + "Reply from nonah" on screen.
        XCTAssertEqual(vm.state, .idle, "nothing is pending, so the panel is idle")
        XCTAssertEqual(vm.statusMessage, "Tap to record", "with idle's own message")
    }

    /// A partial reply leaves one target outstanding, so waiting IS correct.
    func testAPartialReplyInsideTheWindowStillEndsUpWaiting() async throws {
        let (vm, backend, _, ticker, scheduler) = await makeScheduledViewModel(
            sessions: [session("nonah"), session("lilla")]
        )
        vm.speakReplies = false
        vm.transcript = "a question for both"
        vm.selectedTargets = ["nonah", "lilla"]
        vm.send()
        await vm.sendTask?.value

        // Only one of the two answers.
        let created = await backend.created
        let first = try XCTUnwrap(created.first)
        await backend.setReplies([
            VoiceReply(
                id: "r-one", exchangeID: first, targetSessionID: "s",
                targetLabel: nil, content: "Partial.", createdAt: nil
            )
        ])
        await ticker.tick()
        await awaitPollParked(ticker)

        await scheduler.waitUntilScheduled()
        await scheduler.fire()
        await settleMainActor()

        XCTAssertEqual(vm.state, .awaiting, "one target is still working")
    }

    /// A partial reply inside the window must report what is STILL outstanding,
    /// not the count that was sent.
    func testAPartialReplyReportsTheRemainingTargetNotTheOriginalCount() async throws {
        let (vm, backend, _, ticker, scheduler) = await makeScheduledViewModel(
            sessions: [session("nonah"), session("lilla")]
        )
        vm.speakReplies = false
        vm.transcript = "a question for both"
        vm.selectedTargets = ["nonah", "lilla"]
        vm.send()
        await vm.sendTask?.value

        let created = await backend.created
        let targets = await backend.exchangeTargets
        let answeredExchange = try XCTUnwrap(created.first)
        let stillWaiting = try XCTUnwrap(
            vm.awaitingTargetLabels.first { $0 != targets[answeredExchange] }
        )
        await backend.setReplies([
            VoiceReply(
                id: "r-one", exchangeID: answeredExchange, targetSessionID: "s",
                targetLabel: nil, content: "Partial.", createdAt: nil
            )
        ])
        await ticker.tick()
        await awaitPollParked(ticker)

        // INSIDE the window, the confirmation presentation is still the panel's
        // — the arrival updates the chips but must not rewrite "Sent to ...".
        // Asserting only after the timer cannot see this: `applyStatus` runs on
        // the way out and both behaviours converge there.
        XCTAssertEqual(vm.state, .sent, "still showing the delivery confirmation")
        XCTAssertTrue(
            vm.statusMessage.hasPrefix("Sent to"),
            "a partial arrival must not clobber the confirmation mid-window"
        )

        await scheduler.waitUntilScheduled()
        await scheduler.fire()
        await settleMainActor()

        // The DESTINATION must come from what is STILL OUTSTANDING, not from
        // the targets the send started with. A fully-answered exchange leaves
        // both counts at zero, so only a PARTIAL reply tells the two apart.
        XCTAssertEqual(vm.state, .awaiting, "one target still owes a reply")
        XCTAssertEqual(
            vm.statusMessage, "Waiting for \(stillWaiting)\u{2026}",
            "exactly one target remains — the original count of two is stale"
        )
    }

    /// A partial reply arriving AFTER the confirmation window must refresh the
    /// waiting status, not leave the original count on screen.
    ///
    /// Distinct from the inside-the-window case: there the timer calls
    /// `applyStatus` on its way out, which masks whether the poll itself
    /// refreshes anything. Here the timer has already fired.
    func testAPartialReplyAfterTheWindowRefreshesTheWaitingStatus() async throws {
        let (vm, backend, _, ticker, scheduler) = await makeScheduledViewModel(
            sessions: [session("nonah"), session("lilla")]
        )
        vm.speakReplies = false
        vm.transcript = "a question for both"
        vm.selectedTargets = ["nonah", "lilla"]
        vm.send()
        await vm.sendTask?.value

        // Close the confirmation window FIRST, so the panel is already waiting.
        await scheduler.waitUntilScheduled()
        await scheduler.fire()
        await settleMainActor()
        XCTAssertEqual(vm.state, .awaiting)
        XCTAssertEqual(vm.statusMessage, "Waiting for 2 replies\u{2026}", "both outstanding")

        // Now one of them answers.
        let created = await backend.created
        let targets = await backend.exchangeTargets
        let answeredExchange = try XCTUnwrap(created.first)
        let stillWaiting = try XCTUnwrap(
            vm.awaitingTargetLabels.first { $0 != targets[answeredExchange] }
        )
        await backend.setReplies([
            VoiceReply(
                id: "r-one", exchangeID: answeredExchange, targetSessionID: "s",
                targetLabel: nil, content: "Partial.", createdAt: nil
            )
        ])
        await ticker.tick()
        await awaitPollParked(ticker)

        XCTAssertEqual(vm.state, .awaiting, "still waiting on the other target")
        XCTAssertEqual(
            vm.awaitingTargetLabels, [stillWaiting],
            "exactly one chip still spinning"
        )
        XCTAssertEqual(
            vm.statusMessage, "Waiting for \(stillWaiting)\u{2026}",
            "the status followed the arrival — it must not still say two"
        )
    }

    /// The transport pause control: same mechanism as the microphone pause,
    /// but deliberate.
    func testPausingByHandHoldsTheReplyAndResumeContinuesIt() async throws {
        let (vm, backend, player, ticker, _) = await makeScheduledViewModel()
        await sendAndAwait(vm, ticker)
        await backend.setReplies([reply("r1", "A long answer.")])
        await ticker.tick()
        await awaitSpeakCount(player, 1)

        vm.pausePlayback()

        XCTAssertTrue(vm.playback?.isPaused == true, "held at position")
        XCTAssertEqual(player.pauseCount, 1)
        XCTAssertEqual(player.stopCount, 0, "paused, not discarded")

        vm.resumePlayback()

        XCTAssertFalse(vm.playback?.isPaused == true, "continues")
        XCTAssertEqual(player.speakCount, 1, "resumed rather than restarted")
    }

    /// Pausing when nothing is speaking must not fabricate playback state.
    func testPausingWithNothingPlayingIsANoOp() async throws {
        let (vm, _, player, _, _) = await makeScheduledViewModel()

        vm.pausePlayback()

        XCTAssertNil(vm.playback)
        XCTAssertEqual(player.pauseCount, 0)
    }

    /// One session must never occupy two selection slots.
    ///
    /// Selecting before a nickname arrives stores the id; selecting again after
    /// stores the nickname. Roger saw the result as a duplicate chip and a bare
    /// UUID in the composer subtitle.
    func testASessionSelectedUnderBothKeysDeselectsCompletely() async throws {
        let (vm, _, _, _, _) = await makeScheduledViewModel()
        let target = session("nonah")

        // The state that arises from selecting across a nickname change.
        vm.selectedTargets = [target.id, "nonah"]
        XCTAssertEqual(vm.selectedTargets.count, 2, "precondition: both keys present")

        vm.selectSession(target)

        XCTAssertTrue(
            vm.selectedTargets.isEmpty,
            "deselecting clears BOTH keys — one left behind is an invisible target"
        )
    }

    /// And the resolved labels never expose a raw id.
    func testResolvedLabelsAreNamesNotIdentifiers() async throws {
        let (vm, _, _, _, _) = await makeScheduledViewModel()
        vm.selectedTargets = [session("nonah").id]

        let labels = vm.resolveTargets().map(\.label)

        XCTAssertEqual(labels, ["nonah"], "selected by id, displayed by name")
    }

    // MARK: - Action gating (5b pass 2 review)

    /// Sending while the microphone is live would change composer state with
    /// the recogniser still capturing.
    func testSendIsRefusedWhileRecording() async throws {
        let (vm, backend, _, _, _) = await makeScheduledViewModel()
        vm.transcript = "a question"
        vm.startRecording()
        await awaitState(vm, .recording)

        XCTAssertFalse(vm.canSend, "the model refuses, not just the button")
        XCTAssertEqual(vm.sendBlockedReason, "Stop recording first")

        vm.send()
        await settleMainActor()

        let created = await backend.created
        XCTAssertTrue(created.isEmpty, "no exchange was created")
    }

    /// A second click during a send would launch a second coordinator Task and
    /// overwrite `sendTask`, losing the first.
    func testASecondSendWhileOneIsInFlightIsRefused() async throws {
        let (vm, backend, _, ticker, _) = await makeScheduledViewModel()
        await backend.enableExchangeGate()
        vm.transcript = "a question"

        vm.send()
        await backend.waitForExchangeStart()
        XCTAssertFalse(vm.canSend, "refused while the first is in flight")

        vm.send()                              // the double click
        await backend.releaseExchange()
        await vm.sendTask?.value
        await ticker.waitUntilParked()

        let created = await backend.created
        XCTAssertEqual(created.count, 1, "exactly one exchange, not two")
    }

    /// Re-record REPLACES. `startRecording` seeds `recordingPrefix` with the
    /// existing text, so wiring the button to it silently appended instead.
    func testReRecordDiscardsThePreviousTranscript() async throws {
        let (vm, _, _, _, _) = await makeScheduledViewModel()
        vm.transcript = "the original dictation"

        vm.reRecord()
        await awaitState(vm, .recording)

        XCTAssertTrue(
            vm.transcript.isEmpty,
            "the old transcript is gone — Append is the button that keeps it"
        )
    }

    /// Clear is text-only and must not touch a live recording.
    func testClearIsRefusedWhileRecording() async throws {
        let (vm, _, _, _, _) = await makeScheduledViewModel()
        vm.transcript = "mid-dictation"
        vm.startRecording()
        await awaitState(vm, .recording)

        vm.clearTranscript()

        XCTAssertEqual(vm.state, .recording, "still recording")
        XCTAssertEqual(vm.transcript, "mid-dictation", "and the text is untouched")
    }

    /// Clearing must not abandon an outstanding exchange or stop playback —
    /// `resetComposer` does both, and that is not what "Clear the prompt" says.
    func testClearLeavesAnOutstandingWaitAlone() async throws {
        let (vm, backend, _, ticker, _) = await makeScheduledViewModel()
        await sendAndAwait(vm, ticker)
        vm.transcript = "a new prompt being composed"

        vm.clearTranscript()
        await settleMainActor()

        XCTAssertTrue(vm.transcript.isEmpty, "the text went")
        let cancelled = await backend.cancelled
        XCTAssertTrue(cancelled.isEmpty, "but the exchange did not")
    }

    // MARK: - Availability during a send, and the way out of a wait

    /// Re-record mid-send destroyed the draft and started nothing: it cleared
    /// the transcript BEFORE `startRecording` refused.
    func testReRecordDuringASendLeavesTheDraftIntact() async throws {
        let (vm, backend, _, _, _) = await makeScheduledViewModel()
        await backend.enableExchangeGate()
        vm.transcript = "the draft"
        vm.send()
        await backend.waitForExchangeStart()

        vm.reRecord()

        XCTAssertEqual(vm.transcript, "the draft", "not erased")
        XCTAssertNotEqual(vm.state, .recording, "and nothing started")
        XCTAssertFalse(vm.canStartRecording, "the control is unavailable, not silently inert")

        await backend.releaseExchange()
        await vm.sendTask?.value
    }

    /// Append and the mic are equally unavailable in that window.
    func testAppendIsUnavailableDuringASend() async throws {
        let (vm, backend, _, _, _) = await makeScheduledViewModel()
        await backend.enableExchangeGate()
        vm.transcript = "the draft"
        vm.send()
        await backend.waitForExchangeStart()

        XCTAssertFalse(vm.canAppendRecording, "fixed position must not imply availability")
        vm.appendRecording()
        XCTAssertNotEqual(vm.state, .recording)

        await backend.releaseExchange()
        await vm.sendTask?.value
    }

    /// Send must not offer an action the coordinator rejects. When every
    /// selected target still owes a reply it throws
    /// `.allTargetsAlreadyAwaiting` and names who.
    func testSendIsUnavailableWhileAWaitIsOutstanding() async throws {
        let (vm, _, _, ticker, _) = await makeScheduledViewModel()
        await sendAndAwait(vm, ticker)
        vm.transcript = "a follow-up"

        // Blocked because the ONLY selected target is the one still working —
        // not because any wait exists. The reason names who.
        XCTAssertFalse(vm.canSend, "one unresolved exchange per target")
        XCTAssertEqual(vm.sendBlockedReason, "nonah still owes a reply")
        XCTAssertTrue(vm.canCancelWait, "and there IS a way out")
    }

    /// A send can fail for one target AND skip another in the same press.
    /// Those are separate facts about separate sessions, and reporting only the
    /// later one told the user a delivery had succeeded when it had errored.
    func testAPartialFailureAndASkippedTargetAreBothReported() async throws {
        let codex = ActiveSession(
            id: "session-codex",
            nickname: "codey",
            project: SessionProject(id: "p", name: "khef", handle: "khef", displayName: "khef"),
            assistant: SessionAssistant(id: "a", handle: "codex-cli", name: "Codex"),
            status: "active",
            terminalSessionID: nil
        )
        let (vm, backend, _, ticker, _) = await makeScheduledViewModel(
            sessions: [session("nonah"), session("lilla"), codex]
        )

        // nonah now owes a reply, so the next send must SKIP it.
        vm.transcript = "a question"
        vm.selectedTargets = ["nonah"]
        vm.send()
        await vm.sendTask?.value
        await awaitPollParked(ticker)

        // codex delivery fails; lilla succeeds; nonah is blocked. One press,
        // all three outcomes.
        await backend.failDirectSends(to: ["session-codex"])
        vm.transcript = "a follow-up"
        vm.selectedTargets = ["nonah", "lilla", "codey"]
        vm.send()
        await vm.sendTask?.value

        let shown = vm.errorMessage ?? ""
        XCTAssertTrue(
            shown.contains("Partial send"),
            "the failed delivery must survive — got: \(shown)"
        )
        XCTAssertTrue(
            shown.contains("Skipped nonah"),
            "and so must the skipped target — got: \(shown)"
        )
    }

    /// Stopping a wait keeps the prompt: correcting and resending is the usual
    /// reason to stop.
    func testCancellingAWaitKeepsThePromptAndReleasesTheExchange() async throws {
        let (vm, backend, _, ticker, _) = await makeScheduledViewModel()
        await sendAndAwait(vm, ticker)
        vm.transcript = "the prompt to correct"

        vm.cancelAwaiting()
        await backend.waitForCancel()

        XCTAssertEqual(vm.transcript, "the prompt to correct", "still editable")
        XCTAssertFalse(vm.canCancelWait, "nothing outstanding now")

        // Send opens only once the coordinator has finished releasing: it stays
        // in `.abandoning` across its DELETEs and would reject a send until
        // then.
        await vm.cancelTask?.value
        XCTAssertFalse(vm.isCancellingWait)
        XCTAssertTrue(vm.canSend, "and sending is available again")
        let cancelled = await backend.cancelled
        XCTAssertFalse(cancelled.isEmpty, "the exchange was released server-side")
    }

    // MARK: - Cancellation edge cases

    /// Stopping a wait must not move the UI out of `.recording`: the recogniser
    /// is still capturing, and that live-mic/state split is the exact bug Clear
    /// had.
    func testCancellingAWaitDuringRecordingLeavesTheMicAlone() async throws {
        let (vm, backend, _, ticker, _) = await makeScheduledViewModel()
        await sendAndAwait(vm, ticker)
        vm.startRecording()
        await awaitState(vm, .recording)
        vm.transcript = "mid-dictation"

        vm.cancelAwaiting()
        await backend.waitForCancel()

        XCTAssertEqual(vm.state, .recording, "the microphone keeps its state")
        XCTAssertEqual(vm.transcript, "mid-dictation", "and its text")
        XCTAssertFalse(vm.canCancelWait, "but the wait is released")
    }

    /// With one reply playing and another target outstanding, cancelling must
    /// not overwrite `.playing` — audio is still running — and must redirect
    /// where playback restores to, since `.awaiting` will no longer exist.
    func testCancellingAWaitDuringPlaybackRedirectsTheRestoration() async throws {
        let (vm, backend, player, ticker, _) = await makeScheduledViewModel(
            sessions: [session("nonah"), session("lilla")]
        )
        vm.transcript = "a question for both"
        vm.selectedTargets = ["nonah", "lilla"]
        vm.send()
        await vm.sendTask?.value
        await ticker.waitUntilParked()

        // One answers and starts speaking; the other is still outstanding.
        let created = await backend.created
        let first = try XCTUnwrap(created.first)
        await backend.setReplies([
            VoiceReply(
                id: "r1", exchangeID: first, targetSessionID: "s",
                targetLabel: nil, content: "An answer.", createdAt: nil
            )
        ])
        await ticker.tick()
        await awaitSpeakCount(player, 1)
        XCTAssertEqual(vm.state, .playing)

        vm.cancelAwaiting()
        await backend.waitForCancel()

        XCTAssertEqual(vm.state, .playing, "audio is still running")
        XCTAssertNotNil(vm.playback, "and still tracked")

        // When it finishes it must restore the EXACT destination cancellation
        // chose. Asserting only "not .awaiting" passes without the redirect
        // too, because the fallback is `.sent` — which is also not `.awaiting`.
        player.finish()
        await settleMainActor()
        XCTAssertEqual(
            vm.state, .review,
            "restores to review — the prompt is still there to correct and resend"
        )
    }

    /// Send must stay closed until the server-side release finishes: the
    /// coordinator holds `.abandoning` across its DELETEs and would reject a
    /// send started inside that window.
    func testSendStaysUnavailableUntilTheReleaseCompletes() async throws {
        let (vm, backend, _, ticker, _) = await makeScheduledViewModel()
        await sendAndAwait(vm, ticker)
        vm.transcript = "a follow-up"

        // Hold the DELETE open so the assertions below run WHILE the release
        // is genuinely in flight. Without the gate the backend returns before
        // the cancellation task suspends, and this would only prove the flag
        // was set on entry.
        await backend.enableCancelGate()
        vm.cancelAwaiting()
        await backend.waitForCancelEntry()

        XCTAssertTrue(vm.isCancellingWait, "still releasing, with the DELETE parked")
        XCTAssertFalse(vm.canSend, "so Send is not yet offered")
        XCTAssertEqual(vm.sendBlockedReason, "Stopping wait\u{2026}")

        // A click in that window must not reach the backend.
        let createdBefore = await backend.created.count
        vm.send()
        await settleMainActor()
        let createdDuring = await backend.created.count
        XCTAssertEqual(createdDuring, createdBefore, "no exchange started mid-release")

        await backend.releaseCancel()
        await vm.cancelTask?.value
        XCTAssertFalse(vm.isCancellingWait)
        XCTAssertTrue(vm.canSend, "and it opens once the release settles")
    }

    /// Roger's scenario: waiting on one session must not block a send to a
    /// different one. Previously the only route to the second target was
    /// cancelling the first — losing the reply he was waiting for.
    func testSendingToAnotherTargetIsAvailableWhileOneIsAwaited() async throws {
        let (vm, backend, _, ticker, _) = await makeScheduledViewModel(
            sessions: [session("nonah"), session("lilla")]
        )
        vm.transcript = "a question"
        vm.selectedTargets = ["nonah"]
        vm.send()
        await vm.sendTask?.value
        await ticker.waitUntilParked()
        XCTAssertTrue(vm.canCancelWait, "precondition: waiting on nonah")

        // Switch targets without cancelling.
        vm.selectedTargets = ["lilla"]

        XCTAssertTrue(vm.canSend, "a different target is reachable")
        XCTAssertNil(vm.sendBlockedReason)

        vm.transcript = "a question for lilla"
        vm.send()
        await vm.sendTask?.value

        let created = await backend.created
        XCTAssertEqual(created.count, 2, "both exchanges exist")
        XCTAssertEqual(
            vm.awaitingTargetLabels.count, 2,
            "and the first wait survived — it was merged, not replaced"
        )
    }

    /// A mixed selection sends to the free target and names the blocked one.
    func testAMixedSelectionIsSendableAndNamesTheBlockedTarget() async throws {
        let (vm, backend, _, ticker, _) = await makeScheduledViewModel(
            sessions: [session("nonah"), session("lilla")]
        )
        vm.transcript = "a question"
        vm.selectedTargets = ["nonah"]
        vm.send()
        await vm.sendTask?.value
        await ticker.waitUntilParked()

        vm.selectedTargets = ["nonah", "lilla"]

        XCTAssertTrue(vm.canSend, "lilla is free even though nonah is not")
        XCTAssertEqual(vm.blockedTargets, ["nonah"])
        XCTAssertEqual(vm.eligibleTargets.map(\.label), ["lilla"])

        vm.send()
        await vm.sendTask?.value
        let created = await backend.created
        XCTAssertEqual(created.count, 2, "one new exchange, none wasted on nonah")
    }

    // MARK: - Per-target coordinator races

    /// A partial give-up must not strand the younger waits.
    ///
    /// Expiry is per exchange, so one wait can age out while another is still
    /// running. Treating every give-up as terminal ended the poll, leaving the
    /// survivor live on the server with a frozen spinner and nothing driving it.
    func testAPartialGiveUpKeepsPollingTheYoungerWait() async throws {
        let (vm, backend, ticker, clock) = await makeClockedViewModel(
            sessions: [session("nonah"), session("lilla")]
        )
        vm.transcript = "first"
        vm.selectedTargets = ["nonah"]
        vm.send()
        await vm.sendTask?.value
        await ticker.waitUntilParked()

        // The second target starts most of the way through the first's life.
        clock.now = clock.now.addingTimeInterval(800)
        vm.selectedTargets = ["lilla"]
        vm.transcript = "second"
        vm.send()
        await vm.sendTask?.value
        XCTAssertEqual(vm.awaitingTargetLabels.count, 2, "precondition: both outstanding")

        // Past the FIRST exchange's deadline only.
        clock.now = clock.now.addingTimeInterval(200)
        await ticker.tick()
        await awaitPollParked(ticker)

        XCTAssertEqual(
            vm.awaitingTargetLabels, ["lilla"],
            "the expired target cleared, the younger one still spinning"
        )
        // Composer state is not the subject here: this factory has no manual
        // scheduler, so the second send's 1.5s confirmation window never
        // advances and the panel sits in `.sent`. What matters is that the
        // WAIT survived and the poll is still running.
        XCTAssertFalse(vm.awaitingTargetLabels.isEmpty, "a wait is still outstanding")

        // And the survivor's reply is still ingested by the LIVE poll.
        let created = await backend.created
        let youngest = try XCTUnwrap(created.last)
        await backend.setReplies([
            VoiceReply(
                id: "r-lilla", exchangeID: youngest, targetSessionID: "s",
                targetLabel: nil, content: "Late answer.", createdAt: nil
            )
        ])
        await tickToCompletion(vm, ticker)

        XCTAssertEqual(vm.replies.map(\.id), ["r-lilla"], "the poll was still running")
    }

    /// A reply for an existing wait landing while another create is parked.
    func testAReplyArrivingDuringASuspendedCreateIsRetained() async throws {
        let (vm, backend, _, ticker, _) = await makeScheduledViewModel(
            sessions: [session("nonah"), session("lilla")]
        )
        vm.transcript = "first"
        vm.selectedTargets = ["nonah"]
        vm.send()
        await vm.sendTask?.value
        await ticker.waitUntilParked()
        let createdFirst = await backend.created
        let first = try XCTUnwrap(createdFirst.first)

        // Park the second create, then let the first target answer.
        await backend.enableExchangeGate()
        vm.selectedTargets = ["lilla"]
        vm.transcript = "second"
        vm.send()
        await backend.waitForExchangeStart()

        await backend.setReplies([
            VoiceReply(
                id: "r-first", exchangeID: first, targetSessionID: "s",
                targetLabel: nil, content: "Answered.", createdAt: nil
            )
        ])
        // A poll during a suspended create INGESTS but cannot take the
        // operation lock, so it keeps waiting rather than completing — the
        // send still owns the lifecycle.
        await ticker.tick()
        await awaitPollParked(ticker)

        await backend.releaseExchange()
        await vm.sendTask?.value

        XCTAssertEqual(vm.replies.map(\.id), ["r-first"], "the reply was retained")
        XCTAssertEqual(
            vm.awaitingTargetLabels, ["lilla"],
            "the answered target left, the newly created one merged in"
        )
    }

    /// Stop waiting while a create is parked must release BOTH the existing
    /// exchange and whatever that send creates.
    func testStopWaitingDuringASuspendedCreateReleasesBoth() async throws {
        let (vm, backend, _, ticker, _) = await makeScheduledViewModel(
            sessions: [session("nonah"), session("lilla")]
        )
        vm.transcript = "first"
        vm.selectedTargets = ["nonah"]
        vm.send()
        await vm.sendTask?.value
        await ticker.waitUntilParked()

        await backend.enableExchangeGate()
        vm.selectedTargets = ["lilla"]
        vm.transcript = "second"
        vm.send()
        await backend.waitForExchangeStart()

        vm.cancelAwaiting()
        await vm.cancelTask?.value          // let the abandon reach the coordinator
        await backend.releaseExchange()
        await vm.sendTask?.value
        await vm.cancelTask?.value
        await settleMainActor()

        let cancelled = await backend.cancelled
        let created = await backend.created
        XCTAssertEqual(
            Set(cancelled), Set(created),
            "every exchange that was created got released — none stranded"
        )
        XCTAssertTrue(vm.awaitingTargetLabels.isEmpty, "and nothing is still shown as waiting")
    }
}
