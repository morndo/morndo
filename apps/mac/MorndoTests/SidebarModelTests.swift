import Foundation
import Testing
@testable import Morndo

@MainActor struct SidebarModelTests {
    private func loaded() async -> (SidebarModel, MockHub) {
        let hub = MockHub.gtm()
        let model = SidebarModel(hub: hub)
        await model.load()
        return (model, hub)
    }

    @Test func showsTheHubsPinsInTheHubsOrder() async {
        let (model, _) = await loaded()
        #expect(model.pins.map(\.id.rawValue) == ["t-brief", "t-decide", "t-drafts", "t-skills", "s-weekly"])
    }

    @Test func neverShowsMoreThanTwelvePins() async {
        var sidebar = Fixture.json("sidebar")
        let pin = (sidebar["pins"] as! [[String: Any]])[0]
        sidebar["pins"] = (0..<20).map { index -> [String: Any] in var copy = pin; copy["id"] = "p\(index)"; return copy }
        let hub = MockHub()
        hub.reply(Path.sidebar, "sidebar")
        let model = SidebarModel(hub: hub, decoded: try! JSONDecoder().decode(Cockpit.SidebarView.self, from: JSONSerialization.data(withJSONObject: sidebar)))
        #expect(model.pins.count == 12)
        #expect(model.pins.first?.id == "p0")
    }

    @Test func aGroupStartsOpenWhereTheHubSaysSoAndToggles() async {
        let (model, _) = await loaded()
        #expect(model.isExpanded("partnerships"))
        #expect(!model.isExpanded("content"))
        model.toggle("content")
        #expect(model.isExpanded("content"))
        model.toggle("partnerships")
        #expect(!model.isExpanded("partnerships"))
    }

    @Test func aReloadKeepsWhatThePersonOpened() async {
        let (model, _) = await loaded()
        model.toggle("content")
        await model.load()
        #expect(model.isExpanded("content"))
    }

    @Test func aClosedGroupCarriesItsMarkAndAnOpenGroupsLanesDo() async {
        let (model, _) = await loaded()
        // content is closed: it carries the stuck mark, its lanes none
        #expect(model.mark(forGroup: "content") == .stuck)
        #expect(model.mark(forLane: "webinar", in: "content") == nil)
        // partnerships is open: no mark on the group, marks on its lanes
        #expect(model.mark(forGroup: "partnerships") == nil)
        #expect(model.mark(forLane: "halden-offer", in: "partnerships") == .waiting)
        #expect(model.mark(forLane: "brand-list", in: "partnerships") == .working)
        // a group with no verdict carries none
        #expect(model.mark(forGroup: "seo") == nil)
        model.toggle("content")
        #expect(model.mark(forGroup: "content") == nil)
        #expect(model.mark(forLane: "webinar", in: "content") == .stuck)
    }

    @Test func theStateWordIsForScreenReadersNotTheRow() async {
        let (model, _) = await loaded()
        #expect(model.stateWord(forLane: "halden-offer", in: "partnerships") == "Needs you")
        #expect(model.stateWord(forGroup: "content") == "At risk")
    }

    @Test func unpinningSendsPinRemoveAndReloads() async {
        let (model, hub) = await loaded()
        hub.replyToCommands("result-approve-d2")
        await model.unpin("s-weekly")
        #expect(hub.sent.last?["type"] as? String == "pin.remove")
        #expect(hub.sent.last?["pinId"] as? String == "s-weekly")
        #expect(hub.reads.filter { $0 == Path.sidebar }.count == 2)
    }

    @Test func aFailedLoadIsSaidInPlainWords() async {
        let hub = MockHub()
        hub.fail(Path.sidebar, HubFailure.unreachable("offline"))
        let model = SidebarModel(hub: hub)
        await model.load()
        #expect(model.view == nil)
        #expect(model.failure == "The hub cannot be reached.")
    }
}
