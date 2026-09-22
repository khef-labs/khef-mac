import XCTest
@testable import KhefVoiceUI
import KhefVoiceCore
import Combine

/// Playback lifecycle, exercised through the real `VoicePanelViewModel`.
@MainActor
final class VoicePanelPlaybackTests: XCTestCase {

    /// Records what was spoken and lets a test settle the utterance explicitly.
    final class FakePlayer: SpeechPlaying, @unchecked Sendable {
        private(set) var spoken: [String] = []
        private(set) var stopCount = 0
        private var pending: (@Sendable () -> Void)?
        var isSpeaking = false

        /// Counts speak starts, with waiters drained SYNCHRONOUSLY as the count
        /// changes. A test never polls: it registers interest, and the increment
        /// itself notifies. Each fake is per-test, so nothing crosses tests.
        private(set) var speakCount = 0
        private(set) var stopSignalCount = 0
        private var speakWaiters: [(target: Int, fulfill: () -> Void)] = []

        /// Fulfils immediately when the count is already met, otherwise stores
        /// the closure for the increment that will meet it.
        func whenSpeakCount(atLeast target: Int, fulfill: @escaping () -> Void) {
            if speakCount >= target { fulfill(); return }
            speakWaiters.append((target, fulfill))
        }

        private func drainSpeakWaiters() {
            let eligible = speakWaiters.filter { speakCount >= $0.target }
            speakWaiters.removeAll { speakCount >= $0.target }
            for waiter in eligible { waiter.fulfill() }
        }

        func speak(_ text: String, onFinish: @escaping @Sendable () -> Void) {
            spoken.append(text)
            isSpeaking = true
            pending = onFinish
            speakCount += 1
            drainSpeakWaiters()
        }

        /// Pause holds the utterance: the completion is NOT fired, because
        /// the reply is still current and will resume from here.
        private(set) var pauseCount = 0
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

        func stop() {
            stopCount += 1
            // A paused utterance still owns the synthesizer; stop must release
            // it or the successor queues behind a parked one.
            isSpeaking = false
            isPaused = false
            let handler = pending
            pending = nil
            if deferStopCallback {
                heldCallback = handler
            } else {
                handler?()
            }
            stopSignalCount += 1
        }

        /// Hold the completion instead of firing it on stop, so a test can
        /// fire it AFTER a replay has already begun.
        var deferStopCallback = false
        private var heldCallback: (@Sendable () -> Void)?

        /// Fire a callback held back by `deferStopCallback`.
        /// True when a stop actually captured a completion to fire later.
        var hasHeldCallback: Bool { heldCallback != nil }

        func fireHeldCallback() {
            let handler = heldCallback
            heldCallback = nil
            handler?()
        }

        /// Complete the utterance as the synthesizer would.
        func finishSpeaking() {
            isSpeaking = false
            let handler = pending
            pending = nil
            handler?()
        }
    }

    private func secondSession() -> ActiveSession {
        ActiveSession(
            id: "s2",
            nickname: "other",
            project: SessionProject(id: "p", name: "khef", handle: "khef", displayName: "khef"),
            assistant: SessionAssistant(id: "a", handle: "claude-code", name: "Claude Code"),
            status: "active",
            terminalSessionID: nil,
            capabilities: SessionCapabilities(
                voiceReply: VoiceReplyCapability(version: 1, signal: "prompt-stop-hooks")
            )
        )
    }

    /// Suspends inside ackVoiceReply until the test releases it, so a dismissal
    /// can be interleaved with an ACK that is genuinely in flight.
    actor GatedAckBackend: VoiceBackend {
        struct AckFailure: Error {}
        private(set) var attempts: [String] = []
        private(set) var acked: [String] = []
        private var sessions: [ActiveSession] = []
        private var queuedReplies: [VoiceReply] = []

        private var gate: CheckedContinuation<Bool, Never>?
        private var startedWaiters: [(target: Int, fulfill: @Sendable () -> Void)] = []

        func setSessions(_ v: [ActiveSession]) { sessions = v }
        func setReplies(_ v: [VoiceReply]) { queuedReplies = v }

        /// Notified synchronously when an attempt begins.
        func whenAttemptStarted(atLeast target: Int, fulfill: @escaping @Sendable () -> Void) {
            if attempts.count >= target { fulfill(); return }
            startedWaiters.append((target, fulfill))
        }

        /// Release the frozen attempt: true succeeds, false fails.
        func release(succeed: Bool) {
            gate?.resume(returning: succeed)
            gate = nil
        }

        func fetchActiveSessions() async throws -> [ActiveSession] { sessions }
        func createVoiceExchange(instanceID: String, targetSessionID: String, targetLabel: String?, content: String, senderLabel: String) async throws -> VoiceExchangeRef {
            VoiceExchangeRef(id: "ex1")
        }
        func sendDirectMessage(transcript: String, to target: String, from sender: String) async throws {}
        func fetchVoiceReplies(instanceID: String) async throws -> [VoiceReply] { queuedReplies }
        func cancelVoiceExchange(exchangeID: String) async throws {}

        func ackVoiceReply(instanceID: String, replyID: String) async throws {
            attempts.append(replyID)
            let ready = startedWaiters.filter { attempts.count >= $0.target }
            startedWaiters.removeAll { attempts.count >= $0.target }
            for w in ready { w.fulfill() }

            let succeeded = await withCheckedContinuation { (c: CheckedContinuation<Bool, Never>) in
                gate = c
            }
            if !succeeded { throw AckFailure() }
            acked.append(replyID)
        }
    }

    /// Fails the first N ACK attempts, then succeeds.
    actor FlakyAckBackend: VoiceBackend {
        struct AckFailure: Error {}
        private var remainingFailures: Int
        private(set) var attempts: [String] = []
        private(set) var acked: [String] = []
        private var ackWaiters: [(target: Int, fulfill: @Sendable () -> Void)] = []
        private var attemptWaiters: [(target: Int, fulfill: @Sendable () -> Void)] = []

        /// Check-then-register, drained synchronously inside the actor. No
        /// spawned Task, so a notification cannot be lost or land out of order.
        func whenAckCount(atLeast target: Int, fulfill: @escaping @Sendable () -> Void) {
            if acked.count >= target { fulfill(); return }
            ackWaiters.append((target, fulfill))
        }

        func whenAttemptCount(atLeast target: Int, fulfill: @escaping @Sendable () -> Void) {
            if attempts.count >= target { fulfill(); return }
            attemptWaiters.append((target, fulfill))
        }

        private func drainWaiters() {
            let ackReady = ackWaiters.filter { acked.count >= $0.target }
            ackWaiters.removeAll { acked.count >= $0.target }
            for w in ackReady { w.fulfill() }

            let attemptReady = attemptWaiters.filter { attempts.count >= $0.target }
            attemptWaiters.removeAll { attempts.count >= $0.target }
            for w in attemptReady { w.fulfill() }
        }
        private var sessions: [ActiveSession] = []
        private var queuedReplies: [VoiceReply] = []

        init(failuresBeforeSuccess: Int) { remainingFailures = failuresBeforeSuccess }

        func setSessions(_ v: [ActiveSession]) { sessions = v }
        func setReplies(_ v: [VoiceReply]) { queuedReplies = v }

        func fetchActiveSessions() async throws -> [ActiveSession] { sessions }
        func createVoiceExchange(instanceID: String, targetSessionID: String, targetLabel: String?, content: String, senderLabel: String) async throws -> VoiceExchangeRef {
            VoiceExchangeRef(id: "ex1")
        }
        func sendDirectMessage(transcript: String, to target: String, from sender: String) async throws {}
        func fetchVoiceReplies(instanceID: String) async throws -> [VoiceReply] { queuedReplies }
        func ackVoiceReply(instanceID: String, replyID: String) async throws {
            attempts.append(replyID)
            drainWaiters()
            if remainingFailures > 0 {
                remainingFailures -= 1
                throw AckFailure()
            }
            acked.append(replyID)
            drainWaiters()
        }
        func cancelVoiceExchange(exchangeID: String) async throws {}
    }

    // MARK: - Event-driven waits
    //
    // Each registers interest and is notified by the mutation itself. Nothing
    // polls: the XCTestExpectation timeout is a watchdog that turns a broken
    // implementation into a named failure, never the mechanism that discovers
    // success.

    /// Give already-scheduled main-actor work a chance to run.
    ///
    /// Only ever for asserting a NON-event: it establishes no success path, and
    /// a test that needs a positive signal must await that signal instead.
    private func settle() async {
        let ran = expectation(description: "pending main-actor work ran")
        Task { @MainActor in ran.fulfill() }
        await fulfillment(of: [ran], timeout: 3)
    }

    private func awaitSpeakCount(_ player: FakePlayer, _ target: Int) async {
        let met = expectation(description: "speakCount reaches \(target)")
        player.whenSpeakCount(atLeast: target) { met.fulfill() }
        await fulfillment(of: [met], timeout: 3)
    }

    private func awaitAckCount(
        _ backend: VoicePanelViewModelLifecycleTests.RecordingBackend,
        _ target: Int
    ) async {
        let met = expectation(description: "acked reaches \(target)")
        await backend.whenAckCount(atLeast: target) { met.fulfill() }
        await fulfillment(of: [met], timeout: 3)
    }

    private func awaitFlakyAckCount(_ backend: FlakyAckBackend, _ target: Int) async {
        let met = expectation(description: "flaky acked reaches \(target)")
        await backend.whenAckCount(atLeast: target) { met.fulfill() }
        await fulfillment(of: [met], timeout: 3)
    }

    private func awaitFlakyAttempts(_ backend: FlakyAckBackend, _ target: Int) async {
        let met = expectation(description: "flaky attempts reaches \(target)")
        await backend.whenAttemptCount(atLeast: target) { met.fulfill() }
        await fulfillment(of: [met], timeout: 3)
    }

    /// Observes the published state rather than polling it.
    private func awaitStateSettled(_ vm: VoicePanelViewModel) async {
        await awaitStateLeaves(vm, .playing)
    }

    /// Wait until the view model leaves `state`.
    ///
    /// Checks first, then registers, so a transition that already happened is
    /// not waited on forever. Needed because `stopRecording()` returns while an
    /// async Task is still draining the recognizer — asserting straight after
    /// it observes `.recording`, and anything guarded on `state != .recording`
    /// is silently refused.
    private func awaitStateLeaves(_ vm: VoicePanelViewModel, _ state: VoiceComposerState) async {
        if vm.state != state { return }
        let met = expectation(description: "left \(state)")
        var cancellable: AnyCancellable?
        cancellable = vm.$state.sink { current in
            if current != state {
                met.fulfill()
                cancellable?.cancel()
            }
        }
        await fulfillment(of: [met], timeout: 3)
        cancellable?.cancel()
    }

    private func claudeSession() -> ActiveSession {
        ActiveSession(
            id: "s1",
            nickname: "minna",
            project: SessionProject(id: "p", name: "khef", handle: "khef", displayName: "khef"),
            assistant: SessionAssistant(id: "a", handle: "claude-code", name: "Claude Code"),
            status: "active",
            terminalSessionID: nil,
            capabilities: SessionCapabilities(
                voiceReply: VoiceReplyCapability(version: 1, signal: "prompt-stop-hooks")
            )
        )
    }

    private func reply(_ id: String, _ content: String) -> VoiceReply {
        VoiceReply(
            id: id,
            exchangeID: "ex1",
            targetSessionID: "s1",
            targetLabel: "minna",
            content: content,
            createdAt: nil
        )
    }

    private func makeViewModel() async -> (VoicePanelViewModel, VoicePanelViewModelLifecycleTests.RecordingBackend, FakePlayer) {
        let backend = VoicePanelViewModelLifecycleTests.RecordingBackend()
        await backend.setSessions([claudeSession()])
        let player = FakePlayer()
        let vm = VoicePanelViewModel(
            apiClient: backend,
            speechClient: VoicePanelViewModelLifecycleTests.StubSpeech(),
            speechPlayer: player
        )
        await vm.refreshSessions()
        return (vm, backend, player)
    }

    func testSpeaksARecoveredReply() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "The fix landed.")])

        await vm.recoverPendingReplies()

        XCTAssertEqual(player.spoken, ["The fix landed."])
        XCTAssertEqual(vm.state, .playing)
    }

    /// Muting suppresses AUDIO ONLY — the reply must still arrive and be kept.
    func testMutedStillReceivesTheReplyButDoesNotSpeak() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = false
        await backend.setReplies([reply("r1", "The fix landed.")])

        await vm.recoverPendingReplies()

        XCTAssertTrue(player.spoken.isEmpty, "muted must not speak")
        XCTAssertEqual(vm.replies.map(\.content), ["The fix landed."], "the reply must still be retained")
        XCTAssertNotEqual(vm.state, .playing)
    }

    /// Re-enabling must not replay what arrived while muted.
    func testUnmutingDoesNotAutoplayABacklog() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = false
        await backend.setReplies([reply("r1", "Arrived while muted.")])
        await vm.recoverPendingReplies()
        XCTAssertTrue(player.spoken.isEmpty)

        vm.speakReplies = true

        XCTAssertTrue(player.spoken.isEmpty, "unmuting must only affect FUTURE replies")
    }

    func testTogglingOffDuringPlaybackStopsImmediatelyAndKeepsTheText() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "A long reply.")])
        await vm.recoverPendingReplies()
        XCTAssertEqual(vm.state, .playing)

        vm.speakReplies = false

        XCTAssertEqual(player.stopCount, 1, "muting mid-playback must stop the synthesizer")
        XCTAssertEqual(vm.replies.map(\.content), ["A long reply."], "the text must remain visible")
        XCTAssertNotEqual(vm.state, .playing)
    }

    /// THE AUDIO SESSION GUARD. SpeechRecognizerClient holds a live input tap
    /// while recording; speaking into it risks feedback and a session conflict.
    /// Recovery polling runs continuously and is the path that can reach here.
    func testDoesNotSpeakWhileRecording() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        vm.startRecording()
        XCTAssertEqual(vm.state, .recording)

        await backend.setReplies([reply("r1", "Arrived mid-recording.")])
        await vm.recoverPendingReplies()

        XCTAssertTrue(player.spoken.isEmpty, "must not speak into a live microphone")
        XCTAssertEqual(vm.replies.count, 1, "the reply is still received")
        XCTAssertEqual(vm.state, .recording, "recording continues undisturbed")
    }

    /// Starting a recording must silence playback rather than compete with it.
    func testStartingARecordingStopsPlayback() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "Speaking now.")])
        await vm.recoverPendingReplies()
        XCTAssertEqual(vm.state, .playing)

        vm.startRecording()

        XCTAssertEqual(player.pauseCount, 1, "the synthesizer must pause before the mic opens")
        XCTAssertEqual(player.stopCount, 0, "pausing is not stopping — the reply is held, not dropped")
        XCTAssertEqual(vm.state, .recording)
    }

    /// BLOCKER 2, through the ACTIVE POLL rather than recovery.
    ///
    /// Two targets are in flight. A replies, B hangs. The poll outcome is
    /// .keepWaiting — not .complete — and A must still be spoken and ACKed.
    /// Speaking only on .complete left A silent until the 15-minute give-up.
    func testSpeaksAPartialBatchBeforeTheWaitCompletes() async throws {
        let backend = VoicePanelViewModelLifecycleTests.RecordingBackend()
        await backend.setSessions([claudeSession(), secondSession()])
        let player = FakePlayer()
        let ticker = VoicePanelViewModelLifecycleTests.PollTicker()
        let vm = VoicePanelViewModel(
            apiClient: backend,
            speechClient: VoicePanelViewModelLifecycleTests.StubSpeech(),
            speechPlayer: player,
            waitBetweenPolls: { await ticker.wait() }
        )
        await vm.refreshSessions()
        vm.speakReplies = true

        // Two exchanges in flight.
        vm.selectedTargets = ["minna", "other"]
        vm.transcript = "question"
        vm.send()
        await vm.sendTask?.value
        XCTAssertEqual(vm.state, .sent, "the brief delivery confirmation")

        // Only the first target answers; the second stays pending.
        await backend.setReplies([reply("r1", "Partial answer.")])

        await ticker.waitUntilParked()
        await ticker.tick()
        await awaitSpeakCount(player, 1)

        XCTAssertEqual(player.spoken, ["Partial answer."], "a partial batch must speak, not wait for .complete")
        await awaitAckCount(backend, 1)
        let acked = await backend.acked
        XCTAssertEqual(acked, ["r1"], "and be acknowledged")
    }

    /// Repeated server delivery of one id: one queue entry, one speak, one ACK.
    func testRepeatedServerDeliveryOfOneReplySpeaksAndAcksOnce() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "Only once.")])

        await vm.recoverPendingReplies()
        // The server keeps offering the same id on the next fetch.
        await vm.recoverPendingReplies()
        await vm.recoverPendingReplies()

        await awaitAckCount(backend, 1)

        XCTAssertEqual(player.spoken, ["Only once."], "one speak")
        let acked = await backend.acked
        XCTAssertEqual(acked, ["r1"], "one ACK")
        XCTAssertEqual(vm.replies.count, 1, "one local copy")
    }

    /// BLOCKER 2 of the rebuild: muting must clear the audio backlog, so a
    /// later arrival cannot pull an old queued entry and autoplay it.
    func testUnmutingAfterAQueuedBacklogOnlySpeaksTheNewReply() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "First."), reply("r2", "Second.")])
        await vm.recoverPendingReplies()
        XCTAssertEqual(player.spoken, ["First."], "r1 speaking, r2 queued")

        vm.speakReplies = false          // stops r1, must drop queued r2
        vm.speakReplies = true           // re-enable: must stay quiet
        XCTAssertEqual(player.spoken, ["First."], "unmuting must not replay the backlog")

        await backend.setReplies([reply("r1", "First."), reply("r2", "Second."), reply("r3", "Third.")])
        await vm.recoverPendingReplies()

        XCTAssertEqual(player.spoken, ["First.", "Third."], "only the new reply may speak")
    }

    /// B1: an ACK that FAILS must be retried, and must not strand the reply.
    ///
    /// Marking an id acknowledged when the request was merely sent made one
    /// transient failure permanent: repeat delivery is deduped upstream, so the
    /// id is never offered again.
    func testAFailedAcknowledgementIsRetriedOnTheNextRecovery() async throws {
        let backend = FlakyAckBackend(failuresBeforeSuccess: 1)
        await backend.setSessions([claudeSession()])
        let player = FakePlayer()
        let vm = VoicePanelViewModel(
            apiClient: backend,
            speechClient: VoicePanelViewModelLifecycleTests.StubSpeech(),
            speechPlayer: player
        )
        await vm.refreshSessions()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "Answer.")])

        // First pass: the reply is spoken, but the ACK fails.
        await vm.recoverPendingReplies()
        await awaitFlakyAttempts(backend, 1)
        let confirmedAfterFirst = await backend.acked
        XCTAssertTrue(confirmedAfterFirst.isEmpty, "the first ACK failed")

        // A later recovery ingests nothing new but must still retry the ACK.
        await vm.recoverPendingReplies()
        await awaitFlakyAckCount(backend, 1)

        let acked = await backend.acked
        XCTAssertEqual(acked, ["r1"], "one confirmed ACK after the retry")
        XCTAssertEqual(player.spoken, ["Answer."], "and the audio still started exactly once")
    }

    /// A reply arriving while ALREADY muted must not linger as queued audio.
    ///
    /// The toggle-edge clear only runs on the mute transition. A reply that
    /// lands afterwards stayed queued, so unmuting was quiet until the NEXT
    /// arrival popped the stale entry — backlog autoplay by another route.
    func testAReplyArrivingWhileAlreadyMutedNeverSpeaksLater() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = false            // muted BEFORE anything arrives

        await backend.setReplies([reply("r1", "Arrived while muted.")])
        await vm.recoverPendingReplies()
        XCTAssertEqual(player.speakCount, 0, "muted: nothing speaks")
        XCTAssertEqual(vm.replies.count, 1, "but the reply is kept")

        vm.speakReplies = true             // unmute: must stay quiet
        XCTAssertEqual(player.speakCount, 0, "unmuting must not replay r1")

        await backend.setReplies([
            reply("r1", "Arrived while muted."),
            reply("r2", "New reply."),
        ])
        await vm.recoverPendingReplies()
        await awaitSpeakCount(player, 1)

        XCTAssertEqual(player.spoken, ["New reply."], "only the new reply may speak")
    }

    /// Dismissing a reply with NO ACK in flight must still produce exactly one
    /// request, even if a recovery pass runs concurrently.
    func testDismissWithNoAckInFlightDoesNotDoubleAcknowledge() async throws {
        let backend = GatedAckBackend()
        await backend.setSessions([claudeSession()])
        let player = FakePlayer()
        let vm = VoicePanelViewModel(
            apiClient: backend,
            speechClient: VoicePanelViewModelLifecycleTests.StubSpeech(),
            speechPlayer: player
        )
        await vm.refreshSessions()
        vm.speakReplies = true

        // Deferred behind a live mic: delivered and visible, but never spoken,
        // so no ACK is in flight for it.
        vm.startRecording()
        await backend.setReplies([reply("r1", "Deferred.")])
        await vm.recoverPendingReplies()
        XCTAssertEqual(player.speakCount, 0, "the mic is open")
        XCTAssertEqual(vm.replies.count, 1)

        vm.dismissReply(reply("r1", "Deferred."))

        // A recovery pass races the dismissal's ACK.
        await vm.recoverPendingReplies()

        let started = expectation(description: "one ACK attempt")
        await backend.whenAttemptStarted(atLeast: 1) { started.fulfill() }
        await fulfillment(of: [started], timeout: 3)

        await backend.release(succeed: true)
        await vm.ackTaskForTesting?.value

        let attempts = await backend.attempts
        XCTAssertEqual(attempts, ["r1"], "exactly one request, not two")
        XCTAssertTrue(vm.replies.isEmpty)
    }

    /// N3: dismissing a reply while its ACK is IN FLIGHT, and that ACK then
    /// failing, must leave the obligation retryable — without the reply ever
    /// reappearing or speaking again.
    ///
    /// Treating in-flight as success meant the server kept the reply while the
    /// queue believed it settled.
    func testDismissDuringAnInFlightAckThatFailsIsRetriedWithoutRedisplay() async throws {
        let backend = GatedAckBackend()
        await backend.setSessions([claudeSession()])
        let player = FakePlayer()
        let vm = VoicePanelViewModel(
            apiClient: backend,
            speechClient: VoicePanelViewModelLifecycleTests.StubSpeech(),
            speechPlayer: player
        )
        await vm.refreshSessions()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "Answer.")])

        // r1 arrives, speaks, and ACK #1 begins and freezes.
        await vm.recoverPendingReplies()
        await awaitSpeakCount(player, 1)
        let started = expectation(description: "ACK #1 in flight")
        await backend.whenAttemptStarted(atLeast: 1) { started.fulfill() }
        await fulfillment(of: [started], timeout: 3)

        // Dismiss while that request is genuinely in flight.
        vm.dismissReply(reply("r1", "Answer."))
        XCTAssertTrue(vm.replies.isEmpty, "dismissed immediately")

        // ACK #1 fails. Await the orchestration boundary rather than guessing.
        await backend.release(succeed: false)
        await vm.ackTaskForTesting?.value

        let ackedAfterFailure = await backend.acked
        XCTAssertTrue(ackedAfterFailure.isEmpty, "the failed ACK is not confirmed")
        XCTAssertTrue(vm.replies.isEmpty, "a failed ACK must not resurrect the reply")

        // The server still holds r1 and offers it again.
        await vm.recoverPendingReplies()
        let retried = expectation(description: "ACK #2 in flight")
        await backend.whenAttemptStarted(atLeast: 2) { retried.fulfill() }
        await fulfillment(of: [retried], timeout: 3)

        await backend.release(succeed: true)
        await vm.ackTaskForTesting?.value

        let attempts = await backend.attempts
        let acked = await backend.acked
        XCTAssertEqual(attempts, ["r1", "r1"], "two attempts")
        XCTAssertEqual(acked, ["r1"], "one confirmed ACK")
        XCTAssertEqual(player.speakCount, 1, "never spoken a second time")
        XCTAssertTrue(vm.replies.isEmpty, "and never redisplayed")
    }

    /// Recording over a reply must NOT replay it when recording stops.
    ///
    /// Observed by Roger in the manual audio gate: the reply restarted from the
    /// beginning every single time, because interrupt requeued it at the front.
    func testInterruptingPlaybackDoesNotReplayOnStop() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "Interrupted.")])
        await vm.recoverPendingReplies()
        await awaitSpeakCount(player, 1)

        vm.startRecording()
        vm.stopRecording()
        // Wait for the mic to actually come down: stopRecording() returns while
        // an async Task is still draining, and that Task is what would resume
        // playback. Asserting before it runs proves nothing.
        await awaitStateLeaves(vm, .recording)
        await settle()

        XCTAssertEqual(player.speakCount, 1, "stopping a recording must not restart the reply")
    }

    /// Recording PAUSES the reply rather than dropping it, so stopping the mic
    /// leaves it held at position — and RESUME, not replay, is what continues
    /// it. Nothing resumes on its own.
    func testAPausedReplyResumesOnRequestFromWhereItStopped() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "Interrupted.")])
        await vm.recoverPendingReplies()
        await awaitSpeakCount(player, 1)

        vm.startRecording()
        XCTAssertEqual(player.pauseCount, 1, "opening the mic pauses")
        vm.stopRecording()
        await awaitStateLeaves(vm, .recording)

        XCTAssertEqual(vm.replayableReplies.map(\.id), ["r1"], "retained")
        XCTAssertEqual(player.speakCount, 1, "stopping the mic does not resume on its own")
        XCTAssertTrue(vm.playback?.isPaused == true, "still held at position")

        vm.resumePlayback()

        XCTAssertFalse(vm.playback?.isPaused == true, "continues from where it stopped")
        XCTAssertEqual(player.speakCount, 1, "resume continues, it does not re-speak")
    }

    /// Retention is bounded and holds every reply received, spoken or not.
    func testRetainedHistoryKeepsTheLastFiveIncludingUnspokenOnes() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = false          // muted: nothing speaks, all retained

        var batch: [VoiceReply] = []
        for i in 1...7 {
            batch.append(reply("r\(i)", "Reply \(i)."))
            await backend.setReplies(batch)
            await vm.recoverPendingReplies()
        }

        XCTAssertEqual(player.speakCount, 0, "muted throughout")
        XCTAssertEqual(
            vm.replayableReplies.map(\.id), ["r7", "r6", "r5", "r4", "r3"],
            "the last five, newest first, including replies that were never spoken"
        )

        // Replay is audio, so the mute toggle gates it like any other playback.
        vm.replay(reply("r5", "Reply 5."))
        await settle()
        XCTAssertEqual(player.speakCount, 0, "replay must stay silent while muted")

        // Unmuting does not autoplay the backlog, but replay now works.
        vm.speakReplies = true
        await settle()
        XCTAssertEqual(player.speakCount, 0, "unmuting must not autoplay")

        vm.replay(reply("r5", "Reply 5."))
        await awaitSpeakCount(player, 1)
        XCTAssertEqual(player.spoken, ["Reply 5."], "replay works once unmuted")
    }

    // MARK: - Mute button

    /// The Mute button toggles `speakReplies`. These cover what the button
    /// promises — "stop all spoken replies" — from the state it is pressed in.

    /// Pressed mid-utterance, it must silence what is speaking right now. That
    /// is the moment the button exists for.
    func testMutingMidUtteranceStopsTheCurrentReply() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "Talking.")])
        await vm.recoverPendingReplies()
        await awaitSpeakCount(player, 1)
        XCTAssertEqual(vm.state, .playing)

        vm.toggleMute()                     // the button's action
        await settle()

        XCTAssertEqual(player.stopCount, 1, "the synthesizer was stopped")
        XCTAssertNotEqual(vm.state, .playing, "playback state cleared")
    }

    /// Muted, a newly arriving reply must not speak — but must still arrive.
    func testAReplyArrivingWhileMutedIsKeptButSilent() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = false

        await backend.setReplies([reply("r1", "Silent arrival.")])
        await vm.recoverPendingReplies()
        await settle()

        XCTAssertEqual(player.speakCount, 0, "nothing spoken while muted")
        XCTAssertEqual(vm.replayableReplies.map(\.id), ["r1"], "but the reply is retained")
    }

    /// Pressed while replies are QUEUED — the state that exercises the mute
    /// branch's backlog handling. Setting the flag before anything arrives
    /// leaves `clearPending()` and the unmute path unexercised.
    func testMutingWithAQueuedBacklogSilencesItButKeepsIt() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        // Two replies: r1 speaks, r2 waits behind it.
        await backend.setReplies([reply("r1", "First."), reply("r2", "Second.")])
        await vm.recoverPendingReplies()
        await awaitSpeakCount(player, 1)

        vm.toggleMute()                     // mute with r2 still queued
        await settle()
        XCTAssertEqual(player.speakCount, 1, "the queued successor never spoke")

        vm.toggleMute()                     // unmute
        await settle()
        XCTAssertEqual(player.speakCount, 1, "unmuting must not release the backlog")

        // Both are still retained and replayable — muting drops the audio
        // queue, not the history.
        XCTAssertEqual(vm.replayableReplies.map(\.id), ["r2", "r1"], "both retained, newest first")
    }

    /// Unmuting must not dump the backlog. The button restores future speech,
    /// it does not play what was missed.
    func testUnmutingDoesNotAutoplayWhatArrivedWhileMuted() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = false
        await backend.setReplies([reply("r1", "Missed."), reply("r2", "Also missed.")])
        await vm.recoverPendingReplies()
        await settle()
        XCTAssertEqual(player.speakCount, 0)

        vm.toggleMute()                     // unmute
        await settle()

        XCTAssertEqual(player.speakCount, 0, "unmuting is not a play button")
    }

    /// Toggling back on must leave speech working for the NEXT reply —
    /// otherwise mute would be a one-way trip.
    func testAReplyArrivingAfterUnmutingSpeaks() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = false
        await backend.setReplies([reply("r1", "Missed.")])
        await vm.recoverPendingReplies()
        await settle()

        vm.toggleMute()
        await backend.setReplies([reply("r1", "Missed."), reply("r2", "Heard.")])
        await vm.recoverPendingReplies()

        await awaitSpeakCount(player, 1)
        XCTAssertEqual(player.spoken, ["Heard."], "only the new reply speaks")
    }

    /// The unmute edge must not release a backlog that accumulated while muted.
    ///
    /// Mutation note: adding `speakNextIfPossible()` to the unmute branch is an
    /// EQUIVALENT mutant — `handleSurfacedReplies` clears `pending` on a muted
    /// arrival, so the queue is empty at the unmute edge by construction and
    /// the added call can find nothing. Verified causally, not assumed:
    /// removing that arrival-clear makes the same mutant observable, and its
    /// removal alone is killed by 10 tests. The invariant is what is protected;
    /// the unmute branch is unreachable given it.
    ///
    /// Distinct from `testUnmutingDoesNotAutoplayWhatArrivedWhileMuted`: there
    /// the mute toggle had already cleared `pending`, so an autoplay added to
    /// the unmute branch had nothing to pull and the mutant survived. Here the
    /// reply arrives with the app ALREADY muted, so anything left queued is
    /// live ammunition for the unmute edge.
    func testUnmutingReleasesNothingWhenTheReplyArrivedAlreadyMuted() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = false                 // already muted BEFORE arrival

        await backend.setReplies([reply("r1", "Arrived muted.")])
        await vm.recoverPendingReplies()
        await settle()
        XCTAssertEqual(player.speakCount, 0, "silent on arrival")

        vm.toggleMute()                         // unmute
        await settle()

        XCTAssertEqual(player.speakCount, 0, "unmuting must not release the backlog")
    }

    /// `isMuted` is what the button renders from, so it must track the flag.
    func testIsMutedReflectsTheToggle() async throws {
        let (vm, _, _) = await makeViewModel()
        vm.speakReplies = true

        XCTAssertFalse(vm.isMuted, "speaking: shows the speaker icon")
        vm.toggleMute()
        XCTAssertTrue(vm.isMuted, "muted: shows the slashed icon")
        vm.toggleMute()
        XCTAssertFalse(vm.isMuted, "and back")
    }

    /// The choice survives a relaunch, so the button is not re-armed every
    /// time the app starts.
    func testTheMuteChoiceIsPersisted() async throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defaults.removePersistentDomain(forName: suite)
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }

        let backend = VoicePanelViewModelLifecycleTests.RecordingBackend()
        let first = VoicePanelViewModel(
            apiClient: backend,
            speechClient: VoicePanelViewModelLifecycleTests.StubSpeech(),
            speechPlayer: FakePlayer(),
            defaults: defaults
        )
        await MainActor.run { first.speakReplies = false }

        let second = VoicePanelViewModel(
            apiClient: backend,
            speechClient: VoicePanelViewModelLifecycleTests.StubSpeech(),
            speechPlayer: FakePlayer(),
            defaults: defaults
        )
        let restored = await MainActor.run { second.speakReplies }
        XCTAssertFalse(restored, "mute survives a relaunch")
    }

    /// Wait for a playback completion to REACH its generation check.
    ///
    /// Check-then-register against a witness the production code fires at the
    /// evaluation point. Awaiting a separately-created Task (the old
    /// `settle()`) proved only that some task ran, with no ordering relation to
    /// the callback — which let a guard-removal mutant survive.
    private func awaitCompletionEvaluated(
        _ vm: VoicePanelViewModel,
        source: String,
        during body: () -> Void
    ) async -> Bool {
        let met = expectation(description: "\(source) completion evaluated")
        var verdict = false
        vm.onPlaybackCompletionEvaluatedForTesting = { accepted, firedSource in
            guard firedSource == source else { return }
            verdict = accepted
            met.fulfill()
        }
        body()
        await fulfillment(of: [met], timeout: 3)
        vm.onPlaybackCompletionEvaluatedForTesting = nil
        return verdict
    }

    /// B5a: a stale completion from an AUTOMATIC utterance must not settle a
    /// replay that has since started.
    ///
    /// Kills the guard in `speakNextIfPossible`'s completion on its own: the
    /// held callback belongs to that closure.
    func testAStaleAutomaticCompletionDoesNotDisturbAReplay() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "Interrupted.")])
        await vm.recoverPendingReplies()
        await awaitSpeakCount(player, 1)

        // Hold the automatic utterance's completion, then interrupt.
        // Explicit stop (not the mic) is what DISCARDS, and what leaves a
        // stale completion behind. Recording only pauses now.
        player.deferStopCallback = true
        vm.stopSpeaking()
        XCTAssertTrue(player.hasHeldCallback, "the automatic completion was captured")
        XCTAssertEqual(player.spoken, ["Interrupted."], "stopping alone must not replay")

        // Start a replay, so the held completion is now stale.
        vm.replay(reply("r1", "Interrupted."))
        await awaitSpeakCount(player, 2)

        // Queue a successor: it is what the stale callback would wrongly start.
        await backend.setReplies([reply("r1", "Interrupted."), reply("r2", "Successor.")])
        await vm.recoverPendingReplies()

        let accepted = await awaitCompletionEvaluated(vm, source: "automatic") {
            player.deferStopCallback = false
            player.fireHeldCallback()
        }

        XCTAssertFalse(accepted, "the stale automatic completion must be rejected")
        XCTAssertEqual(
            player.spoken, ["Interrupted.", "Interrupted."],
            "it must not start the successor over the replay"
        )
        XCTAssertEqual(vm.state, .playing, "the replay is still current")
    }

    /// B5b: a stale completion from a REPLAY must not settle newer playback.
    ///
    /// Kills the guard in `replay`'s completion on its own: the held callback
    /// belongs to that closure.
    func testAStaleReplayCompletionDoesNotDisturbNewerPlayback() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "First.")])
        await vm.recoverPendingReplies()
        await awaitSpeakCount(player, 1)
        vm.stopSpeaking()

        // Start a replay, then hold ITS completion.
        vm.replay(reply("r1", "First."))
        await awaitSpeakCount(player, 2)
        player.deferStopCallback = true
        vm.stopSpeaking()
        XCTAssertTrue(player.hasHeldCallback, "the replay completion was captured")

        // Newer playback supersedes it.
        vm.replay(reply("r1", "First."))
        await awaitSpeakCount(player, 3)

        await backend.setReplies([reply("r1", "First."), reply("r2", "Successor.")])
        await vm.recoverPendingReplies()

        let accepted = await awaitCompletionEvaluated(vm, source: "replay") {
            player.deferStopCallback = false
            player.fireHeldCallback()
        }

        XCTAssertFalse(accepted, "the stale replay completion must be rejected")
        XCTAssertEqual(
            player.spoken, ["First.", "First.", "First."],
            "it must not start the successor over the newer replay"
        )
        XCTAssertEqual(vm.state, .playing, "the newer replay is still current")
    }

    func testDoesNotSpeakTheSameReplyTwice() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "Only once.")])

        await vm.recoverPendingReplies()
        await vm.recoverPendingReplies()

        XCTAssertEqual(player.spoken, ["Only once."], "a re-poll must not repeat a reply")
    }

    /// Playback must RESTORE the composer phase, not force .sent — a reply
    /// arriving mid-review must not drop the user out of their transcript.
    func testFinishingPlaybackRestoresThePriorComposerState() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "Done.")])
        await vm.recoverPendingReplies()
        XCTAssertEqual(vm.state, .playing)

        player.finishSpeaking()
        await awaitStateSettled(vm)

        XCTAssertEqual(vm.state, .idle, "the pre-playback state must be restored")
    }

    func testPlaybackDoesNotDestroyTheReviewPhase() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        vm.transcript = "a draft the user is reviewing"
        vm.state = .review

        await backend.setReplies([reply("r1", "An answer.")])
        await vm.recoverPendingReplies()
        XCTAssertEqual(vm.state, .playing)

        player.finishSpeaking()
        await awaitStateSettled(vm)

        XCTAssertEqual(vm.state, .review, "the user's composer phase must survive playback")
        XCTAssertEqual(vm.transcript, "a draft the user is reviewing")
    }

    /// BLOCKER 1: a fetch with two replies must speak BOTH, in arrival order.
    func testSpeaksEveryReplyInArrivalOrder() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "First answer."), reply("r2", "Second answer.")])

        await vm.recoverPendingReplies()
        XCTAssertEqual(player.spoken, ["First answer."], "the first reply speaks immediately")

        player.finishSpeaking()
        await awaitSpeakCount(player, 2)

        XCTAssertEqual(player.spoken, ["First answer.", "Second answer."], "both, in order")
    }

    /// BLOCKER 1b: a reply arriving mid-playback queues rather than replacing.
    func testAReplyArrivingMidPlaybackWaitsItsTurn() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "First.")])
        await vm.recoverPendingReplies()
        XCTAssertEqual(player.spoken, ["First."])

        await backend.setReplies([reply("r1", "First."), reply("r2", "Second.")])
        await vm.recoverPendingReplies()
        XCTAssertEqual(player.spoken, ["First."], "must not interrupt the utterance in progress")

        player.finishSpeaking()
        await awaitSpeakCount(player, 2)
        XCTAssertEqual(player.spoken, ["First.", "Second."])
    }

    /// BLOCKER 3: delivered replies are ACKed by exact id, spoken or muted.
    func testAcknowledgesASpokenReply() async throws {
        let (vm, backend, _) = await makeViewModel()
        vm.speakReplies = true
        await backend.setReplies([reply("r1", "Answer.")])

        await vm.recoverPendingReplies()
        await awaitAckCount(backend, 1)

        let acked = await backend.acked
        XCTAssertEqual(acked, ["r1"])
    }

    func testAcknowledgesAMutedReplyWhileKeepingItVisible() async throws {
        let (vm, backend, _) = await makeViewModel()
        vm.speakReplies = false
        await backend.setReplies([reply("r1", "Answer.")])

        await vm.recoverPendingReplies()
        await awaitAckCount(backend, 1)

        let acked = await backend.acked
        XCTAssertEqual(acked, ["r1"], "muting suppresses audio, not delivery")
        XCTAssertEqual(vm.replies.count, 1, "and the reply stays visible")
    }

    /// BLOCKER 4: a reply deferred during recording must speak afterwards,
    /// not be discarded.
    func testADeferredReplySpeaksAfterRecordingStops() async throws {
        let (vm, backend, player) = await makeViewModel()
        vm.speakReplies = true
        vm.startRecording()

        await backend.setReplies([reply("r1", "Arrived mid-recording.")])
        await vm.recoverPendingReplies()
        XCTAssertTrue(player.spoken.isEmpty, "deferred while the mic is open")

        vm.stopRecording()
        await awaitSpeakCount(player, 1)

        XCTAssertEqual(player.spoken, ["Arrived mid-recording."], "deferred, not discarded")
    }

}
