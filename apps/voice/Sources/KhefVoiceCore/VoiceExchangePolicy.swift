import Foundation

/// A reply routed back from a session that finished answering a voice prompt.
public struct VoiceReply: Decodable, Hashable, Identifiable {
    public let id: String
    public let exchangeID: String?
    public let targetSessionID: String
    public let targetLabel: String?
    public let content: String
    public let createdAt: String?

    enum CodingKeys: String, CodingKey {
        case id
        case exchangeID = "exchange_id"
        case targetSessionID = "target_session_id"
        case targetLabel = "target_label"
        case content
        case createdAt = "created_at"
    }

    /// Falls back to the session id when the exchange carried no label.
    public var displayTarget: String { targetLabel ?? String(targetSessionID.prefix(8)) }

    /// `createdAt` as a `Date`, for relative timestamps in the reply list.
    ///
    /// The server emits ISO-8601, but not uniformly: `toISOString()` includes
    /// fractional seconds while some paths do not, and a parser configured for
    /// one form returns nil for the other. Both are tried, so a reply never
    /// silently loses its timestamp over a millisecond field.
    public var receivedAt: Date? {
        guard let createdAt else { return nil }
        return Self.parseISO8601(createdAt)
    }

    static func parseISO8601(_ value: String) -> Date? {
        let withFraction = ISO8601DateFormatter()
        withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = withFraction.date(from: value) { return date }

        let plain = ISO8601DateFormatter()
        plain.formatOptions = [.withInternetDateTime]
        return plain.date(from: value)
    }

    public init(id: String, exchangeID: String?, targetSessionID: String, targetLabel: String?, content: String, createdAt: String?) {
        self.id = id
        self.exchangeID = exchangeID
        self.targetSessionID = targetSessionID
        self.targetLabel = targetLabel
        self.content = content
        self.createdAt = createdAt
    }
}



/// Pure decision logic for the voice exchange lifecycle.
///
/// Extracted from `VoicePanelViewModel` so it can be tested directly. The view
/// model is `@MainActor` and holds a concrete `KhefAPIClient`, so it cannot be
/// instantiated in a test without a protocol seam; these functions carry the
/// parts that actually encode the race decisions, and the view model calls them
/// rather than restating the rules.
public enum VoiceExchangePolicy {

    /// Which transport a target should use.
    ///
    /// Must be decided BEFORE sending. Routing a non-reply-capable target through
    /// an exchange prefixes the user's message with an internal marker and leaves
    /// a reservation that can never arm.
    public enum Transport: Equatable {
        /// Create an exchange and await a reply.
        case exchange
        /// Plain dictation — no exchange, no reservation, no wait.
        case directMessage
    }

    public static func transport(supportsVoiceReplies: Bool) -> Transport {
        supportsVoiceReplies ? .exchange : .directMessage
    }

    /// What a poll cycle should do next.
    public enum PollOutcome: Equatable {
        /// Keep waiting.
        case keepWaiting
        /// Every pending exchange answered.
        case complete
        /// Past the cutoff with replies still outstanding; release these ids.
        case giveUp(abandoning: [String])
    }

    // `pollOutcome` lived here and applied ONE elapsed value to every pending
    // exchange. That cannot express per-exchange expiry — adding a target
    // restarted the clock on waits already running — so the coordinator now
    // computes expiry per record against its own clock. The function was
    // removed rather than left with a passing test suite for logic nothing
    // calls.

    /// Merge fetched replies into the known set.
    ///
    /// Every reply the server returns is addressed to this install's inbox, so
    /// all are accepted — including ones whose exchange belongs to a previous
    /// launch. Filtering to the current process's pending ids would strand a
    /// legitimate reply in the inbox for 24h with no way to surface or ACK it.
    /// Only matching ids also satisfy the current wait.
    public static func merge(
        known: [VoiceReply],
        fetched: [VoiceReply]
    ) -> (replies: [VoiceReply], answeredExchangeIDs: Set<String>) {
        var merged = known
        var answered: Set<String> = []
        for reply in fetched {
            // Direct, user-requested speech has no exchange to satisfy. Empty
            // and synthetic ids would lie; nil keeps the direct reply visible
            // without clearing an unrelated outstanding wait.
            if let exchangeID = reply.exchangeID {
                answered.insert(exchangeID)
            }
            if !merged.contains(where: { $0.id == reply.id }) {
                merged.append(reply)
            }
        }
        return (merged, answered)
    }
}
