import Foundation

public struct ActiveSession: Identifiable, Decodable, Hashable {
    // One identifier: `id` (the JSONL filename). The API used to send the same
    // value again as `session_id`; that twin is retired. It is not always
    // UUID-shaped — subagent transcripts use an `agent-<hex>` form — so never
    // parse or validate it as a UUID.
    public let id: String
    public let nickname: String?
    public let project: SessionProject?
    public let assistant: SessionAssistant?
    public let capabilities: SessionCapabilities?
    public let status: String?
    public let terminalSessionID: String?

    enum CodingKeys: String, CodingKey {
        case id
        case nickname
        case project
        case assistant
        case capabilities
        case status
        case terminalSessionID = "terminal_session_id"
    }

    public var displayName: String { nickname?.isEmpty == false ? nickname! : shortID }
    public var shortID: String { String(id.prefix(8)) }
    public var projectName: String { project?.displayName ?? project?.name ?? "Unknown Project" }
    public var isActive: Bool { status == "active" }

    /// Whether this session can speak a reply back.
    ///
    /// This is a live, leased property of the session's installed hook
    /// machinery—not a property of its assistant brand. Both Claude and Codex
    /// can support the protocol, and either must fail closed when its reporter
    /// stops renewing the capability.
    public var supportsVoiceReplies: Bool { capabilities?.voiceReply != nil }

    /// Note shown when a target cannot speak a reply back.
    ///
    /// Informational only — these sessions remain fully selectable for dictation,
    /// which is what the app did before spoken replies existed. Phrased as a
    /// capability gap, not a health problem: the session may be perfectly alive.
    public var noVoiceReplyNote: String? {
        guard !supportsVoiceReplies else { return nil }
        let name = assistant?.name ?? assistant?.handle ?? "This assistant"
        return "\(name) won't speak a reply back — dictation still works"
    }

    public init(
        id: String,
        nickname: String?,
        project: SessionProject?,
        assistant: SessionAssistant?,
        status: String?,
        terminalSessionID: String?,
        capabilities: SessionCapabilities?
    ) {
        self.id = id
        self.nickname = nickname
        self.project = project
        self.assistant = assistant
        self.capabilities = capabilities
        self.status = status
        self.terminalSessionID = terminalSessionID
    }

    public init(
        id: String,
        nickname: String?,
        project: SessionProject?,
        assistant: SessionAssistant?,
        status: String?,
        terminalSessionID: String?
    ) {
        self.init(
            id: id,
            nickname: nickname,
            project: project,
            assistant: assistant,
            status: status,
            terminalSessionID: terminalSessionID,
            capabilities: nil
        )
    }
}

public struct SessionCapabilities: Decodable, Hashable {
    public let voiceReply: VoiceReplyCapability?

    enum CodingKeys: String, CodingKey {
        case voiceReply = "voice_reply"
    }

    public init(voiceReply: VoiceReplyCapability?) {
        self.voiceReply = voiceReply
    }
}

public struct VoiceReplyCapability: Decodable, Hashable {
    public let version: Int
    public let signal: String

    public init(version: Int, signal: String) {
        self.version = version
        self.signal = signal
    }
}

public struct SessionAssistant: Decodable, Hashable {
    public let id: String?
    public let handle: String?
    public let name: String?

    public init(id: String?, handle: String?, name: String?) {
        self.id = id; self.handle = handle; self.name = name
    }
}

public struct SessionProject: Decodable, Hashable {
    public let id: String?
    public let name: String?
    public let handle: String?
    public let displayName: String?

    public init(id: String?, name: String?, handle: String?, displayName: String?) {
        self.id = id; self.name = name; self.handle = handle; self.displayName = displayName
    }
}
