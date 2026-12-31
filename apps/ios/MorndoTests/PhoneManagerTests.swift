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

    private(set) var pageReads = 0
    private(set) var conversationReads = 0
    private(set) var keys: [String] = []
    private(set) var threads: [String] = []
    private let failure: HubFailure?
    private let held: Bool
    private var failedReceipt = false
    private var secondFailure: HubFailure?
    private var failNextRead = false
    private var deliveryState: String? = "failed"
    private var failsAgain = false
    func failRetry(with failure: HubFailure? = nil, current: String? = "failed", loseRead: Bool = false) {
        secondFailure = failure
        deliveryState = current
        failNextRead = loseRead
        failsAgain = failure == nil
    }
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
            if keys.count == 2, let secondFailure { throw secondFailure }
            let failed = keys.count == 1 || (keys.count == 2 && failsAgain)
            let data = transcript(older: false)
            let thread = try JSONDecoder().decode(Cockpit.ThreadView.self, from: data)
            guard var item = thread.messages.first else { throw HubFailure.unreachable("fixture") }
            item.notes = nil
            item.text = command.text
            item.delivery = .init(at: nil, echoId: nil, reason: nil, state: failed ? "failed" : "arrived")
            let row = String(decoding: try JSONEncoder().encode(item), as: UTF8.self)
            return Data("""
                {"ok":\(!failed),"message":\(row),"events":[],"receipt":null,"laneId":null}
                """.utf8)
        }
        return Data("{}".utf8)
    }

    func get(_ path: String) async throws -> Data {
        if path == "/manager" {
            pageReads += 1
            return Data("""
                {"asks":[],"intro":"","lanes":[],"schedules":[],"sharedResources":[],"since":[],"summary":""}
                """.utf8)
        }
        guard path.hasPrefix("/threads/manager") else { throw HubFailure.unreachable("fixture") }
        conversationReads += 1
        if failNextRead {
            failNextRead = false
            throw HubFailure.unreachable("offline")
        }
        return transcript(older: path.contains("?cursor="))
    }

    private func transcript(older: Bool) -> Data {
        let newestId = deliveryState == nil ? "other" : "last"
        let delivery = failedReceipt ? #","delivery":{"at":null,"echoId":null,"reason":null,"state":"\#(deliveryState ?? "arrived")"}"# : ""
        let note = #"{"id":"one","kind":"note","at":"2026-03-04T10:00:00Z","sender":"Paper","text":"Filed"}"#
        return Data("""
            {"id":"manager","agents":null,"pinned":null,"placeholder":"","reading":null,"scope":null,
             "since":null,"sub":null,"suggestions":[],"title":"Manager","nextCursor":\(older ? "null" : "\"page\""),
             "messages":[{"id":"\(older ? "first" : newestId)","at":"2026-03-04T\(older ? "09" : "10"):00:00Z",
             "actions":[]\(delivery),"addressee":null,"attachment":null,"decisionId":null,"model":null,"label":null,
             "threadCard":null,"readBack":null,"page":null,"text":"Sample","notes":\(older ? "null" : "[\(note)]"),
             "audience":{"kind":"owner"},"author":{"kind":"agent","id":"paper","name":"Paper","shortName":"Paper",
             "avatar":null,"engine":null,"record":null,"role":null,"skill":null,"state":null,"text":null,"word":null}}]}
            """.utf8)
    }
}

@MainActor struct PhoneManagerTests {
    @Test func tenHiddenUpdatesNeedOneReadWhenThePageAppears() async {
        let hub = ConversationHub()
        let manager = PhoneManager(hub: hub)
        manager.adopt(.init(kind: .window, laneId: "paper"))
        var tabs = PhoneTabs()
        #expect(!tabs.showsManager)
        for _ in 0..<10 { await manager.refresh([.manager, .thread]) }
        #expect(await hub.pageReads == 0)
        #expect(await hub.conversationReads == 0)
        tabs.select(.manager)
        await manager.setVisible(tabs.showsManager)
        #expect(await hub.pageReads == 1)
        #expect(await hub.conversationReads == 1)
        tabs.path.append("check")
        await manager.setVisible(tabs.showsManager)
        await manager.refresh(.thread)
        #expect(await hub.conversationReads == 1)
        #expect(manager.chat.messages.last?.id == "last")
        tabs.path.removeAll()
        await manager.setVisible(tabs.showsManager)
        #expect(await hub.conversationReads == 2)
        #expect(await hub.pageReads == 1)
        await manager.setVisible(false)
        await manager.setVisible(true)
        #expect(await hub.conversationReads == 2)
    }

    @Test func theBriefWaitsForTheSwitchBeforeReadingTheSend() async {
        let hub = ConversationHub()
        let manager = PhoneManager(hub: hub)
        manager.adopt(.init(kind: .window, laneId: "paper"))
        manager.draft = "Sample"
        #expect(await manager.send())
        #expect(await hub.conversationReads == 0)
        await manager.setVisible(true)
        #expect(await hub.conversationReads == 1)
        #expect(manager.chat.messages.last?.id == "last")
    }

    @Test func activeUpdatesReadOnlyTheDirtyView() async {
        let hub = ConversationHub()
        let manager = PhoneManager(hub: hub)
        manager.adopt(.init(kind: .window, laneId: "paper"))
        await manager.setVisible(true)
        await manager.refresh(.thread)
        #expect(await hub.conversationReads == 2)
        #expect(await hub.pageReads == 1)
        await manager.refresh(.manager)
        #expect(await hub.conversationReads == 2)
        #expect(await hub.pageReads == 2)
    }

    @Test func aReopenedDraftBelongsOnlyToItsHub() async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let first = PhoneDraftFile(origin: "https://paper.example", root: root)
        let second = PhoneDraftFile(origin: "https://cloth.example", root: root)
        func window(_ file: PhoneDraftFile) -> PhoneManager {
            let manager = PhoneManager(hub: ConversationHub(), draftFile: file)
            manager.adopt(.init(kind: .window, laneId: "paper"))
            return manager
        }
        let writer = window(first)
        writer.draft = "Fold\nIndex"
        writer.flushDraft()
        let restored = window(first)
        let matches = restored.draft == writer.draft
        #expect(matches)
        #expect(window(second).draft.isEmpty)
        #if !targetEnvironment(simulator)
        // The simulator does not report the file protection attribute.
        let attrs = try FileManager.default.attributesOfItem(atPath: first.url.path)
        #expect(attrs[.protectionKey] as? FileProtectionType == .complete)
        #endif
        #expect(await restored.send())
        #expect(!FileManager.default.fileExists(atPath: first.url.path))
        restored.suggest("What is stuck?")
        restored.draft = ""
        #expect(!FileManager.default.fileExists(atPath: first.url.path))
    }

    @Test func onlyTheLastEditReachesDiskAfterTypingRests() async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = PhoneDraftFile(origin: "https://fold.example", root: root)
        let manager = PhoneManager(hub: ConversationHub(), draftFile: file)
        manager.adopt(.init(kind: .window, laneId: "paper"))
        manager.draft = "Fold"
        try await Task.sleep(for: .milliseconds(150))
        manager.draft = "Index"
        #expect(!FileManager.default.fileExists(atPath: file.url.path))
        try await Task.sleep(for: .milliseconds(750))
        let latest = try file.read() == manager.draft
        #expect(latest)
        manager.draft = "Page"
        manager.draft = ""
        try await Task.sleep(for: .milliseconds(650))
        #expect(!FileManager.default.fileExists(atPath: file.url.path))
    }

    @Test func leavingTheFrontFlushesTheLastKey() async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = PhoneDraftFile(origin: "https://board.example", root: root)
        let space = PhoneWorkspace(hub: ConversationHub(), draftFile: file)
        space.manager.adopt(.init(kind: .window, laneId: "paper"))
        space.manager.draft = "Sample"
        await space.sceneChanged(.inactive)
        let inactive = try file.read() == space.manager.draft
        #expect(inactive)
        space.manager.draft += "s"
        await space.sceneChanged(.background)
        let background = try file.read() == space.manager.draft
        #expect(background)
    }

    @Test func expiryDuringSendRestoresTheDraftAfterSignIn() async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = PhoneDraftFile(origin: "https://river.example", root: root)
        let expired = HubFailure.http(status: 401, problem: .init(type: "about:blank", code: .unauthorized,
            detail: "Session ended.", errors: [], status: 401, title: "Sign in"))
        var space: PhoneWorkspace?
        let hub = SignedInHub(base: ConversationHub(failure: expired), events: HubAuthEvents(signedOut: {
            space?.pause()
            space = nil
        }, stepUp: {}))
        space = PhoneWorkspace(hub: hub, draftFile: file)
        let writer = try #require(space?.manager)
        writer.adopt(.init(kind: .window, laneId: "paper"))
        writer.draft = "Check the fold"
        #expect(!(await writer.send()))
        #expect(space == nil)
        let next = PhoneWorkspace(hub: ConversationHub(), draftFile: file)
        next.manager.adopt(.init(kind: .window, laneId: "paper"))
        let matches = next.manager.draft == writer.draft && !writer.draft.isEmpty
        #expect(matches)
    }

    @Test func aRefusalFlushesBeforeReturningToTheField() async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = PhoneDraftFile(origin: "https://reed.example", root: root)
        let manager = PhoneManager(hub: ConversationHub(failure: .stepUp(.cancelled)), draftFile: file)
        manager.adopt(.init(kind: .window, laneId: "paper"))
        manager.draft = "Index"
        #expect(!(await manager.send()))
        let retained = try file.read() == manager.draft
        #expect(retained)
    }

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
        #expect(await hub.conversationReads == 0)
        #expect(manager.chat.draft.isEmpty)
    }

    private func refusedWindow(_ hub: ConversationHub) async -> PhoneManager {
        await hub.failFirstDelivery()
        let manager = PhoneManager(hub: hub)
        manager.adopt(.init(kind: .window, laneId: "paper"))
        manager.draft = "Sample"
        #expect(!(await manager.send()))
        return manager
    }

    @Test func theSecondFailedReceiptExplainsWhyTheWordsRemain() async {
        let hub = ConversationHub()
        let manager = await refusedWindow(hub)
        await hub.failRetry()
        #expect(!(await manager.send()))
        #expect(manager.chat.actionFailure == "The message could not be sent.")
        #expect(!manager.draft.isEmpty)
    }

    @Test func aRefusedRetryWithAStillFailedRowKeepsTheReceiptAndHubWords() async {
        let hub = ConversationHub()
        let manager = await refusedWindow(hub)
        let words = "The workshop is still waiting for a connection."
        await hub.failRetry(with: .http(status: 409, problem: .init(
            type: "about:blank", code: .conflict, detail: words, errors: [], status: 409, title: "Conflict"
        )))
        #expect(!(await manager.send()))
        #expect(await hub.conversationReads == 1)
        #expect(manager.chat.failedReceipt?.id == "last")
        #expect(manager.chat.actionFailure == words)
    }

    @Test(arguments: [false, true])
    func refusalOnTheBriefSettlesOnTheFirstGoodRead(loseRead: Bool) async {
        await checkRefusal(state: "arrived", notice: "This message was already sent.", loseRead: loseRead)
    }

    @Test(arguments: ["uncertain", "waiting"])
    func anUnconfirmedRetryNeedsAnotherPress(state: String) async {
        await checkRefusal(state: state, notice: "This message is not confirmed yet. Look at the Manager page before you send it again.")
    }

    @Test func aRefusedRowOutsideTheNewestPageNeedsAnotherPress() async {
        await checkRefusal(state: nil, notice: "This message may already be sent. Look at the Manager page before you send it again.")
    }

    private func checkRefusal(state: String?, notice: String, loseRead: Bool = false) async {
        let hub = ConversationHub()
        let manager = await refusedWindow(hub)
        let before = manager.draft
        await hub.failRetry(with: .http(status: 400, problem: nil), current: state, loseRead: loseRead)
        #expect(!(await manager.send()))
        #expect(await hub.conversationReads == 1)
        if loseRead {
            #expect(manager.chat.failedReceipt != nil)
            #expect(manager.chat.readFailure != nil)
            await manager.chat.load()
            #expect(await hub.conversationReads == 2)
        }
        #expect(manager.chat.actionFailure == notice)
        let kept = manager.draft == before
        #expect(kept)
        #expect(await hub.keys.count == 2)
        #expect(await manager.send())
        #expect(await hub.retried == nil)
        #expect(await hub.keys.count == 3)
    }

    @Test func aLostAnswerKeepsTheRetryKey() async {
        let hub = ConversationHub()
        let manager = await refusedWindow(hub)
        await hub.failRetry(with: .unreachable("offline"), current: "arrived")
        #expect(!(await manager.send()))
        #expect(await hub.conversationReads == 0)
        #expect(await manager.send())
        let keys = await hub.keys
        #expect(keys.count == 3 && keys[1] == keys[2])
        #expect(await hub.retried == "last")
    }

    @Test func theSentTargetAppearsOnlyWhenTheRowHasLoaded() async {
        let hub = ConversationHub()
        let manager = await refusedWindow(hub)
        manager.atBottom = false
        #expect(manager.chat.sentMessage != nil)
        #expect(manager.arrivedSend == nil)
        await manager.setVisible(true)
        #expect(manager.arrivedSend == "last")
        #expect(!manager.followsLastRow(me: "reader"))
        #expect(manager.followsLastRow(me: "paper"))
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
