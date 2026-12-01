import Foundation
import Testing
@testable import Morndo

@MainActor struct LaneAccessTests {
    @Test func aForbiddenReadClosesTheLaneAndRemovesItFromNavigationHistory() async throws {
        let id: Cockpit.LaneId = "lane-plum"
        let hub = MockHub.gtm()
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001"), hubURLDev: nil,
                                    viewer: "viewer-plum", windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await model.start()
        model.navigate(to: .decide)
        model.navigate(to: .lane(id))
        let lane = try #require(model.lane)
        lane.draft.text = "A private draft"
        hub.fail("/lanes/\(id)", HubFailure.http(status: 403, problem: nil))

        await lane.load()

        #expect(model.page == .decide)
        #expect(model.lane == nil)
        #expect(model.linkNotice == AppModel.cannotOpen)
        #expect(model.canGoForward == false)
        #expect(lane.draft.text.isEmpty)
    }
}
