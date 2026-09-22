import XCTest
@testable import KhefVoiceCore

final class ActiveSessionCapabilityTests: XCTestCase {
    func testCodexSessionSupportsRepliesWhenLeaseIsPresent() throws {
        let session = try decode(
            assistantHandle: "codex-cli",
            capability: #"{"version":1,"signal":"prompt-stop-hooks"}"#
        )

        XCTAssertTrue(session.supportsVoiceReplies)
        XCTAssertNil(session.noVoiceReplyNote)
    }

    func testClaudeSessionFailsClosedWhenLeaseIsAbsent() throws {
        let session = try decode(assistantHandle: "claude-code", capability: "null")

        XCTAssertFalse(session.supportsVoiceReplies)
        XCTAssertEqual(
            session.noVoiceReplyNote,
            "Claude Code won't speak a reply back — dictation still works"
        )
    }

    func testMissingCapabilitiesFailsClosedForOlderServers() throws {
        let data = Data(
            #"{"id":"session-1","assistant":{"handle":"claude-code","name":"Claude Code"}}"#.utf8
        )

        let session = try JSONDecoder().decode(ActiveSession.self, from: data)
        XCTAssertFalse(session.supportsVoiceReplies)
    }

    private func decode(assistantHandle: String, capability: String) throws -> ActiveSession {
        let json = """
        {
          "id": "session-1",
          "assistant": { "handle": "\(assistantHandle)", "name": "\(assistantHandle == "claude-code" ? "Claude Code" : "Codex")" },
          "capabilities": { "voice_reply": \(capability) },
          "status": "active"
        }
        """
        return try JSONDecoder().decode(ActiveSession.self, from: Data(json.utf8))
    }
}
