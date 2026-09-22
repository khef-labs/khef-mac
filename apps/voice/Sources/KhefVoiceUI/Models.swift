import Foundation
import KhefVoiceCore

struct ActiveSessionsResponse: Decodable {
    let sessions: [ActiveSession]
}

struct ActiveSessionLookupResponse: Decodable {
    let session: ActiveSession?
}

struct LiveMessageSendResponse: Decodable {
    let messages: [SentMessage]
}

struct SentMessage: Decodable, Hashable {
    let toSessionID: String

    enum CodingKeys: String, CodingKey {
        case toSessionID = "to_session_id"
    }
}

enum VoiceComposerState: String {
    case idle
    case recording
    case review
    case sent
    /// Prompt delivered; waiting for the agent to finish and the reply to land.
    case awaiting
    /// A reply arrived and is being spoken.
    case playing
}

// MARK: - Voice exchanges

struct VoiceExchange: Decodable, Hashable {
    let id: String
    let targetSessionID: String
    let status: String
    let expiresAt: String?

    enum CodingKeys: String, CodingKey {
        case id
        case targetSessionID = "target_session_id"
        case status
        case expiresAt = "expires_at"
    }
}

struct VoiceExchangeCreateResponse: Decodable {
    let exchange: VoiceExchange
    let delivered: Bool
}

struct VoiceRepliesResponse: Decodable {
    let replies: [VoiceReply]
    let count: Int
}

struct SessionGroup: Identifiable {
    let name: String
    let sessions: [ActiveSession]

    var id: String { name }
}
