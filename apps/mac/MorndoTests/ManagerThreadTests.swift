import Foundation
import Testing
@testable import Morndo

@MainActor
struct ManagerThreadTests {
    private func thread(_ messages: [[String: Any]]) -> [String: Any] {
        var page = Fixture.json("thread-general")
        page["id"] = "manager"
        page["messages"] = messages
        return page
    }

    private func message(_ id: String, _ words: String, second: Int = 0) throws -> [String: Any] {
        let sample = try #require((Fixture.json("thread-general")["messages"] as? [[String: Any]])?.first)
        var row = sample
        row["id"] = id
        row["text"] = words
        row["at"] = String(format: "2026-01-01T09:41:%02d.000Z", second)
        return row
    }

    @Test func managerChatSendsThroughTheHubAndShowsOneRow() async throws {
        let hub = MockHub()
        let chat = ChatModel(hub: hub)
        var row = try message("orchard-send", "Check the gate.")
        row["delivery"] = ["state": "waiting", "at": NSNull(), "reason": NSNull(), "echoId": NSNull()]
        hub.scriptGet("/threads/manager", thread([row]))
        chat.open(.manager)
        chat.draft = "Check the gate."
        #expect(await chat.sendReporting())
        let command = try #require(hub.commands.first)
        let fields = try #require(JSONSerialization.jsonObject(with: command) as? [String: Any])
        #expect(fields["type"] as? String == "message.send")
        #expect(fields["threadId"] as? String == "manager")
        #expect(chat.messages.map(\.text) == ["Check the gate."])
        #expect(chat.messages.first?.delivery?.state == "waiting")

        row["delivery"] = ["state": "arrived", "at": "2026-01-01T09:41:00.000Z", "reason": NSNull(), "echoId": "orchard-echo"]
        hub.scriptGet("/threads/manager", thread([row]))
        await chat.load()
        #expect(chat.messages.map(\.id.rawValue) == ["orchard-send"])
        #expect(chat.messages.first?.delivery?.state == "arrived")
        let session = LaneModel.withManagerSends([
            .init(id: "other-input", kind: .user, text: "Check the gate.", by: "owner"),
            .init(id: "orchard-echo", kind: .user, text: "Check the gate.", by: "owner"),
        ], messages: chat.managerMessages, me: "owner")
        #expect(session.map(\.id) == ["other-input", "orchard-send"])
        let partial = LaneModel.withManagerSends([
            .init(id: "new-answer", kind: .assistant, text: "The path is open."),
        ], messages: chat.managerMessages, me: "owner")
        #expect(partial.map(\.id) == ["new-answer"])

    }

    @Test func foldedNotesOpenInPlaceAndKeepTheReadingPosition() async throws {
        let hub = MockHub()
        let chat = ChatModel(hub: hub)
        var notes = try message("orchard-notes", "1 note between agents")
        notes["notes"] = [["id": "latch-note", "sender": "Forge", "kind": "peer", "at": "2026-01-01T09:41:00.000Z", "text": "The latch is ready."]]
        hub.scriptGet("/threads/manager", thread([notes]))
        chat.open(.manager)
        await chat.load()
        let id = try #require(chat.messages.first?.id)
        #expect(chat.notesOpen(id) == false)
        chat.toggleNotes(id)
        #expect(chat.notesOpen(id))
        #expect(chat.messages.first?.notes?.first?.text == "The latch is ready.")
        notes["id"] = "orchard-notes-shifted"
        hub.scriptGet("/threads/manager", thread([notes, try message("orchard-answer", "The gate is ready.", second: 1)]))
        await chat.load()
        let shifted = try #require(chat.messages.first?.id)
        #expect(chat.notesOpen(shifted))
        #expect(chat.shouldFollowNewest(nearBottom: true) == false)
        chat.toggleNotes(shifted)
        #expect(chat.notesOpen(shifted) == false)
        #expect(chat.shouldFollowNewest(nearBottom: false) == false)
        #expect(chat.shouldFollowNewest(nearBottom: true))
    }

    @Test func anOlderHubKeepsTheChatUsable() async throws {
        let hub = MockHub()
        hub.scriptGet("/threads/manager", thread([try message("old-answer", "The gate is ready.")]))
        let chat = ChatModel(hub: hub)
        chat.open(.manager)
        await chat.load()
        #expect(chat.messages.map(\.text) == ["The gate is ready."])
        #expect(chat.messages.first?.notes == nil)
        #expect(chat.messages.first?.delivery == nil)
        #expect(chat.readFailure == nil)
        chat.draft = "Check the latch."
        #expect(await chat.sendReporting())
        let command = try #require(hub.commands.first)
        let fields = try #require(JSONSerialization.jsonObject(with: command) as? [String: Any])
        #expect(fields["retryMessageId"] == nil)
        #expect(fields["uploadIds"] == nil)
    }

    @Test func refreshingAfterPagingKeepsTheMiddleMessages() async throws {
        let hub = MockHub()
        let chat = ChatModel(hub: hub)
        var newest = thread([try message("middle", "Middle", second: 1), try message("overlap", "Overlap", second: 2)])
        newest["nextCursor"] = "orchard-page"
        hub.scriptGet("/threads/manager", newest)
        hub.scriptGet("/threads/manager?cursor=orchard-page", thread([try message("earlier", "Earlier")]))
        chat.open(.manager)
        await chat.load()
        await chat.loadEarlier()
        hub.scriptGet("/threads/manager", thread([try message("overlap", "Overlap", second: 2), try message("latest", "Latest", second: 3)]))
        await chat.load()
        #expect(chat.messages.map(\.text) == ["Earlier", "Middle", "Overlap", "Latest"])
    }

    @Test func waitingSessionSendStaysBeforeTheNewerReply() async throws {
        var row = try message("waiting-orchard", "Check the trees.", second: 1)
        row["delivery"] = ["state": "waiting", "at": NSNull(), "reason": NSNull(), "echoId": NSNull()]
        let data = try JSONSerialization.data(withJSONObject: row)
        let send = try JSONDecoder().decode(Cockpit.Message.self, from: data)
        let items: [LaneTranscript.Entry] = [
            .init(id: "old-note", kind: .assistant, text: "Ready."),
            .init(id: "new-reply", kind: .assistant, text: "The trees are fine."),
        ]
        let timeline = LaneModel.withManagerSends(items, messages: [send], me: "owner", time: { item in
            send.at.date?.addingTimeInterval(item.id == "old-note" ? -1 : 1)
        })
        #expect(timeline.map(\.id) == ["old-note", "waiting-orchard", "new-reply"])
    }
}
