import XCTest
@testable import KhefVoiceUI
import KhefVoiceCore

/// Exercises the REAL production entry point.
///
/// Every earlier version of these cases ran against a hand-written facade that
/// merely resembled `VoicePanelViewModel`. That is why a coordinator the view
/// model barely called could pass 23 tests while the Discard bug stayed live:
/// the suite never touched the object that ships. These construct the actual
/// view model with injected fakes, so a bypass in production wiring fails here.
/// A buffered signal channel.
///
/// `send()` never blocks and a signal sent with nobody waiting is KEPT, so the
/// "producer arrived before the observer registered" order cannot lose a
/// wakeup — the failure mode that made the previous gate scheduler-dependent.
/// `next()` is cancellation-aware, so a task cancelled while waiting unwinds
/// without a custom continuation protocol.
actor SignalChannel {
    private var buffered = 0
    /// Waiters are tokenized so cancelling ONE consumer cannot resume the
    /// others. Draining every waiter on cancellation meant a cancelled poll
    /// could spuriously release its own replacement — the same class of bug as
    /// the production races this harness exists to catch.
    private var waiters: [UInt64: CheckedContinuation<Void, Never>] = [:]
    private var nextToken: UInt64 = 0
    /// Test-only: fires once per parked waiter, so a test can know both
    /// consumers registered without polling `waiterCount` in a yield loop.
    private var onWaiterRegistered: (@Sendable () -> Void)?

    func setOnWaiterRegistered(_ handler: @escaping @Sendable () -> Void) {
        onWaiterRegistered = handler
    }

    /// Record a signal, waking the longest-waiting consumer if present.
    func send() {
        guard let token = waiters.keys.min() else {
            buffered += 1
            return
        }
        waiters.removeValue(forKey: token)?.resume()
    }

    /// Consume one signal, returning immediately if one is already buffered.
    func next() async {
        if buffered > 0 {
            buffered -= 1
            return
        }
        nextToken += 1
        let token = nextToken
        await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                if Task.isCancelled {
                    continuation.resume()
                } else {
                    waiters[token] = continuation
                    onWaiterRegistered?()
                }
            }
        } onCancel: {
            Task { await self.cancelWaiter(token) }
        }
    }

    /// Resume only the cancelled waiter.
    private func cancelWaiter(_ token: UInt64) {
        waiters.removeValue(forKey: token)?.resume()
    }

    /// Test seam: how many consumers are currently parked.
    var waiterCount: Int { waiters.count }
}

@MainActor
final class VoicePanelViewModelLifecycleTests: XCTestCase {

    // MARK: - Fakes

    /// Deterministic fake: every method can be frozen at its suspension point,
    /// and every observable effect is awaitable.
    ///
    /// Synchronization here is event-driven: gates freeze a call at its real
    /// suspension point, and effects are awaited rather than polled. Yield-count
    /// loops pass or fail on scheduler luck, which is how a vacuous refresh test
    /// slipped through — its fetch returned instantly, so the overlap it claimed
    /// to exercise never happened.
    actor RecordingBackend: VoiceBackend {
        private(set) var created: [String] = []
        private(set) var directSends: [String] = []
        private(set) var cancelled: [String] = []
        private(set) var acked: [String] = []
        private var sessions: [ActiveSession] = []
        private var queuedReplies: [VoiceReply] = []
        private var nextNumber = 0

        // Gates: freeze a call inside its await until the test releases it.
        private var fetchSessionsGate: CheckedContinuation<Void, Never>?
        private var gateFetchSessions = false

        /// Buffered signal that `fetchActiveSessions` has started.
        ///
        /// A SignalChannel keeps a signal sent with nobody waiting, so the
        /// fetch reaching the backend BEFORE the observer registers is a natural
        /// order rather than a lost wakeup. A bare continuation could only be
        /// resumed if an observer was already installed.
        private let fetchStartedSignal = SignalChannel()
        /// Fired immediately BEFORE the buffered signal is sent. Independent of
        /// SignalChannel, so a test can prove the producer ran while no
        /// consumer existed — without using scheduler slack to guess.
        private var onFetchStarted: (@Sendable () -> Void)?

        func setOnFetchStarted(_ handler: @escaping @Sendable () -> Void) {
            onFetchStarted = handler
        }

        // Effect waiters: resume when a specific effect has been observed.
        private var cancelWaiter: CheckedContinuation<Void, Never>?
        private var ackWaiter: CheckedContinuation<Void, Never>?

        func setSessions(_ value: [ActiveSession]) { sessions = value }
        func setReplies(_ value: [VoiceReply]) { queuedReplies = value }

        func enableSessionsGate() { gateFetchSessions = true }

        /// Consumes one "fetch started" signal. Returns immediately when the
        /// fetch already started, because the channel buffered the signal.
        func waitForSessionFetchStart() async {
            await fetchStartedSignal.next()
        }

        func releaseSessionsFetch() {
            gateFetchSessions = false
            fetchSessionsGate?.resume()
            fetchSessionsGate = nil
        }

        /// Suspends until at least one cancel has been recorded.
        func waitForCancel() async {
            if !cancelled.isEmpty { return }
            await withCheckedContinuation { continuation in
                cancelWaiter = continuation
            }
        }

        /// Suspends until at least one ack has been recorded.
        func waitForAck() async {
            if !acked.isEmpty { return }
            await withCheckedContinuation { continuation in
                ackWaiter = continuation
            }
        }

        func fetchActiveSessions() async throws -> [ActiveSession] {
            if gateFetchSessions {
                // Yield BEFORE parking, so an observer that registers later
                // still sees the signal.
                onFetchStarted?()
                await fetchStartedSignal.send()
                await withCheckedContinuation { continuation in
                    fetchSessionsGate = continuation
                }
            }
            return sessions
        }

        /// Which target each exchange was created for.
        ///
        /// Without this a test can only count how many labels changed, and a
        /// swapped-label bug passes: "exactly one stopped spinning" is true
        /// whether the right one stopped or the wrong one did.
        private(set) var exchangeTargets: [String: String] = [:]

        // Freeze exchange creation mid-flight, so a test can mutate view-model
        // state while a send is still running.
        private var exchangeGate: CheckedContinuation<Void, Never>?
        private var gateExchanges = false
        private let exchangeStarted = SignalChannel()

        func enableExchangeGate() { gateExchanges = true }

        func waitForExchangeStart() async { await exchangeStarted.next() }

        func releaseExchange() {
            gateExchanges = false
            exchangeGate?.resume()
            exchangeGate = nil
        }

        func createVoiceExchange(
            instanceID: String,
            targetSessionID: String,
            targetLabel: String?,
            content: String,
            senderLabel: String
        ) async throws -> VoiceExchangeRef {
            if gateExchanges {
                await exchangeStarted.send()
                await withCheckedContinuation { exchangeGate = $0 }
            }
            nextNumber += 1
            let id = "ex\(nextNumber)"
            created.append(id)
            exchangeTargets[id] = targetLabel ?? targetSessionID
            return VoiceExchangeRef(id: id)
        }

        /// Target ids whose delivery throws, so a test can produce a PARTIAL
        /// send — some targets succeed, one fails — through the real path.
        private var failingDirectTargets: Set<String> = []

        func failDirectSends(to targets: Set<String>) { failingDirectTargets = targets }

        struct DeliveryFailure: Error, LocalizedError {
            var errorDescription: String? { "delivery refused" }
        }

        func sendDirectMessage(transcript: String, to target: String, from sender: String) async throws {
            if failingDirectTargets.contains(target) { throw DeliveryFailure() }
            directSends.append(target)
        }

        func fetchVoiceReplies(instanceID: String) async throws -> [VoiceReply] { queuedReplies }

        private var ackCountWaiters: [(target: Int, fulfill: @Sendable () -> Void)] = []

        /// Check-then-register: fulfils immediately when already satisfied,
        /// otherwise the mutation that satisfies it notifies synchronously.
        func whenAckCount(atLeast target: Int, fulfill: @escaping @Sendable () -> Void) {
            if acked.count >= target { fulfill(); return }
            ackCountWaiters.append((target, fulfill))
        }

        func ackVoiceReply(instanceID: String, replyID: String) async throws {
            acked.append(replyID)
            ackWaiter?.resume()
            ackWaiter = nil
            let ready = ackCountWaiters.filter { acked.count >= $0.target }
            ackCountWaiters.removeAll { acked.count >= $0.target }
            for w in ready { w.fulfill() }
        }

        // Hold the DELETE open, so a test can assert what is true WHILE the
        // server-side release is in flight. Without this the call returns
        // before the cancellation task reaches its first suspension, and any
        // "during release" assertion is really testing the moment of entry.
        private var cancelGate: CheckedContinuation<Void, Never>?
        private var gateCancels = false
        private let cancelEntered = SignalChannel()

        func enableCancelGate() { gateCancels = true }

        /// Suspend until a cancellation has actually entered the backend.
        func waitForCancelEntry() async { await cancelEntered.next() }

        func releaseCancel() {
            gateCancels = false
            cancelGate?.resume()
            cancelGate = nil
        }

        func cancelVoiceExchange(exchangeID: String) async throws {
            cancelled.append(exchangeID)
            cancelWaiter?.resume()
            cancelWaiter = nil

            if gateCancels {
                await cancelEntered.send()
                await withCheckedContinuation { cancelGate = $0 }
            }
        }
    }

    /// No-op player so unit tests never construct AVSpeechSynthesizer.
    final class SilentPlayer: SpeechPlaying, @unchecked Sendable {
        var isSpeaking = false
        var isPaused = false
        var onProgress: ((Int) -> Void)?
        func speak(_ text: String, onFinish: @escaping @Sendable () -> Void) { onFinish() }
        func stop() { isPaused = false }
        @discardableResult func pause() -> Bool { isPaused = true; return true }
        @discardableResult func resume() -> Bool { isPaused = false; return true }
    }

    final class StubSpeech: SpeechRecognizing {
        func startRecording(
            onUpdate: @escaping (String) -> Void,
            onLevel: @escaping (Float) -> Void
        ) async throws {}
        func stopRecording() async throws -> String { "" }
        func insertBreak() {}
    }

    // MARK: - Helpers

    private func claudeSession(id: String = "s1", nickname: String = "minna") -> ActiveSession {
        ActiveSession(
            id: id,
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

    private func codexSession(
        id: String = "s2",
        nickname: String = "nonah",
        supportsVoiceReplies: Bool = false
    ) -> ActiveSession {
        ActiveSession(
            id: id,
            nickname: nickname,
            project: SessionProject(id: "p", name: "khef", handle: "khef", displayName: "khef"),
            assistant: SessionAssistant(id: "a", handle: "codex-cli", name: "Codex CLI"),
            status: "active",
            terminalSessionID: nil,
            capabilities: supportsVoiceReplies
                ? SessionCapabilities(
                    voiceReply: VoiceReplyCapability(version: 1, signal: "prompt-stop-hooks")
                )
                : nil
        )
    }

    /// Two buffered channels: the loop announces PARKED, the test releases a TICK.
    ///
    /// `SignalChannel.next()` is cancellation-aware, so the production poll task
    /// being cancelled while parked here unwinds on its own — no custom
    /// continuation-cancellation protocol, which is where the previous version
    /// leaked suspended tasks. Buffering means neither side can miss the other's
    /// signal by arriving first.
    actor PollTicker {
        private let parkedSignal = SignalChannel()
        private let tickSignal = SignalChannel()

        /// Passed to the view model as its between-polls wait.
        func wait() async {
            await parkedSignal.send()
            await tickSignal.next()
        }

        /// Suspend until the poll loop has parked at least once.
        func waitUntilParked() async {
            await parkedSignal.next()
        }

        /// Release exactly one poll cycle.
        func tick() async {
            await tickSignal.send()
        }
    }

    private func makeViewModel(
        sessions: [ActiveSession]
    ) async -> (VoicePanelViewModel, RecordingBackend, PollTicker) {
        let backend = RecordingBackend()
        await backend.setSessions(sessions)
        let ticker = PollTicker()
        let viewModel = VoicePanelViewModel(
            apiClient: backend,
            speechClient: StubSpeech(),
            speechPlayer: SilentPlayer(),
            waitBetweenPolls: { await ticker.wait() }
        )
        await viewModel.refreshSessions()
        return (viewModel, backend, ticker)
    }

    /// Deterministic: `send()` retains its task, so this awaits actual
    /// completion rather than polling `isSendInFlight` with yields.
    private func sendAndAwaitCompletion(_ viewModel: VoicePanelViewModel) async {
        viewModel.send()
        await viewModel.sendTask?.value
    }

    // MARK: - Transport routing, through production

    func testSendToClaudeTargetCreatesAnExchangeAndEntersAwaiting() async throws {
        let (viewModel, backend, _) = await makeViewModel(sessions: [claudeSession()])
        viewModel.selectedTargets = ["minna"]
        viewModel.transcript = "what is the status"

        await sendAndAwaitCompletion(viewModel)

        let created = await backend.created
        XCTAssertEqual(created, ["ex1"])
        // "Sent" shows first for a moment; the exchange and poll are already
        // live behind it.
        XCTAssertEqual(viewModel.state, .sent)
    }

    func testSendToCodexWithoutCapabilityUsesDictationAndDoesNotAwait() async throws {
        let (viewModel, backend, _) = await makeViewModel(sessions: [codexSession()])
        viewModel.selectedTargets = ["nonah"]
        viewModel.transcript = "just a note"

        await sendAndAwaitCompletion(viewModel)

        let created = await backend.created
        let direct = await backend.directSends
        XCTAssertTrue(created.isEmpty, "a target without the live capability must not create an exchange")
        XCTAssertEqual(direct, ["s2"])
        XCTAssertEqual(viewModel.state, .sent, "nothing can reply, so there is no wait")
    }

    func testSendToCapableCodexTargetCreatesAnExchange() async throws {
        let target = codexSession(supportsVoiceReplies: true)
        let (viewModel, backend, _) = await makeViewModel(sessions: [target])
        viewModel.selectedTargets = ["nonah"]
        viewModel.transcript = "answer out loud"

        await sendAndAwaitCompletion(viewModel)

        let created = await backend.created
        let direct = await backend.directSends
        XCTAssertEqual(created, ["ex1"])
        XCTAssertTrue(direct.isEmpty)
        XCTAssertEqual(viewModel.state, .sent)
    }

    // MARK: - The Discard regression, through production

    /// The bug this whole restructure exists for.
    ///
    /// `resetComposer` is what the Discard button calls. It must release the
    /// exchange the send created — not merely clear presentation state and leave
    /// the reservation alive server-side.
    func testDiscardAfterSendReleasesTheExchange() async throws {
        let (viewModel, backend, _) = await makeViewModel(sessions: [claudeSession()])
        viewModel.selectedTargets = ["minna"]
        viewModel.transcript = "hello"

        await sendAndAwaitCompletion(viewModel)
        let created = await backend.created
        XCTAssertEqual(created, ["ex1"])

        viewModel.resetComposer()

        // Deterministic: resumes when the cancel actually reaches the backend.
        await backend.waitForCancel()

        let cancelled = await backend.cancelled
        XCTAssertEqual(
            cancelled, ["ex1"],
            "Discard must release the exchange — if this is empty, resetComposer is bypassing the coordinator"
        )
        XCTAssertEqual(viewModel.state, .idle)
    }

    // MARK: - Guards, through production

    func testSecondSendWhileAwaitingDoesNotCreateAnotherExchange() async throws {
        let (viewModel, backend, _) = await makeViewModel(sessions: [claudeSession()])
        viewModel.selectedTargets = ["minna"]
        viewModel.transcript = "first"

        await sendAndAwaitCompletion(viewModel)

        viewModel.transcript = "second"
        await sendAndAwaitCompletion(viewModel)

        let created = await backend.created
        XCTAssertEqual(created, ["ex1"], "a second send must be refused while a wait is in flight")
    }

    /// `isSendInFlight` must be specific to send creation.
    ///
    /// Gating the recorder on the broader `isBusy` disabled the mic during every
    /// 10s background session refresh — trading a rare race for breaking the
    /// app's primary function.
    func testRecordingIsAllowedDuringASessionRefresh() async throws {
        let (viewModel, backend, _) = await makeViewModel(sessions: [claudeSession()])

        // Freeze the refresh INSIDE its fetch. The earlier version of this test
        // let the fetch return immediately, so isBusy could be cleared before
        // startRecording ran — it asserted nothing.
        await backend.enableSessionsGate()
        let refresh = Task { await viewModel.refreshSessions() }
        await backend.waitForSessionFetchStart()

        XCTAssertTrue(viewModel.isBusy, "the refresh must actually be in flight")

        viewModel.startRecording()

        await backend.releaseSessionsFetch()
        await refresh.value

        XCTAssertEqual(
            viewModel.state, .recording,
            "a background refresh must not block the recorder"
        )
    }

    /// The gate must survive the fetch arriving BEFORE the observer registers.
    ///
    /// Without a pending-arrival flag the signal is lost: the fetch resumes
    /// nothing, parks, and the later observer installs a continuation nobody
    /// resumes. It is scheduler-dependent, so this exercises the losing order
    /// deliberately rather than hoping to hit it.
    func testSessionGateSurvivesArrivalBeforeObserverRegisters() async throws {
        let (viewModel, backend, _) = await makeViewModel(sessions: [claudeSession()])

        await backend.enableSessionsGate()

        // Start the refresh and let it reach the backend and park BEFORE any
        // observer registers. `await refreshStarted.value` returns only after
        // refreshSessions has been entered, so by the time we observe below the
        // signal has already been sent with nobody listening — the exact order
        // that lost a wakeup before. A buffered channel keeps it.
        // Independent ordering witness: fires inside fetchActiveSessions right
        // before the buffered signal is sent. Awaiting it proves the producer
        // ran while NO SignalChannel consumer existed — the losing order — with
        // no reliance on scheduler slack.
        let producerRan = expectation(description: "fetchActiveSessions reached the signal")
        await backend.setOnFetchStarted { producerRan.fulfill() }

        let refresh = Task { await viewModel.refreshSessions() }
        await fulfillment(of: [producerRan], timeout: 3)

        // Only now does a consumer register. It must return from the buffered
        // signal. Watchdog timeout only: real time is used solely so a mutation
        // that loses unobserved buffering fails promptly instead of hanging.
        let observed = expectation(description: "buffered fetch-start signal is consumed")
        Task {
            await backend.waitForSessionFetchStart()
            observed.fulfill()
        }
        await fulfillment(of: [observed], timeout: 3)

        await backend.releaseSessionsFetch()
        await refresh.value
        XCTAssertFalse(viewModel.isBusy, "the refresh must complete")
    }

    /// Cancelling an in-flight wait must actually unwind the parked poll task.
    ///
    /// Observes the real property rather than ticker internals: capture the
    /// production poll task while it is suspended in its waiter, call Discard,
    /// and require the task to finish. With a non-cancellation-aware wait the
    /// task stays suspended forever and this times out.
    func testDiscardUnwindsTheParkedPollTask() async throws {
        let (viewModel, backend, ticker) = await makeViewModel(sessions: [claudeSession()])
        viewModel.selectedTargets = ["minna"]
        viewModel.transcript = "hello"

        await sendAndAwaitCompletion(viewModel)
        await ticker.waitUntilParked()

        let pollTask = viewModel.replyPollTaskForTesting
        XCTAssertNotNil(pollTask, "the poll must be running to test its cancellation")

        viewModel.resetComposer()

        // Watchdog only: real time is used solely so a broken mutation fails
        // promptly instead of hanging the suite.
        let finished = expectation(description: "parked poll task unwinds")
        Task {
            await pollTask?.value
            finished.fulfill()
        }
        await fulfillment(of: [finished], timeout: 3)

        // The whole abandonment path settles, not just the task.
        await backend.waitForCancel()
        let cancelled = await backend.cancelled
        XCTAssertEqual(cancelled, ["ex1"])
    }

    // MARK: - Replies, through production

    func testReplyArrivingCompletesTheWaitAndSurfacesTheReply() async throws {
        let (viewModel, backend, ticker) = await makeViewModel(sessions: [claudeSession()])
        viewModel.selectedTargets = ["minna"]
        viewModel.transcript = "hello"

        await sendAndAwaitCompletion(viewModel)

        await backend.setReplies([
            VoiceReply(
                id: "r1",
                exchangeID: "ex1",
                targetSessionID: "s1",
                targetLabel: "minna",
                content: "the answer",
                createdAt: nil
            )
        ])

        // Wait for the poll to park, release one cycle, then await the poll
        // task: that cycle ends the poll because the reply completes the wait.
        await ticker.waitUntilParked()
        await ticker.tick()
        await viewModel.replyPollTaskForTesting?.value

        XCTAssertEqual(viewModel.replies.map(\.content), ["the answer"])
        // The silent player completes synchronously, so playback has already
        // settled by the time this runs.
        XCTAssertEqual(viewModel.state, .sent)
    }

    func testDismissingAReplyAcksItByID() async throws {
        let (viewModel, backend, _) = await makeViewModel(sessions: [claudeSession()])
        let reply = VoiceReply(
            id: "r1",
            exchangeID: "ex1",
            targetSessionID: "s1",
            targetLabel: "minna",
            content: "the answer",
            createdAt: nil
        )
        await backend.setReplies([reply])
        await viewModel.recoverPendingReplies()
        XCTAssertEqual(viewModel.replies.count, 1)

        viewModel.dismissReply(reply)

        await backend.waitForAck()

        let acked = await backend.acked
        XCTAssertEqual(acked, ["r1"])
        XCTAssertTrue(viewModel.replies.isEmpty)
    }

    /// Recovery surfaces a reply and acknowledges it once the silent test
    /// player accepts playback.
    func testRecoverySurfacesAndAcknowledgesReply() async throws {
        let (viewModel, backend, _) = await makeViewModel(sessions: [claudeSession()])
        await backend.setReplies([
            VoiceReply(
                id: "r1",
                exchangeID: "ex-previous-launch",
                targetSessionID: "s1",
                targetLabel: "minna",
                content: "from before",
                createdAt: nil
            )
        ])

        await viewModel.recoverPendingReplies()
        await backend.waitForAck()

        XCTAssertEqual(viewModel.replies.count, 1, "a reply from a previous launch must surface")
        let acked = await backend.acked
        XCTAssertEqual(acked, ["r1"], "delivery through recovery must ACK the exact reply")
    }

    func testIdleRecoverySpeaksAndAcknowledgesDirectReplyExactlyOnce() async throws {
        let (viewModel, backend, _) = await makeViewModel(sessions: [claudeSession()])
        await backend.setReplies([
            VoiceReply(
                id: "direct-1",
                exchangeID: nil,
                targetSessionID: "s1",
                targetLabel: "nonah",
                content: "an unprompted reply",
                createdAt: nil
            )
        ])

        await viewModel.recoverPendingReplies()
        await backend.waitForAck()
        // The fake backend deliberately keeps returning the same item. A second
        // recovery therefore proves app-level dedupe and ACK idempotence rather
        // than relying on the server having removed it.
        await viewModel.recoverPendingReplies()

        XCTAssertEqual(viewModel.replies.map(\.id), ["direct-1"])
        let acked = await backend.acked
        XCTAssertEqual(acked, ["direct-1"])
    }

    func testDirectAndExchangeRepliesKeepArrivalOrderWithoutDirectClearingTheWait() async throws {
        let (viewModel, backend, ticker) = await makeViewModel(sessions: [claudeSession()])
        viewModel.selectedTargets = ["minna"]
        viewModel.transcript = "question"
        await sendAndAwaitCompletion(viewModel)

        await backend.setReplies([
            VoiceReply(
                id: "direct-first", exchangeID: nil, targetSessionID: "other",
                targetLabel: "nonah", content: "direct", createdAt: nil
            ),
            VoiceReply(
                id: "exchange-second", exchangeID: "ex1", targetSessionID: "s1",
                targetLabel: "minna", content: "answer", createdAt: nil
            ),
        ])

        await ticker.waitUntilParked()
        await ticker.tick()
        await viewModel.replyPollTaskForTesting?.value

        XCTAssertEqual(viewModel.replies.map(\.id), ["direct-first", "exchange-second"])
        XCTAssertTrue(viewModel.awaitingTargetLabels.isEmpty)
    }
}
