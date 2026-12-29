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

    private func page(_ range: ClosedRange<Int>, cursor: String? = nil, withNotes: Bool = false) throws -> [String: Any] {
        let start = Date(timeIntervalSince1970: 1_767_260_000)
        let formatter = ISO8601DateFormatter()
        let rows = try range.map { n in
            var row = try message("orchard-\(n)", "Gate \(n)")
            let at = formatter.string(from: start.addingTimeInterval(Double(n)))
            row["at"] = at
            if withNotes && n.isMultiple(of: 2) {
                row["notes"] = [["id": "orchard-note-\(n)", "sender": "Forge", "kind": "peer", "at": at, "text": "The latch is ready."]]
            }
            return row
        }
        var result = thread(rows)
        result["nextCursor"] = cursor as Any? ?? NSNull()
        return result
    }

    @Test(arguments: [false, true])
    func reopeningAcrossAGapUsesTheNewPageAndItsCursor(firstHadCursor: Bool) async throws {
        let hub = MockHub()
        let chat = ChatModel(hub: hub)
        hub.scriptGet("/threads/manager", try page(11...60, cursor: firstHadCursor ? "old-page" : nil))
        chat.open(.manager)
        await chat.load()
        chat.open(.manager)
        hub.scriptGet("/threads/manager", try page(71...120, cursor: "new-page"))
        await chat.load()
        #expect(chat.messages.map(\.id.rawValue) == (71...120).map { "orchard-\($0)" })
        #expect(chat.nextCursor == "new-page")
        hub.scriptGet("/threads/manager?cursor=new-page", try page(21...70, cursor: "gap-filled"))
        await chat.loadEarlier()
        #expect(chat.messages.count == 100)
        #expect(chat.messages.first?.id.rawValue == "orchard-21")
        #expect(chat.nextCursor == "gap-filled")
    }

    @Test func anUnchangedPageKeepsTheOldestCursorAndARefusedCursorStartsAgain() async throws {
        let hub = MockHub()
        let chat = ChatModel(hub: hub)
        hub.scriptGet("/threads/manager", try page(51...100, cursor: "current"))
        hub.scriptGet("/threads/manager?cursor=current", try page(1...50, cursor: "oldest"))
        chat.open(.manager)
        await chat.load()
        await chat.loadEarlier()
        await chat.load()
        #expect(chat.messages.count == 100)
        #expect(chat.nextCursor == "oldest")
        hub.fail("/threads/manager?cursor=oldest", HubFailure.http(status: 400, problem: nil))
        hub.scriptGet("/threads/manager", try page(101...135, cursor: "spruce"))
        await chat.loadEarlier()
        #expect(chat.messages.first?.id.rawValue == "orchard-101")
        #expect(chat.nextCursor == "spruce")
        #expect(chat.readFailure == nil)
    }

    @Test func oneSharedNoteKeepsTheOldestPageEvenWhenGroupIdsChange() async throws {
        let hub = MockHub()
        let chat = ChatModel(hub: hub)
        var old = try message("old-group", "1 note between agents", second: 2)
        old["notes"] = [["id": "shared-note", "sender": "Forge", "kind": "peer",
                         "at": "2026-01-01T09:41:02.000Z", "text": "The latch is ready."]]
        var initial = thread([try message("old-orchard", "Check the gate.", second: 1), old])
        initial["nextCursor"] = "oldest"
        hub.scriptGet("/threads/manager", initial)
        chat.open(.manager)
        await chat.load()
        var changed = old
        changed["id"] = "new-group"
        var next = thread([changed, try message("new-orchard", "The gate is ready.", second: 3)])
        next["nextCursor"] = "different"
        hub.scriptGet("/threads/manager", next)
        await chat.load()
        #expect(chat.messages.map(\.text) == ["Check the gate.", "1 note between agents", "The gate is ready."])
        #expect(chat.nextCursor == "oldest")
    }

    @Test func aDrawReusesOneMergeAndTrimsOnlyNearTheBottom() async throws {
        let hub = MockHub()
        let chat = ChatModel(hub: hub)
        let first = try page(1...50, withNotes: true)
        hub.scriptGet("/threads/manager", first)
        chat.open(.manager)
        await chat.load()
        chat.setNearBottom(false)
        for lower in stride(from: 50, through: 950, by: 50) {
            hub.scriptGet("/threads/manager", try page(lower...(lower + 50), cursor: "before-\(lower)", withNotes: true))
            await chat.load()
        }
        #expect(chat.messages.count == 1_000)
        #expect(chat.nextCursor == nil)
        let merges = chat.mergeCount
        for row in chat.messages { _ = chat.notesOpen(row.id) }
        _ = chat.shouldFollowNewest(nearBottom: true)
        #expect(chat.mergeCount == merges)
        chat.setNearBottom(true)
        #expect(chat.messages.count <= 500)
        #expect(chat.messages.last?.id.rawValue == "orchard-1000")
        #expect(chat.nextCursor == "before-550")
        #expect(chat.messages.first?.id.rawValue == "orchard-550")
    }

    @Test func relayFirstAndThreadFirstJoinOnlyTheirOwnEqualSend() throws {
        func send(_ id: String, tag: String, echo: String? = nil) throws -> Cockpit.Message {
            var row = try message(id, "Check the gate.")
            row["delivery"] = ["state": echo == nil ? "waiting" : "arrived", "at": NSNull(), "reason": NSNull(),
                               "echoId": echo as Any? ?? NSNull(), "receiptTag": tag]
            return try JSONDecoder().decode(Cockpit.Message.self, from: JSONSerialization.data(withJSONObject: row))
        }
        let first = try send("orchard-send", tag: "orchard-receipt")
        let second = try send("spruce-send", tag: "spruce-receipt")
        let relayData = Data("""
            {"kind":"user","by":"owner","itemId":"spruce-echo","text":"Check the gate.","managerReceiptTag":"spruce-receipt"}
            """.utf8)
        let relay = try #require(LaneTranscript.Entry(try JSONDecoder().decode(SessionAPI.Item.self, from: relayData)))
        let other = LaneTranscript.Entry(id: "other-input", kind: .user, text: "Check the gate.", by: "owner")
        let earlyRelay = LaneModel.withManagerSends([other, relay], messages: [first, second], me: "owner")
        #expect(earlyRelay.map(\.id) == ["other-input", "spruce-send", "orchard-send"])
        #expect(earlyRelay[1].managerMessage == nil)
        let confirmedSecond = try send("spruce-send", tag: "spruce-receipt", echo: "spruce-echo")
        let confirmedFirst = try send("orchard-send", tag: "orchard-receipt", echo: "orchard-echo")
        let threadFirst = LaneModel.withManagerSends([other, relay], messages: [confirmedFirst, confirmedSecond], me: "owner")
        #expect(threadFirst.map(\.id) == ["other-input", "spruce-send"])
        #expect(threadFirst.last?.managerMessage?.delivery?.echoId == "spruce-echo")
        let firstRelay = LaneTranscript.Entry(id: "orchard-echo", kind: .user, text: "Check the gate.", by: "owner")
        let both = LaneModel.withManagerSends([other, relay, firstRelay], messages: [confirmedFirst, confirmedSecond], me: "owner")
        #expect(both.map(\.id) == ["other-input", "spruce-send", "orchard-send"])
    }

    @Test func arrivedSendsStayVisibleBeforeTheRelayEchoInTheCurrentSession() async throws {
        let hub = MockHub()
        let chat = ChatModel(hub: hub)
        var row = try message("orchard-send", "Check the gate.", second: 2)
        row["delivery"] = ["state": "arrived", "at": "2026-01-01T09:41:03.000Z", "reason": NSNull(), "echoId": "orchard-echo"]
        hub.scriptCommands([["ok": true, "message": row, "events": [], "receipt": NSNull(), "laneId": NSNull()]])
        hub.scriptGet("/threads/manager", thread([]))
        chat.open(.manager)
        chat.draft = "Check the gate."
        #expect(await chat.sendReporting(managerSession: "orchard-session"))
        let sends = chat.managerSends(for: "orchard-session")
        #expect(sends.messages.map(\.id.rawValue) == ["orchard-send"])
        #expect(sends.local == [Cockpit.MessageId("orchard-send")])
        #expect(chat.managerSends(for: "spruce-session").messages.isEmpty)

        let send = try #require(sends.messages.first)
        let sentAt = try #require(send.at.date)
        let entry = LaneTranscript.Entry(id: "answer", kind: .assistant, text: "The path is open.")
        let local = LaneModel.withManagerSends([entry], messages: [send], me: "owner", locallySent: sends.local,
                                               sessionStart: sentAt.addingTimeInterval(-30), time: { _ in sentAt.addingTimeInterval(1) })
        #expect(local.map(\.id) == ["orchard-send", "answer"])
        let recent = LaneModel.withManagerSends([entry], messages: [send], me: "owner",
                                                sessionStart: sentAt.addingTimeInterval(-30), time: { _ in sentAt.addingTimeInterval(-1) })
        #expect(recent.map(\.id) == ["answer", "orchard-send"])
        let restarted = LaneModel.withManagerSends([], messages: [send], me: "owner", sessionStart: sentAt.addingTimeInterval(30))
        #expect(restarted.isEmpty)
        let echo = LaneTranscript.Entry(id: "orchard-echo", kind: .user, text: "Check the gate.", by: "owner")
        let confirmed = LaneModel.withManagerSends([entry, echo], messages: [send], me: "owner", locallySent: sends.local)
        #expect(confirmed.map(\.id) == ["answer", "orchard-send"])
    }
}
