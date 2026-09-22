import Foundation

/// Which replies are kept, which were actually heard, and what gets evicted.
///
/// Deliberately separate from `SpeechQueue`. That type is the delivery, order
/// and acknowledgement authority, and its two-phase ACK is the most heavily
/// mutation-tested logic in the app. Retention, "did the user hear this", and
/// delete-with-undo are presentation concerns that would sit awkwardly beside
/// an ACK obligation — so they live here, and the queue gains nothing.
///
/// Pure logic in the core target: no timers, no AV, no view. The caller drives
/// time (undo expiry) and playback (heard progress).
public struct ReplyHistory: Equatable {

    /// Why a reply was never spoken. Recorded at INSERTION from the gate in
    /// force at the time — inferring it later cannot work, because the gate has
    /// usually changed by the time anyone asks.
    public enum UnheardReason: Equatable {
        case muted
        case recording
    }

    public struct Entry: Equatable, Identifiable {
        public let reply: VoiceReply
        /// Nil once heard. Non-nil means it was never spoken, and why.
        public private(set) var unheardReason: UnheardReason?
        /// True once playback passed the heard threshold or finished.
        public private(set) var isHeard: Bool
        /// True while the undo window is open. The entry KEEPS ITS SLOT and
        /// renders as the undo strip; it is removed only on commit.
        public internal(set) var isPendingDeletion = false

        public var id: String { reply.id }

        init(reply: VoiceReply, unheardReason: UnheardReason?) {
            self.reply = reply
            self.unheardReason = unheardReason
            // A reply that plays immediately starts unheard too — it becomes
            // heard when playback passes the threshold, not when it starts.
            self.isHeard = false
        }

        /// Idempotent by contract: hearing an already-heard reply changes
        /// nothing, so callers never need to check first.
        mutating func markHeard() {
            isHeard = true
            unheardReason = nil
        }
    }

    /// How many replies are retained. "Up to", not "the most recent": eviction
    /// prefers heard replies, so the set is not strictly chronological.
    public static let capacity = 5

    /// Fraction of an utterance that counts as having heard it. Stopping
    /// earlier leaves the reply unheard, which is the point — a reply you
    /// cut off after two words is one you still want to replay.
    public static let heardThreshold = 0.8

    /// Newest first, matching display order.
    private(set) public var entries: [Entry] = []

    /// Id of the entry showing the undo strip, if any.
    ///
    /// The entry itself stays in `entries` at its own position: storing a
    /// removed copy plus an index meant a reply arriving during the undo window
    /// shifted that index, so undo restored the row in the wrong chronological
    /// place — and briefly pushed the list over capacity.
    private(set) public var pendingDeleteID: String?

    /// The entry evicted by the most recent insert, for the transient notice.
    private(set) public var lastEvicted: Entry?

    public init() {}

    public static func == (lhs: ReplyHistory, rhs: ReplyHistory) -> Bool {
        lhs.entries == rhs.entries
            && lhs.pendingDeleteID == rhs.pendingDeleteID
            && lhs.lastEvicted == rhs.lastEvicted
    }

    // MARK: - Insertion and eviction

    /// Record a reply. `unheardReason` is nil when it will be spoken now.
    ///
    /// `currentlyPlaying` is never evicted: dropping the reply being spoken
    /// would strand playback with no entry to update or mark heard.
    @discardableResult
    public mutating func insert(
        _ reply: VoiceReply,
        unheardReason: UnheardReason?,
        currentlyPlaying: String? = nil,
        queued: Set<String> = []
    ) -> Entry? {
        guard !entries.contains(where: { $0.id == reply.id }) else { return nil }

        entries.insert(Entry(reply: reply, unheardReason: unheardReason), at: 0)
        enforceCapacity(currentlyPlaying: currentlyPlaying, queued: queued)
        return entries.first
    }

    /// Trim to capacity, skipping entries that cannot be dropped yet.
    ///
    /// Deferred rather than immediate: a burst of six replies all speak, by the
    /// ratified speak-all rule, so evicting a QUEUED one leaves the queue about
    /// to play a reply with no history row — no progress target, nothing to
    /// mark heard, and a "current" the list cannot show. Protected entries are
    /// retained past capacity and trimmed by `settle` as each finishes.
    public mutating func enforceCapacity(
        currentlyPlaying: String? = nil,
        queued: Set<String> = []
    ) {
        lastEvicted = nil
        let protectedIDs = queued.union(currentlyPlaying.map { [$0] } ?? [])

        // LOOP: releasing protection can leave several entries over capacity at
        // once — a muted burst of eight drops six protections in one go.
        // Evicting a single victim per call left history permanently oversized.
        while entries.count > Self.capacity {
            let evictable = entries.indices.filter {
                !protectedIDs.contains(entries[$0].id) && !entries[$0].isPendingDeletion
            }
            guard !evictable.isEmpty else { return }

            // Heard-first: the reply you already listened to is the one you are
            // least likely to want back. Strict oldest-first would evict an
            // unheard reply while a heard one sat above it.
            let heard = evictable.filter { entries[$0].isHeard }
            // `entries` is newest-first, so the last index is the oldest.
            let victim = heard.last ?? evictable.last!

            // Reports the LAST eviction; the notice is a transient cue, not a
            // log, and a burst is one user-visible event.
            lastEvicted = entries.remove(at: victim)
        }
    }

    // MARK: - Heard tracking

    /// Report playback progress for a reply. Marks it heard at the threshold.
    ///
    /// The heard bit NEVER regresses: replaying a reply and stopping early
    /// cannot turn a heard reply unheard again.
    public mutating func reportProgress(_ progress: Double, for id: String) {
        guard progress >= Self.heardThreshold else { return }
        markHeard(id)
    }

    /// Playback of a reply finished. Heard regardless of reported progress —
    /// the final range callback can land short of the threshold.
    public mutating func markHeard(_ id: String) {
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return }
        entries[index].markHeard()
    }

    // MARK: - Queries

    /// Entries the user can act on — the pending-delete row shows an undo
    /// strip instead of a reply, so it is excluded from playback candidates.
    public var active: [Entry] { entries.filter { !$0.isPendingDeletion } }

    public var unheard: [Entry] { active.filter { !$0.isHeard } }

    /// Unheard replies oldest first — the order "Play unheard" speaks them in.
    public var unheardOldestFirst: [Entry] { unheard.reversed() }

    public func entry(id: String) -> Entry? { entries.first { $0.id == id } }

    public var isEmpty: Bool { entries.isEmpty }

    // MARK: - Delete with undo

    /// Remove a reply, retaining it for `undoDelete()`.
    ///
    /// Starting a second delete COMMITS the first: two pending deletes would
    /// need two undo strips and an ordering rule, and the interaction is not
    /// worth the ambiguity.
    @discardableResult
    public mutating func delete(id: String) -> Entry? {
        // Confirm the target exists BEFORE committing the previous pending
        // delete: `delete(unknownID)` used to silently make the real pending
        // row permanent, destroying an undo the user could still see.
        guard entries.contains(where: { $0.id == id }) else { return nil }

        // Only one row is ever undoable, so starting a second delete commits
        // the first — otherwise two strips would compete for one undo action.
        commitPendingDelete()
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return nil }
        entries[index].isPendingDeletion = true
        pendingDeleteID = id
        return entries[index]
    }

    /// Cancel the pending deletion. The row never moved, so it simply returns
    /// to normal in place.
    @discardableResult
    public mutating func undoDelete() -> Entry? {
        guard let id = pendingDeleteID,
              let index = entries.firstIndex(where: { $0.id == id }) else { return nil }
        entries[index].isPendingDeletion = false
        pendingDeleteID = nil
        return entries[index]
    }

    /// Let the pending delete become permanent — the undo window expired, or a
    /// second delete superseded it.
    public mutating func commitPendingDelete() {
        guard let id = pendingDeleteID else { return }
        entries.removeAll { $0.id == id }
        pendingDeleteID = nil
    }

    /// Clear the transient eviction notice.
    public mutating func clearEvictionNotice() {
        lastEvicted = nil
    }
}
