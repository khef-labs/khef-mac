import Foundation
import KhefVoiceCore

struct KhefAPIClient: VoiceBackend {
    let baseURL: URL
    private let session: URLSession

    init(baseURL: URL, session: URLSession = .shared) {
        self.baseURL = baseURL
        self.session = session
    }

    func fetchActiveSessions() async throws -> [ActiveSession] {
        let url = baseURL.appending(path: "/api/active-sessions")
        var request = URLRequest(url: url)
        request.timeoutInterval = 10

        let (data, response) = try await session.data(for: request)
        try validate(response: response, data: data)
        return try JSONDecoder().decode(ActiveSessionsResponse.self, from: data).sessions
    }

    @discardableResult
    func sendMessage(transcript: String, to target: String, from sender: String) async throws -> LiveMessageSendResponse {
        let url = baseURL.appending(path: "/api/live-messages/\(target.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? target)")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 10
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "from_session_id": "khef:voice",
            "from_nickname": sender,
            "content": transcript,
        ])

        let (data, response) = try await session.data(for: request)
        try validate(response: response, data: data)
        return try JSONDecoder().decode(LiveMessageSendResponse.self, from: data)
    }

    // MARK: - Voice exchanges

    /// Create an exchange and deliver the marked prompt.
    ///
    /// The API returns 502 when the prompt could not be delivered to the target's
    /// terminal. That is not a transport hiccup to retry blindly: an undelivered
    /// prompt is never armed, so no reply can ever come back and the caller must
    /// not enter its awaiting state.
    func createVoiceExchange(
        instanceID: String,
        targetSessionID: String,
        targetLabel: String?,
        content: String,
        senderLabel: String
    ) async throws -> VoiceExchangeRef {
        let url = baseURL.appending(path: "/api/voice/exchanges")
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")

        var payload: [String: Any] = [
            "instance_id": instanceID,
            "target_session_id": targetSessionID,
            "content": content,
            "sender_label": senderLabel,
        ]
        if let targetLabel { payload["target_label"] = targetLabel }
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)

        let (data, response) = try await session.data(for: request)
        try validate(response: response, data: data)
        let decoded = try JSONDecoder().decode(VoiceExchangeCreateResponse.self, from: data)
        return VoiceExchangeRef(id: decoded.exchange.id)
    }

    /// Protocol-facing name for plain dictation, so the backend seam does not
    /// leak the live-message vocabulary into the view model.
    func sendDirectMessage(transcript: String, to target: String, from sender: String) async throws {
        _ = try await sendMessage(transcript: transcript, to: target, from: sender)
    }

    /// Non-destructive read of pending replies. The caller ACKs a specific id
    /// once playback has begun — peeking and draining in one step would lose a
    /// reply that arrived between the two.
    func fetchVoiceReplies(instanceID: String) async throws -> [VoiceReply] {
        let url = baseURL.appending(path: "/api/voice/replies/\(instanceID)")
        var request = URLRequest(url: url)
        request.timeoutInterval = 10

        let (data, response) = try await session.data(for: request)
        try validate(response: response, data: data)
        return try JSONDecoder().decode(VoiceRepliesResponse.self, from: data).replies
    }

    /// Remove exactly one reply, by id.
    func ackVoiceReply(instanceID: String, replyID: String) async throws {
        let url = baseURL.appending(path: "/api/voice/replies/\(instanceID)/\(replyID)")
        var request = URLRequest(url: url)
        request.httpMethod = "DELETE"
        request.timeoutInterval = 10

        let (data, response) = try await session.data(for: request)
        try validate(response: response, data: data)
    }

    /// Cancel an exchange, releasing the target reservation so a later Stop
    /// becomes a no-op.
    func cancelVoiceExchange(exchangeID: String) async throws {
        let url = baseURL.appending(path: "/api/voice/exchanges/\(exchangeID)")
        var request = URLRequest(url: url)
        request.httpMethod = "DELETE"
        request.timeoutInterval = 10

        let (data, response) = try await session.data(for: request)
        try validate(response: response, data: data)
    }

    private func validate(response: URLResponse, data: Data) throws {
        guard let http = response as? HTTPURLResponse else { return }
        guard (200..<300).contains(http.statusCode) else {
            let body = String(data: data, encoding: .utf8) ?? "Unknown response body"
            throw NSError(
                domain: "KhefAPIClient",
                code: http.statusCode,
                userInfo: [NSLocalizedDescriptionKey: body]
            )
        }
    }
}
