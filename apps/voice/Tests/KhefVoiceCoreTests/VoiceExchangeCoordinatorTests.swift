import XCTest
@testable import KhefVoiceCore

/// Exercises the real lifecycle against a fake backend.
///
/// These exist because `Discard` orphaned an in-flight wait and a policy-only
/// suite could not see it: the bug was a caller skipping the path, not the path
/// being wrong.
final class VoiceExchangeCoordinatorTests: XCTestCase {

    struct BackendFailure: Error {}

    actor FailingBackend: VoiceBackend {
        let failingTargetID: String
        init(failingTargetID: String) { self.failingTargetID = failingTargetID }

        func fetchActiveSessions() async throws -> [ActiveSession] { [] }
        func createVoiceExchange(instanceID: String, targetSessionID: String, targetLabel: String?, content: String, senderLabel: String) async throws -> VoiceExchangeRef {
            if targetSessionID == failingTargetID { throw BackendFailure() }
            return VoiceExchangeRef(id: "ex1")
        }
        func sendDirectMessage(transcript: String, to target: String, from sender: String) async throws {
            if target == failingTargetID { throw BackendFailure() }
        }
        func fetchVoiceReplies(instanceID: String) async throws -> [VoiceReply] { [] }
        func ackVoiceReply(instanceID: String, replyID: String) async throws {}
        func cancelVoiceExchange(exchangeID: String) async throws {}
    }

    actor FakeBackend: VoiceBackend {
        var created: [String] = []
        var directSends: [String] = []
        var cancelled: [String] = []
        var acked: [String] = []
        private var queuedReplies: [VoiceReply] = []
        private var nextExchangeNumber = 0

        func setReplies(_ replies: [VoiceReply]) { queuedReplies = replies }

        func fetchActiveSessions() async throws -> [ActiveSession] { [] }

        func createVoiceExchange(
            instanceID: String,
            targetSessionID: String,
            targetLabel: String?,
            content: String,
            senderLabel: String
        ) async throws -> VoiceExchangeRef {
            nextExchangeNumber += 1
            let id = "ex\(nextExchangeNumber)"
            created.append(id)
            return VoiceExchangeRef(id: id)
        }

        func sendDirectMessage(transcript: String, to target: String, from sender: String) async throws {
            directSends.append(target)
        }

        func fetchVoiceReplies(instanceID: String) async throws -> [VoiceReply] { queuedReplies }
        func ackVoiceReply(instanceID: String, replyID: String) async throws { acked.append(replyID) }
        func cancelVoiceExchange(exchangeID: String) async throws { cancelled.append(exchangeID) }
    }

    /// A settable clock. Expiry is per exchange now, so the coordinator reads
    /// time itself rather than trusting an `elapsed` the caller computed for
    /// the whole map.
    final class Clock: @unchecked Sendable {
        var now = Date(timeIntervalSince1970: 1_000_000)
    }

    private func makeCoordinator() -> (VoiceExchangeCoordinator, FakeBackend) {
        let (coordinator, backend, _) = makeTimedCoordinator()
        return (coordinator, backend)
    }

    private func makeTimedCoordinator() -> (VoiceExchangeCoordinator, FakeBackend, Clock) {
        let backend = FakeBackend()
        let clock = Clock()
        let coordinator = VoiceExchangeCoordinator(
            backend: backend,
            instanceID: "instance-1",
            now: { [clock] in clock.now }
        )
        return (coordinator, backend, clock)
    }

    private func reply(_ id: String, exchange: String) -> VoiceReply {
        VoiceReply(
            id: id,
            exchangeID: exchange,
            targetSessionID: "s1",
            targetLabel: "minna",
            content: "answer",
            createdAt: nil
        )
    }

    private let claude = VoiceExchangeCoordinator.Target(id: "s1", label: "minna", supportsVoiceReplies: true)
    private let codex = VoiceExchangeCoordinator.Target(id: "s2", label: "nonah", supportsVoiceReplies: false)

    // MARK: - Transport routing

    func testCodexTargetNeverCreatesAnExchange() async throws {
        let (coordinator, backend) = makeCoordinator()
        _ = try await coordinator.send(transcript: "hi", to: [codex], senderLabel: "roger")

        let created = await backend.created
        let direct = await backend.directSends
        XCTAssertTrue(created.isEmpty, "a Codex target must not create an exchange")
        XCTAssertEqual(direct, ["s2"])
        let awaiting = await coordinator.isAwaiting
        XCTAssertFalse(awaiting, "a target that cannot reply must not create a wait")
    }

    func testClaudeTargetCreatesAnExchangeAndAwaits() async throws {
        let (coordinator, backend) = makeCoordinator()
        _ = try await coordinator.send(transcript: "hi", to: [claude], senderLabel: "roger")

        let created = await backend.created
        XCTAssertEqual(created, ["ex1"])
        let awaiting = await coordinator.isAwaiting
        XCTAssertTrue(awaiting)
    }

    // MARK: - Abandon paths (the Discard bug)

    /// The regression test for the reported bug: a reset/discard must release the
    /// in-flight exchange, not leave it live server-side.
    func testAbandonReleasesPendingExchanges() async throws {
        let (coordinator, backend) = makeCoordinator()
        _ = try await coordinator.send(transcript: "hi", to: [claude], senderLabel: "roger")

        let didAbandon = await coordinator.abandon()
        XCTAssertTrue(didAbandon)

        let cancelled = await backend.cancelled
        XCTAssertEqual(cancelled, ["ex1"], "discard must release the reservation")
        let awaiting = await coordinator.isAwaiting
        XCTAssertFalse(awaiting)
    }

    func testAbandonIsANoOpWhenNothingIsPending() async {
        let (coordinator, backend) = makeCoordinator()
        let didAbandon = await coordinator.abandon()
        XCTAssertFalse(didAbandon)
        let cancelled = await backend.cancelled
        XCTAssertTrue(cancelled.isEmpty)
    }

    /// The second-order half of the same bug: the guard must key on the resource,
    /// so a caller that cleared presentation state cannot slip a second send past
    /// it and overwrite the pending map.
    /// Sending to the SAME target twice is refused: the server reserves one
    /// unresolved exchange per target.
    func testASecondSendToTheSameTargetIsRefused() async throws {
        let (coordinator, backend) = makeCoordinator()
        _ = try await coordinator.send(transcript: "first", to: [claude], senderLabel: "roger")

        do {
            _ = try await coordinator.send(transcript: "second", to: [claude], senderLabel: "roger")
            XCTFail("expected the second send to be refused")
        } catch {
            XCTAssertEqual(
                error as? VoiceCoordinatorError,
                .allTargetsAlreadyAwaiting([claude.label]),
                "and the reason names who is blocking"
            )
        }

        let created = await backend.created
        XCTAssertEqual(created, ["ex1"], "no server call for a known-blocked target")
    }

    /// The case Roger hit: waiting on one session must not block a send to a
    /// DIFFERENT one. Previously the only way to reach the second target was to
    /// cancel the first — losing the reply he was waiting for.
    func testSendingToAnotherTargetWhileOneIsAwaited() async throws {
        let (coordinator, backend) = makeCoordinator()
        let other = VoiceExchangeCoordinator.Target(
            id: "s-lilla", label: "lilla", supportsVoiceReplies: true
        )
        _ = try await coordinator.send(transcript: "first", to: [claude], senderLabel: "roger")

        let outcome = try await coordinator.send(
            transcript: "second", to: [other], senderLabel: "roger"
        )

        XCTAssertEqual(outcome.delivered, ["lilla"])
        let created = await backend.created
        XCTAssertEqual(created, ["ex1", "ex2"], "both exchanges exist")
        let pendingCount = await coordinator.pendingCount
        XCTAssertEqual(pendingCount, 2, "the first wait was MERGED, not replaced")
        let labels = await coordinator.pendingLabels.sorted()
        XCTAssertEqual(labels, ["lilla", "minna"], "both spinners")
    }

    /// A mixed selection sends the eligible target and reports the blocked one
    /// rather than failing the whole send or silently dropping it.
    func testAMixedSelectionSendsTheEligibleTargetAndReportsTheBlocked() async throws {
        let (coordinator, backend) = makeCoordinator()
        let other = VoiceExchangeCoordinator.Target(
            id: "s-lilla", label: "lilla", supportsVoiceReplies: true
        )
        _ = try await coordinator.send(transcript: "first", to: [claude], senderLabel: "roger")

        let outcome = try await coordinator.send(
            transcript: "second", to: [claude, other], senderLabel: "roger"
        )

        XCTAssertEqual(outcome.delivered, ["lilla"], "only the eligible target")
        XCTAssertEqual(outcome.blocked, ["minna"], "and the skipped one is named")
        let created = await backend.created
        XCTAssertEqual(created, ["ex1", "ex2"], "no wasted call for the blocked target")
    }

    /// A target that cannot speak a reply back takes no reservation, so it is
    /// always eligible.
    func testADirectMessageTargetIsSendableWhileAnExchangeIsOutstanding() async throws {
        let (coordinator, backend) = makeCoordinator()
        _ = try await coordinator.send(transcript: "first", to: [claude], senderLabel: "roger")

        let outcome = try await coordinator.send(
            transcript: "second", to: [codex], senderLabel: "roger"
        )

        XCTAssertEqual(outcome.delivered, [codex.label])
        XCTAssertTrue(outcome.blocked.isEmpty)
        let sent = await backend.directSends
        XCTAssertEqual(sent.count, 1, "delivered as a direct message")
    }

    func testSendIsAllowedAgainAfterAbandon() async throws {
        let (coordinator, _) = makeCoordinator()
        _ = try await coordinator.send(transcript: "first", to: [claude], senderLabel: "roger")
        await coordinator.abandon()
        _ = try await coordinator.send(transcript: "second", to: [claude], senderLabel: "roger")
        let awaiting = await coordinator.isAwaiting
        XCTAssertTrue(awaiting)
    }

    // MARK: - Poll lifecycle

    func testReplyCompletesTheWait() async throws {
        let (coordinator, backend) = makeCoordinator()
        _ = try await coordinator.send(transcript: "hi", to: [claude], senderLabel: "roger")
        await backend.setReplies([reply("r1", exchange: "ex1")])

        let outcome = await coordinator.poll(elapsed: 2, giveUpAfter: 900).outcome
        XCTAssertEqual(outcome, .complete)
        let awaiting = await coordinator.isAwaiting
        XCTAssertFalse(awaiting)
    }

    func testTimeoutReleasesOutstandingExchanges() async throws {
        let (coordinator, backend, clock) = makeTimedCoordinator()
        _ = try await coordinator.send(transcript: "hi", to: [claude], senderLabel: "roger")

        clock.now = clock.now.addingTimeInterval(901)
        let outcome = await coordinator.poll(elapsed: 901, giveUpAfter: 900).outcome
        XCTAssertEqual(outcome, .giveUp(abandoning: ["ex1"]))
        let cancelled = await backend.cancelled
        XCTAssertEqual(cancelled, ["ex1"], "a timeout must release, not just forget")
    }

    /// Waits age independently. A single elapsed value for the whole map meant
    /// adding a target restarted the clock on waits already running, and one
    /// expiry released exchanges that had barely begun.
    func testAddingATargetDoesNotExtendAnEarlierWait() async throws {
        let (coordinator, backend, clock) = makeTimedCoordinator()
        let other = VoiceExchangeCoordinator.Target(
            id: "s-lilla", label: "lilla", supportsVoiceReplies: true
        )
        _ = try await coordinator.send(transcript: "first", to: [claude], senderLabel: "roger")

        // The second send happens most of the way through the first wait.
        clock.now = clock.now.addingTimeInterval(800)
        _ = try await coordinator.send(transcript: "second", to: [other], senderLabel: "roger")

        // Past the first exchange's deadline, well short of the second's.
        clock.now = clock.now.addingTimeInterval(200)
        let outcome = await coordinator.poll(elapsed: 1_000, giveUpAfter: 900).outcome

        XCTAssertEqual(outcome, .giveUp(abandoning: ["ex1"]), "only the older wait expired")
        let cancelled = await backend.cancelled
        XCTAssertEqual(cancelled, ["ex1"], "and only it was released")
        let labels = await coordinator.pendingLabels
        XCTAssertEqual(labels, ["lilla"], "the younger wait keeps running")
    }

    /// A reply that lands just before the cutoff must be kept: the fetch happens
    /// before the clock is consulted.
    func testReplyArrivingAtTheCutoffStillCompletes() async throws {
        let (coordinator, backend) = makeCoordinator()
        _ = try await coordinator.send(transcript: "hi", to: [claude], senderLabel: "roger")
        await backend.setReplies([reply("r1", exchange: "ex1")])

        let outcome = await coordinator.poll(elapsed: 5_000, giveUpAfter: 900).outcome
        XCTAssertEqual(outcome, .complete)
        let cancelled = await backend.cancelled
        XCTAssertTrue(cancelled.isEmpty, "nothing to release — the reply arrived")
    }

    // MARK: - Restart recovery

    /// The reported timing: launch recovery finds nothing, the reply lands later,
    /// and it must still surface without any new send.
    func testRecoverySurfacesAReplyThatArrivesAfterAnEmptyLaunchFetch() async {
        let (coordinator, backend) = makeCoordinator()

        let first = await coordinator.recoverUntrackedReplies().newlyIngested.count
        XCTAssertEqual(first, 0, "nothing in the inbox at launch")

        await backend.setReplies([reply("r1", exchange: "ex-from-previous-launch")])

        let second = await coordinator.recoverUntrackedReplies().newlyIngested.count
        XCTAssertEqual(second, 1, "a later poll must surface it")
        let replies = await coordinator.replies
        XCTAssertEqual(replies.map(\.id), ["r1"])
    }

    /// Recovery retains locally but must NOT ACK: the server copy survives until
    /// playback begins.
    func testRecoveryDoesNotAck() async {
        let (coordinator, backend) = makeCoordinator()
        await backend.setReplies([reply("r1", exchange: "ex1")])
        _ = await coordinator.recoverUntrackedReplies()

        let acked = await backend.acked
        XCTAssertTrue(acked.isEmpty, "recovery retains, it does not acknowledge")
    }

    func testDismissAcksExactlyThatReply() async {
        let (coordinator, backend) = makeCoordinator()
        await backend.setReplies([reply("r1", exchange: "ex1")])
        _ = await coordinator.recoverUntrackedReplies()

        // Dismissal now runs through the view model, which owns the ACK and
        // the dismissedIDs bookkeeping. The coordinator's older dismiss() was a
        // second authority for the same operation and has been removed.
        _ = await coordinator.acknowledge(replyID: "r1")
        await coordinator.forgetLocally(replyID: "r1")
        let acked = await backend.acked
        XCTAssertEqual(acked, ["r1"])
        let replies = await coordinator.replies
        XCTAssertTrue(replies.isEmpty)
    }

    func testRecoveryDoesNotDuplicateAKnownReply() async {
        let (coordinator, backend) = makeCoordinator()
        await backend.setReplies([reply("r1", exchange: "ex1")])
        _ = await coordinator.recoverUntrackedReplies()
        let again = await coordinator.recoverUntrackedReplies().newlyIngested.count

        XCTAssertEqual(again, 0)
        let replies = await coordinator.replies
        XCTAssertEqual(replies.count, 1)
    }

    /// Recovery must keep working after it has already surfaced something.
    ///
    /// The earlier "empty launch, then a reply" test does not prove this: its
    /// first fetch returns nothing, so an implementation that only recovers while
    /// its list is empty still passes. A second, later reply is what distinguishes
    /// continuous recovery from a one-shot snapshot.
    func testRecoveryKeepsWorkingAfterAnEarlierReplyWasSurfaced() async {
        let (coordinator, backend) = makeCoordinator()

        await backend.setReplies([reply("r1", exchange: "ex1")])
        let first = await coordinator.recoverUntrackedReplies().newlyIngested.count
        XCTAssertEqual(first, 1)

        // A second reply lands much later, with one already surfaced.
        await backend.setReplies([reply("r1", exchange: "ex1"), reply("r2", exchange: "ex2")])
        let second = await coordinator.recoverUntrackedReplies().newlyIngested.count

        XCTAssertEqual(second, 1, "recovery must not stop after the first reply")
        let replies = await coordinator.replies
        XCTAssertEqual(replies.map(\.id), ["r1", "r2"])
    }
}

/// Coordinator-contract cases that are not tied to a production caller.
///
/// The hand-written Facade tests that used to live here were deleted once
/// VoicePanelViewModelLifecycleTests exercised the real production entry point:
/// a facade that merely resembles the view model is its own anti-pattern, and
/// keeping both would leave two sources of truth for the same lifecycle.
final class VoiceExchangeContractTests: XCTestCase {

    func testPartialFailureSurvivesWhenSomeTargetsSucceed() async throws {
        let backend = VoiceExchangeCoordinatorTests.FailingBackend(failingTargetID: "s2")
        let coordinator = VoiceExchangeCoordinator(backend: backend, instanceID: "instance-1")

        let outcome = try await coordinator.send(
            transcript: "hi",
            to: [
                .init(id: "s1", label: "minna", supportsVoiceReplies: true),
                .init(id: "s2", label: "broken", supportsVoiceReplies: false),
            ],
            senderLabel: "roger"
        )

        XCTAssertEqual(outcome.delivered, ["minna"])
        XCTAssertNotNil(outcome.partialFailure, "a partial send must not be reported as a clean success")
    }
}

/// Exercises actor reentrancy at the await points.
///
/// The sequential facade tests cannot see these: they await send fully before
/// calling reset, so the dangerous overlap never happens. These use a gated
/// backend that blocks inside create/cancel until the test releases it.
final class VoiceExchangeConcurrencyTests: XCTestCase {

    actor GatedBackend: VoiceBackend {
        private(set) var created: [String] = []
        private(set) var cancelled: [String] = []
        private var nextNumber = 0

        private var createGate: CheckedContinuation<Void, Never>?
        private var createReached: CheckedContinuation<Void, Never>?
        private var gateCreates = false

        private var cancelGate: CheckedContinuation<Void, Never>?
        private var cancelReached: CheckedContinuation<Void, Never>?
        private var gateCancels = false

        private var fetchGate: CheckedContinuation<Void, Never>?
        private var fetchReached: CheckedContinuation<Void, Never>?
        private var gateFetches = false

        func enableFetchGate() { gateFetches = true }

        func waitForFetchToBlock() async {
            await withCheckedContinuation { continuation in
                fetchReached = continuation
            }
        }

        func releaseFetch() {
            fetchGate?.resume()
            fetchGate = nil
        }

        func enableCreateGate() { gateCreates = true }
        func enableCancelGate() { gateCancels = true }

        /// Suspends until a cancel is sitting inside its await.
        func waitForCancelToBlock() async {
            await withCheckedContinuation { continuation in
                cancelReached = continuation
            }
        }

        func releaseCancel() {
            cancelGate?.resume()
            cancelGate = nil
        }

        /// Suspends until a create is sitting inside its await.
        func waitForCreateToBlock() async {
            await withCheckedContinuation { continuation in
                createReached = continuation
            }
        }

        func releaseCreate() {
            createGate?.resume()
            createGate = nil
        }

        func fetchActiveSessions() async throws -> [ActiveSession] { [] }

        func createVoiceExchange(
            instanceID: String,
            targetSessionID: String,
            targetLabel: String?,
            content: String,
            senderLabel: String
        ) async throws -> VoiceExchangeRef {
            nextNumber += 1
            let id = "ex\(nextNumber)"
            if gateCreates {
                // ONE-SHOT. The gate parks exactly the first create and then
                // disarms, which is what every call site already assumes: each
                // `enableCreateGate` is paired with a single
                // `waitForCreateToBlock`/`releaseCreate`.
                //
                // Leaving it armed made a SECOND create park too and overwrite
                // `createGate`, so the first was never resumable — the whole
                // process deadlocked. That turned a test for illegal overlap
                // into a hang: a coordinator that wrongly ADMITS a concurrent
                // create could not report it, because the admitted create is
                // exactly what wedges the run.
                gateCreates = false
                createReached?.resume()
                createReached = nil
                await withCheckedContinuation { continuation in
                    createGate = continuation
                }
            }
            created.append(id)
            return VoiceExchangeRef(id: id)
        }

        func sendDirectMessage(transcript: String, to target: String, from sender: String) async throws {}

        func fetchVoiceReplies(instanceID: String) async throws -> [VoiceReply] {
            if gateFetches {
                fetchReached?.resume()
                fetchReached = nil
                await withCheckedContinuation { continuation in
                    fetchGate = continuation
                }
            }
            return []
        }
        func ackVoiceReply(instanceID: String, replyID: String) async throws {}
        func cancelVoiceExchange(exchangeID: String) async throws {
            if gateCancels {
                cancelReached?.resume()
                cancelReached = nil
                await withCheckedContinuation { continuation in
                    cancelGate = continuation
                }
            }
            cancelled.append(exchangeID)
        }
    }

    private let claude = VoiceExchangeCoordinator.Target(id: "s1", label: "minna", supportsVoiceReplies: true)
    private let second = VoiceExchangeCoordinator.Target(id: "s2", label: "other", supportsVoiceReplies: true)

    /// Discard during an in-flight send must not leave a live exchange behind.
    ///
    /// Before the phase model, abandon() saw an empty `pending`, returned, and
    /// the create then installed a live exchange after the UI had already reset.
    func testAbandonDuringSendReleasesWhatTheSendCreates() async throws {
        let backend = GatedBackend()
        let coordinator = VoiceExchangeCoordinator(backend: backend, instanceID: "i1")
        await backend.enableCreateGate()

        let sendTask = Task {
            try await coordinator.send(transcript: "hi", to: [claude], senderLabel: "roger")
        }

        // Freeze inside create, then discard.
        await backend.waitForCreateToBlock()
        let abandoned = await coordinator.abandon()
        XCTAssertTrue(abandoned, "an abandon during a send must be accepted")

        await backend.releaseCreate()

        do {
            _ = try await sendTask.value
            XCTFail("the send should report that it was abandoned")
        } catch {
            XCTAssertEqual(error as? VoiceCoordinatorError, .abandonedDuringSend)
        }

        let cancelled = await backend.cancelled
        XCTAssertEqual(cancelled, ["ex1"], "the exchange created mid-abandon must be released")
        let awaiting = await coordinator.isAwaiting
        XCTAssertFalse(awaiting, "nothing may be left pending")
        let busy = await coordinator.isBusy
        XCTAssertFalse(busy, "the coordinator must settle back to idle")
    }

    /// Two sends overlapping at the await must not both proceed.
    func testConcurrentSendIsRefusedWhileTheFirstIsStillCreating() async throws {
        let backend = GatedBackend()
        let coordinator = VoiceExchangeCoordinator(backend: backend, instanceID: "i1")
        await backend.enableCreateGate()

        let first = Task {
            try await coordinator.send(transcript: "first", to: [claude], senderLabel: "roger")
        }
        await backend.waitForCreateToBlock()

        do {
            _ = try await coordinator.send(transcript: "second", to: [claude], senderLabel: "roger")
            XCTFail("the second send must be refused while the first is in flight")
        } catch {
            XCTAssertEqual(error as? VoiceCoordinatorError, .operationInFlight)
        }

        await backend.releaseCreate()
        _ = try await first.value

        let created = await backend.created
        XCTAssertEqual(created, ["ex1"], "only the first send may create an exchange")
    }

    /// A send must not begin while releases are still settling, or it can race
    /// the server-side DELETE and collide on the same target.
    ///
    /// This freezes INSIDE cancelVoiceExchange. An earlier version of this test
    /// awaited abandon() to completion first, so the .abandoning window never
    /// actually overlapped the send — it passed without testing its own name.
    func testSendIsRefusedWhileAbandonIsStillReleasing() async throws {
        let backend = GatedBackend()
        let coordinator = VoiceExchangeCoordinator(backend: backend, instanceID: "i1")

        _ = try await coordinator.send(transcript: "hi", to: [claude], senderLabel: "roger")

        await backend.enableCancelGate()
        let abandonTask = Task { await coordinator.abandon() }

        // Now blocked inside the DELETE, with phase == .abandoning.
        await backend.waitForCancelToBlock()

        do {
            _ = try await coordinator.send(transcript: "racing", to: [claude], senderLabel: "roger")
            XCTFail("a send must not start while releases are in flight")
        } catch {
            XCTAssertEqual(error as? VoiceCoordinatorError, .operationInFlight)
        }

        await backend.releaseCancel()
        _ = await abandonTask.value

        // Once the release settles, sending is allowed again.
        _ = try await coordinator.send(transcript: "again", to: [claude], senderLabel: "roger")
        let created = await backend.created
        XCTAssertEqual(created, ["ex1", "ex2"], "the racing send must not have created anything")
    }

    /// A poll running DURING a send must not release the operation lock.
    ///
    /// The generation guard cannot catch this: the send bumped generation and
    /// then suspended inside create, so a poll starting afterwards reads the
    /// SAME generation. It also finds `pending` empty, because the send has not
    /// merged its results yet — so without the phase guard it concludes
    /// `.complete`, sets `.idle`, and hands the lock to a third send while the
    /// second is still in flight.
    func testAPollDuringASendDoesNotReleaseTheOperationLock() async throws {
        let backend = GatedBackend()
        let coordinator = VoiceExchangeCoordinator(backend: backend, instanceID: "i1")
        await backend.enableCreateGate()

        let sendTask = Task {
            try await coordinator.send(transcript: "B", to: [claude], senderLabel: "roger")
        }
        // Ownership is captured and the send is suspended inside create.
        await backend.waitForCreateToBlock()

        // The poll observes an empty pending map mid-send. It must ingest and
        // leave the lock alone.
        let result = await coordinator.poll(elapsed: 1, giveUpAfter: 600)
        XCTAssertEqual(result.outcome, .keepWaiting, "a poll mid-send may not declare completion")

        let busy = await coordinator.isBusy
        XCTAssertTrue(busy, "the send still owns the operation lock")

        do {
            _ = try await coordinator.send(transcript: "C", to: [second], senderLabel: "roger")
            XCTFail("a third send must be refused while the second is still creating")
        } catch {
            XCTAssertEqual(error as? VoiceCoordinatorError, .operationInFlight)
        }

        await backend.releaseCreate()
        _ = try await sendTask.value

        let created = await backend.created
        XCTAssertEqual(created, ["ex1"], "only the in-flight send may have created an exchange")
    }

    /// A second poll arriving while an EXPIRY release is still in flight must
    /// not reopen the lock either.
    ///
    /// The give-up branch takes `.abandoning` and awaits its DELETEs. A poll
    /// that starts during that window sees the expired exchange already removed
    /// from `pending`, so an unguarded poll calls it `.complete` and sets
    /// `.idle` while the DELETE is still suspended — letting a send race the
    /// server-side release on the same target.
    func testAPollDuringAnExpiryReleaseDoesNotReleaseTheOperationLock() async throws {
        let backend = GatedBackend()
        let clock = VoiceExchangeCoordinatorTests.Clock()
        let coordinator = VoiceExchangeCoordinator(
            backend: backend,
            instanceID: "i1",
            now: { [clock] in clock.now }
        )

        _ = try await coordinator.send(transcript: "A", to: [claude], senderLabel: "roger")

        // Age A past its deadline, then let the poll expire it with the DELETE
        // gated so the release stays in flight.
        clock.now = clock.now.addingTimeInterval(700)
        await backend.enableCancelGate()
        let expiringPoll = Task { await coordinator.poll(elapsed: 700, giveUpAfter: 600) }
        await backend.waitForCancelToBlock()

        let duringRelease = await coordinator.poll(elapsed: 701, giveUpAfter: 600)
        XCTAssertEqual(
            duringRelease.outcome, .keepWaiting,
            "a poll during a release may not declare completion"
        )

        let busy = await coordinator.isBusy
        XCTAssertTrue(busy, "the release still owns the operation lock")

        do {
            _ = try await coordinator.send(transcript: "racing", to: [claude], senderLabel: "roger")
            XCTFail("a send must not start while the expiry release is in flight")
        } catch {
            XCTAssertEqual(error as? VoiceCoordinatorError, .operationInFlight)
        }

        await backend.releaseCancel()
        _ = await expiringPoll.value

        // Once the release settles the target is free again.
        _ = try await coordinator.send(transcript: "again", to: [claude], senderLabel: "roger")
        let created = await backend.created
        XCTAssertEqual(created, ["ex1", "ex2"], "the racing send must not have created anything")
    }

    /// A poll whose fetch started during `.awaiting` must not settle the phase
    /// after an abandon has taken ownership.
    ///
    /// Without a generation guard the resumed poll sees an empty pending map,
    /// calls it `.complete`, and sets `.idle` while the DELETE is still blocked —
    /// reopening exactly the window `.abandoning` was added to close.
    func testStalePollDoesNotReopenIdleDuringAbandon() async throws {
        let backend = GatedBackend()
        let coordinator = VoiceExchangeCoordinator(backend: backend, instanceID: "i1")

        _ = try await coordinator.send(transcript: "hi", to: [claude], senderLabel: "roger")

        // A poll blocks inside its fetch while the coordinator is .awaiting.
        await backend.enableFetchGate()
        let pollTask = Task { _ = await coordinator.poll(elapsed: 1, giveUpAfter: 900) }
        await backend.waitForFetchToBlock()

        // The user cancels; abandon blocks inside the DELETE.
        await backend.enableCancelGate()
        let abandonTask = Task { await coordinator.abandon() }
        await backend.waitForCancelToBlock()

        // The stale fetch now resumes and must not reopen idle.
        await backend.releaseFetch()
        _ = await pollTask.value

        do {
            _ = try await coordinator.send(transcript: "racing", to: [claude], senderLabel: "roger")
            XCTFail("a stale poll must not let a send in while the release is in flight")
        } catch {
            XCTAssertEqual(error as? VoiceCoordinatorError, .operationInFlight)
        }

        await backend.releaseCancel()
        _ = await abandonTask.value

        // Once the release settles, sending works again.
        _ = try await coordinator.send(transcript: "after", to: [claude], senderLabel: "roger")
        let created = await backend.created
        XCTAssertEqual(created, ["ex1", "ex2"], "the racing send must not have created anything")
    }

    /// Abandon mid-send must stop the remaining targets, not just release the
    /// ones already created.
    func testAbandonDuringSendStopsLaterTargets() async throws {
        let backend = GatedBackend()
        let coordinator = VoiceExchangeCoordinator(backend: backend, instanceID: "i1")
        await backend.enableCreateGate()

        let sendTask = Task {
            try await coordinator.send(transcript: "hi", to: [claude, second], senderLabel: "roger")
        }

        // Freeze inside target 1's create, then abandon.
        await backend.waitForCreateToBlock()
        _ = await coordinator.abandon()
        await backend.releaseCreate()

        do {
            _ = try await sendTask.value
            XCTFail("expected the send to report abandonment")
        } catch {
            XCTAssertEqual(error as? VoiceCoordinatorError, .abandonedDuringSend)
        }

        let created = await backend.created
        let cancelled = await backend.cancelled
        XCTAssertEqual(created, ["ex1"], "target 2 must never have been sent to")
        XCTAssertEqual(cancelled, ["ex1"], "target 1's exchange must be released")
    }
}
