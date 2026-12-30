import Foundation
import Testing
@testable import Morndo

private actor ConversationHub: Hub {
    nonisolated let actionKeys = ActionKeys()
    nonisolated var clockOffset: TimeInterval? { nil }
    nonisolated func clearToken() {}
    nonisolated func close() {}
    nonisolated func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription {
        NoSubscription()
    }

    private(set) var keys: [String] = []
    private(set) var threads: [String] = []
    private let failure: HubFailure?
    private let held: Bool
    private var failedReceipt = false
    private(set) var retried: Cockpit.MessageId?
    func failFirstDelivery() { failedReceipt = true }
    private var release: CheckedContinuation<Void, Never>?

    init(failure: HubFailure? = nil, held: Bool = false) {
        self.failure = failure
        self.held = held
    }

    func resume() {
        release?.resume()
        release = nil
    }

    func act(_ data: Data, key: String) async throws -> Data {
        guard case .messageSend(let command) = try JSONDecoder().decode(Cockpit.Command.self, from: data)
        else { throw HubFailure.unreachable("command") }
        keys.append(key)
        threads.append(command.threadId.rawValue)
        if held && keys.count == 1 { await withCheckedContinuation { release = $0 } }
        if let failure, keys.count == 1 { throw failure }
        if failedReceipt {
            retried = command.retryMessageId
            let data = try await get("/threads/manager")
            let thread = try JSONDecoder().decode(Cockpit.ThreadView.self, from: data)
            guard var item = thread.messages.first else { throw HubFailure.unreachable("fixture") }
            item.notes = nil
            item.text = command.text
            item.delivery = .init(at: nil, echoId: nil, reason: nil, state: keys.count == 1 ? "failed" : "arrived")
            let row = String(decoding: try JSONEncoder().encode(item), as: UTF8.self)
            return Data("""
                {"ok":\(keys.count > 1),"message":\(row),"events":[],"receipt":null,"laneId":null}
                """.utf8)
        }
        return Data("{}".utf8)
    }

    func get(_ path: String) async throws -> Data {
        guard path.hasPrefix("/threads/manager") else { throw HubFailure.unreachable("fixture") }
        let older = path.contains("?cursor=")
        let delivery = failedReceipt ? #","delivery":{"at":null,"echoId":null,"reason":null,"state":"failed"}"# : ""
        let note = #"{"id":"one","kind":"note","at":"2026-03-04T10:00:00Z","sender":"Paper","text":"Filed"}"#
        return Data("""
            {"id":"manager","agents":null,"pinned":null,"placeholder":"","reading":null,"scope":null,
             "since":null,"sub":null,"suggestions":[],"title":"Manager","nextCursor":\(older ? "null" : "\"page\""),
             "messages":[{"id":"\(older ? "first" : "last")","at":"2026-03-04T\(older ? "09" : "10"):00:00Z",
             "actions":[]\(delivery),"addressee":null,"attachment":null,"decisionId":null,"model":null,"label":null,
             "threadCard":null,"readBack":null,"page":null,"text":"Sample","notes":\(older ? "null" : "[\(note)]"),
             "audience":{"kind":"owner"},"author":{"kind":"agent","id":"paper","name":"Paper","shortName":"Paper",
             "avatar":null,"engine":null,"record":null,"role":null,"skill":null,"state":null,"text":null,"word":null}}]}
            """.utf8)
    }
}

@MainActor struct PhoneManagerTests {
    @Test func onlyAWindowHasAComposer() async {
        let hub = ConversationHub()
        let manager = PhoneManager(hub: hub)
        manager.adopt(nil)
        #expect(manager.notice == "No Manager is running.")
        #expect(!manager.canWrite)
        manager.adopt(.init(kind: .session, laneId: "paper"))
        #expect(manager.notice?.contains("later version") == true)
        #expect(!manager.canWrite)
        manager.chat.draft = "Sample"
        _ = await manager.send()
        #expect(await hub.keys.isEmpty)
        manager.adopt(.init(kind: .window, laneId: "paper"))
        #expect(manager.canWrite)
        #expect(manager.chat.place?.threadId == "manager")
    }

    @Test func recordsNeedLines() {
        #expect(PhoneManager.records(in: nil).isEmpty)
        var page = Cockpit.ManagerView(asks: [], intro: "", lanes: [], schedules: [], sharedResources: [], since: [], summary: "")
        #expect(PhoneManager.records(in: page).isEmpty)
        page.since = [" ", "Page filed"]
        #expect(PhoneManager.records(in: page) == ["Page filed"])
    }

    @Test func pagingAndNotesPreserveTheReadingPosition() async {
        let manager = PhoneManager(hub: ConversationHub())
        manager.adopt(.init(kind: .window, laneId: "paper"))
        let chat = manager.chat
        await chat.load()
        #expect(manager.followNewest)
        #expect(chat.messages.last?.id == "last")
        manager.atBottom = false
        await chat.loadEarlier()
        #expect(chat.messages.map(\.id) == ["first", "last"])
        #expect(!manager.followNewest)
        manager.atBottom = true
        #expect(!chat.notesOpen("last"))
        chat.toggleNotes("last")
        #expect(chat.notesOpen("last"))
        #expect(!manager.followNewest)
        chat.toggleNotes("last")
        #expect(manager.followNewest)
    }

    @Test func aSuggestionAndTwoPressesShareOneAttempt() async {
        let hub = ConversationHub(held: true)
        let space = PhoneWorkspace(hub: hub)
        let manager = space.manager
        manager.adopt(.init(kind: .window, laneId: "paper"))
        var tabs = PhoneTabs()
        manager.suggest("What is stuck?")
        tabs.select(.manager)
        let shared = space.manager.chat.draft == "What is stuck?"
        #expect(shared)
        #expect(await hub.keys.isEmpty)
        let task = Task { await manager.send() }
        for _ in 0..<1000 {
            if await !hub.keys.isEmpty { break }
            await Task.yield()
        }
        guard await !hub.keys.isEmpty else {
            Issue.record("Send did not reach the hub")
            return
        }
        _ = await manager.send()
        await hub.resume()
        #expect(await task.value)
        #expect(await hub.keys.count == 1)
        #expect(await hub.threads == ["manager"])
        #expect(manager.chat.draft.isEmpty)
    }

    @Test func refusedCommandsAndCancelledChecksKeepTheDraft() async {
        let detail = "Commands that start with / work only in the Manager's own window."
        let bad = HubFailure.http(status: 400, problem: .init(type: "about:blank", code: .badRequest,
            detail: detail, errors: [], status: 400, title: "Bad request"))
        for failure in [bad, HubFailure.stepUp(.cancelled)] {
            let manager = PhoneManager(hub: ConversationHub(failure: failure))
            manager.adopt(.init(kind: .window, laneId: "paper"))
            manager.chat.draft = failure == bad ? "/sample" : "Sample"
            let before = manager.chat.draft
            #expect(!(await manager.send()))
            let retained = manager.chat.draft == before
            #expect(retained)
            let expected = failure.words()
            #expect(manager.chat.actionFailure == expected)
        }
    }

    @Test func aFreshCheckReusesTheAttemptAndCancellationKeepsTheWords() async {
        let needed = HubFailure.http(status: 403, problem: .init(type: "about:blank", code: .stepUpRequired,
            detail: "Check required.", errors: [], status: 403, title: "Check"))
        for cancel in [true, false] {
            let base = ConversationHub(failure: needed)
            let hub = SignedInHub(base: base, events: HubAuthEvents(signedOut: {}, stepUp: {
                if cancel { throw HubFailure.stepUp(.cancelled) }
            }))
            let manager = PhoneManager(hub: hub)
            manager.adopt(.init(kind: .window, laneId: "paper"))
            manager.chat.draft = "Check the page"
            let sent = await manager.send()
            #expect(sent != cancel)
            let keys = await base.keys
            #expect(keys.count == (cancel ? 1 : 2))
            #expect(Set(keys).count == 1)
            if cancel {
                #expect(!manager.chat.draft.isEmpty)
                #expect(manager.chat.actionFailure == HubFailure.stepUp(.cancelled).words())
            }
        }
    }

    @Test func aFailedReceiptKeepsTheDraftAndRetriesTheOriginalRow() async {
        let hub = ConversationHub()
        await hub.failFirstDelivery()
        let manager = PhoneManager(hub: hub)
        manager.adopt(.init(kind: .window, laneId: "paper"))
        manager.chat.draft = "Sample"
        #expect(!(await manager.send()))
        #expect(!manager.chat.draft.isEmpty)
        #expect(await manager.send())
        #expect(await hub.retried == "last")
        #expect(manager.chat.draft.isEmpty)
    }

    @Test func onlyTheManagerThreadRefreshesTheChat() {
        #expect(PhoneManager.readsChat(.threadChanged(.init(threadId: "manager"))))
        #expect(!PhoneManager.readsChat(.threadChanged(.init(threadId: "general"))))
    }

    @Test func receiptsUseTheHubsStates() {
        #expect(PhoneManager.delivery("waiting") == "Sending")
        #expect(PhoneManager.delivery("uncertain") == "Not confirmed")
        #expect(PhoneManager.delivery("failed") == "Could not be sent")
        #expect(PhoneManager.delivery("arrived") == "Arrived")
    }

    @Test func repliesKeepTablesAndOnlySafeLinks() {
        let reply = PhoneManager.reply("""
            | Fold | Count |
            | --- | --- |
            | Small | 2 |

            [Open](file:///sample)
            """)
        #expect(reply.blocks.contains { if case .table = $0 { true } else { false } })
        #expect(reply.plainText.contains("Small"))
        #expect(DecisionLinks.attributed(reply.source).runs.compactMap(\.link).isEmpty)
    }
}
