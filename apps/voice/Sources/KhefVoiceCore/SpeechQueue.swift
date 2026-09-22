import Foundation

/// Decides what to speak next, in arrival order, exactly once.
///
/// Playback was originally a per-arrival side effect that spoke `replies.last`.
/// That silently dropped earlier replies in a multi-reply fetch, never spoke a
/// partial batch at all, and discarded anything that arrived while the mic was
/// live. The plan requires every reply spoken sequentially in arrival order,
/// never overlapping — which is a queue, not a callback.
///
/// Pure logic in the core target so the ordering, dedupe, defer and ACK rules
/// are testable without audio hardware.
public struct SpeechQueue: Equatable {

    /// Why playback is not starting right now.
    public enum Gate: Equatable {
        /// Free to speak.
        case open
        /// Muted: entries still queue, and are ACKed, but nothing is spoken.
        case muted
        /// The microphone tap is live. Entries WAIT — speaking into an open
        /// input risks feedback and an audio session conflict, but discarding
        /// would lose the reply, so they are deferred until the tap is down.
        case recording
    }

    /// Replies waiting to be spoken, oldest first.
    private(set) public var pending: [VoiceReply] = []
    /// Ids ever enqueued, so repeated server delivery cannot double-speak.
    private(set) public var seenIDs: Set<String> = []
    /// Ids already handed to the synthesizer.
    private(set) public var spokenIDs: Set<String> = []
    /// Ids that have been DELIVERED to this instance and therefore owe an ACK.
    ///
    /// Durable and gate-independent. Eligibility used to be derived from the
    /// CURRENT gate, so a reply consumed while muted whose ACK then failed was
    /// no longer pending or spoken once the user unmuted — it could never be
    /// retried. Membership here survives gate changes, dismissal and playback.
    private(set) public var deliveredIDs: Set<String> = []
    /// Ids acknowledged to the server, confirmed.
    private(set) public var ackedIDs: Set<String> = []
    /// Ids with an ACK request in flight. Separate from `ackedIDs` so a failed
    /// request can be retried — marking on send made one transient failure
    /// permanent, since the coordinator dedupes repeat delivery upstream and
    /// the id would never be offered again.
    private(set) public var ackInFlightIDs: Set<String> = []
    /// The entry the synthesizer currently owns, speaking OR paused.
    ///
    /// Named `current` rather than `speaking` because a paused reply is still
    /// current: it holds the synthesizer, and `next()` must stay blocked so a
    /// successor cannot start underneath it. Pause itself lives in the player —
    /// this type only needs to know the slot is occupied.
    private(set) public var current: VoiceReply?

    public init() {}

    /// Add newly surfaced replies. Returns the ids that are newly queued.
    ///
    /// Every reply is queued regardless of gate — muting and recording change
    /// when audio happens, never whether the reply is kept.
    @discardableResult
    public mutating func enqueue(_ replies: [VoiceReply]) -> [String] {
        var added: [String] = []
        for reply in replies where !seenIDs.contains(reply.id) {
            seenIDs.insert(reply.id)
            pending.append(reply)
            added.append(reply.id)
        }
        return added
    }

    /// What to speak next, or nil.
    ///
    /// Returns nil while something is already speaking: sequential playback is
    /// the requirement, so the successor waits for `finishedSpeaking`.
    public mutating func next(gate: Gate) -> VoiceReply? {
        guard current == nil else { return nil }
        guard gate == .open else { return nil }
        guard !pending.isEmpty else { return nil }

        let reply = pending.removeFirst()
        spokenIDs.insert(reply.id)
        deliveredIDs.insert(reply.id)
        current = reply
        return reply
    }

    /// Whether anything is waiting. Non-mutating, so a caller can ask without
    /// taking an entry and putting it back — that take-and-restore "peek"
    /// bypassed the gate and churned `spokenIDs`.
    public var hasPending: Bool { !pending.isEmpty }

    /// Ids waiting to speak. History protects these from eviction, since a
    /// reply that speaks with no history row has nowhere to report progress.
    public var pendingIDs: Set<String> { Set(pending.map(\.id)) }

    /// The current utterance ended (finished or was stopped).
    public mutating func finishedSpeaking() {
        current = nil
    }

    /// Stop playback and DROP the in-flight entry from the speak queue.
    ///
    /// Requeuing it meant that recording over a reply replayed it in full the
    /// moment you stopped — the same sentences again, every time. Interrupting
    /// is a deliberate "stop talking", so nothing resumes on its own. The reply
    /// is retained by `ReplyHistory`, which owns retention, and can be replayed
    /// from there on request.
    public mutating func interrupt() {
        current = nil
    }

    /// Occupy the synthesizer with a reply chosen by the caller.
    ///
    /// The queue does NOT decide what is replayable — `ReplyHistory` is the
    /// retention authority, and a second chronological window here disagreed
    /// with it: heard-first eviction can keep an old unheard reply that a
    /// chronological window had already dropped, so Play did nothing.
    ///
    /// Only ever user-initiated: nothing here starts automatically.
    @discardableResult
    public mutating func beginReplay(_ reply: VoiceReply) -> Bool {
        guard current == nil else { return false }
        current = reply
        return true
    }

    /// Ids that should be ACKed but have not been yet.
    ///
    /// A muted reply is acknowledged too: the contract is "acknowledge what has
    /// been delivered to this instance", and muting suppresses audio only. It
    /// stays visible locally either way.
    /// Record that muted replies count as delivered.
    ///
    /// Muting suppresses audio, not delivery, so everything queued is owed an
    /// ACK. Called when the gate is muted; membership then persists.
    public mutating func markAllSeenDelivered() {
        deliveredIDs.formUnion(seenIDs)
    }

    /// Ids owed an ACK that have none in flight. Includes previously FAILED
    /// ones, so every pass retries them.
    public mutating func takeUnacknowledged(gate: Gate) -> [String] {
        if gate == .muted { markAllSeenDelivered() }

        let toAck = deliveredIDs.filter {
            !ackedIDs.contains($0) && !ackInFlightIDs.contains($0)
        }
        for id in toAck { ackInFlightIDs.insert(id) }
        return toAck.sorted()
    }

    /// True when something is owed an ACK, so a caller can retry even on a pass
    /// that ingested nothing new.
    public var hasUnacknowledged: Bool {
        deliveredIDs.contains { !ackedIDs.contains($0) && !ackInFlightIDs.contains($0) }
    }

    /// Take exclusive ownership of one id's ACK. Returns false when it is
    /// already confirmed or in flight elsewhere, so only one caller sends.
    public mutating func claimForAck(_ id: String) -> Bool {
        guard !ackedIDs.contains(id), !ackInFlightIDs.contains(id) else { return false }
        deliveredIDs.insert(id)
        ackInFlightIDs.insert(id)
        return true
    }

    /// The server accepted the ACK.
    public mutating func ackSucceeded(_ id: String) {
        ackInFlightIDs.remove(id)
        ackedIDs.insert(id)
    }

    /// The ACK failed. Returns the id to the unacknowledged pool so the next
    /// pass retries it.
    public mutating func ackFailed(_ id: String) {
        ackInFlightIDs.remove(id)
    }

    /// Drop everything waiting, without marking it spoken.
    ///
    /// Muting must clear the audio backlog: leaving entries queued meant a
    /// later arrival would pull an old one and autoplay it, which the
    /// requirement rules out. The text stays visible in the panel.
    @discardableResult
    public mutating func clearPending() -> [String] {
        let dropped = pending.map(\.id)
        pending.removeAll()
        return dropped
    }

    /// Remove one reply by id wherever it sits. Returns true if it was the
    /// entry currently speaking, so the caller can stop the synthesizer.
    @discardableResult
    public mutating func remove(id: String) -> Bool {
        pending.removeAll { $0.id == id }
        // The ACK obligation SURVIVES dismissal: the reply was delivered, and
        // if its ACK failed the server still holds it. Treating dismissal as
        // acknowledgement left the queue believing an unacknowledged reply was
        // settled. It will not redisplay or speak — it is gone from `pending`
        // and `known` — but it stays eligible for retry.
        deliveredIDs.insert(id)
        if current?.id == id {
            current = nil
            return true
        }
        return false
    }
}
