import XCTest
@testable import KhefVoiceCore

/// Agent replies are ordinary markdown-heavy output — the verified end-to-end
/// reply was 966 characters with a table, a code fence and backticks. Reading
/// that verbatim would be unusable.
final class SpeechTextTests: XCTestCase {

    func testRemovesFencedCodeBlocks() {
        let out = SpeechText.prepare("Here is the fix:\n```\nlet x = 1\n```\nThat is all.")
        XCTAssertFalse(out.contains("let x = 1"))
        XCTAssertTrue(out.contains("Here is the fix"))
        XCTAssertTrue(out.contains("That is all"))
    }

    func testKeepsInlineCodeWordsWithoutBackticks() {
        let out = SpeechText.prepare("Call `printf` instead.")
        XCTAssertEqual(out, "Call printf instead.")
    }

    func testDropsMarkdownTableRows() {
        let out = SpeechText.prepare("Results:\n| Step | Result |\n|---|---|\n| Send | ok |\nDone.")
        XCTAssertFalse(out.contains("|"))
        XCTAssertTrue(out.contains("Results"))
        XCTAssertTrue(out.contains("Done."))
    }

    func testKeepsLinkTextAndDropsURL() {
        let out = SpeechText.prepare("See [the plan](http://localhost:5174/memories/abc) for detail.")
        XCTAssertTrue(out.contains("the plan"))
        XCTAssertFalse(out.contains("localhost"))
    }

    func testRemovesBareURLsAndUUIDs() {
        let out = SpeechText.prepare(
            "Exchange 00000000-0000-7000-8000-000000000001 at https://example.com/x done."
        )
        XCTAssertFalse(out.contains("00000000-0000-7000-8000-000000000001"))
        XCTAssertFalse(out.contains("example.com"))
        XCTAssertTrue(out.contains("done"))
    }

    func testStripsEmphasisHeadingsAndBullets() {
        let out = SpeechText.prepare("## Summary\n- **bold** point\n- another\n> quoted")
        XCTAssertFalse(out.contains("##"))
        XCTAssertFalse(out.contains("**"))
        XCTAssertFalse(out.contains("- "))
        XCTAssertTrue(out.contains("bold point"))
        XCTAssertTrue(out.contains("quoted"))
    }

    func testTruncatesLongRepliesAtASentenceBoundary() {
        let sentence = "This is a sentence that is reasonably long. "
        let raw = String(repeating: sentence, count: 100)
        let out = SpeechText.prepare(raw)

        XCTAssertLessThanOrEqual(out.count, SpeechText.maxSpokenCharacters)
        XCTAssertTrue(
            out.hasSuffix(".") || out.hasSuffix("!") || out.hasSuffix("?"),
            "truncation should land on a sentence boundary, got: ...\(out.suffix(40))"
        )
    }

    func testReturnsEmptyForContentThatIsEntirelyUnspeakable() {
        let out = SpeechText.prepare("```\nonly code\n```")
        XCTAssertTrue(out.isEmpty, "a code-only reply has nothing worth speaking")
    }

    /// The exact shape the live end-to-end reply took.
    func testHandlesARealisticAgentReply() {
        let raw = """
        Exchange is **armed** and waiting.

        | Step | Result |
        |---|---|
        | Create | `delivered: true` |

        Run `/tmp/e2e-check.sh` once this turn ends.
        """
        let out = SpeechText.prepare(raw)
        XCTAssertFalse(out.contains("|"))
        XCTAssertFalse(out.contains("**"))
        XCTAssertTrue(out.contains("Exchange is armed and waiting"))
    }

    // MARK: - Preparation (sentence ranges for the progress highlight)

    /// The reply list displays the PREPARED text, because AV reports progress
    /// as ranges into the string it was given. Highlighting raw markdown with
    /// those ranges would be off by however much was stripped.
    func testPreparationSpokenTextMatchesPrepare() {
        let raw = "Here is **the fix**:\n```\nlet x = 1\n```\nDone."
        let prep = SpeechText.preparation(raw)

        XCTAssertEqual(prep.spoken, SpeechText.prepare(raw))
        XCTAssertFalse(prep.spoken.contains("let x = 1"), "the fence is gone from what is spoken")
    }

    func testSentenceRangesCoverTheWholeString() {
        let prep = SpeechText.preparation("One. Two! Three?")

        let covered = prep.sentences.reduce(0) { $0 + prep.spoken.distance(from: $1.lowerBound, to: $1.upperBound) }
        XCTAssertEqual(covered, prep.spoken.count, "no character falls outside a sentence")
    }

    func testSentencesSplitOnTerminators() {
        let prep = SpeechText.preparation("First one. Second one! Third one?")

        XCTAssertEqual(prep.sentences.count, 3)
        XCTAssertEqual(String(prep.spoken[prep.sentences[0]]), "First one. ")
    }

    /// "Done!!  Next." is two sentences, not four — a run of terminators and
    /// the space after it belong to the sentence they end.
    func testRunsOfTerminatorsDoNotSplitFurther() {
        let prep = SpeechText.preparation("Done!!  Next.")

        XCTAssertEqual(prep.sentences.count, 2)
    }

    /// Trailing text with no terminator is still a sentence, or the highlight
    /// would blank out on the last fragment.
    func testTrailingTextWithoutATerminatorIsASentence() {
        let prep = SpeechText.preparation("Finished. And then this")

        XCTAssertEqual(prep.sentences.count, 2)
        XCTAssertEqual(String(prep.spoken[prep.sentences[1]]), "And then this")
    }

    func testEmptyTextHasNoSentences() {
        XCTAssertTrue(SpeechText.preparation("").sentences.isEmpty)
    }

    func testSentenceIndexLocatesTheSpokenSentence() {
        let prep = SpeechText.preparation("One. Two. Three.")

        XCTAssertEqual(prep.sentenceIndex(containingUTF16Offset: 0), 0)
        XCTAssertEqual(prep.sentenceIndex(containingUTF16Offset: 6), 1, "inside the second")
        XCTAssertNil(prep.sentenceIndex(containingUTF16Offset: 999), "past the end")
    }

    func testProgressIsClampedToZeroAndOne() {
        let prep = SpeechText.preparation("Ten chars.")

        XCTAssertEqual(prep.progress(atUTF16Offset: 0), 0, accuracy: 0.001)
        XCTAssertEqual(prep.progress(atUTF16Offset: prep.spoken.utf16.count), 1, accuracy: 0.001)
        XCTAssertEqual(prep.progress(atUTF16Offset: 9999), 1, accuracy: 0.001, "clamped")
        XCTAssertEqual(prep.progress(atUTF16Offset: -5), 0, accuracy: 0.001, "clamped")
    }

    /// AV reports UTF-16 offsets. An emoji is ONE Character but TWO code
    /// units, so a Character-based denominator reports progress past 100% and
    /// can index out of range.
    func testProgressUsesUTF16UnitsNotCharacters() {
        // Several emoji, so the UTF-16 length exceeds the Character count by
        // more than one and a midpoint offset can distinguish the denominators.
        let prep = SpeechText.preparation("Ship it 🚀🚀🚀🚀 now and then some more text here.")

        XCTAssertGreaterThan(
            prep.spoken.utf16.count, prep.spoken.count,
            "precondition: the emoji makes these differ"
        )
        XCTAssertEqual(
            prep.progress(atUTF16Offset: prep.spoken.utf16.count), 1.0, accuracy: 0.001,
            "the full UTF-16 length is exactly 100%"
        )

        // The discriminating case: an offset PAST the Character count but
        // within the UTF-16 count. A Character denominator reports > 100% here,
        // which a progress bar renders as overfull.
        let beyondCharacterCount = prep.spoken.count + 1
        XCTAssertLessThanOrEqual(
            prep.progress(atUTF16Offset: beyondCharacterCount), 1.0,
            "a UTF-16 offset past the Character count is still within range"
        )
        XCTAssertLessThan(
            prep.progress(atUTF16Offset: beyondCharacterCount), 1.0,
            "and is not yet complete — a Character denominator would say it is"
        )
    }

    /// The offset that lands at the end of an emoji must still resolve, rather
    /// than falling outside every sentence and blanking the highlight.
    func testSentenceLookupSurvivesEmoji() {
        let prep = SpeechText.preparation("Ship it 🚀 now. Then rest.")

        let offset = prep.spoken.utf16.count - 1
        XCTAssertNotNil(
            prep.sentenceIndex(containingUTF16Offset: offset),
            "a late offset still resolves to a sentence"
        )
    }

    /// Combining marks: "e" + U+0301 is one Character, two code units.
    func testSentenceLookupSurvivesCombiningMarks() {
        let prep = SpeechText.preparation("Cafe\u{0301} opens. Then closes.")

        XCTAssertGreaterThan(prep.spoken.utf16.count, prep.spoken.count)
        XCTAssertEqual(prep.sentenceIndex(containingUTF16Offset: 0), 0)
        XCTAssertNotNil(prep.sentenceIndex(containingUTF16Offset: prep.spoken.utf16.count - 1))
    }

    /// Technical prose is full of dots that are not sentence ends. Splitting on
    /// punctuation would break the highlight mid-phrase.
    func testDecimalsAndVersionsDoNotSplitSentences() {
        let prep = SpeechText.preparation("Rate is 0.45 now. Version v1.2 shipped.")

        XCTAssertEqual(prep.sentences.count, 2, "two sentences, not five")
    }

    // MARK: - Timestamps

    /// The server emits ISO-8601 both with and without fractional seconds. A
    /// parser configured for one silently returns nil for the other, which
    /// would drop the timestamp rather than fail loudly.
    func testParsesISO8601WithFractionalSeconds() {
        let reply = VoiceReply(
            id: "r1", exchangeID: "e", targetSessionID: "s", targetLabel: nil,
            content: "x", createdAt: "2026-09-17T12:34:56.789Z"
        )
        XCTAssertNotNil(reply.receivedAt)
    }

    func testParsesISO8601WithoutFractionalSeconds() {
        let reply = VoiceReply(
            id: "r1", exchangeID: "e", targetSessionID: "s", targetLabel: nil,
            content: "x", createdAt: "2026-09-17T12:34:56Z"
        )
        XCTAssertNotNil(reply.receivedAt)
    }

    func testParsesISO8601WithAnOffset() {
        let reply = VoiceReply(
            id: "r1", exchangeID: "e", targetSessionID: "s", targetLabel: nil,
            content: "x", createdAt: "2026-09-17T07:34:56-05:00"
        )
        XCTAssertNotNil(reply.receivedAt)
    }

    /// Both forms must denote the same instant, so relative times do not jump
    /// depending on which server path produced the reply.
    func testBothFormsAgreeOnTheInstant() {
        func at(_ stamp: String) -> Date? {
            VoiceReply(
                id: "r", exchangeID: "e", targetSessionID: "s", targetLabel: nil,
                content: "x", createdAt: stamp
            ).receivedAt
        }

        XCTAssertEqual(
            at("2026-09-17T12:34:56.000Z")?.timeIntervalSince1970,
            at("2026-09-17T12:34:56Z")?.timeIntervalSince1970
        )
    }

    func testAMissingTimestampIsNil() {
        let reply = VoiceReply(
            id: "r1", exchangeID: "e", targetSessionID: "s", targetLabel: nil,
            content: "x", createdAt: nil
        )
        XCTAssertNil(reply.receivedAt)
    }

    func testAnUnparseableTimestampIsNil() {
        let reply = VoiceReply(
            id: "r1", exchangeID: "e", targetSessionID: "s", targetLabel: nil,
            content: "x", createdAt: "yesterday"
        )
        XCTAssertNil(reply.receivedAt)
    }
}
