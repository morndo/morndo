import Foundation
import XCTest
@testable import Morndo

final class LaneCloseTests: XCTestCase {
    @MainActor func testCloseSendsLaneActCloseForALaneWithoutASession() async throws {
        let hub = LaneCloseHub()
        let (app, lane) = try await openLane(hub, from: .manager)
        XCTAssertNil(try XCTUnwrap(lane.view).session)
        XCTAssertFalse(lane.attached)

        await app.requestLaneClose(lane)

        assertCloseWasSent(hub)
    }

    @MainActor func testCloseAsksFirstWhenTheLaneIsWorking() async throws {
        for (state, word, sessionState) in [("ok", "Working", "running"), ("warn", "Waits for you", "waiting")] {
            let hub = LaneCloseHub(state: state, word: word, sessionState: sessionState)
            let (app, lane) = try await openLane(hub, from: .manager)

            await app.requestLaneClose(lane)

            XCTAssertEqual(app.laneCloseConfirmation,
                           "Check the sample notes is still working. Close it? The agent stops.")
            XCTAssertTrue(hub.mock.sent.isEmpty, "A \(sessionState) lane must wait for confirmation.")
            app.cancelLaneClose()
            XCTAssertNil(app.laneCloseConfirmation)
            XCTAssertTrue(hub.mock.sent.isEmpty)
            XCTAssertEqual(app.page, .lane(LaneCloseHub.id))

            await app.requestLaneClose(lane)
            await app.confirmLaneClose()

            assertCloseWasSent(hub)
            XCTAssertNil(app.laneCloseConfirmation)
        }
    }

    @MainActor func testCloseDoesNotAskWhenTheLaneIsIdleOrEnded() async throws {
        for (state, word, sessionState) in [("idle", "Idle", "idle"), ("done", "Done", "exited")] {
            let hub = LaneCloseHub(state: state, word: word, sessionState: sessionState)
            let (app, _) = try await openLane(hub, from: .manager)

            app.openPalette()
            let row = try XCTUnwrap(app.palette.visibleRows.first { $0.title == "Close this lane" })
            await app.runPalette(row: row.id)

            assertCloseWasSent(hub)
            XCTAssertEqual(app.toast, "Closed \(LaneCloseHub.title)")
        }
    }

    @MainActor func testAClosedLaneLeavesTheManagerListAndTheSidebar() async throws {
        let hub = LaneCloseHub()
        let app = makeApp(hub)
        await app.start()
        app.navigate(to: .manager)
        await app.loadCurrentPage()
        let lane = LaneModel(hub: hub, id: LaneCloseHub.id)
        await lane.load()
        defer { lane.close() }

        let manager = try XCTUnwrap(app.manager.view)
        let sidebar = try XCTUnwrap(app.sidebar.view)
        XCTAssertTrue(manager.lanes.contains { $0.id == lane.id })
        XCTAssertTrue(sidebar.groups.flatMap(\.lanes).contains { $0.id == lane.id })

        await app.requestLaneClose(lane)

        assertCloseWasSent(hub)
        XCTAssertEqual(app.page, .manager)
        XCTAssertEqual(try XCTUnwrap(app.manager.view).lanes.map(\.id), manager.lanes.map(\.id).filter { $0 != lane.id })
        XCTAssertEqual(try XCTUnwrap(app.sidebar.view).groups.flatMap(\.lanes).map(\.id),
                       sidebar.groups.flatMap(\.lanes).map(\.id).filter { $0 != lane.id })
    }

    @MainActor func testClosingTheOpenLaneGoesBackToThePageBefore() async throws {
        let hub = LaneCloseHub()
        let previous = Page.topic("content")
        let (app, _) = try await openLane(hub, from: previous)

        app.openPalette()
        let row = try XCTUnwrap(app.palette.visibleRows.first { $0.title == "Close this lane" })
        await app.runPalette(row: row.id)

        assertCloseWasSent(hub)
        XCTAssertEqual(app.page, previous)
        XCTAssertNil(app.lane)
        XCTAssertEqual(app.toast, "Closed \(LaneCloseHub.title)")
    }

    @MainActor func testTheHubsWordsShowWhenCloseFails() async throws {
        let hub = LaneCloseHub()
        let words = "beta is offline, so the lane can't be closed now."
        let problem = Cockpit.ApiError(type: "urn:morndo:cockpit:problem:conflict", code: .conflict,
                                      detail: words, errors: [], status: 409, title: "Conflict")
        hub.mock.failCommands(HubFailure.http(status: 409, problem: problem))
        let (app, lane) = try await openLane(hub, from: .manager)

        await app.requestLaneClose(lane)

        assertCloseWasSent(hub)
        XCTAssertEqual(app.laneCloseFailure(at: .page), words)
        XCTAssertEqual(app.page, .lane(lane.id))
        XCTAssertNil(app.toast)
    }

    @MainActor private func makeApp(_ hub: LaneCloseHub) -> AppModel {
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil,
                                    windowSize: nil, resetState: true)
        return AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
    }

    @MainActor private func openLane(_ hub: LaneCloseHub, from previous: Page) async throws -> (AppModel, LaneModel) {
        let app = makeApp(hub)
        await app.start()
        app.navigate(to: previous)
        app.navigate(to: .lane(LaneCloseHub.id))
        let lane = try XCTUnwrap(app.lane)
        await lane.load()
        XCTAssertEqual(try XCTUnwrap(lane.view).id, LaneCloseHub.id)
        return (app, lane)
    }

    private func assertCloseWasSent(_ hub: LaneCloseHub, file: StaticString = #filePath, line: UInt = #line) {
        let sent = hub.mock.sent
        XCTAssertEqual(sent.count, 1, file: file, line: line)
        XCTAssertEqual(sent.first?["type"] as? String, "lane.act", file: file, line: line)
        XCTAssertEqual(sent.first?["act"] as? String, "close", file: file, line: line)
        XCTAssertEqual(sent.first?["laneId"] as? String, LaneCloseHub.id.rawValue, file: file, line: line)
    }
}

private final class LaneCloseHub: Hub {
    static let id: Cockpit.LaneId = "webinar"
    static let title = "Check the sample notes"
    let mock = MockHub.gtm()
    let clockOffset: TimeInterval? = nil
    var actionKeys: ActionKeys { mock.actionKeys }

    init(state: String = "idle", word: String = "Idle", sessionState: String? = nil) {
        mock.reply("/manager", "manager")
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

    func get(_ path: String) async throws -> Data { try await mock.get(path) }
    func subscribe(_ receive: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription { mock.subscribe(receive) }
    func close() { mock.close() }

    func act(_ data: Data, key: String) async throws -> Data {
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
