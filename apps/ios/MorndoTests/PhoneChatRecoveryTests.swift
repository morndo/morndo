import Foundation
import Synchronization
import Testing
@testable import Morndo

private actor RecoveryHub: Hub {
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
    private let loseRetry: Bool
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
         loseRetry: Bool = false) {
        self.firstFailure = firstFailure
        self.firstDelivery = firstDelivery
        self.loseRetry = loseRetry
    }

    func act(_ body: Data, key: String) async throws -> Data {
        let prior = requests.first { $0.key == key }
        requests.append(Request(body: body, key: key))
        if requests.count == 1 {
            if holdSend { await withCheckedContinuation { heldSend = $0 } }
            if let firstDelivery {
                return Data("""
                    {"ok":false,"events":[],"message":{"id":"m7","text":"Check the fold.",
                     "at":"2026-03-02T09:00:00Z","actions":[],"audience":{"kind":"owner"},
                     "author":{"kind":"person","id":"owner","name":"You","shortName":"You"},
                     "delivery":{"state":"\(firstDelivery)","at":null,"echoId":null,"reason":null}}}
                    """.utf8)
            }
            throw firstFailure
        }
        if requests.count == 2 && loseRetry { throw firstFailure }
        if let prior, prior.body != body || firstFailure == Self.conflict { throw Self.conflict }
        return Data("{}".utf8)
    }

    private var heldRead: CheckedContinuation<Void, Never>?
    private(set) var laneReads = 0
    private var briefCount = 0

    func get(_ path: String) async throws -> Data {
        switch path {
        case "/brief": return PhoneHubFixtures.brief(briefCount)
        case "/sidebar": return PhoneHubFixtures.sidebar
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

    @Test func anUncertainReceiptKeepsTheRequestForAnotherPress() async throws {
        let hub = RecoveryHub(firstDelivery: "uncertain")
        let chat = manager(hub)
        chat.draft = "Check the fold."
        #expect(await chat.send() == false)
        #expect(chat.draft.isEmpty == false)
        #expect(await chat.send(from: .lane("fold")))
        let requests = await hub.requests
        try #require(requests.count == 2)
        let exactReplay = requests[0] == requests[1]
        #expect(exactReplay)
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
