// Round 03 (PLAN.md, "App round 03", A11..A23): written before the code, each red on b05094ee for the reason it names.

import Foundation
import Testing
@testable import Morndo

private func options(gtm: String? = "http://127.0.0.1:5001", dev: String? = "http://127.0.0.1:5002", open: String? = nil, reset: Bool = true, suite: String? = nil) -> LaunchOptions {
    LaunchOptions(hubURL: gtm.flatMap { URL(string: $0) }, hubURLDev: dev.flatMap { URL(string: $0) }, viewer: nil, windowSize: nil, resetState: reset, open: open, defaultsSuite: suite)
}

@MainActor private func model(_ opts: LaunchOptions = options(), store: MemoryStore = MemoryStore(), gtm: MockHub = .gtm(), dev: MockHub = .gtm()) -> AppModel {
    AppModel(options: opts, store: store, makeHub: { $0.url.port == 5002 ? dev : gtm }, display: .plain)
}

// MARK: A11, A12 links wait for the hub, and only 403 or 404 closes one

@MainActor struct LinkWaitsForTheHubTests {
    @Test func aLinkThatArrivesBeforeTheHubIsKeptAndOpenedOnceItAnswers() async {
        let app = model()
        await app.open(url: URL(string: "morndo://decision/d1")!)
        #expect(app.linkNotice == nil, "no false notice: nothing was asked of a hub yet")
        #expect(app.page == .brief)
        await app.start()
        #expect(app.page == .decision("d1"))
        #expect(app.linkNotice == nil)
    }

    @Test func aModuleLinkIsSwitchedToOnlyWhenTheHubAllowsTheRecord() async {
        let dev = MockHub.gtm()
        dev.fail(Path.decision("d1"), HubFailure.http(status: 403, problem: nil))
        let store = MemoryStore()
        let app = model(options(open: "dev/decision/d1"), store: store, dev: dev)
        await app.start()
        #expect(app.module == .gtm, "the module stays as it was")
        #expect(store.string(for: .module) == nil, "and nothing was saved")
        #expect(app.linkNotice != nil)
        #expect(app.page == .brief)
    }

    @Test func aModuleLinkTheHubAllowsSwitchesAndSaves() async {
        let store = MemoryStore()
        let app = model(options(open: "dev/decision/d1"), store: store)
        await app.start()
        #expect(app.module == .dev)
        #expect(store.string(for: .module) == "dev")
        #expect(app.page == .decision("d1"))
    }

    @Test func theLaunchPlaceOpensOnceAndANewHubAddressDoesNotOpenItAgain() async {
        let app = model(options(open: "decision/d1"))
        await app.start()
        #expect(app.page == .decision("d1"))
        app.navigate(to: .decide)
        await app.setAddresses(gtm: "http://127.0.0.1:5001", dev: "")
        #expect(app.page == .brief, "a new address starts at the brief, not at the launch link")
    }

    @Test func anUnreachableHubKeepsTheLinkAndOpensItWhenTheHubAnswers() async {
        let hub = MockHub.gtm()
        hub.fail(Path.sidebar, HubFailure.unreachable("offline"))
        hub.fail(Path.brief, HubFailure.unreachable("offline"))
        hub.fail(Path.decision("d1"), HubFailure.unreachable("offline"))
        let app = model(options(open: "decision/d1"), gtm: hub)
        await app.start()
        #expect(app.linkNotice == nil, "the hub being down is not the link being closed")
        #expect(app.page == .brief)
        // the hub comes back
        for path in [Path.sidebar, Path.brief, Path.decision("d1")] { hub.reply(path, path == Path.sidebar ? "sidebar" : path == Path.brief ? "brief" : "decision-d1") }
        await app.handle(.state(.reconnecting))
        await app.handle(.state(.connected))
        #expect(app.page == .decision("d1"))
        #expect(app.linkNotice == nil)
    }

    @Test func aServerErrorKeepsTheLinkToo() async {
        let hub = MockHub.gtm()
        hub.fail(Path.decision("d1"), HubFailure.http(status: 503, problem: nil))
        let app = model(options(open: "decision/d1"), gtm: hub)
        await app.start()
        #expect(app.linkNotice == nil)
        hub.reply(Path.decision("d1"), "decision-d1")
        await app.retry()
        #expect(app.page == .decision("d1"))
    }

    @Test func aHubThatAnswersNotFoundToEveryReadHasNoCockpit() async {
        let hub = MockHub()
        let app = model(options(dev: nil), gtm: hub)
        await app.start()
        #expect(app.notice == .noCockpit)
        #expect(!AppModel.Notice.noCockpit.words.contains("cannot be reached"))
    }
}

// MARK: A13 a refused command is said in words, and the page is read again

@MainActor struct RefusedCommandsTests {
    @Test func theBriefSaysWhyAndReadsItselfAgain() async {
        let hub = MockHub.gtm()
        hub.failCommands(HubFailure.http(status: 409, problem: try? JSONDecoder().decode(Cockpit.ApiError.self, from: Data(#"{"type":"urn:morndo:cockpit:problem:conflict","status":409,"title":"Conflict","detail":"The decision is already settled.","code":"conflict","errors":[]}"#.utf8))))
        hub.reply(Path.brief, "brief", "brief-d2-approved")
        let brief = BriefModel(hub: hub)
        await brief.load()
        await brief.approve("d2")
        #expect(brief.failure == "The decision is already settled.")
        #expect(brief.openCount == 3, "the page shows the hub's state, read again")
    }

    @Test func theDecisionPageSaysWhyAndReadsItselfAgain() async {
        let hub = MockHub.gtm()
        hub.failCommands(HubFailure.http(status: 409, problem: nil))
        let decision = DecisionModel(hub: hub, id: "d1")
        await decision.load()
        let reads = hub.reads.filter { $0 == Path.decision("d1") }.count
        await decision.approve()
        #expect(decision.failure != nil)
        #expect(hub.reads.filter { $0 == Path.decision("d1") }.count == reads + 1)
    }

    @Test func unpinSaysWhyAndReadsTheSidebarAgain() async {
        let hub = MockHub.gtm()
        hub.failCommands(HubFailure.http(status: 403, problem: nil))
        let sidebar = SidebarModel(hub: hub)
        await sidebar.load()
        await sidebar.unpin("s-weekly")
        #expect(sidebar.failure == "You are not allowed to do that.")
        #expect(sidebar.view != nil)
        #expect(hub.reads.filter { $0 == Path.sidebar }.count == 2)
    }

    @Test func aSuccessClearsTheWords() async {
        let hub = MockHub.gtm()
        hub.failCommands(HubFailure.http(status: 409, problem: nil))
        let brief = BriefModel(hub: hub)
        await brief.load()
        await brief.approve("d2")
        hub.replyToCommands("result-approve-d2")
        await brief.approve("d2")
        #expect(brief.failure == nil)
    }
}

// MARK: A14, A15 the workspace comes back, and start uses a module with a hub

@MainActor struct RecoveryTests {
    @Test func theWorkspaceIsReadAgainWhenTheFeedRecovers() async {
        let hub = MockHub.gtm()
        hub.fail(Path.workspace, HubFailure.unreachable("offline"))
        let app = model(gtm: hub)
        await app.start()
        #expect(app.workspace == nil)
        hub.reply(Path.workspace, "workspace")
        await app.handle(.state(.reconnecting))
        await app.handle(.state(.connected))
        #expect(app.workspace?.me.name == "Mara Lind")
    }

    @Test func startUsesTheModuleThatHasAHubAddress() async {
        let app = model(options(gtm: nil, dev: "http://127.0.0.1:5002"))
        await app.start()
        #expect(app.module == .dev)
        #expect(app.sidebar.view != nil)
    }

    @Test func aSavedModuleWithoutAnAddressIsNotUsed() async {
        let store = MemoryStore()
        store.set("gtm", for: .module)
        let app = model(options(gtm: nil, dev: "http://127.0.0.1:5002", reset: false), store: store)
        await app.start()
        #expect(app.module == .dev)
    }

    @Test func keepsTryingIsSaidOnlyWhileSomethingTries() async {
        let app = AppModel(options: options(dev: nil), store: MemoryStore(), makeHub: { _ in OfflineHub() }, display: .plain)
        await app.start()
        #expect(app.notice == .cannotReach)
        #expect(!AppModel.Notice.cannotReach.words.contains("keeps trying"))
        #expect(AppModel.Notice.unreachable.words.contains("keeps trying"))
    }
}

// MARK: A16, A17 expired decisions, and time as it passes by the hub's clock

private func step(due: String? = nil, done: String? = nil) -> Cockpit.NextStep {
    func quote(_ text: String?) -> String { text.map { "\"\($0)\"" } ?? "null" }
    let json = #"{"step":"x","who":"y","dueAt":\#(quote(due)),"doneAt":\#(quote(done)),"moduleId":null,"state":null,"target":null}"#
    return try! JSONDecoder().decode(Cockpit.NextStep.self, from: Data(json.utf8))
}

@MainActor struct ExpiryAndClockTests {
    @Test func anExpiredDecisionOnTheBriefIsExpiredNotApproved() async {
        let hub = MockHub.gtm()
        hub.reply(Path.brief, fixture: "brief") { brief in
            var decisions = brief["decisions"] as! [[String: Any]]
            decisions[0]["state"] = "expired"
            brief["decisions"] = decisions
        }
        let model = BriefModel(hub: hub)
        await model.load()
        let d1 = model.view!.decisions[0]
        #expect(model.isExpired(d1))
        #expect(!model.isSettled(d1), "no approval check, no done note, no Undo")
    }

    @Test func anOvernightUndoClosesWhenItsWindowPassesWithoutAClick() async {
        let model = BriefModel(hub: MockHub.gtm())
        await model.load()
        let row = model.view!.overnight.first { $0.id == "o2" }!  // open until 2026-11-16 23:30 +01:00
        let until = row.undoUntilAt!.date!
        #expect(model.canUndo(row, now: until.addingTimeInterval(-1)))
        #expect(!model.canUndo(row, now: until.addingTimeInterval(1)))
    }

    @Test func nextStepsAreJudgedAgainstTheHubsNowNotTheDecisionsDueTime() async {
        let model = DecisionModel(hub: MockHub.gtm(), id: "d1")
        await model.load()
        // The hub's now is Monday 16 November 08:45; the decision is due that day at 14:00.
        let now = Cockpit.Timestamp("2026-11-16T08:45:00+01:00").date!
        let tomorrow = step(due: "2026-11-17T17:00:00+01:00")
        let wednesday = step(due: "2026-11-18T12:00:00+01:00")
        let today = step(due: "2026-11-16T17:00:00+01:00")
        #expect(model.dueWords(tomorrow, now: now) == "Tomorrow")
        #expect(model.dueWords(wednesday, now: now) == "Wednesday")
        #expect(model.dueWords(today, now: now) == "Today, 17:00")
        let done = step(done: "2026-11-16T07:10:00+01:00")
        #expect(model.dueWords(done, now: now) == "Done 07:10")
    }

    @Test func aStepPastItsDueTimeIsOverdueByTheHubsNow() async {
        let model = DecisionModel(hub: MockHub.gtm(), id: "d1")
        let now = Cockpit.Timestamp("2026-11-18T09:00:00+01:00").date!
        let late = step(due: "2026-11-17T17:00:00+01:00")
        #expect(model.dueWords(late, now: now) == "Overdue")
    }
}

// MARK: A18 one press, one act, one key

@MainActor struct OnePressTests {
    @Test func returnTwiceInThePaletteFilesOneLane() async {
        let hub = MockHub.gtm()
        hub.actDelay = .milliseconds(150)
        let palette = PaletteModel(hub: hub)
        await palette.load()
        palette.query = "Plan the autumn webinar series"
        async let first = palette.run()
        async let second = palette.run()
        _ = await (first, second)
        #expect(hub.sent.filter { $0["type"] as? String == "lane.file" }.count == 1)
    }

    @Test func sendTwiceInTheChatPostsOnce() async {
        let hub = MockHub.gtm()
        hub.actDelay = .milliseconds(150)
        let chat = ChatModel(hub: hub)
        chat.open(.brief)
        chat.draft = "Hello"
        async let first: Void = chat.send()
        async let second: Void = chat.send()
        _ = await (first, second)
        #expect(hub.sent.filter { $0["type"] as? String == "message.send" }.count == 1)
    }

    @Test func everyActionCarriesAKeyAndTwoActionsCarryTwo() async {
        let hub = MockHub.gtm()
        let brief = BriefModel(hub: hub)
        await brief.load()
        await brief.approve("d2")
        await brief.undo("d2")
        #expect(hub.sentKeys.count == 2)
        #expect(hub.sentKeys.allSatisfy { $0.count >= 16 })
        #expect(Set(hub.sentKeys).count == 2)
    }

    @Test func aPressKeepsItsKeyThroughItsRetriesAndANewPressGetsANewKey() async throws {
        let hub = RetryingPressHub()
        hub.base.failCommands(HubFailure.unreachable("reply lost"))
        let brief = BriefModel(hub: hub)
        await brief.load()
        await brief.approve("d2")
        hub.base.replyToCommands("result-approve-d2")
        await brief.approve("d2")
        let keys = hub.base.sentKeys
        try #require(keys.count == 3)
        #expect(keys[0] == keys[1], "the first press's transport retry carries the same key")
        #expect(keys[2] != keys[0], "an unanswered press still ends before the next press")
    }
}

// MARK: A19 money in the currency's minor units

struct MoneyTests {
    @Test func theCurrencyDecidesTheMinorUnit() {
        #expect(Money.text(.init(amountMinor: 2100, currency: "EUR")) == "\u{20AC}21")
        #expect(Money.text(.init(amountMinor: 1250, currency: "EUR")) == "\u{20AC}12.50")
        #expect(Money.text(.init(amountMinor: 1200, currency: "JPY")) == "\u{FFE5}1,200" || Money.text(.init(amountMinor: 1200, currency: "JPY")) == "\u{A5}1,200")
        #expect(Money.text(.init(amountMinor: 1234, currency: "BHD")).hasSuffix("1.234"))
    }
}

// MARK: A20 each view is read at most once at a time, one more if a frame came meanwhile

@MainActor struct CoalescedReadsTests {
    @Test func aBurstOfFramesReadsEachViewOnceAtATimeAndOnceMore() async {
        let hub = MockHub.gtm()
        let app = model(gtm: hub)
        await app.start()
        hub.readDelay = .milliseconds(200)
        let frame = try! JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(#"{"type":"decision.changed","decisionId":"d3","state":"approved","seq":1,"at":"2026-11-16T07:50:11.704Z"}"#.utf8))
        let before = hub.reads.filter { $0 == Path.brief }.count
        await withTaskGroup(of: Void.self) { group in
            for _ in 0..<20 { group.addTask { await app.handle(.frame(frame)) } }
        }
        let after = hub.reads.filter { $0 == Path.brief }.count
        #expect(hub.maxInFlight[Path.brief] == 1, "never two reads of the brief at once")
        #expect(after - before <= 2, "one read, and one more for the frames that came during it (read \(after - before))")
        #expect(after - before >= 1)
    }
}

// MARK: A22, A23 the licences ship, and settings stay in their suite

struct BundleAndSettingsTests {
    @Test func theFontLicencesShipInTheBundle() {
        #expect(Bundle.main.url(forResource: "OFL-newsreader", withExtension: "txt") != nil)
        #expect(Bundle.main.url(forResource: "OFL-schibsted-grotesk", withExtension: "txt") != nil)
    }

    @Test func theDefaultsSuiteLaunchArgumentIsRead() {
        #expect(LaunchOptions.parse(["app", "--defaults-suite", "com.morndo.Morndo.ui-tests"]).defaultsSuite == "com.morndo.Morndo.ui-tests")
        #expect(LaunchOptions.parse(["app"]).defaultsSuite == nil)
    }

    @Test func aSuiteKeepsEverythingAndTheAppsOwnDomainNothing() {
        let name = "com.morndo.tests.\(UUID().uuidString)"
        defer {
            UserDefaults(suiteName: name)?.removePersistentDomain(forName: name)
            // the empty plist the suite leaves behind
            try? FileManager.default.removeItem(at: URL.libraryDirectory.appending(path: "Preferences/\(name).plist"))
        }
        let store = DefaultsStore(suiteName: name)
        store.set(300.0, for: .sidebarWidth)
        store.set("http://127.0.0.1:5001", for: .hubURL)
        store.set(WindowFrames.encode(CGRect(x: 10, y: 20, width: 1440, height: 900)), for: .windowFrame)
        #expect(UserDefaults(suiteName: name)?.object(forKey: "morndo.sidebarWidth") as? Double == 300)
        #expect(UserDefaults.standard.object(forKey: "morndo.sidebarWidth") == nil || UserDefaults.standard.object(forKey: "morndo.sidebarWidth") as? Double != 300)
        #expect(WindowFrames.decode(store.string(for: .windowFrame)) == CGRect(x: 10, y: 20, width: 1440, height: 900))
    }

    @Test func resetForgetsTheWindowAndTheSidebarButNotTheHubAddresses() {
        let store = MemoryStore()
        store.set(300.0, for: .sidebarWidth)
        store.set("dev", for: .module)
        store.set("http://127.0.0.1:5001", for: .hubURL)
        store.reset()
        #expect(store.double(for: .sidebarWidth) == nil)
        #expect(store.string(for: .module) == nil)
        #expect(store.string(for: .hubURL) == "http://127.0.0.1:5001")
    }

    @Test func theUiTestsSuiteNamePrefixIsTheOneTheLockedSupportUses() {
        #expect(DefaultsStore.suiteForUITests == "com.morndo.Morndo.ui-tests")
    }
}

// MARK: A21 a hub address with a path is carried to the model

@MainActor struct HubAddressTests {
    @Test func anAddressWithAPathIsKeptWhole() async {
        var seen: URL?
        let app = AppModel(options: options(gtm: "https://hub.example.test/prefix/", dev: nil), store: MemoryStore(), makeHub: { seen = $0.url; return MockHub.gtm() }, display: .plain)
        await app.start()
        #expect(seen?.absoluteString == "https://hub.example.test/prefix/")
    }
}
