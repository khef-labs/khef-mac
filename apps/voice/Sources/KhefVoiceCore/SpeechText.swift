import Foundation

/// Turns an agent reply into something worth listening to.
///
/// The plan originally assumed `voice_mode` would make replies short and
/// markdown-free. It cannot: that flag lives in the HTTP chat route and live
/// terminal messages never traverse it. So replies arrive as ordinary agent
/// output — the verified end-to-end reply was 966 characters with a markdown
/// table, a fenced code block, backticks and quotes.
///
/// Reading that aloud verbatim would be unusable, so this strips what does not
/// belong in speech. Pure logic, in the core target, so it is testable.
public enum SpeechText {

    /// Hard ceiling on what is spoken at once.
    ///
    /// A long reply read in full would hold the microphone and the user's
    /// attention for minutes. Truncation is deliberate: the full text stays
    /// visible, and speech is a summary channel.
    public static let maxSpokenCharacters = 1200

    /// The spoken form of a reply, plus the sentence boundaries within it.
    ///
    /// `AVSpeechSynthesizer` reports progress as ranges into the string it was
    /// GIVEN — the prepared text — not the raw markdown. Handing those ranges
    /// to a view showing raw text would highlight the wrong words, off by
    /// however much was stripped (a fenced block can be hundreds of characters).
    ///
    /// Rather than maintain a raw↔prepared offset map through a chain of regex
    /// replacements, the reply list DISPLAYS this prepared text. It is what is
    /// actually spoken, so a highlight driven by AV ranges cannot desync. The
    /// raw markdown stays on `VoiceReply.content` for copy.
    public struct Preparation: Equatable {
        /// Exactly what is handed to the synthesizer.
        public let spoken: String
        /// Sentence ranges within `spoken`, in order. Used to highlight the
        /// sentence being read and to show what has already been read.
        public let sentences: [Range<String.Index>]

        public init(spoken: String, sentences: [Range<String.Index>]) {
            self.spoken = spoken
            self.sentences = sentences
        }

        /// The sentence containing a UTF-16 offset, as an index into
        /// `sentences`. Nil when the offset is past the end.
        ///
        /// The unit is UTF-16 because that is what `AVSpeechSynthesizer`
        /// reports: its `NSRange` offsets index UTF-16 code units, not Swift
        /// `Character`s. Treating them as Characters drifts on any emoji or
        /// combining mark — an emoji is one Character but two code units — and
        /// can index past the end outright.
        public func sentenceIndex(containingUTF16Offset offset: Int) -> Int? {
            guard let target = index(atUTF16Offset: offset) else { return nil }
            return sentences.firstIndex { $0.contains(target) }
        }

        /// Fraction spoken, 0...1, by UTF-16 code unit. `AVSpeechSynthesizer`
        /// gives no duration, so position is the only progress signal available
        /// before playback ends.
        public func progress(atUTF16Offset offset: Int) -> Double {
            let total = spoken.utf16.count
            guard total > 0 else { return 1 }
            return min(max(Double(offset) / Double(total), 0), 1)
        }

        /// Convert a UTF-16 offset to a `String.Index`, or nil when it is out
        /// of range or lands inside a surrogate pair.
        func index(atUTF16Offset offset: Int) -> String.Index? {
            guard offset >= 0, offset < spoken.utf16.count else { return nil }
            let utf16Index = spoken.utf16.index(spoken.utf16.startIndex, offsetBy: offset)
            return String.Index(utf16Index, within: spoken)
        }
    }

    /// Prepare a reply for speech, keeping the sentence structure.
    public static func preparation(_ raw: String) -> Preparation {
        let spoken = prepare(raw)
        return Preparation(spoken: spoken, sentences: sentenceRanges(in: spoken))
    }

    /// Sentence ranges, using Foundation's tokenizer rather than punctuation.
    ///
    /// A hand-rolled scan that breaks on every `.` splits the technical prose
    /// these replies are made of: `v1.2`, `0.45`, `e.g.`, and file names all
    /// become sentence boundaries, so the highlight would jump mid-phrase.
    /// `enumerateSubstrings(in:options:.bySentences)` knows those cases.
    ///
    /// Ranges are contiguous and cover the whole string — the enumeration can
    /// leave gaps around whitespace, and a gap would blank the highlight as
    /// speech crossed it, so any gap is absorbed into the preceding sentence.
    static func sentenceRanges(in text: String) -> [Range<String.Index>] {
        guard !text.isEmpty else { return [] }

        var ranges: [Range<String.Index>] = []
        text.enumerateSubstrings(
            in: text.startIndex..<text.endIndex,
            options: [.bySentences, .substringNotRequired]
        ) { _, range, _, _ in
            ranges.append(range)
        }

        guard !ranges.isEmpty else { return [text.startIndex..<text.endIndex] }

        // Close gaps so every character belongs to exactly one sentence.
        var contiguous: [Range<String.Index>] = []
        var cursor = text.startIndex
        for range in ranges {
            let end = range.upperBound
            contiguous.append(cursor..<end)
            cursor = end
        }
        if cursor < text.endIndex {
            // Trailing text the tokenizer did not claim.
            contiguous[contiguous.count - 1] = contiguous[contiguous.count - 1].lowerBound..<text.endIndex
        }
        return contiguous
    }

    public static func prepare(_ raw: String) -> String {
        var text = raw

        // Fenced code blocks: unspeakable, and usually long.
        text = text.replacingOccurrences(
            of: "```[\\s\\S]*?```",
            with: " ",
            options: .regularExpression
        )
        // Inline code: keep the words, drop the backticks.
        text = text.replacingOccurrences(of: "`([^`]*)`", with: "$1", options: .regularExpression)

        // Markdown tables read as a wall of pipes.
        text = text.split(separator: "\n", omittingEmptySubsequences: false)
            .filter { line in
                let t = line.trimmingCharacters(in: .whitespaces)
                if t.hasPrefix("|") { return false }
                // Separator rows like |---|---|
                if !t.isEmpty, t.allSatisfy({ "-|: ".contains($0) }) { return false }
                return true
            }
            .joined(separator: "\n")

        // Links: keep the label, drop the URL.
        text = text.replacingOccurrences(
            of: "\\[([^\\]]*)\\]\\([^)]*\\)",
            with: "$1",
            options: .regularExpression
        )
        // Bare URLs and file paths are noise when spoken.
        text = text.replacingOccurrences(of: "https?://\\S+", with: " ", options: .regularExpression)
        text = text.replacingOccurrences(of: "(?<![A-Za-z0-9])/[\\w./-]{4,}", with: " ", options: .regularExpression)
        // UUIDs and long hex read as gibberish.
        text = text.replacingOccurrences(
            of: "\\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\\b",
            with: " ",
            options: .regularExpression
        )

        // Emphasis, headings, list bullets, blockquotes: punctuation, not words.
        text = text.replacingOccurrences(of: "(\\*\\*|__|~~)", with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: "^#{1,6}\\s*", with: "", options: [.regularExpression])
        text = text.replacingOccurrences(of: "\n#{1,6}\\s*", with: "\n", options: .regularExpression)
        text = text.replacingOccurrences(of: "\n\\s*[-*+]\\s+", with: "\n", options: .regularExpression)
        text = text.replacingOccurrences(of: "\n\\s*>\\s*", with: "\n", options: .regularExpression)

        // Collapse the whitespace the removals left behind.
        text = text.replacingOccurrences(of: "[ \\t]+", with: " ", options: .regularExpression)
        text = text.replacingOccurrences(of: "\n{2,}", with: "\n", options: .regularExpression)
        text = text.trimmingCharacters(in: .whitespacesAndNewlines)

        return truncate(text)
    }

    /// Cut at a sentence boundary when one is close, so speech does not stop
    /// mid-word.
    private static func truncate(_ text: String) -> String {
        guard text.count > maxSpokenCharacters else { return text }

        let cutoff = text.index(text.startIndex, offsetBy: maxSpokenCharacters)
        let head = String(text[text.startIndex..<cutoff])

        // Walk back to the last sentence terminator. A backwards regex range
        // can match a terminator that is not the LAST one, which left speech
        // cut mid-sentence.
        if let terminator = head.lastIndex(where: { ".!?".contains($0) }) {
            let end = head.index(after: terminator)
            if head.distance(from: head.startIndex, to: end) > maxSpokenCharacters / 2 {
                return String(head[head.startIndex..<end])
                    .trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        return head.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
