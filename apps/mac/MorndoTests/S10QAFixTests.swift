import Foundation
import Testing
@testable import Morndo

// Round 02 of the S10 hand QA: what the Mac does with the answers of a real hub, whose shape differs from the stand-in's
// (apps/hub/src/application/cockpit-views). Each test is made from a fixture with the changes the real hub makes.

/// A topic view as the real hub sends a project: no crew, no jobs, no stages (cockpit-views/topic.ts).
private func realProject() -> Cockpit.TopicView {
    var object = Fixture.json("topic-web")
    object["crew"] = [Any]()
    object["jobs"] = [Any]()
    object["stages"] = [Any]()
    object["plan"] = NSNull()
    object["stuck"] = NSNull()
    object["tasks"] = [Any]()
    let data = try! JSONSerialization.data(withJSONObject: object)
    return try! JSONDecoder().decode(Cockpit.TopicView.self, from: data)
}

private func frame(_ json: String) -> Cockpit.FeedFrame { try! JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(json.utf8)) }

struct ProjectLanesFromTheRealHubTests {
    /// The real hub's project has lanes and an empty crew: the Lanes section is made of the lanes.
    @Test func theLanesSectionAndEachLaneAreCommentSpotsWhenTheCrewIsEmpty() {
        let view = realProject()
        #expect(view.crew.isEmpty && !view.lanes.isEmpty)
        let keys = CommentAnchors.spots(view).map(\.key)
        #expect(keys.contains("section.crew"), "the Lanes section is there with lanes and no crew")
        for lane in view.lanes { #expect(keys.contains("item.lane.\(lane.id.rawValue)"), "\(lane.title) is a spot") }
    }

    /// A comment anchored on a lane (as the hub's comment.create takes it) finds its spot, so its marker is drawn.
    @Test func aCommentOnALaneFindsItsSpot() throws {
        let view = realProject()
        let lane = try #require(view.lanes.first)
        let target = Cockpit.CommentTarget.item(.init(item: .init(kind: .lane, id: lane.id.rawValue, label: lane.title)))
        #expect(CommentAnchors.spots(view).contains { $0.key == CommentAnchors.key(of: target) })
    }

    @Test func aProjectWithoutLanesOffersNoLanesSection() {
        var view = realProject()
        view.lanes = []
        #expect(!CommentAnchors.spots(view).map(\.key).contains("section.crew"))
    }
}

struct PlannedLaneWordsTests {
    /// A lane of the real hub's office: no session, nothing asked, nothing said about where it stands (cockpit-views/lane.ts).
    private func emptyLane(state: String) -> Cockpit.LaneView {
        var object = Fixture.json("lane-session")
        object["session"] = NSNull()
        object["asked"] = ""
        object["askedMeta"] = ["source": "", "note": NSNull()] as [String: Any]
        object["standing"] = ["headline": "", "detail": ""]
        object["steps"] = [Any]()
        object["doneNote"] = ""
        object["crew"] = [Any]()
        object["state"] = state
        return try! JSONDecoder().decode(Cockpit.LaneView.self, from: JSONSerialization.data(withJSONObject: object))
    }

    @Test func nothingAskedLeavesTheSectionOut() {
        #expect(PlannedLaneWords.asked(emptyLane(state: "idle")) == nil)
    }

    @Test func anAskIsShownAsTheHubSaidIt() {
        var lane = emptyLane(state: "idle")
        lane.asked = "Fix the footer."
        #expect(PlannedLaneWords.asked(lane) == "Fix the footer.")
    }

    @Test func aLaneWithNoWordsSaysSoInOnePlainLine() {
        #expect(PlannedLaneWords.plainStanding(emptyLane(state: "idle")) == "Nothing has been reported on this lane yet.")
    }

    @Test func aNeedsYouStateWithoutWordsDoesNotPretendToNameWhatItNeeds() {
        let line = PlannedLaneWords.plainStanding(emptyLane(state: "warn"))
        #expect(line == "The hub marks this lane as needing you but has not said what for.")
    }

    @Test func wordsTheHubSentAreKept() {
        var lane = emptyLane(state: "warn")
        lane.standing = .init(detail: "Waits for your call.", headline: "Needs a decision.")
        #expect(PlannedLaneWords.plainStanding(lane) == nil)
    }
}

@MainActor struct ModuleOnOneHubTests {
    private let hubURL = URL(string: "http://127.0.0.1:5001")!
    private let otherURL = URL(string: "http://127.0.0.1:5002")!

    private func workspace(_ hub: MockHub, module: String) {
        hub.reply("/workspace", fixture: "workspace") { object in
            var current = object["module"] as! [String: Any]
            current["id"] = module
            current["name"] = module == "dev" ? "Development" : "Go-to-market"
            object["module"] = current
        }
    }

    private func oneHub(_ hub: MockHub) -> AppModel {
        let options = LaunchOptions(hubURL: hubURL, hubURLDev: hubURL, viewer: nil, windowSize: nil, resetState: true)
        return AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
    }

    private func sentTypes(_ hub: MockHub) -> [String] {
        hub.commands.compactMap { (try? JSONSerialization.jsonObject(with: $0) as? [String: Any])?["type"] as? String }
    }

    /// One hub serving both modules: switching tells the hub (module.switch sets the caller's module), and the Mac's own
    /// module is the hub's, so the header, the sidebar and Settings agree.
    @Test func switchingOnOneHubSendsModuleSwitchAndTakesTheHubsModule() async throws {
        let hub = MockHub.gtm()
        workspace(hub, module: "gtm")
        let model = oneHub(hub)
        await model.start()
        #expect(model.module == .gtm)
        workspace(hub, module: "dev")
        await model.switchModule(to: .dev)
        let command = try #require(hub.commands.last.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] })
        #expect(command["type"] as? String == "module.switch")
        #expect(command["moduleId"] as? String == "dev")
        #expect(model.module == .dev)
        #expect(model.workspace?.module.id == .dev)
        #expect(model.page == .brief, "a switch lands on the module's brief")
    }

    /// A lane page of the old module is not left standing under the new module's brief (the walk showed the lane under a
    /// "Brief" breadcrumb).
    @Test func switchingLeavesNoLanePageOfTheOldModule() async {
        let hub = MockHub.gtm()
        workspace(hub, module: "gtm")
        hub.reply("/lanes/lane-orchard", fixture: "lane-session") { $0["id"] = "lane-orchard" }
        let model = oneHub(hub)
        await model.start()
        model.navigate(to: .lane(Cockpit.LaneId("lane-orchard")))
        try? await Task.sleep(for: .milliseconds(300))
        #expect(model.lane != nil, "the lane page is open")
        workspace(hub, module: "dev")
        await model.switchModule(to: .dev)
        #expect(model.lane == nil)
        #expect(model.chatOpen == false)
    }

    /// The hub moved the person (another client): the Mac follows, at the first read and at every module.changed.
    @Test func theMacTakesTheModuleTheHubHoldsForThePerson() async {
        let hub = MockHub.gtm()
        workspace(hub, module: "dev")
        let model = oneHub(hub)
        await model.start()
        #expect(model.module == .dev, "the Mac opened on gtm and the hub holds dev")
    }

    @Test func aFailedSwitchLeavesTheModuleWhereItWas() async {
        let hub = MockHub.gtm()
        workspace(hub, module: "gtm")
        hub.failCommands(HubFailure.http(status: 400, problem: nil))
        let model = oneHub(hub)
        await model.start()
        await model.switchModule(to: .dev)
        #expect(model.module == .gtm)
    }

    @Test func aModuleWithAnAddressOfItsOwnKeepsSwitchingHubs() async {
        let gtm = MockHub.gtm(), dev = MockHub.gtm()
        let options = LaunchOptions(hubURL: hubURL, hubURLDev: otherURL, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { $0.url == self.otherURL ? dev : gtm }, display: .plain)
        await model.start()
        await model.switchModule(to: .dev)
        #expect(model.module == .dev)
        #expect(!sentTypes(gtm).contains("module.switch") && !sentTypes(dev).contains("module.switch"), "another hub is another hub: nothing is told")
    }

    @Test nonisolated func aModuleChangeRereadsTheWorkspaceTheSidebarAndSettings() {
        let views = FeedRouter.affected(by: frame(#"{"type":"module.changed","moduleId":"dev","seq":1,"at":"2026-11-16T07:50:11.704Z"}"#))
        #expect(views.isSuperset(of: [.workspace, .sidebar, .settings, .brief]))
    }
}

@MainActor struct ManagerChatWithoutASessionTests {
    @Test func aManagerWithNoConversationSaysItIsNotRunning() async {
        let hub = MockHub.gtm()
        hub.fail(Path.thread("manager"), HubFailure.http(status: 404, problem: nil))
        let chat = ChatModel(hub: hub)
        chat.open(.manager)
        await chat.load()
        #expect(chat.failure == "The Manager is not running.")
    }

    @Test func aConversationThatEndedKeepsItsOwnWords() async {
        let hub = MockHub.gtm()
        hub.fail(Path.thread("lane-9"), HubFailure.http(status: 404, problem: nil))
        let chat = ChatModel(hub: hub)
        chat.open(.lane(Cockpit.LaneId("lane-9")))
        await chat.load()
        #expect(chat.failure == "That conversation is not there any more.")
    }
}

@MainActor struct BriefWithoutAClockTests {
    /// The real hub's brief: no artwork, a next brief that is this moment, no cadence (cockpit-views/brief.ts).
    private func realBrief() async -> BriefModel {
        let hub = MockHub.gtm()
        hub.reply(Path.brief, fixture: "brief") { object in
            object["artwork"] = ["src": "", "glass": "", "position": "", "index": 0, "total": 0, "title": "", "manner": "", "alt": "", "credit": ""] as [String: Any]
            object["nextBriefAt"] = object["at"]
            object["overnightSinceAt"] = object["at"]
            object["cadence"] = ""
            object["title"] = ""
            object["lede"] = "4 questions wait for you in Morndo on the web."
        }
        let model = BriefModel(hub: hub)
        await model.load()
        return model
    }

    @Test func noPictureMeansNoPictureBlock() async {
        let model = await realBrief()
        #expect(BriefModel.hasPicture(model.view!) == false)
    }

    @Test func noNextTimeMeansNoNextBriefLine() async {
        let model = await realBrief()
        #expect(BriefModel.nextBriefLine(model.view!) == nil)
        #expect(model.lede == "4 questions wait for you in Morndo on the web.")
    }

    @Test func aHubWithAClockKeepsThePictureAndTheLine() async {
        let model = BriefModel(hub: MockHub.gtm())
        await model.load()
        #expect(BriefModel.hasPicture(model.view!))
        #expect(BriefModel.nextBriefLine(model.view!)?.hasPrefix("Next brief at ") == true)
    }
}

@MainActor struct SettingsChangeWhileTheHubHoldsTests {
    /// A write the hub holds comes back late: until then the change says it waits for the hub.
    @Test func aChangeThatTakesLongSaysItWaitsForTheHubAndThenClears() async throws {
        let hub = MockHub.gtm()
        hub.actDelay = .milliseconds(700)
        let model = SettingsModel(hub: hub, waitAfter: .milliseconds(100))
        await model.load()
        let task = Task { await model.setBriefs(model.view?.briefsPerDay == 1 ? 2 : 1) }
        try await Task.sleep(for: .milliseconds(350))
        #expect(model.waiting(at: .briefs) == "Waiting for the hub. This change is kept until the hub takes it.")
        #expect(model.waiting(at: .interrupt) == nil, "only the control that was changed waits")
        await task.value
        #expect(model.waiting(at: .briefs) == nil, "landed: it reads as saved")
    }

    @Test func aQuickChangeNeverFlashesTheWaitingLine() async throws {
        let hub = MockHub.gtm()
        let model = SettingsModel(hub: hub, waitAfter: .milliseconds(200))
        await model.load()
        await model.setBriefs(model.view?.briefsPerDay == 1 ? 2 : 1)
        #expect(model.waiting(at: .briefs) == nil)
    }
}

struct FoldArrowTests {
    @Test func theOpenAndTheClosedArrowAreOneChevronMirrored() {
        let box = CGRect(x: 0, y: 0, width: 13, height: 13)
        let closed = FoldChevron(up: false).path(in: box), open = FoldChevron(up: true).path(in: box)
        #expect(closed.boundingRect == open.boundingRect, "the same size and place")
        #expect(closed.currentPoint != nil && open.currentPoint != nil)
        #expect(closed.currentPoint?.x == open.currentPoint?.x)
        #expect(closed.currentPoint?.y != open.currentPoint?.y, "the ends sit on the other side")
    }
}
