import Foundation

/// The network surface the voice panel depends on.
///
/// Exists so the view model's lifecycle can be tested. `Discard` orphaning an
/// in-flight wait survived a policy extraction precisely because a policy-only
/// test cannot catch a CALLER that skips the policy — only exercising the real
/// state machine finds that.
public protocol VoiceBackend: Sendable {
    func fetchActiveSessions() async throws -> [ActiveSession]

    func createVoiceExchange(
        instanceID: String,
        targetSessionID: String,
        targetLabel: String?,
        content: String,
        senderLabel: String
    ) async throws -> VoiceExchangeRef

    func sendDirectMessage(transcript: String, to target: String, from sender: String) async throws

    func fetchVoiceReplies(instanceID: String) async throws -> [VoiceReply]
    func ackVoiceReply(instanceID: String, replyID: String) async throws
    func cancelVoiceExchange(exchangeID: String) async throws
}

/// Minimal exchange identity the view model needs back from a create.
public struct VoiceExchangeRef: Equatable, Sendable {
    public let id: String
    public init(id: String) { self.id = id }
}
