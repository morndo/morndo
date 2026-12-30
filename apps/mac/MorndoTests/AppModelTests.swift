import Foundation
import Testing
@testable import Morndo

@MainActor struct AppModelTests {
    private let gtmURL = URL(string: "http://127.0.0.1:5001")!
    private let devURL = URL(string: "http://127.0.0.1:5002")!

    private func app(viewer: String? = nil) -> (AppModel, MockHub, MockHub) {
        let gtm = MockHub.gtm()
        let dev = MockHub.gtm()
        let options = LaunchOptions(hubURL: gtmURL, hubURLDev: devURL, viewer: viewer, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { endpoint in endpoint.url == self.devURL ? dev : gtm }, display: .plain)
        return (model, gtm, dev)
    }

    @Test func startsOnTheBriefWithItsViewsLoaded() async {
        let (model, hub, _) = app()
        await model.start()
        #expect(model.page == .brief)
        #expect(model.sidebar.view != nil)
        #expect(model.brief.view != nil)
        #expect(hub.listenerCount == 1, "one feed subscription")
        #expect(model.breadcrumb == ["Brief", "Monday 16 November"], "the brief is named by its day")
    }

    @Test func theViewerIsPassedToTheHub() async {
        var seen: [String?] = []
        let options = LaunchOptions(hubURL: gtmURL, hubURLDev: nil, viewer: "lea-brandt", windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { endpoint in seen.append(endpoint.viewer); return MockHub.gtm() }, display: .plain)
        await model.start()
        #expect(seen == ["lea-brandt"])
    }

    @Test func theWorkspaceMenuSwitchesTheModuleAndItsHub() async {
        let (model, gtm, dev) = app()
        await model.start()
        #expect(model.module == .gtm)
        await model.switchModule(to: .dev)
        #expect(model.module == .dev)
        #expect(gtm.closed || gtm.listenerCount == 0, "the old feed is let go")
        #expect(dev.listenerCount == 1)
        #expect(model.page == .brief, "a switch lands on the new module's brief")
        #expect(model.breadcrumb == ["Brief", "Monday 16 November"])
    }

    @Test func aModuleWithoutAHubUrlCannotBeSwitchedTo() async {
        let options = LaunchOptions(hubURL: gtmURL, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in MockHub.gtm() }, display: .plain)
        await model.start()
        #expect(model.availableModules == [.gtm])
    }

    @Test func theChatFloatsOpenAndEscapeThenChangingPageCloseIt() async {
        let (model, _, _) = app()
        await model.start()
        #expect(!model.chatOpen)
        model.toggleChat()
        #expect(model.chatOpen)
        #expect(model.escape())
        #expect(!model.chatOpen)
        model.toggleChat()
        model.navigate(to: .decide)
        #expect(!model.chatOpen, "changing page closes the chat")
        #expect(!model.escape(), "nothing left for Escape to close")
    }

    @Test func escapeClosesThePaletteBeforeTheChat() async {
        let (model, _, _) = app()
        await model.start()
        model.toggleChat()
        model.openPalette()
        #expect(model.paletteOpen)
        #expect(model.escape())
        #expect(!model.paletteOpen)
        #expect(model.chatOpen)
    }

    @Test func theChatFollowsThePage() async {
        let (model, _, _) = app()
        await model.start()
        model.toggleChat()
        #expect(model.chat.place?.threadId == "general")
        model.navigate(to: .decision("d1"))
        model.toggleChat()
        #expect(model.chat.place?.threadId == "decision:d1")
    }

    @Test func aTargetOpensItsPage() {
        #expect(Page(target: .init(kind: .brief, id: nil)) == .brief)
        #expect(Page(target: .init(kind: .decision, id: "d1")) == .decision("d1"))
        #expect(Page(target: .init(kind: .decision, id: nil)) == .decide)
        #expect(Page(target: .init(kind: .topic, id: "paid")) == .topic("paid"))
        #expect(Page(target: .init(kind: .lane, id: "webinar")) == .lane("webinar"))
        #expect(Page(target: .init(kind: .skills, id: nil)) == .skills)
        #expect(Page(target: .init(kind: .drafts, id: nil)) == .drafts)
        #expect(Page(target: .init(kind: .manager, id: nil)) == .manager)
    }

    @Test func theDecidePinOpensTheQueueNotOneDecision() async {
        let (model, _, _) = app()
        await model.start()
        let decide = model.sidebar.pins.first { $0.id == "t-decide" }!
        model.open(pin: decide)
        #expect(model.page == .decide)
    }

    @Test func aFeedFrameReloadsWhatItAffects() async {
        let (model, hub, _) = app()
        await model.start()
        let briefReads = hub.reads.filter { $0 == Path.brief }.count
        let frame = try! JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(#"{"type":"decision.changed","decisionId":"d3","state":"approved","seq":1,"at":"2026-11-16T07:50:11.704Z"}"#.utf8))
        await model.handle(.frame(frame))
        #expect(hub.reads.filter { $0 == Path.brief }.count == briefReads + 1)
    }

    @Test("usage.changed re-reads the Usage and Accounts pages", arguments: ["usage", "accounts"])
    func usageChangedRereadsThePageInFront(_ kind: String) async throws {
        let (model, hub, _) = app()
        hub.reply("/usage", "usage")
        hub.reply("/accounts", "accounts")
        await model.start()
        model.navigate(to: Page(target: .init(kind: .unknown(kind), id: nil)))
        await model.loadCurrentPage()

        let frame = try JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(
            #"{"type":"usage.changed","seq":2,"at":"2026-11-16T07:50:11.704Z"}"#.utf8
        ))
        let before = hub.reads.count
        await model.handle(.frame(frame))
        #expect(hub.reads.dropFirst(before).filter { $0 == "/usage" || $0 == "/accounts" } == ["/\(kind)"])
    }

    @Test func lostAndRegainedConnectionIsSaidAndThenReloaded() async {
        let (model, hub, _) = app()
        await model.start()
        #expect(model.notice == nil)
        await model.handle(.state(.reconnecting))
        #expect(model.notice == .reconnecting)
        await model.handle(.state(.offline))
        #expect(model.notice == .unreachable)
        #expect(model.notice?.words == "The hub cannot be reached. Morndo keeps trying and shows it again as soon as it answers.")
        let reads = hub.reads.count
        await model.handle(.state(.connected))
        #expect(model.notice == nil)
        #expect(hub.reads.count > reads, "everything is read again after a gap")
    }

    @Test func retryReadsEverythingAgain() async {
        let (model, hub, _) = app()
        await model.start()
        let reads = hub.reads.count
        await model.retry()
        #expect(hub.reads.count > reads)
    }

    @Test func resetStateStartsAtTheStandardSidebarWidth() async {
        let store = MemoryStore()
        store.set(300.0, for: .sidebarWidth)
        let options = LaunchOptions(hubURL: gtmURL, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: store, makeHub: { _ in MockHub.gtm() }, display: .plain)
        #expect(model.sidebarWidth == 236)
        store.set(300.0, for: .sidebarWidth)
        let remembered = AppModel(options: LaunchOptions(hubURL: gtmURL, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: false), store: store, makeHub: { _ in MockHub.gtm() }, display: .plain)
        #expect(remembered.sidebarWidth == 300)
    }

    @Test func theSidebarWidthIsClampedAndRemembered() async {
        let store = MemoryStore()
        let options = LaunchOptions(hubURL: gtmURL, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: store, makeHub: { _ in MockHub.gtm() }, display: .plain)
        model.setSidebarWidth(100)
        #expect(model.sidebarWidth == 224)
        model.setSidebarWidth(500)
        #expect(model.sidebarWidth == 380)
        #expect(store.double(for: .sidebarWidth) == 380)
        model.resetSidebarWidth()
        #expect(model.sidebarWidth == 236)
        model.setSidebarWidth(300)
        model.nudgeSidebar(by: -1)
        #expect(model.sidebarWidth == 288)
    }
}

struct FeedRouterTests {
    private func frame(_ json: String) -> Cockpit.FeedFrame {
        try! JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(json.utf8))
    }

    @Test func aDecisionChangeTouchesTheBriefQueueDecisionAndSidebar() {
        let views = FeedRouter.affected(by: frame(#"{"type":"decision.changed","decisionId":"d3","state":"approved","seq":1,"at":"2026-11-16T07:50:11.704Z"}"#))
        #expect(views.isSuperset(of: [.brief, .queue, .decision, .sidebar]))
        #expect(!views.contains(.thread))
    }

    @Test func aPostedMessageTouchesTheThreadOnly() {
        let views = FeedRouter.affected(by: frame(#"{"type":"thread.changed","threadId":"general","seq":1,"at":"2026-11-16T07:50:11.704Z"}"#))
        #expect(views == [.thread])
    }

    @Test func aLaneChangeTouchesTheSidebarAndTheBrief() {
        let views = FeedRouter.affected(by: frame(#"{"type":"lane.changed","laneId":"webinar","seq":1,"at":"2026-11-16T07:50:11.704Z"}"#))
        #expect(views.isSuperset(of: [.sidebar, .brief]))
    }

    @Test func aResetOrAnUnknownEventTouchesEverything() {
        #expect(FeedRouter.affected(by: frame(#"{"type":"feed.reset"}"#)) == .all)
        #expect(FeedRouter.affected(by: frame(#"{"type":"galaxy.exploded","seq":4,"at":"2026-11-16T07:50:11.704Z"}"#)) == .all)
    }

    @Test func aPullChangeTouchesThePullRequestsPage() {
        let views = FeedRouter.affected(by: frame(#"{"type":"pull.changed","pullId":"sample-pull","seq":2,"at":"2026-11-16T07:50:11.704Z"}"#))
        #expect(views == .pulls)
        #expect(FeedRouter.Views.all.contains(.pulls))
    }
}
