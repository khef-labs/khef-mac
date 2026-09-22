import XCTest
@testable import KhefVoiceCore

/// What the speak queue owns: the interrupt contract and the single-utterance
/// rule.
///
/// Retention moved to `ReplyHistory` — the queue used to keep its own
/// chronological `replayWindow`, which disagreed with heard-first eviction, so
/// a reply history had deliberately preserved could be missing here and Play
/// would silently do nothing. Those cases now live in `ReplyHistoryTests`.
///
/// The interrupt tests remain because of a bug Roger hit in the manual audio
/// gate: pressing record over a speaking reply, then stopping, replayed that
/// reply from the beginning every single time.
final class SpeechQueueReplayTests: XCTestCase {

    private func reply(_ id: String, _ content: String = "body") -> VoiceReply {
        VoiceReply(
            id: id,
            exchangeID: "ex-\(id)",
            targetSessionID: "session-1",
            targetLabel: "nonah",
            content: content,
            createdAt: nil
        )
    }

    // MARK: - The reported bug

    /// Interrupting must not leave the reply queued to speak again the moment
    /// the gate reopens.
    func testInterruptDoesNotRequeueTheInFlightReply() {
        var queue = SpeechQueue()
        queue.enqueue([reply("r1")])
        XCTAssertEqual(queue.next(gate: .open)?.id, "r1")

        queue.interrupt()

        XCTAssertFalse(queue.hasPending, "the interrupted reply must not be waiting to speak")
        XCTAssertNil(queue.next(gate: .open), "reopening the gate must not restart it")
    }

    /// The full shape Roger observed: speak, record over it, stop recording.
    func testStoppingARecordingDoesNotRestartTheInterruptedReply() {
        var queue = SpeechQueue()
        queue.enqueue([reply("r1", "Phase four is in progress.")])
        XCTAssertNotNil(queue.next(gate: .open))

        queue.interrupt()                                  // mic comes up
        XCTAssertNil(queue.next(gate: .recording))         // nothing speaks while it is live
        XCTAssertNil(queue.next(gate: .open), "stopping the recording must not resume playback")
    }

    /// An interrupt must not strand the queue: a reply arriving afterwards
    /// still speaks. Guards against "fixing" the bug by wedging `current`.
    func testAReplyArrivingAfterAnInterruptStillSpeaks() {
        var queue = SpeechQueue()
        queue.enqueue([reply("r1")])
        XCTAssertNotNil(queue.next(gate: .open))
        queue.interrupt()

        queue.enqueue([reply("r2")])

        XCTAssertEqual(queue.next(gate: .open)?.id, "r2", "later replies must still play")
    }

    // MARK: - Queue membership

    /// Muting drops the audio backlog. Retention is history's problem, not the
    /// queue's — nothing here is expected to survive.
    func testClearPendingEmptiesTheQueue() {
        var queue = SpeechQueue()
        queue.enqueue([reply("r1"), reply("r2")])

        queue.clearPending()

        XCTAssertFalse(queue.hasPending)
        XCTAssertTrue(queue.pendingIDs.isEmpty)
    }

    /// Repeat server delivery must not queue the same reply twice.
    func testARedeliveredReplyIsNotQueuedAgain() {
        var queue = SpeechQueue()
        queue.enqueue([reply("r1"), reply("r2")])

        let added = queue.enqueue([reply("r1")])

        XCTAssertTrue(added.isEmpty, "already seen")
        XCTAssertEqual(queue.pendingIDs, ["r1", "r2"])
    }

    /// `pendingIDs` is what history protects from eviction, so it must reflect
    /// what is actually still waiting.
    func testPendingIDsShrinkAsRepliesAreTaken() {
        var queue = SpeechQueue()
        queue.enqueue([reply("r1"), reply("r2")])

        _ = queue.next(gate: .open)

        XCTAssertEqual(queue.pendingIDs, ["r2"], "the one now speaking is no longer pending")
    }

    // MARK: - Replay

    /// The caller chooses the reply; the queue only decides whether the
    /// synthesizer is free.
    func testBeginReplayOccupiesTheSynthesizer() {
        var queue = SpeechQueue()
        let r1 = reply("r1", "Interrupted.")

        XCTAssertTrue(queue.beginReplay(r1))

        XCTAssertEqual(queue.current?.id, "r1")
    }

    /// Replay must not overlap live playback — the sequential-speech rule.
    func testBeginReplayIsRefusedWhileSomethingIsSpeaking() {
        var queue = SpeechQueue()
        queue.enqueue([reply("r1")])
        XCTAssertEqual(queue.next(gate: .open)?.id, "r1")

        XCTAssertFalse(queue.beginReplay(reply("r2")), "must not speak over the current utterance")
        XCTAssertEqual(queue.current?.id, "r1", "the in-flight entry is untouched")
    }

    /// The queue no longer gatekeeps WHICH replies are replayable: history
    /// does. A reply the queue never saw can still be replayed.
    func testBeginReplayAcceptsAReplyTheQueueNeverQueued() {
        var queue = SpeechQueue()

        XCTAssertTrue(
            queue.beginReplay(reply("never-queued")),
            "history decides retention, not the queue"
        )
    }

    /// Replay is repeatable — it consumes nothing.
    func testAReplyCanBeReplayedMoreThanOnce() {
        var queue = SpeechQueue()
        let r1 = reply("r1")
        queue.enqueue([r1])
        XCTAssertNotNil(queue.next(gate: .open))
        queue.finishedSpeaking()

        XCTAssertTrue(queue.beginReplay(r1))
        queue.finishedSpeaking()
        XCTAssertTrue(queue.beginReplay(r1), "replaying does not consume anything")
    }

    /// Replay is an audio action only: it must not disturb ACK bookkeeping.
    func testReplayDoesNotAlterAcknowledgementState() {
        var queue = SpeechQueue()
        let r1 = reply("r1")
        queue.enqueue([r1])
        XCTAssertNotNil(queue.next(gate: .open))
        queue.finishedSpeaking()
        for id in queue.takeUnacknowledged(gate: .open) { queue.ackSucceeded(id) }
        XCTAssertFalse(queue.hasUnacknowledged)

        XCTAssertTrue(queue.beginReplay(r1))

        XCTAssertFalse(queue.hasUnacknowledged, "replay must not re-open a settled ACK")
    }

    /// Removing a reply drops it from the queue but keeps the ACK obligation:
    /// it was delivered, and the server holds it until acknowledged.
    func testRemoveDropsFromTheQueueButKeepsTheACKObligation() {
        var queue = SpeechQueue()
        queue.enqueue([reply("r1"), reply("r2")])

        queue.remove(id: "r1")

        XCTAssertEqual(queue.pendingIDs, ["r2"], "it will never speak")
        XCTAssertTrue(queue.hasUnacknowledged, "but it is still owed an ACK")
    }

    /// Removing the reply being spoken reports that the synthesizer must stop.
    func testRemovingTheCurrentReplyReportsIt() {
        var queue = SpeechQueue()
        queue.enqueue([reply("r1")])
        XCTAssertNotNil(queue.next(gate: .open))

        XCTAssertTrue(queue.remove(id: "r1"), "the caller must stop the synthesizer")
        XCTAssertNil(queue.current)
    }
}
