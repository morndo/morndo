import Foundation
import Synchronization
import Testing
@testable import Morndo

private actor RecoveryHub: Hub {
    enum OlderRetry: String, CaseIterable {
        case accepted, refused, lost
    }

    struct Request: Equatable {
        let body: Data
        let key: String
    }

    nonisolated let actionKeys = ActionKeys()
    nonisolated var clockOffset: TimeInterval? { nil }
    private nonisolated let feed = Mutex<(@Sendable (FeedSignal) -> Void)?>(nil)
    nonisolated func subscribe(_ receive: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription {
        feed.withLock { $0 = receive }
        return NoSubscription()
    }
    nonisolated func close() {}

    static let conflict = HubFailure.http(status: 409, problem: .init(type: "about:blank",
        code: .idempotencyKeyReused, detail: "This Idempotency-Key was used for another command.",
        errors: [], status: 409, title: "Conflict"))
    private let firstFailure: HubFailure
    private let firstDelivery: String?
    private let retryDelivery: String?
    private let loseFirstReply: Bool
    private let loseRetry: Bool
    private let olderRetry: OlderRetry?
    private let stateAfterRefusal: String?
    private var receipt: Cockpit.Message?
    private var receiptKey: String?
    private(set) var requests: [Request] = []
    private var holdSend = false
    private var heldSend: CheckedContinuation<Void, Never>?

    func holdFirstSend() { holdSend = true }

    func releaseSend() {
        holdSend = false
        heldSend?.resume()
        heldSend = nil
    }

    init(firstFailure: HubFailure = .unreachable("sample lost reply"), firstDelivery: String? = nil,
         retryDelivery: String? = nil, loseFirstReply: Bool = false, loseRetry: Bool = false,
         olderRetry: OlderRetry? = nil, stateAfterRefusal: String? = nil) {
        self.firstFailure = firstFailure
        self.firstDelivery = firstDelivery
        self.retryDelivery = retryDelivery
        self.loseFirstReply = loseFirstReply
        self.loseRetry = loseRetry
        self.olderRetry = olderRetry
        self.stateAfterRefusal = stateAfterRefusal
    }

    func act(_ body: Data, key: String) async throws -> Data {
        let prior = requests.first { $0.key == key }
        requests.append(Request(body: body, key: key))
        if requests.count == 1 {
            if holdSend { await withCheckedContinuation { heldSend = $0 } }
            if let firstDelivery {
                let reply = try deliver(firstDelivery, key: key)
                if loseFirstReply { throw firstFailure }
                return reply
            }
            throw firstFailure
        }
        if requests.count == 2 && loseRetry { throw firstFailure }
        if let prior {
            if prior.body != body || firstFailure == Self.conflict { throw Self.conflict }
            if receiptKey == key, let receipt { return try reply(for: receipt) }
        }
        if requests.count == 2, let olderRetry {
            switch olderRetry {
            case .accepted: return try deliver("arrived", key: key)
            case .refused:
                receipt = try stateAfterRefusal.map { try Self.row(state: $0) }
                throw HubFailure.http(status: 400, problem: nil)
            case .lost: throw firstFailure
            }
        }
        if let retryDelivery { return try deliver(retryDelivery, key: key) }
        return Data("{}".utf8)
    }

    static func row(state: String) throws -> Cockpit.Message {
        try JSONDecoder().decode(Cockpit.Message.self, from: Data("""
            {"id":"m7","text":"Check the fold.","at":"2026-03-02T09:00:00Z","actions":[],"audience":{"kind":"owner"},
             "author":{"kind":"person","id":"owner","name":"You","shortName":"You"},
             "delivery":{"state":"\(state)","at":null,"echoId":null,"reason":null}}
            """.utf8))
    }

    private func deliver(_ state: String, key: String) throws -> Data {
        let row = try Self.row(state: state)
        receipt = row
        receiptKey = key
        return try reply(for: row)
    }

    private func reply(for row: Cockpit.Message) throws -> Data {
        let ok = row.delivery?.state == "waiting" || row.delivery?.state == "arrived"
        return try JSONEncoder().encode(Cockpit.CommandResult(events: [], laneId: nil, message: row, ok: ok, receipt: nil))
    }

    private var heldRead: CheckedContinuation<Void, Never>?
    private(set) var laneReads = 0
    private var briefCount = 0

    func get(_ path: String) async throws -> Data {
        switch path {
        case "/brief": return PhoneHubFixtures.brief(briefCount)
        case "/sidebar": return PhoneHubFixtures.sidebar
        case "/threads/manager", "/threads/lane:fold":
            let thread = Cockpit.ThreadView(id: .init(String(path.dropFirst("/threads/".count))),
                                             messages: [receipt].compactMap { $0 },
                                             placeholder: "", suggestions: [], title: "Manager")
            return try JSONEncoder().encode(thread)
        case "/lanes/paper-382635c9":
            laneReads += 1
            if laneReads == 2 { await withCheckedContinuation { heldRead = $0 } }
            throw HubFailure.http(status: 404, problem: nil)
        default: throw HubFailure.http(status: 404, problem: nil)
        }
    }

    func releaseRead() {
        heldRead?.resume()
        heldRead = nil
    }

    func emit(_ json: String) async throws {
        let frame = try JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(json.utf8))
        if case .event(let event) = frame, case .decisionChanged = event.body { briefCount = 1 }
        feed.withLock { $0 }?(.frame(frame))
    }
}

@MainActor struct PhoneChatRecoveryTests {
    private func manager(_ hub: RecoveryHub, file: PhoneDraftFile? = nil) -> PhoneChat {
        let chat = PhoneManager(hub: hub, draftFile: file)
        chat.adopt(.init(kind: .window, laneId: "paper"))
        return chat
    }

    @Test(arguments: [false, true])
    func aManagerRetryAcrossPagesKeepsTheOriginalRequest(startOnLane: Bool) async throws {
        let hub = RecoveryHub()
        let chat = manager(hub)
        let lane = Page.lane("fold")
        chat.draft = "Check the fold."
        #expect(await chat.send(from: startOnLane ? lane : nil) == false)
        #expect(await chat.send(from: startOnLane ? nil : lane))
        let requests = await hub.requests
        try #require(requests.count == 2)
        let exactReplay = requests[0] == requests[1]
        #expect(exactReplay)
    }

    @Test func aReusedManagerKeyEndsTheAttempt() async throws {
        let hub = RecoveryHub(firstFailure: RecoveryHub.conflict)
        let chat = manager(hub)
        chat.draft = "Check the fold."
        #expect(await chat.send() == false)
        #expect(await chat.send())
        let requests = await hub.requests
        try #require(requests.count == 2)
        #expect(requests[0].key != requests[1].key)
    }

    @Test(arguments: [false, true])
    func aRestoredDraftReusesTheKeyAndPage(isAgent: Bool) async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = PhoneDraftFile(origin: "https://fold.example", root: root)
        let hub = RecoveryHub()
        func open() -> PhoneChat {
            if isAgent {
                let chat = PhoneAgent(hub: hub, id: "fold", draftFile: file).conversation
                chat.allowAgentWriting(true)
                return chat
            }
            return manager(hub, file: file)
        }
        let saved = isAgent ? file.agent("fold") : file
        do {
            let chat = open()
            chat.draft = "Check the fold."
            #expect(await chat.send(from: .lane("fold")) == false)
        }
        let reopened = open()
        #expect(reopened.draft.isEmpty == false)
        #expect(await reopened.send())
        let requests = await hub.requests
        try #require(requests.count == 2)
        let exactReplay = requests[0] == requests[1]
        #expect(exactReplay)
        #expect(FileManager.default.fileExists(atPath: saved.url.path) == false)
    }

    @Test func theAttemptIsOnDiskWhileItsFirstRequestIsInFlight() async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = PhoneDraftFile(origin: "https://fold.example", root: root)
        let hub = RecoveryHub()
        let chat = manager(hub, file: file)
        chat.draft = "Check the fold."
        await hub.holdFirstSend()
        let send = Task { await chat.send() }
        let sent = await waitUntil { await hub.requests.count == 1 }
        let reopened = manager(hub, file: file)
        let restored = reopened.draft.isEmpty == false
        await hub.releaseSend()
        #expect(await send.value == false)
        try #require(sent)
        #expect(restored)
        #expect(await reopened.send())
        let requests = await hub.requests
        try #require(requests.count == 2)
        let exactReplay = requests[0] == requests[1]
        #expect(exactReplay)
    }

    @Test(arguments: ["waiting", "arrived", "uncertain"])
    func aFirstReceiptEndsTheDraft(state: String) async {
        let hub = RecoveryHub(firstDelivery: state)
        let chat = manager(hub)
        await chat.setVisible(true)
        chat.draft = "Check the fold."
        #expect(await chat.send())
        expectSettled(chat, state: state)
        #expect(await hub.requests.count == 1)
    }

    @Test(arguments: ["waiting", "arrived", "uncertain"])
    func aRetriedRowEndsTheDraft(state: String) async throws {
        let hub = RecoveryHub(firstDelivery: "failed", retryDelivery: state)
        let chat = manager(hub)
        await chat.setVisible(true)
        chat.draft = "Check the fold."
        #expect(await chat.send() == false)
        let failed = try #require(chat.messages.first)
        #expect(failed.delivery?.state == "failed")
        #expect(await chat.retry(failed))
        expectSettled(chat, state: state)
        let requests = await hub.requests
        try #require(requests.count == 2)
        guard case .messageSend(let command) = try JSONDecoder().decode(Cockpit.Command.self, from: requests[1].body) else {
            Issue.record("Expected a message command")
            return
        }
        #expect(command.retryMessageId == failed.id)
    }

    @Test(arguments: ["waiting", "arrived", "uncertain"])
    func aReplayAfterALostReplyEndsTheDraft(state: String) async throws {
        let hub = RecoveryHub(firstDelivery: state, loseFirstReply: true)
        let chat = manager(hub)
        await chat.setVisible(true)
        chat.draft = "Check the fold."
        #expect(await chat.send() == false)
        let kept = chat.draft.isEmpty == false
        #expect(kept)
        #expect(chat.chat.draftAttempt != nil)
        #expect(await chat.send(from: .lane("fold")))
        expectSettled(chat, state: state)
        #expect(await chat.send() == false)
        let requests = await hub.requests
        try #require(requests.count == 2)
        let exactReplay = requests[0] == requests[1]
        #expect(exactReplay)
    }

    private func expectSettled(_ chat: PhoneChat, state: String) {
        let cleared = chat.draft.isEmpty
        #expect(cleared)
        let settled = chat.chat.draftAttempt == nil
        #expect(settled)
        #expect(chat.messages.map(\.id) == ["m7"])
        #expect(chat.messages.first?.delivery?.state == state)
        if state == "uncertain" { #expect(PhoneChat.delivery(state) == "Not confirmed") }
    }

    @Test func anInterruptedRetryRestoresTheFailedRowInTheCommand() async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = PhoneDraftFile(origin: "https://fold.example", root: root)
        let hub = RecoveryHub(firstDelivery: "failed", loseRetry: true)
        do {
            let chat = manager(hub, file: file)
            chat.draft = "Check the fold."
            #expect(await chat.send() == false)
            #expect(await chat.send(from: .lane("fold")) == false)
        }
        #expect(await manager(hub, file: file).send())
        let requests = await hub.requests
        try #require(requests.count == 3)
        let retry = try JSONDecoder().decode(Cockpit.Command.self, from: requests[1].body)
        guard case .messageSend(let command) = retry else {
            Issue.record("Expected a message command")
            return
        }
        #expect(command.retryMessageId == "m7")
        let exactReplay = requests[1] == requests[2]
        #expect(exactReplay)
    }

    @Test(arguments: RecoveryHub.OlderRetry.allCases, [false, true])
    fileprivate func retryingAnOlderRowPreservesTheDraftRequest(outcome: RecoveryHub.OlderRetry,
                                                               restart: Bool) async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = PhoneDraftFile(origin: "https://fold.example", root: root)
        let hub = RecoveryHub(olderRetry: outcome)
        let chat = manager(hub, file: file)
        chat.draft = "Check the cover."
        #expect(await chat.send(from: .lane("fold")) == false)
        let saved = try Data(contentsOf: file.url)
        let older = try RecoveryHub.row(state: "failed")
        #expect(await chat.retry(older) == (outcome == .accepted))
        let fileUnchanged = try Data(contentsOf: file.url) == saved
        #expect(fileUnchanged)

        let composer = restart ? manager(hub, file: file) : chat
        let kept = composer.draft == "Check the cover."
        #expect(kept)
        #expect(await composer.send())
        let requests = await hub.requests
        try #require(requests.count == 3)
        #expect(requests[0].key != requests[1].key)
        let exactReplay = requests[0] == requests[2]
        #expect(exactReplay)
    }

    @Test func anOlderRowsRetryKeepsItsPageAcrossEditsAndTabs() async throws {
        let hub = RecoveryHub(firstDelivery: nil)
        let chat = manager(hub)
        let older = try RecoveryHub.row(state: "failed")
        chat.draft = "Check the cover."
        #expect(await chat.retry(older, from: .lane("fold")) == false)
        chat.draft = "Check the spine."
        #expect(await chat.retry(older))
        let requests = await hub.requests
        try #require(requests.count == 2)
        let exactReplay = requests[0] == requests[1]
        #expect(exactReplay)
    }

    @Test(arguments: ["uncertain", "missing"], [false, true])
    func refusedRetryPointsAtTheConversationBeingRead(state: String, agentChat: Bool) async throws {
        let hub = RecoveryHub(firstDelivery: "failed", olderRetry: .refused,
                              stateAfterRefusal: state == "missing" ? nil : state)
        let chat: PhoneChat
        if agentChat {
            chat = PhoneAgent(hub: hub, id: "fold").conversation
            chat.allowAgentWriting(true)
        } else {
            chat = manager(hub)
        }
        await chat.setVisible(true)
        chat.draft = "Check the fold."
        #expect(await chat.send() == false)
        let failed = try #require(chat.messages.first)
        #expect(await chat.retry(failed, from: .lane("fold")) == false)
        let notice = state == "uncertain" ? "This message is not confirmed yet." : "This message may already be sent."
        let destination = agentChat ? "the conversation" : "the Manager page"
        #expect(chat.chat.actionFailure == "\(notice) Look at \(destination) before you send it again.")
    }

    @Test func aReplacedWorkspaceCannotEraseItsSuccessorsDraft() async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = PhoneDraftFile(origin: "https://fold.example", root: root)
        let hub = RecoveryHub(firstDelivery: "arrived")
        let old = PhoneWorkspace(hub: hub, draftFile: file)
        old.manager.adopt(.init(kind: .window, laneId: "paper"))
        old.manager.draft = "Check the fold."
        await hub.holdFirstSend()
        let sending = Task { await old.manager.send() }
        let started = await waitUntil { await hub.requests.count == 1 }
        old.retire()
        let next = PhoneWorkspace(hub: RecoveryHub(), draftFile: file)
        next.manager.adopt(.init(kind: .window, laneId: "paper"))
        next.manager.draft = "Check the cover."
        next.manager.flushDraft()
        await hub.releaseSend()
        #expect(await sending.value)
        #expect(started)
        let kept = try file.read() == next.manager.draft
        #expect(kept)
    }

    @Test func anEditEndsTheAttemptEvenWhenTheWordsAreRestored() async throws {
        let hub = RecoveryHub()
        let chat = manager(hub)
        chat.draft = "Check the fold."
        #expect(await chat.send() == false)
        chat.draft = "Check the cover."
        chat.draft = "Check the fold."
        #expect(await chat.send())
        let requests = await hub.requests
        try #require(requests.count == 2)
        #expect(requests[0].key != requests[1].key)
    }

    @Test func aWriteFailureWarnsBeforeSending() async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        try Data().write(to: root)
        defer { try? FileManager.default.removeItem(at: root) }
        let hub = RecoveryHub()
        let chat = manager(hub, file: PhoneDraftFile(origin: "https://fold.example", root: root))
        chat.draft = "Check the fold."
        await hub.holdFirstSend()
        let send = Task { await chat.send() }
        let sent = await waitUntil { await hub.requests.count == 1 }
        let warning = chat.draftWarning
        await hub.releaseSend()
        _ = await send.value
        #expect(sent)
        #expect(warning == "This draft could not be saved on this phone.")
    }

    @Test func oldPlainWordsOpenAndADamagedRecordWarns() async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = PhoneDraftFile(origin: "https://fold.example", root: root)
        let words = "Check the fold."
        try FileManager.default.createDirectory(at: file.url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(words.utf8).write(to: file.url)
        let restored = manager(RecoveryHub(), file: file)
        let matches = restored.draft == words
        #expect(matches)
        #expect(await restored.send() == false)
        let stored = try Data(contentsOf: file.url)
        try Data(stored.dropLast()).write(to: file.url)
        let damaged = manager(RecoveryHub(), file: file)
        let empty = damaged.draft.isEmpty
        #expect(empty)
        #expect(damaged.draftWarning == "The saved draft could not be opened.")
    }

    @Test func aStalledAgentReadDoesNotBlockTheNextDecisionEvent() async throws {
        let hub = RecoveryHub()
        let space = PhoneWorkspace(hub: hub)
        await space.sceneChanged(.active)
        defer { space.pause() }
        let lane = try #require(space.sidebar.view?.managerLanes.first)
        space.openAgent(.init(lane: lane, project: nil, ask: nil))
        space.showChats(agent: lane.id, manager: false)
        try #require(await waitUntil { space.currentAgent?.kind == .gone })
        try await hub.emit("""
            {"type":"lane.changed","seq":1,"at":"2026-03-02T09:00:00Z","laneId":"paper-382635c9"}
            """)
        let held = await waitUntil { await hub.laneReads == 2 }
        try await hub.emit("""
            {"type":"decision.changed","seq":2,"at":"2026-03-02T09:00:00Z","decisionId":"sample","state":"open"}
            """)
        let updated = await waitUntil { space.brief.view?.openCount == 1 }
        await hub.releaseRead()
        #expect(held)
        #expect(updated, "The brief must update while the lane request is still suspended.")
    }

    private func waitUntil(_ condition: () async -> Bool) async -> Bool {
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(2)
        repeat {
            if await condition() { return true }
            try? await Task.sleep(for: .milliseconds(10))
        } while clock.now < deadline
        return false
    }
}
