import Foundation

/// Owns the exchange lifecycle: what is in flight, when it is released, and
/// which replies have arrived.
///
/// Lives in the core target — and separate from the SwiftUI view model — so the
/// state machine can be exercised against a fake backend. `Discard` orphaning an
/// in-flight wait survived a policy-only test suite because such a test cannot
/// observe a CALLER that skips the policy. This type is the caller.
///
/// The view model keeps presentation state (`state`, `statusMessage`) and defers
/// every lifecycle decision here.
public actor VoiceExchangeCoordinator {

    public struct SendOutcome {
        /// Reply-capable targets skipped because they already owe a reply.
        /// Reported rather than silently dropped.
        public var blocked: [String] = []
        /// Labels that accepted the message, in send order.
        public var delivered: [String] = []
        /// exchangeID -> label for targets that will answer.
        public var awaiting: [String: String] = [:]
        /// EVERY target id still owing a reply after this send, including ones
        /// outstanding before it. The caller needs the whole set to decide
        /// eligibility, not just what this send added.
        public var awaitingTargetIDs: Set<String> = []
        /// Likewise every outstanding LABEL, for the chips. `awaiting` holds
        /// only what THIS send created, so assigning from it would drop the
        /// spinners for waits that were already running.
        public var awaitingLabels: Set<String> = []
        /// Set when SOME targets failed while others succeeded. Dropping this
        /// whenever one target delivered would silently hide a partial send the
        /// UI is meant to report.
        public var partialFailure: Error?

        public var failed: Bool { delivered.isEmpty }
    }

    public struct Target: Equatable {
        public let id: String
        public let label: String
        public let supportsVoiceReplies: Bool

        public init(id: String, label: String, supportsVoiceReplies: Bool) {
            self.id = id
            self.label = label
            self.supportsVoiceReplies = supportsVoiceReplies
        }
    }

    /// The transient OPERATION lock. Waiting is not one of these.
    ///
    /// Still explicit rather than derived from `pending.isEmpty`, because an
    /// actor is reentrant: a send awaits network calls before merging its
    /// results, and in that window another caller could observe a map that does
    /// not yet include them.
    ///
    /// `.awaiting` used to live here, which made any outstanding reply block
    /// every new send — so waiting on one session prevented sending to an
    /// unrelated one, and the only escape was cancelling the reply you were
    /// waiting for. The server reserves per TARGET; this lock exists only to
    /// serialise network mutations against each other.
    private enum Phase: Equatable {
        case idle
        /// Creates are in flight; newly created exchanges are not yet merged.
        case sending
        /// Releases are in flight; no new send may begin until they settle.
        case abandoning
    }

    /// One outstanding exchange. The TARGET is the authority for eligibility,
    /// since that is what the server reserves against.
    struct PendingExchange: Equatable {
        let exchangeID: String
        let targetSessionID: String
        let label: String
        /// When this exchange was created. Per-exchange so a later send cannot
        /// extend the life of an earlier wait.
        let startedAt: Date
    }

    private let backend: any VoiceBackend
    private let instanceID: String

    private var phase: Phase = .idle
    /// Bumped whenever ownership of the lifecycle changes (a send begins, an
    /// abandon begins). A poll captures this before its fetch await and must not
    /// touch `phase` afterwards if it no longer matches — otherwise a fetch that
    /// started during `.awaiting` can resume mid-abandon, see an empty pending
    /// map, call it "complete", and reopen `.idle` while a DELETE is still in
    /// flight.
    private var generation: UInt64 = 0
    /// Set when an abandon arrives while `sending`. The send installs nothing and
    /// releases whatever it created, so an exchange can never outlive the UI that
    /// asked for it.
    private var abandonRequestedDuringSend = false

    /// Outstanding exchanges by exchange id.
    private var pending: [String: PendingExchange] = [:]
    private var known: [VoiceReply] = []
    /// Injected so per-exchange deadlines are testable without waiting.
    private let now: @Sendable () -> Date

    public init(
        backend: any VoiceBackend,
        instanceID: String,
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.backend = backend
        self.instanceID = instanceID
        self.now = now
    }

    /// True while any exchange is outstanding.
    ///
    /// Defined by the RESOURCE, never by presentation state: a UI reset that
    /// cleared a `state` enum would otherwise make this read false while the
    /// exchanges were still live, and the next send would overwrite them.
    public var isAwaiting: Bool { !pending.isEmpty }
    /// True whenever a send, wait or release is in progress — the safe guard for
    /// "can another interaction start?".
    public var isBusy: Bool { phase != .idle }
    public var pendingCount: Int { pending.count }
    /// Labels of targets still owing a reply. Drives per-chip spinners.
    public var pendingLabels: [String] { pending.values.map(\.label) }
    /// Target ids with an outstanding exchange — what eligibility is decided on,
    /// since the server reserves per target rather than per label.
    public var pendingTargetIDs: Set<String> { Set(pending.values.map(\.targetSessionID)) }
    public var replies: [VoiceReply] { known }

    /// Deliver to every ELIGIBLE target, choosing transport per target.
    ///
    /// Runs while other exchanges are outstanding: the server reserves per
    /// target, so waiting on one session never blocks a send to another. Only
    /// a target that already owes a reply is skipped, and it is reported in
    /// `blocked` rather than silently dropped.
    public func send(
        transcript: String,
        to targets: [Target],
        senderLabel: String
    ) async throws -> SendOutcome {
        // The OPERATION lock only: one send or release at a time. An
        // outstanding wait no longer blocks anything, because the server
        // reserves per target and a wait on one session says nothing about
        // another.
        guard phase == .idle else {
            throw VoiceCoordinatorError.operationInFlight
        }

        // Partition BEFORE any await, atomically: a reply-capable target that
        // already has an exchange cannot take a second one, and calling the
        // server to be told so would burn a round trip to earn a 409.
        let blockedIDs = pendingTargetIDs
        var eligible: [Target] = []
        var blocked: [String] = []
        for target in targets {
            let usesExchange = VoiceExchangePolicy
                .transport(supportsVoiceReplies: target.supportsVoiceReplies) == .exchange
            if usesExchange, blockedIDs.contains(target.id) {
                blocked.append(target.label)
            } else {
                eligible.append(target)
            }
        }

        guard !eligible.isEmpty else {
            throw VoiceCoordinatorError.allTargetsAlreadyAwaiting(blocked)
        }

        phase = .sending
        generation &+= 1
        abandonRequestedDuringSend = false

        var outcome = SendOutcome()
        outcome.blocked = blocked
        var created: [String: PendingExchange] = [:]
        var lastError: Error?

        for target in eligible {
            // Check BEFORE each target, not just after the loop. Releasing a
            // gated create would otherwise let the send keep delivering targets
            // 2..N to sessions the user has already walked away from.
            if abandonRequestedDuringSend { break }
            do {
                switch VoiceExchangePolicy.transport(supportsVoiceReplies: target.supportsVoiceReplies) {
                case .exchange:
                    let ref = try await backend.createVoiceExchange(
                        instanceID: instanceID,
                        targetSessionID: target.id,
                        targetLabel: target.label,
                        content: transcript,
                        senderLabel: senderLabel
                    )
                    outcome.awaiting[ref.id] = target.label
                    created[ref.id] = PendingExchange(
                        exchangeID: ref.id,
                        targetSessionID: target.id,
                        label: target.label,
                        // Per exchange, so adding a target later never resets
                        // the clock on a wait already running.
                        startedAt: now()
                    )
                case .directMessage:
                    try await backend.sendDirectMessage(
                        transcript: transcript,
                        to: target.id,
                        from: senderLabel
                    )
                }
                outcome.delivered.append(target.label)
            } catch {
                lastError = error
            }
            // And again immediately after the awaited call, so an abandon that
            // landed during this target's network round trip stops the next one.
            if abandonRequestedDuringSend { break }
        }

        // An abandon that arrived mid-send wins: release anything this send
        // created rather than installing it behind a UI that already reset.
        if abandonRequestedDuringSend {
            abandonRequestedDuringSend = false
            // Release BOTH sets: exchanges this send created AND any that were
            // already outstanding. Stop waiting means stop waiting for
            // everything, so releasing only one set would strand the other.
            let toRelease = Array(created.keys) + Array(pending.keys)
            outcome.awaiting.removeAll()
            pending.removeAll()
            if !toRelease.isEmpty {
                phase = .abandoning
                await release(toRelease)
            }
            phase = .idle
            throw VoiceCoordinatorError.abandonedDuringSend
        }

        if outcome.delivered.isEmpty, let lastError {
            phase = .idle
            throw lastError
        }
        outcome.partialFailure = lastError
        // MERGE. Assigning would orphan every earlier wait server-side: the
        // reservations would live until their TTL with nothing polling them.
        for (id, record) in created { pending[id] = record }
        outcome.awaitingTargetIDs = Set(pending.values.map(\.targetSessionID))
        outcome.awaitingLabels = Set(pending.values.map(\.label))
        phase = .idle
        return outcome
    }

    /// One poll cycle. Fetches first so a reply landing near the cutoff is not
    /// lost, then decides.
    public func poll(elapsed: TimeInterval, giveUpAfter: TimeInterval) async -> PollResult {
        // Capture ownership before suspending. Anything can happen during the
        // fetch — most importantly an abandon, which takes the lifecycle over.
        let owned = generation

        var newlyIngested: [VoiceReply] = []
        if let fetched = try? await backend.fetchVoiceReplies(instanceID: instanceID) {
            newlyIngested = ingest(fetched)
        }

        // Another operation took ownership while this fetch was in flight. Report
        // what it saw, but never transition phase on its behalf.
        guard owned == generation else {
            return PollResult(
                outcome: .keepWaiting,
                newlyIngested: newlyIngested,
                replies: known,
                pendingCount: pending.count,
                pendingLabels: pending.values.map(\.label),
                pendingTargetIDs: Set(pending.values.map(\.targetSessionID))
            )
        }

        // Expiry is PER EXCHANGE. A single elapsed value for the whole map gave
        // every outstanding wait the same age, so adding a target restarted the
        // clock on waits that were already running — and one expiry released
        // exchanges that had barely begun.
        let cutoff = now()
        let expired = pending.values
            .filter { cutoff.timeIntervalSince($0.startedAt) > giveUpAfter }
            .map(\.exchangeID)

        // A poll may INGEST while an operation runs, but it must never take the
        // operation lock. The generation guard above only catches an operation
        // that began AFTER this poll captured it: a send that incremented
        // generation and then suspended in create is still running, yet a poll
        // starting afterwards sees the same generation, finds `pending` empty
        // (the send has not merged yet) and would set `.idle` — releasing a
        // lock it does not hold, letting a third send enter concurrently.
        guard phase == .idle else {
            return PollResult(
                outcome: .keepWaiting,
                newlyIngested: newlyIngested,
                replies: known,
                pendingCount: pending.count,
                pendingLabels: pending.values.map(\.label),
                pendingTargetIDs: Set(pending.values.map(\.targetSessionID))
            )
        }

        let outcome: VoiceExchangePolicy.PollOutcome
        if pending.isEmpty {
            outcome = .complete
            // Already idle by the guard above; stated for symmetry with the
            // give-up branch, which does take the lock.
            phase = .idle
        } else if !expired.isEmpty {
            outcome = .giveUp(abandoning: expired)
            // Only the expired ones. Younger waits keep running.
            for id in expired { pending.removeValue(forKey: id) }
            phase = .abandoning
            generation &+= 1
            await release(expired)
            phase = .idle
        } else {
            outcome = .keepWaiting
        }
        return PollResult(
            outcome: outcome,
            newlyIngested: newlyIngested,
            replies: known,
            // Read AFTER the outcome switch: `.complete` and `.giveUp` clear
            // `pending`, so the result reports an empty set rather than the
            // pre-switch value. A chip must stop spinning when its exchange
            // resolves, including by give-up.
            pendingCount: pending.count,
            pendingLabels: pending.values.map(\.label),
            pendingTargetIDs: Set(pending.values.map(\.targetSessionID))
        )
    }

    /// Fetch replies that no active wait is tracking.
    ///
    /// Returns how many NEW replies were surfaced. They are retained locally for
    /// playback/display; they are NOT ACKed here, so the server copy survives
    /// until an exact ACK once playback begins.
    public func recoverUntrackedReplies() async -> RecoveryResult {
        guard let fetched = try? await backend.fetchVoiceReplies(instanceID: instanceID) else {
            return RecoveryResult(newlyIngested: [], replies: known)
        }
        let newly = ingest(fetched)
        return RecoveryResult(newlyIngested: newly, replies: known)
    }

    /// The single path that abandons an in-flight wait. Every caller that walks
    /// away from a wait routes through here, so an exchange is never orphaned.
    @discardableResult
    public func abandon() async -> Bool {
        // Mid-send: the creates have not returned yet, so there is nothing to
        // release. Record the intent; send() honors it when it completes.
        if phase == .sending {
            abandonRequestedDuringSend = true
            return true
        }

        guard !pending.isEmpty else { return false }
        let ids = Array(pending.keys)
        pending.removeAll()
        // Stay non-idle across the releases: a resend entering during the DELETE
        // await could otherwise create against the same target and race the
        // release, producing a spurious 409.
        phase = .abandoning
        generation &+= 1
        await release(ids)
        phase = .idle
        return true
    }

    /// ACK a reply server-side WITHOUT removing it locally.
    ///
    /// The contract is to acknowledge by exact id once the reply has been
    /// delivered to this instance — spoken, or received while muted. It stays
    /// visible in the panel either way, so `dismiss` (which also drops the
    /// local copy) is the wrong operation for that.
    /// Returns true when the server accepted the ACK. A failure must be
    /// visible: marking an id acknowledged on a failed request would strand it,
    /// because repeat delivery is deduped upstream and never offered again.
    public func acknowledge(replyID: String) async -> Bool {
        do {
            try await backend.ackVoiceReply(instanceID: instanceID, replyID: replyID)
            return true
        } catch {
            return false
        }
    }

    /// Drop a reply from local state only. Used when it was already ACKed on
    /// delivery, so a second server call would be a duplicate.
    public func forgetLocally(replyID: String) {
        known.removeAll { $0.id == replyID }
        dismissedIDs.insert(replyID)
    }

    /// Ids the user dismissed. The server may still offer them until its ACK
    /// lands, and removing them from `known` alone made re-ingestion treat them
    /// as new — redisplaying a reply the user had already dismissed.
    private var dismissedIDs: Set<String> = []

    /// Returns the replies this call newly added, in arrival order.
    ///
    /// Identity, not a count. The caller used to infer "what is new" from a
    /// `replies.count` delta measured across an actor suspension, where a
    /// concurrent removal plus an addition could net to zero and lose a reply.
    @discardableResult
    private func ingest(_ fetched: [VoiceReply]) -> [VoiceReply] {
        let existing = Set(known.map(\.id))
        // A dismissed reply must not come back just because the server still
        // holds it pending a successful ACK.
        let fetched = fetched.filter { !dismissedIDs.contains($0.id) }
        let (merged, answered) = VoiceExchangePolicy.merge(known: known, fetched: fetched)
        known = merged
        for id in answered { pending.removeValue(forKey: id) }
        return merged.filter { !existing.contains($0.id) }
    }

    /// One poll's complete result.
    ///
    /// Returned atomically rather than published as a "most recent call"
    /// property: the caller would have to await the property separately, and
    /// another actor call could overwrite it in between. That is the same
    /// read-across-a-suspension race as the count delta this replaced.
    public struct PollResult {
        public let outcome: VoiceExchangePolicy.PollOutcome
        public let newlyIngested: [VoiceReply]
        public let replies: [VoiceReply]
        public let pendingCount: Int
        /// Labels of the targets that have NOT replied yet, in no order.
        ///
        /// Carried in the same atomic result as everything else: a per-chip
        /// spinner cannot be derived from `pendingCount`, because a count
        /// cannot say WHICH target is still working. With two targets and one
        /// reply in, a count of 1 is true of both chips and wrong for one.
        public let pendingLabels: [String]
        /// Target ids that have not replied yet. Eligibility is decided on
        /// these, since the server reserves per target rather than per label.
        public let pendingTargetIDs: Set<String>
    }

    public struct RecoveryResult {
        public let newlyIngested: [VoiceReply]
        public let replies: [VoiceReply]
    }

    private func release(_ ids: [String]) async {
        for id in ids {
            try? await backend.cancelVoiceExchange(exchangeID: id)
        }
    }
}

public enum VoiceCoordinatorError: Error, Equatable {
    /// A send or release is already running. Transient — waiting does NOT
    /// produce this, only another network mutation.
    case operationInFlight
    /// Every selected reply-capable target already has an unresolved exchange.
    /// Carries their labels so the UI can name them.
    case allTargetsAlreadyAwaiting([String])
    /// The wait was abandoned while the send was still in flight; anything the
    /// send created has been released.
    case abandonedDuringSend
}
