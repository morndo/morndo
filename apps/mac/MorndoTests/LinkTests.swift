import Foundation
import Testing
@testable import Morndo

struct LinkParsingTests {
    @Test func readsEveryPlace() {
        #expect(LinkPlace.parse("brief") == LinkPlace(module: nil, page: .brief))
        #expect(LinkPlace.parse("decide") == LinkPlace(module: nil, page: .decide))
        #expect(LinkPlace.parse("decision/d1") == LinkPlace(module: nil, page: .decision("d1")))
        #expect(LinkPlace.parse("lane/halden-offer") == LinkPlace(module: nil, page: .lane("halden-offer")))
    }

    @Test func aDevPrefixNamesTheDevelopmentModule() {
        #expect(LinkPlace.parse("dev/decision/d1") == LinkPlace(module: .dev, page: .decision("d1")))
        #expect(LinkPlace.parse("dev/brief") == LinkPlace(module: .dev, page: .brief))
        #expect(LinkPlace.parse("gtm/decide") == LinkPlace(module: .gtm, page: .decide))
    }

    @Test func aMorndoUrlIsTheSamePlace() {
        #expect(LinkPlace.parse(url: URL(string: "morndo://decision/d1")!) == LinkPlace(module: nil, page: .decision("d1")))
        #expect(LinkPlace.parse(url: URL(string: "morndo://dev/lane/api-docs")!) == LinkPlace(module: .dev, page: .lane("api-docs")))
        #expect(LinkPlace.parse(url: URL(string: "morndo://brief")!) == LinkPlace(module: nil, page: .brief))
    }

    @Test func anythingElseIsNotAPlace() {
        #expect(LinkPlace.parse("") == nil)
        #expect(LinkPlace.parse("decision") == nil)
        #expect(LinkPlace.parse("decision/") == nil)
        #expect(LinkPlace.parse("decision/a/b") == nil)
        #expect(LinkPlace.parse("settings/x") == nil)
        #expect(LinkPlace.parse("decision/Bad Id") == nil)
        #expect(LinkPlace.parse(url: URL(string: "https://example.test/decision/d1")!) == nil)
    }

    @Test func theOpenLaunchArgumentIsRead() {
        let options = LaunchOptions.parse(["app", "--hub-url", "http://127.0.0.1:5001", "--open", "decision/d1"])
        #expect(options.open == "decision/d1")
        #expect(LaunchOptions.parse(["app"]).open == nil)
    }
}

@MainActor struct LinkRoutingTests {
    private func app(open: String?, gtm: MockHub = .gtm(), dev: MockHub = .gtm()) -> AppModel {
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001"), hubURLDev: URL(string: "http://127.0.0.1:5002"), viewer: nil, windowSize: nil, resetState: true, open: open)
        return AppModel(options: options, store: MemoryStore(), makeHub: { $0.url.port == 5002 ? dev : gtm }, display: .plain)
    }

    @Test func aLaunchLinkOpensTheDecision() async {
        let model = app(open: "decision/d1")
        await model.start()
        #expect(model.page == .decision("d1"))
        #expect(model.linkNotice == nil)
    }

    @Test func aPlaceTheViewerMayNotOpenOpensNothingAndSaysSoQuietly() async {
        let hub = MockHub.gtm()
        hub.fail(Path.decision("d1"), HubFailure.http(status: 403, problem: nil))
        let model = app(open: "decision/d1", gtm: hub)
        await model.start()
        #expect(model.page == .brief)
        #expect(model.linkNotice != nil)
    }

    @Test func aPlaceThatIsNotThereIsTheSame() async {
        let model = app(open: "decision/zz")
        await model.start()
        #expect(model.page == .brief)
        #expect(model.linkNotice != nil)
    }

    @Test func aLinkToTheDevelopmentModuleSwitchesToIt() async {
        let model = app(open: "dev/decision/d1")
        await model.start()
        #expect(model.module == .dev)
        #expect(model.page == .decision("d1"))
    }

    @Test func aLinkToAModuleWithoutAHubSaysSo() async {
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001"), hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true, open: "dev/brief")
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in MockHub.gtm() }, display: .plain)
        await model.start()
        #expect(model.module == .gtm)
        #expect(model.linkNotice != nil)
    }

    @Test func briefAndDecideNeedNoCheck() async {
        let model = app(open: "decide")
        await model.start()
        #expect(model.page == .decide)
    }

    @Test func aLinkWhileRunningOpensToo() async {
        let model = app(open: nil)
        await model.start()
        await model.open(url: URL(string: "morndo://decision/d1")!)
        #expect(model.page == .decision("d1"))
        await model.open(url: URL(string: "morndo://nonsense")!)
        #expect(model.linkNotice != nil)
    }

    @Test func theNoticeGoesAwayOnTheNextSuccessfulNavigation() async {
        let model = app(open: "decision/zz")
        await model.start()
        #expect(model.linkNotice != nil)
        model.navigate(to: .decide)
        #expect(model.linkNotice == nil)
    }
}
