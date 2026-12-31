import Foundation
import Testing
@testable import Morndo

@MainActor struct LaneChatAuthorTests {
    private func row() throws -> MessageRow {
        let message = try JSONDecoder().decode(Cockpit.Message.self, from: Data("""
            {"id":"fold-reply","at":"2026-03-02T09:04:00Z","actions":[],"audience":{"kind":"owner"},
             "text":"The leaflets are ready.",
             "author":{"kind":"agent","id":"fold","name":"Folder","shortName":"Manager"}}
            """.utf8))
        return MessageRow(message: message, mine: false, lane: true)
    }

    @Test func theVisibleAuthorUsesTheAgentName() throws {
        #expect(try row().authorName == "Folder")
    }

    @Test func theSpokenAuthorUsesTheAgentName() throws {
        #expect(try row().spokenLabel == "Folder: The leaflets are ready.")
    }
}
