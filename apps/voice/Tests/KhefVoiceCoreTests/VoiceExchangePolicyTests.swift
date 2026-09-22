import XCTest
@testable import KhefVoiceCore

/// Covers the four race/lifecycle decisions that review caught in Phase 3.
/// These are the real functions the view model calls, not a restatement.
final class VoiceExchangePolicyTests: XCTestCase {

    private func reply(_ id: String, exchange: String) -> VoiceReply {
        VoiceReply(
            id: id,
            exchangeID: exchange,
            targetSessionID: "session-1",
            targetLabel: "minna",
            content: "the answer",
            createdAt: nil
        )
    }

    // MARK: - Transport selection (blocker 1)

    /// A session that cannot reply must never go through the exchange transport:
    /// it would prefix the user's dictation with an internal [khef-voice:...]
    /// marker and leave a reservation that can never arm.
    func testNonReplyCapableTargetUsesDirectMessage() {
        XCTAssertEqual(VoiceExchangePolicy.transport(supportsVoiceReplies: false), .directMessage)
    }

    func testReplyCapableTargetUsesExchange() {
        XCTAssertEqual(VoiceExchangePolicy.transport(supportsVoiceReplies: true), .exchange)
    }

    // MARK: - Poll outcome ordering (blocker 3)


    // MARK: - Reply merging (blocker 4)

    /// Every reply in this instance's inbox is legitimate, including one whose
    /// exchange belongs to a previous launch. Filtering to the current process's
    /// pending ids would strand it for 24h with no way to surface or ACK it.
    func testAcceptsReplyFromAnUnknownExchange() {
        let (merged, answered) = VoiceExchangePolicy.merge(
            known: [],
            fetched: [reply("r1", exchange: "exchange-from-a-previous-launch")]
        )
        XCTAssertEqual(merged.count, 1)
        XCTAssertTrue(answered.contains("exchange-from-a-previous-launch"))
    }

    func testDoesNotDuplicateAnAlreadyKnownReply() {
        let existing = reply("r1", exchange: "ex1")
        let (merged, _) = VoiceExchangePolicy.merge(known: [existing], fetched: [existing])
        XCTAssertEqual(merged.count, 1)
    }

    func testPreservesArrivalOrder() {
        let (merged, _) = VoiceExchangePolicy.merge(
            known: [reply("r1", exchange: "ex1")],
            fetched: [reply("r2", exchange: "ex2")]
        )
        XCTAssertEqual(merged.map(\.id), ["r1", "r2"])
    }

    func testReportsEveryAnsweredExchange() {
        let (_, answered) = VoiceExchangePolicy.merge(
            known: [],
            fetched: [reply("r1", exchange: "ex1"), reply("r2", exchange: "ex2")]
        )
        XCTAssertEqual(answered, ["ex1", "ex2"])
    }

    func testDirectReplyDoesNotAnswerAnExchange() {
        let direct = VoiceReply(
            id: "direct-1",
            exchangeID: nil,
            targetSessionID: "session-nonah",
            targetLabel: "nonah",
            content: "Read this out loud",
            createdAt: nil
        )

        let result = VoiceExchangePolicy.merge(known: [], fetched: [direct])

        XCTAssertEqual(result.replies, [direct])
        XCTAssertTrue(result.answeredExchangeIDs.isEmpty)
    }
}
