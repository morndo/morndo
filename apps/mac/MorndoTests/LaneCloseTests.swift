import Foundation
import Testing
@testable import Morndo

@MainActor
struct LaneCloseTests {
    @Test(arguments: ["idle", "starting", "newer-state", nil] as [String?])
    func closeAsksWhenTheSessionMayStillBeThere(_ sessionState: String?) async throws {
        let hub = LaneCloseHub(state: "done", word: "Done", sessionState: sessionState)
        let (app, lane) = try await openLane(hub, from: .manager)

        await app.requestLaneClose(lane)

        #expect(app.laneCloseConfirmation == "Close \(LaneCloseHub.title)? The agent stops.")
        #expect(hub.mock.sent.isEmpty)
        app.cancelLaneClose()
        await app.confirmLaneClose()
        #expect(hub.mock.sent.isEmpty)
        #expect(app.page == .lane(lane.id))
    }

    @Test(arguments: ["running", "waiting"])
    func closingAWorkingLaneRemainsAvailableAfterItEnds(_ sessionState: String) async throws {
        let hub = LaneCloseHub(state: "ok", word: "Working", sessionState: sessionState)
        let (app, lane) = try await openLane(hub, from: .manager)

        await app.requestLaneClose(lane)
        #expect(app.laneCloseConfirmation == "\(LaneCloseHub.title) is still working. Close it? The agent stops.")

        lane.apply(.state(.init(state: .exited)))
        #expect(app.laneCloseConfirmation == "Close \(LaneCloseHub.title)? The agent stops.")
        #expect(hub.mock.sent.isEmpty)
        await app.confirmLaneClose()
        assertSent("close", to: hub)
    }

    @Test(arguments: ["exited", "failed"])
    func anEndedLaneStillAsksFromItsRow(_ state: String) async throws {
        let hub = LaneCloseHub(sessionState: state)
        let (app, lane) = try await openLane(hub, from: .manager)
        let reads = hub.mock.reads

        await app.requestLaneClose(id: lane.id, title: "Sort the sample notes", state: .done, source: .sidebar)
        #expect(app.laneCloseConfirmation == "Close Sort the sample notes? The agent stops.")
        #expect(hub.mock.sent.isEmpty)
        #expect(hub.mock.reads == reads)
        app.cancelLaneClose()

        await app.requestLaneClose(lane)
        #expect(app.laneCloseConfirmation == nil)
        assertSent("close", to: hub)
    }

    @Test(arguments: [403, 404])
    func aRowStillAsksWhenTheHubWouldRefuseToReadIt(_ status: Int) async {
        let hub = LaneCloseHub()
        let refusal = HubFailure.http(status: status, problem: nil)
        hub.mock.fail(LaneCloseHub.path, refusal)
        hub.mock.failCommands(refusal)
        let app = makeApp(hub)
        await app.start()

        await closeFromRow(app, state: .warn)
        #expect(app.laneCloseConfirmation == "\(LaneCloseHub.title) is still working. Close it? The agent stops.")
        #expect(hub.mock.sent.isEmpty)
        await app.confirmLaneClose()

        assertSent("close", to: hub)
        #expect(app.laneCloseFailure(at: .sidebar) == refusal.words(record: "lane"))
        #expect(!hub.mock.reads.contains(LaneCloseHub.path))
    }

    @Test func confirmationSendsCloseEvenIfTheLaneHasGone() async throws {
        let hub = LaneCloseHub(sessionState: "running")
        let (app, lane) = try await openLane(hub, from: .manager)
        await app.requestLaneClose(lane)
        try #require(app.laneCloseConfirmation != nil)
        let reads = hub.mock.reads

        let refusal = HubFailure.http(status: 404, problem: nil)
        hub.mock.fail(LaneCloseHub.path, refusal)
        hub.mock.failCommands(refusal)
        await app.confirmLaneClose()

        #expect(app.laneCloseConfirmation == nil)
        #expect(app.laneCloseFailure(at: .page) == refusal.words(record: "lane"))
        #expect(hub.mock.reads == reads)
        assertSent("close", to: hub)
    }

    @Test func aClosedLaneLeavesTheManagerListAndTheSidebar() async throws {
        let hub = LaneCloseHub()
        let app = makeApp(hub)
        await app.start()
        app.navigate(to: .manager)
        await app.loadCurrentPage()
        let manager = try #require(app.manager.view)
        let sidebar = try #require(app.sidebar.view)
        let id = LaneCloseHub.id
        #expect(manager.lanes.contains { $0.id == id })
        #expect(sidebar.groups.flatMap(\.lanes).contains { $0.id == id })

        await closeFromRow(app, state: .idle)
        #expect(hub.mock.sent.isEmpty)
        await app.confirmLaneClose()

        assertSent("close", to: hub)
        #expect(app.page == .manager)
        #expect(app.manager.view?.lanes.map(\.id) == manager.lanes.map(\.id).filter { $0 != id })
        #expect(app.sidebar.view?.groups.flatMap(\.lanes).map(\.id) ==
                sidebar.groups.flatMap(\.lanes).map(\.id).filter { $0 != id })
    }

    @Test func confirmingThePaletteCloseGoesBackToThePageBefore() async throws {
        let hub = LaneCloseHub(sessionState: "idle")
        let previous = Page.topic("content")
        let (app, lane) = try await openLane(hub, from: previous)

        app.openPalette()
        let row = try #require(app.palette.visibleRows.first { $0.title == "Close this lane" })
        await app.runPalette(row: row.id)

        #expect(app.laneCloseConfirmation == "Close \(LaneCloseHub.title)? The agent stops.")
        #expect(hub.mock.sent.isEmpty)
        #expect(app.page == .lane(lane.id))

        await app.confirmLaneClose()

        assertSent("close", to: hub)
        #expect(app.page == previous)
        #expect(app.lane == nil)
        #expect(app.toast == "Closed \(LaneCloseHub.title)")
    }

    @Test func theHubsWordsShowWhenCloseFails() async throws {
        let hub = LaneCloseHub()
        let words = "The sample host could not close the lane."
        refuseCommands(on: hub, with: words)
        let (app, lane) = try await openLane(hub, from: .manager)

        await app.requestLaneClose(lane)
        #expect(hub.mock.sent.isEmpty)
        #expect(app.laneCloseFailure(at: .page) == nil)
        await app.confirmLaneClose()

        assertSent("close", to: hub)
        #expect(app.laneCloseFailure(at: .page) == words)
        #expect(app.page == .lane(lane.id))
        #expect(app.toast == nil)
    }

    @Test(arguments: ["idle", "running", "waiting"])
    func stopWaitsForConfirmationAndKeepsTheLaneOnRefusal(_ state: String) async throws {
        let hub = LaneCloseHub(sessionState: state)
        let words = "The sample host could not stop the lane."
        refuseCommands(on: hub, with: words)
        let (app, lane) = try await openLane(hub, from: .manager, attached: true, sessionState: state)

        await lane.changeLife("stop")

        let question = state == "idle" ? "Stop \(LaneCloseHub.title)?" : "\(LaneCloseHub.title) is still working. Stop it?"
        #expect(app.laneCloseConfirmation == question)
        #expect(hub.mock.sent.isEmpty)
        #expect(lane.failure == nil)
        app.cancelLaneClose()
        await app.confirmLaneClose()
        #expect(hub.mock.sent.isEmpty)

        await lane.changeLife("stop")
        let reads = hub.mock.reads
        await app.confirmLaneClose()

        #expect(hub.mock.reads == reads)
        assertSent("stop", to: hub)
        #expect(lane.failure == words)
        #expect(app.page == .lane(lane.id))
        #expect(app.laneCloseConfirmation == nil)

        lane.dismissFailure()
        await lane.changeLife("stop")
        lane.apply(.state(.init(state: .exited)))
        #expect(app.laneCloseConfirmation == nil)
        await app.confirmLaneClose()
        assertSent("stop", to: hub)
        #expect(lane.failure == nil)
    }

    @Test func aConfirmedStopReportsThatTheLaneWentOffline() async throws {
        let hub = LaneCloseHub(sessionState: "idle")
        let (app, lane) = try await openLane(hub, from: .manager, attached: true)
        await lane.changeLife("stop")
        try #require(app.laneCloseConfirmation != nil)
        let receive = try #require(hub.mock.laneReceiver)
        receive(.state(.offline))

        await app.confirmLaneClose()

        #expect(app.laneCloseConfirmation == nil)
        #expect(hub.mock.sent.isEmpty)
        #expect(lane.failure == "Not stopped: this lane is not connected right now. Try again.")
    }

    @Test func aStalledHubDoesNotDelayARowQuestion() async {
        let hub = LaneCloseHub()
        let app = makeApp(hub)
        await app.start()
        hub.mock.readDelay = .milliseconds(100)
        let reads = hub.mock.reads
        let questionBeforeAReply = Task { app.laneCloseConfirmation }

        await closeFromRow(app, state: .ok)

        #expect(await questionBeforeAReply.value == "\(LaneCloseHub.title) is still working. Close it? The agent stops.")
        #expect(hub.mock.reads == reads)
        #expect(app.escape())
        #expect(app.laneCloseConfirmation == nil)
        #expect(hub.mock.sent.isEmpty)
    }

    @Test func paletteCloseNamesTheLaneWhenThePageReadArrives() async throws {
        let gate = LaneCallGate()
        let hub = LaneCloseHub(sessionState: "idle", readGate: gate)
        let (app, lane) = try await startLanePage(hub, from: .manager)
        app.openPalette()
        let row = try #require(app.palette.visibleRows.first { $0.title == "Close this lane" })
        let pageLoad = Task { await lane.load() }
        var calls = gate.calls.makeAsyncIterator()
        let pageRead = try #require(await calls.next())
        let beforeRead = Task {
            let question = app.laneCloseConfirmation
            pageRead.resume()
            return question
        }

        await app.runPalette(row: row.id)

        #expect(await beforeRead.value == "Close this lane? The agent stops.")
        await pageLoad.value
        #expect(app.laneCloseConfirmation == "Close \(LaneCloseHub.title)? The agent stops.")
        #expect(hub.mock.sent.isEmpty)
    }

    @Test(arguments: ["idle", "exited"])
    func theQuestionPrefersTheRelayOverTheView(_ viewState: String) async throws {
        let hub = LaneCloseHub(sessionState: "idle")
        let (app, lane) = try await openLane(hub, from: .manager, attached: true, sessionState: "running")
        await app.requestLaneClose(lane)
        let working = "\(LaneCloseHub.title) is still working. Close it? The agent stops."
        #expect(app.laneCloseConfirmation == working)

        hub.setLane(state: "idle", word: "Idle", sessionState: viewState)
        await lane.load()
        #expect(app.laneCloseConfirmation == working)

        lane.apply(.state(.init(state: .idle)))
        #expect(app.laneCloseConfirmation == "Close \(LaneCloseHub.title)? The agent stops.")
        lane.apply(.state(.init(state: .running)))
        #expect(app.laneCloseConfirmation == working)
        #expect(hub.mock.sent.isEmpty)
    }

    @Test func anotherLanesQuestionSurvivesTheOpenLanesClose() async throws {
        let gate = LaneCallGate()
        let hub = LaneCloseHub(actGate: gate)
        let (app, lane) = try await openLane(hub, from: .manager)
        await app.requestLaneClose(lane)
        let close = Task { await app.confirmLaneClose() }
        var calls = gate.calls.makeAsyncIterator()
        let closeCommand = try #require(await calls.next())

        let otherID: Cockpit.LaneId = "sample-inventory"
        hub.mock.reply("/lanes/\(otherID)", "lane-session")
        await app.requestLaneClose(id: otherID, title: "Sample inventory", state: .ok, source: .sidebar)
        #expect(app.laneCloseConfirmation != nil)
        closeCommand.resume()
        await close.value

        #expect(app.page == .manager)
        #expect(app.laneCloseConfirmation == "Sample inventory is still working. Close it? The agent stops.")
        assertSent("close", to: hub)
    }

    private func closeFromRow(_ app: AppModel, state: Cockpit.LaneState) async {
        await app.requestLaneClose(id: LaneCloseHub.id, title: LaneCloseHub.title, state: state, source: .sidebar)
    }

    private func makeApp(_ hub: LaneCloseHub) -> AppModel {
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil,
                                    windowSize: nil, resetState: true)
        return AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
    }

    private func openLane(_ hub: LaneCloseHub, from previous: Page, attached: Bool = false,
                          sessionState: String = "idle") async throws -> (AppModel, LaneModel) {
        if attached { hub.mock.laneRelay = LaneCloseRelay() }
        let (app, lane) = try await startLanePage(hub, from: previous)
        await lane.load()
        #expect(lane.view?.id == LaneCloseHub.id)
        if attached {
            let receive = try #require(hub.mock.laneReceiver)
            let snapshot = try JSONDecoder().decode(SessionAPI.SessionSnapshot.self, from: Data("""
                {"items":[],"pendingActions":[],"session":{"createdAt":"2026-01-01T00:00:00Z","cwd":"/example/notes",
                 "engine":"claude","lastSeq":1,"pendingActions":0,"sessionId":"session-orchard","state":"\(sessionState)",
                 "title":"\(LaneCloseHub.title)"}}
                """.utf8))
            receive(.state(.connected))
            receive(.snapshot("session-orchard", snapshot))
            try #require(lane.attached)
        }
        return (app, lane)
    }

    private func startLanePage(_ hub: LaneCloseHub, from previous: Page) async throws -> (AppModel, LaneModel) {
        let app = makeApp(hub)
        await app.start()
        app.navigate(to: previous)
        app.navigate(to: .lane(LaneCloseHub.id))
        return (app, try #require(app.lane))
    }

    private func refuseCommands(on hub: LaneCloseHub, with words: String) {
        let problem = Cockpit.ApiError(type: "urn:morndo:cockpit:problem:conflict", code: .conflict,
                                      detail: words, errors: [], status: 409, title: "Conflict")
        hub.mock.failCommands(HubFailure.http(status: 409, problem: problem))
    }

    private func assertSent(_ act: String, to hub: LaneCloseHub, sourceLocation: SourceLocation = #_sourceLocation) {
        let sent = hub.mock.sent
        #expect(sent.count == 1, sourceLocation: sourceLocation)
        #expect(sent.first?["type"] as? String == "lane.act", sourceLocation: sourceLocation)
        #expect(sent.first?["act"] as? String == act, sourceLocation: sourceLocation)
        #expect(sent.first?["laneId"] as? String == LaneCloseHub.id.rawValue, sourceLocation: sourceLocation)
    }
}

private struct LaneCloseRelay: LaneRelay {
    func call(_ method: String, params: Data, key: String?, byPerson: Bool) async throws -> Data { Data("{}".utf8) }
    func close() {}
}

private struct LaneCallGate {
    let calls: AsyncStream<CheckedContinuation<Void, Never>>
    private let pending: AsyncStream<CheckedContinuation<Void, Never>>.Continuation

    init() { (calls, pending) = AsyncStream.makeStream() }

    func hold() async { await withCheckedContinuation { pending.yield($0) } }
}

private final class LaneCloseHub: Hub {
    static let id: Cockpit.LaneId = "webinar"
    static let title = "Check the sample notes"
    static let path = "/lanes/\(id)"
    let mock = MockHub.gtm()
    private let readGate: LaneCallGate?
    private let actGate: LaneCallGate?
    let clockOffset: TimeInterval? = nil
    var actionKeys: ActionKeys { mock.actionKeys }

    init(state: String = "idle", word: String = "Idle", sessionState: String? = nil,
         readGate: LaneCallGate? = nil, actGate: LaneCallGate? = nil) {
        self.readGate = readGate
        self.actGate = actGate
        mock.reply("/manager", "manager")
        setLane(state: state, word: word, sessionState: sessionState)
    }

    func setLane(state: String, word: String, sessionState: String?) {
        mock.reply("/lanes/\(Self.id)", fixture: "lane-session") { lane in
            lane["id"] = Self.id.rawValue
            lane["title"] = Self.title
            lane["asked"] = Self.title
            lane["topicId"] = "content"
            lane["state"] = state
            lane["stateWord"] = word
            if let sessionState, var session = lane["session"] as? [String: Any] {
                session["state"] = sessionState
                lane["session"] = session
            } else {
                lane["session"] = NSNull()
            }
        }
    }

    func get(_ path: String) async throws -> Data {
        if path == Self.path { await readGate?.hold() }
        return try await mock.get(path)
    }
    func subscribe(_ receive: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription { mock.subscribe(receive) }
    func close() { mock.close() }
    func openLaneRelay(_ receive: @escaping @MainActor @Sendable (LaneSignal) -> Void) -> (any LaneRelay)? {
        mock.openLaneRelay(receive)
    }

    func act(_ data: Data, key: String) async throws -> Data {
        await actGate?.hold()
        _ = try await mock.act(data, key: key)
        let command = try JSONDecoder().decode(Cockpit.Command.self, from: data)
        guard case .laneAct(let action) = command, action.act == "close", action.laneId == Self.id else {
            throw HubFailure.http(status: 400, problem: nil)
        }
        mock.reply("/manager", fixture: "manager") { view in
            view["lanes"] = Self.withoutClosedLane(view["lanes"])
        }
        mock.reply("/sidebar", fixture: "sidebar") { view in
            view["groups"] = (view["groups"] as? [[String: Any]])?.map { group in
                var group = group
                group["lanes"] = Self.withoutClosedLane(group["lanes"])
                return group
            }
        }
        mock.fail("/lanes/\(Self.id)", HubFailure.http(status: 404, problem: nil))
        return Data("""
            {"ok":true,"laneId":"\(Self.id)","receipt":null,"message":null,
             "events":[{"type":"lane.removed","laneId":"\(Self.id)","seq":1,"at":"2026-01-01T00:00:00Z"}]}
            """.utf8)
    }

    private static func withoutClosedLane(_ value: Any?) -> [[String: Any]] {
        (value as? [[String: Any]] ?? []).filter { $0["id"] as? String != id.rawValue }
    }
}
