import XCTest
@testable import KhefVoiceCore

/// Retention, heard state, eviction and delete-with-undo.
///
/// Deliberately separate from `SpeechQueue`: that type owns delivery order and
/// the two-phase ACK, and nothing here may perturb it. "Heard" in particular is
/// orthogonal to delivered/ACKed — a muted reply is acknowledged but unheard,
/// which is the normal case and the reason this feature exists.
final class ReplyHistoryTests: XCTestCase {

    private func reply(_ id: String) -> VoiceReply {
        VoiceReply(
            id: id,
            exchangeID: "ex-\(id)",
            targetSessionID: "s1",
            targetLabel: "lilla",
            content: "Body of \(id).",
            createdAt: nil
        )
    }

    private func filled(_ ids: [String], unheard: Bool = false) -> ReplyHistory {
        var history = ReplyHistory()
        for id in ids {
            history.insert(reply(id), unheardReason: unheard ? .muted : nil)
            if !unheard { history.markHeard(id) }
        }
        return history
    }

    // MARK: - Insertion

    func testNewestFirst() {
        let history = filled(["r1", "r2", "r3"])
        XCTAssertEqual(history.entries.map(\.id), ["r3", "r2", "r1"])
    }

    func testARedeliveredReplyIsNotInsertedTwice() {
        var history = ReplyHistory()
        history.insert(reply("r1"), unheardReason: nil)
        history.insert(reply("r1"), unheardReason: nil)

        XCTAssertEqual(history.entries.count, 1)
    }

    func testTheUnheardReasonIsRecordedAtInsertion() {
        var history = ReplyHistory()
        history.insert(reply("muted"), unheardReason: .muted)
        history.insert(reply("deferred"), unheardReason: .recording)
        history.insert(reply("spoken"), unheardReason: nil)

        XCTAssertEqual(history.entry(id: "muted")?.unheardReason, .muted)
        XCTAssertEqual(history.entry(id: "deferred")?.unheardReason, .recording)
        XCTAssertNil(history.entry(id: "spoken")?.unheardReason)
    }

    /// A reply that starts speaking immediately is still unheard until playback
    /// passes the threshold — starting is not hearing.
    func testAReplyBeingSpokenStartsUnheard() {
        var history = ReplyHistory()
        history.insert(reply("r1"), unheardReason: nil)

        XCTAssertFalse(history.entry(id: "r1")!.isHeard)
        XCTAssertEqual(history.unheard.map(\.id), ["r1"])
    }

    // MARK: - Heard tracking

    func testProgressBelowTheThresholdDoesNotMarkHeard() {
        var history = ReplyHistory()
        history.insert(reply("r1"), unheardReason: nil)

        history.reportProgress(0.79, for: "r1")

        XCTAssertFalse(history.entry(id: "r1")!.isHeard, "stopping early leaves it unheard")
    }

    func testProgressAtTheThresholdMarksHeard() {
        var history = ReplyHistory()
        history.insert(reply("r1"), unheardReason: nil)

        history.reportProgress(ReplyHistory.heardThreshold, for: "r1")

        XCTAssertTrue(history.entry(id: "r1")!.isHeard)
    }

    /// Finishing counts even when the final range callback lands short.
    func testFinishingMarksHeardRegardlessOfReportedProgress() {
        var history = ReplyHistory()
        history.insert(reply("r1"), unheardReason: nil)
        history.reportProgress(0.5, for: "r1")

        history.markHeard("r1")

        XCTAssertTrue(history.entry(id: "r1")!.isHeard)
    }

    /// Replaying and stopping early must not un-hear a reply.
    func testTheHeardBitNeverRegresses() {
        var history = ReplyHistory()
        history.insert(reply("r1"), unheardReason: nil)
        history.markHeard("r1")

        history.reportProgress(0.1, for: "r1")

        XCTAssertTrue(history.entry(id: "r1")!.isHeard, "heard is one-way")
    }

    /// Hearing clears the reason, so a played-back muted reply stops being
    /// labeled "arrived while muted".
    func testHearingClearsTheUnheardReason() {
        var history = ReplyHistory()
        history.insert(reply("r1"), unheardReason: .muted)

        history.markHeard("r1")

        XCTAssertNil(history.entry(id: "r1")?.unheardReason)
        XCTAssertTrue(history.unheard.isEmpty)
    }

    func testUnheardOldestFirstIsThePlayOrder() {
        var history = ReplyHistory()
        for id in ["r1", "r2", "r3"] { history.insert(reply(id), unheardReason: .muted) }

        XCTAssertEqual(history.unheardOldestFirst.map(\.id), ["r1", "r2", "r3"])
    }

    // MARK: - Eviction

    func testCapacityIsEnforced() {
        let history = filled(["r1", "r2", "r3", "r4", "r5", "r6"])
        XCTAssertEqual(history.entries.count, ReplyHistory.capacity)
    }

    /// All heard: plain oldest-first.
    func testWithEverythingHeardTheOldestIsEvicted() {
        let history = filled(["r1", "r2", "r3", "r4", "r5", "r6"])
        XCTAssertEqual(history.entries.map(\.id), ["r6", "r5", "r4", "r3", "r2"])
    }

    /// The point of heard-first: an unheard reply outranks an older heard one.
    func testAHeardReplyIsEvictedBeforeAnUnheardOlderOne() {
        var history = ReplyHistory()
        history.insert(reply("oldest-unheard"), unheardReason: .muted)
        for id in ["h1", "h2", "h3", "h4"] {
            history.insert(reply(id), unheardReason: nil)
            history.markHeard(id)
        }

        history.insert(reply("new"), unheardReason: nil)

        XCTAssertTrue(
            history.entries.contains { $0.id == "oldest-unheard" },
            "the unheard reply survives even though it is oldest"
        )
        XCTAssertEqual(history.lastEvicted?.id, "h1", "the oldest HEARD one went instead")
    }

    /// When nothing has been heard, fall back to oldest-first.
    func testWithEverythingUnheardTheOldestIsEvicted() {
        var history = ReplyHistory()
        for id in ["r1", "r2", "r3", "r4", "r5"] {
            history.insert(reply(id), unheardReason: .muted)
        }

        history.insert(reply("r6"), unheardReason: .muted)

        XCTAssertEqual(history.lastEvicted?.id, "r1")
        XCTAssertEqual(history.entries.count, ReplyHistory.capacity)
    }

    /// Evicting the reply being spoken would strand playback with no entry.
    func testTheCurrentlyPlayingReplyIsNeverEvicted() {
        var history = ReplyHistory()
        // r1 is oldest AND heard, so it is the natural victim.
        history.insert(reply("r1"), unheardReason: nil)
        history.markHeard("r1")
        for id in ["r2", "r3", "r4", "r5"] {
            history.insert(reply(id), unheardReason: nil)
            history.markHeard(id)
        }

        history.insert(reply("r6"), unheardReason: nil, currentlyPlaying: "r1")

        XCTAssertTrue(history.entries.contains { $0.id == "r1" }, "protected while playing")
        XCTAssertEqual(history.lastEvicted?.id, "r2", "the next oldest heard went instead")
    }

    func testEvictionNoticeIsClearedOnRequest() {
        var history = filled(["r1", "r2", "r3", "r4", "r5", "r6"])
        XCTAssertNotNil(history.lastEvicted)

        history.clearEvictionNotice()

        XCTAssertNil(history.lastEvicted)
    }

    func testAnInsertThatEvictsNothingReportsNoEviction() {
        var history = filled(["r1", "r2"])
        history.insert(reply("r3"), unheardReason: nil)

        XCTAssertNil(history.lastEvicted)
    }

    // MARK: - Delete and undo

    /// The row keeps its slot and shows the undo strip; it is not yet gone.
    func testDeleteMarksTheRowPendingWithoutRemovingIt() {
        var history = filled(["r1", "r2", "r3"])

        history.delete(id: "r2")

        XCTAssertEqual(history.entries.map(\.id), ["r3", "r2", "r1"], "slot retained")
        XCTAssertTrue(history.entry(id: "r2")!.isPendingDeletion)
        XCTAssertEqual(history.active.map(\.id), ["r3", "r1"], "but not actionable")
    }

    func testCommitRemovesThePendingRow() {
        var history = filled(["r1", "r2", "r3"])
        history.delete(id: "r2")

        history.commitPendingDelete()

        XCTAssertEqual(history.entries.map(\.id), ["r3", "r1"])
    }

    /// The row never moved, so undo restores order by construction.
    func testUndoReturnsTheRowInPlace() {
        var history = filled(["r1", "r2", "r3"])
        history.delete(id: "r2")

        history.undoDelete()

        XCTAssertEqual(history.entries.map(\.id), ["r3", "r2", "r1"], "still in the middle")
        XCTAssertFalse(history.entry(id: "r2")!.isPendingDeletion)
    }

    /// The ordering bug: a reply arriving during the undo window used to shift
    /// the saved index, so undo put the row back in the wrong place.
    func testAReplyArrivingDuringTheUndoWindowDoesNotMoveTheRow() {
        var history = filled(["r1", "r2", "r3"])
        history.delete(id: "r2")

        history.insert(reply("r4"), unheardReason: nil)
        history.undoDelete()

        XCTAssertEqual(
            history.entries.map(\.id), ["r4", "r3", "r2", "r1"],
            "r2 is still between r3 and r1, not relocated"
        )
    }

    /// The capacity bug: delete then insert then undo used to reach 6.
    func testCapacityHoldsAcrossDeleteInsertUndo() {
        var history = filled(["r1", "r2", "r3", "r4", "r5"])
        history.delete(id: "r3")

        history.insert(reply("r6"), unheardReason: nil)
        history.undoDelete()

        XCTAssertLessThanOrEqual(
            history.entries.count, ReplyHistory.capacity,
            "never exceeds capacity, at any point in the sequence"
        )
    }

    func testUndoAfterTheWindowExpiredDoesNothing() {
        var history = filled(["r1", "r2"])
        history.delete(id: "r1")
        history.commitPendingDelete()

        XCTAssertNil(history.undoDelete())
        XCTAssertEqual(history.entries.map(\.id), ["r2"], "the delete stuck")
    }

    /// Two pending deletes would need two undo strips and an ordering rule.
    func testASecondDeleteCommitsTheFirst() {
        var history = filled(["r1", "r2", "r3"])
        history.delete(id: "r1")

        history.delete(id: "r2")

        XCTAssertEqual(history.pendingDeleteID, "r2", "only the newest is undoable")
        history.undoDelete()
        XCTAssertEqual(history.entries.map(\.id), ["r3", "r2"], "r1 is gone for good")
    }

    /// A row awaiting undo must not be evicted out from under the strip.
    func testThePendingDeleteRowIsNotEvicted() {
        var history = filled(["r1", "r2", "r3", "r4", "r5"])
        history.delete(id: "r1")          // oldest and heard: the natural victim

        history.insert(reply("r6"), unheardReason: nil)

        XCTAssertTrue(history.entries.contains { $0.id == "r1" }, "still undoable")
        XCTAssertEqual(history.lastEvicted?.id, "r2")
    }

    func testDeletingAnUnknownIDIsANoOp() {
        var history = filled(["r1"])

        XCTAssertNil(history.delete(id: "nope"))
        XCTAssertEqual(history.entries.count, 1)
    }

    /// A failed delete must not destroy the undo the user can still see.
    ///
    /// The commit used to run BEFORE the requested id was resolved, so
    /// `delete(unknownID)` silently made the real pending row permanent.
    func testDeletingAnUnknownIDPreservesTheExistingUndoStrip() {
        var history = filled(["r1", "r2"])
        history.delete(id: "r1")
        XCTAssertEqual(history.pendingDeleteID, "r1")

        history.delete(id: "does-not-exist")

        XCTAssertEqual(history.pendingDeleteID, "r1", "the undo strip survives")
        XCTAssertNotNil(history.undoDelete(), "and undo still works")
        XCTAssertEqual(history.entries.map(\.id), ["r2", "r1"], "r1 came back")
    }

    /// Once committed, the slot is free and the next arrival does not evict.
    func testACommittedDeleteMakesRoomWithoutEviction() {
        var history = filled(["r1", "r2", "r3", "r4", "r5"])
        history.delete(id: "r3")
        history.commitPendingDelete()

        history.insert(reply("r6"), unheardReason: nil)

        XCTAssertNil(history.lastEvicted, "the delete already made room")
        XCTAssertEqual(history.entries.count, ReplyHistory.capacity)
    }
}
