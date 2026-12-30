import AppKit
import Foundation
import Testing
@testable import Morndo

@MainActor
struct UpdateTests {
    // SwiftUI terminates the host when its last ordered window closes.
    private static var offscreenSheetParent: NSWindow?

    @Test func testIdleInstallRequiresAReadyUpdateAndThirtyMinutesWithoutWork() {
        var state = UpdateIdleState(idleSeconds: 1800, busyReasons: [], updateReady: false)
        #expect(!state.shouldInstall)
        state.updateReady = true
        state.idleSeconds = 1799.99
        #expect(!state.shouldInstall)
        state.idleSeconds = 1800
        #expect(state.shouldInstall)

        for reason in UpdateBusyReason.allCases {
            state.busyReasons = [reason]
            #expect(!state.shouldInstall, "Expected \(reason) to prevent installation")
        }
        state.busyReasons = []
        for unavailable in [Double.nan, .infinity, -1] {
            state.idleSeconds = unavailable
            #expect(!state.shouldInstall)
        }
    }

    @Test func aRunningLaneAllowsIdleInstallationUntilThereIsALocalDraft() async throws {
        let hub = MockHub.gtm()
        hub.reply("/lanes/lane-orchard-call", "lane-session")
        let app = await makeApp(hub)
        app.navigate(to: .lane("lane-orchard-call"))
        let lane = try #require(app.lane)
        defer { lane.close() }
        await lane.load()
        lane.apply(.state(.init(state: .running)))
        #expect(lane.state == .running)
        #expect(idleState(app).shouldInstall)

        lane.draft.text = "Review the orchard notes"
        #expect(idleState(app).busyReasons.contains(.unsentInput))
        #expect(!idleState(app).shouldInstall)
    }

    @Test func anUnansweredDecisionAllowsIdleInstallationUntilThereIsAReply() async throws {
        let app = await makeApp()
        app.navigate(to: .decision("d1"))
        await app.loadCurrentPage()
        let decision = try #require(app.decision)
        try #require(decision.view?.state == .open)
        #expect(idleState(app).shouldInstall)

        decision.questions.draft = "Could you include the next quarter?"
        #expect(idleState(app).busyReasons.contains(.unsentInput))
        #expect(!idleState(app).shouldInstall)
    }

    @Test func anOfflineHubAllowsIdleInstallationUntilASheetOpens() async {
        let app = await makeApp()
        await app.handle(.state(.offline))
        #expect(app.connection == .offline)
        #expect(idleState(app).shouldInstall)

        app.addressSheetOpen = true
        #expect(idleState(app).busyReasons.contains(.sheet))
        #expect(!idleState(app).shouldInstall)
    }

    @Test func aDismissedSheetStopsBlockingEvenWhileItsWindowIsRetained() async throws {
        let frame = NSRect(x: -20_000, y: -20_000, width: 240, height: 160)
        let parent = NSWindow(contentRect: frame, styleMask: .titled, backing: .buffered, defer: true)
        let sheet = NSWindow(contentRect: frame, styleMask: .titled, backing: .buffered, defer: true)
        for window in [parent, sheet] {
            window.setFrameOrigin(frame.origin)
            window.alphaValue = 0
            window.animationBehavior = .none
            window.isReleasedWhenClosed = false
        }
        defer {
            if parent.attachedSheet === sheet { parent.endSheet(sheet) }
        }

        Self.offscreenSheetParent = parent
        parent.orderBack(nil)
        parent.beginSheet(sheet, completionHandler: nil)
        for _ in 0..<20 where parent.attachedSheet !== sheet {
            try await Task.sleep(for: .milliseconds(10))
        }
        try #require(parent.attachedSheet === sheet)
        #expect(SparkleUpdates.hasOpenSheet(windows: [parent, sheet], modalWindow: nil))
        parent.endSheet(sheet)
        for _ in 0..<20 where parent.attachedSheet != nil {
            try await Task.sleep(for: .milliseconds(10))
        }
        try #require(parent.attachedSheet == nil)
        try #require(sheet.isSheet)
        #expect(!SparkleUpdates.hasOpenSheet(windows: [parent, sheet], modalWindow: nil))
        #expect(SparkleUpdates.hasOpenSheet(windows: [parent, sheet], modalWindow: parent))
    }

    @Test func closedCommentDraftsOnOtherPagesBlockIdleInstallation() async {
        let app = await makeApp()
        let comments = app.comments
        let spot = CommentSpot(kind: .section(id: "notes", label: "Notes"), type: "Section", owner: nil)
        let pages = ["orchard", "meadow"].map { id in
            CommentSource(page: .topic(.init(id: .init(rawValue: id))), name: id, spots: [spot], recipients: [])
        }
        for page in pages {
            comments.source = page
            comments.open(spot)
            comments.draft = "Add a note about the sample harvest"
            comments.closeBox()
        }
        comments.source = nil
        #expect(comments.draft.isEmpty)
        #expect(idleState(app).busyReasons == [.unsentInput])

        for (index, page) in pages.enumerated() {
            comments.source = page
            comments.open(spot)
            #expect(comments.draft == "Add a note about the sample harvest")
            comments.draft = ""
            comments.closeBox()
            #expect(idleState(app).busyReasons.contains(.unsentInput) == (index == 0))
        }
        #expect(idleState(app).shouldInstall)
    }

    @Test func aRestoredLaneDraftStopsBlockingOnceSent() async throws {
        let app = await makeApp()
        let page = Page.lane("lane-orchard-call")
        app.navigate(to: page)
        let lane = try #require(app.lane)
        lane.draft.text = "Review the orchard notes"
        let text = lane.draft.begin()
        lane.draft.finish(text, succeeded: false)

        app.navigate(to: .brief)
        #expect(idleState(app).busyReasons.contains(.unsentInput))
        app.navigate(to: page)
        let restored = try #require(app.lane)
        #expect(restored.draft.text == "Review the orchard notes")
        let sent = restored.draft.begin()
        restored.draft.finish(sent, succeeded: true)
        #expect(idleState(app).shouldInstall)
        app.navigate(to: .brief)
        #expect(idleState(app).shouldInstall)
    }

    @Test(arguments: [true, false])
    func aRestoredFailedLaneDraftSurvivesInterruptingTheSession(switchesModule: Bool) async throws {
        let options = LaunchOptions.parse(["--hub-url", "https://hub.example.invalid",
                                           "--hub-url-dev", "https://dev-hub.example.invalid"])
        let hub = MockHub.gtm()
        let app = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await app.start()
        let page = Page.lane("lane-orchard-call")
        app.navigate(to: page)
        let lane = try #require(app.lane)
        let words = "Review the orchard notes"
        lane.draft.text = words
        lane.draft.finish(lane.draft.begin(), succeeded: false)

        app.navigate(to: .brief)
        app.navigate(to: page)
        try #require(app.lane?.draft.text == words)
        if switchesModule {
            await app.switchModule(to: .dev)
            try #require(app.module == .dev)
            await app.switchModule(to: .gtm)
        } else {
            await app.handle(.signedOut)
            try #require(app.needsSignIn)
            await app.start()
        }
        try #require(app.lane == nil)
        app.navigate(to: page)
        #expect(app.lane?.draft.text == words)
    }

    private func makeApp(_ hub: MockHub = .gtm()) async -> AppModel {
        let options = LaunchOptions.parse(["--hub-url", "https://hub.example.invalid"])
        let app = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await app.start()
        return app
    }

    private func idleState(_ app: AppModel) -> UpdateIdleState {
        UpdateIdleState(idleSeconds: 1800, busyReasons: app.updateBusyReasons, updateReady: true)
    }

    @Test func testLaunchRequiresBothSettingsAndAnOrdinaryReleaseLaunch() {
        let options = LaunchOptions.parse([])
        let configured = ["SUFeedURL": "https://updates.example.invalid/feed.xml", "SUPublicEDKey": "sample"]
        #expect(UpdateConfiguration.allowsUpdates(info: configured, isDebug: false, isTesting: false, options: options))
        for setting in configured.keys {
            var empty = configured
            empty[setting] = " "
            #expect(!UpdateConfiguration.allowsUpdates(info: empty, isDebug: false, isTesting: false, options: options))
            empty[setting] = nil
            #expect(!UpdateConfiguration.allowsUpdates(info: empty, isDebug: false, isTesting: false, options: options))
        }
        #expect(!UpdateConfiguration.allowsUpdates(info: configured, isDebug: true, isTesting: false, options: options))
        #expect(!UpdateConfiguration.allowsUpdates(info: configured, isDebug: false, isTesting: true, options: options))

        let uiOptions = LaunchOptions.parse(["--reset-state", "--defaults-suite", "sample-tests"])
        #expect(!UpdateConfiguration.allowsUpdates(info: configured, isDebug: false, isTesting: false, options: uiOptions))
    }

    @Test func testMenuUsesManualCheckThenImmediateInstall() {
        let driver = TestUpdater()
        let updates = AppUpdates(updater: driver, idleSeconds: { 0 }, busyReasons: { [] }, confirmRestart: {
            Issue.record("A clean restart needs no confirmation")
            return false
        })
        #expect(updates.menuTitle == "Check for Updates…")
        driver.canCheckForUpdates = false
        #expect(!updates.menuEnabled)
        updates.performMenuAction()
        #expect(driver.checks == 0)
        driver.canCheckForUpdates = true
        updates.performMenuAction()
        #expect(driver.checks == 1)

        var installs = 0
        updates.stageInstallation { installs += 1 }
        driver.canCheckForUpdates = false
        #expect(updates.menuTitle == "Restart to Update")
        #expect(updates.menuEnabled)
        updates.performMenuAction()
        #expect(installs == 1)
        updates.clearInstallation()
        #expect(updates.menuTitle == "Check for Updates…")
    }

    @Test(arguments: [UpdateBusyReason.unsentInput, .command])
    func restartWithLocalWorkAsksAndRespectsCancel(_ reason: UpdateBusyReason) throws {
        var confirms = 0
        var installs = 0
        var approved = false
        let updates = AppUpdates(updater: TestUpdater(), idleSeconds: { 0 }, busyReasons: { [reason] }, confirmRestart: {
            confirms += 1
            return approved
        })
        defer { updates.clearInstallation() }
        updates.stageInstallation { installs += 1 }

        updates.performMenuAction()
        #expect(installs == 0)
        try #require(confirms == 1)

        approved = true
        updates.performMenuAction()
        #expect(confirms == 2)
        #expect(installs == 1)
    }

    @Test(arguments: [false, true])
    func aModalWindowDefersRestartUntilItCloses(fromSparkle: Bool) {
        let driver = TestUpdater()
        driver.canCheckForUpdates = false
        var busy: Set<UpdateBusyReason> = [.modalWindow, .unsentInput]
        var notices = 0
        var confirmations = 0
        var installs = 0
        let install = { installs += 1 }
        let updates = AppUpdates(updater: driver, idleSeconds: { 0 }, busyReasons: { busy }, confirmRestart: {
            confirmations += 1
            return true
        }, showOpenWindowNotice: { notices += 1 })
        defer { updates.clearInstallation() }

        if fromSparkle {
            let postponed = updates.shouldPostponeRelaunch(resume: install)
            #expect(postponed)
            if !postponed { install() }
        } else {
            updates.stageInstallation(install)
            updates.performMenuAction()
        }

        #expect(notices == 1)
        #expect(confirmations == 0)
        #expect(installs == 0)
        #expect(updates.menuTitle == "Restart to Update")
        #expect(updates.menuEnabled)

        busy.remove(.modalWindow)
        #expect(installs == 0)
        updates.performMenuAction()
        #expect(notices == 1)
        #expect(confirmations == 1)
        #expect(installs == 1)
    }

    @Test func sparkleDelegatesRelaunchDecisionsToMorndo() {
        let selector = NSSelectorFromString("updater:shouldPostponeRelaunchForUpdate:untilInvokingBlock:")
        #expect(SparkleUpdates.instancesRespond(to: selector))
    }

    @Test(arguments: [true, false])
    func cancellingAnUpdateWindowRestartLeavesItReady(forManualRestart: Bool) throws {
        var asks = 0
        var installs = 0
        var busy: Set<UpdateBusyReason> = [.unsentInput]
        var accepted = false
        let updates = AppUpdates(updater: TestUpdater(), idleSeconds: { 1800 }, busyReasons: { busy }, confirmRestart: {
            asks += 1
            return accepted
        })
        defer { updates.clearInstallation() }
        try #require(updates.shouldPostponeRelaunch { installs += 1 })
        #expect(asks == 1)
        #expect(updates.menuTitle == "Restart to Update")
        #expect(updates.menuEnabled)
        updates.checkForIdleInstallation()
        #expect(installs == 0)

        if forManualRestart {
            accepted = true
            updates.performMenuAction()
            #expect(asks == 2)
        } else {
            busy = []
            updates.checkForIdleInstallation()
            #expect(asks == 1)
        }
        #expect(installs == 1)
    }

    @Test func stagingAnUpdateAvoidsAskingAgainAtSparklesRelaunchCallback() {
        var asks = 0
        var installs = 0
        let updates = AppUpdates(updater: TestUpdater(), idleSeconds: { 0 }, busyReasons: { [.command] }, confirmRestart: {
            asks += 1
            return true
        })
        defer { updates.clearInstallation() }
        updates.stageInstallation {
            if !updates.shouldPostponeRelaunch(resume: { installs += 1 }) { installs += 1 }
        }
        updates.performMenuAction()
        #expect(asks == 1)
        #expect(installs == 1)
    }

    @Test(arguments: [true, false])
    func restartRetriesFiveTimesAndRemainsReady(fromMenu: Bool) async {
        let driver = TestUpdater()
        let updates = AppUpdates(updater: driver, idleSeconds: { 1800 }, busyReasons: { [] })
        defer { updates.clearInstallation() }
        var installs = 0
        updates.stageInstallation { installs += 1 }
        if fromMenu { updates.performMenuAction() } else { updates.checkForIdleInstallation() }
        #expect(installs == 1)
        await driver.drainRetries()
        #expect(installs == 6)
        #expect(driver.waits == 5)
        #expect(updates.menuTitle == "Restart to Update")
        updates.performMenuAction()
        #expect(installs == 7)
    }

    @Test(arguments: [UpdateBusyReason.modalWindow, .unsentInput, .command])
    func newActivityStopsRestartSilently(_ reason: UpdateBusyReason) async {
        let driver = TestUpdater()
        let activity = TestActivity()
        activity.busyReasons = []
        var prompts = 0
        var installs = 0
        let updates = AppUpdates(updater: driver, idleSeconds: { 1800 }, busyReasons: { activity.busyReasons },
                                 confirmRestart: { prompts += 1; return false },
                                 showOpenWindowNotice: { prompts += 1 })
        defer { updates.clearInstallation() }
        updates.stageInstallation { installs += 1 }
        driver.onWait = { if $0 == 2 { activity.busyReasons.insert(reason) } }
        updates.checkForIdleInstallation()
        await driver.drainRetries()
        #expect(installs == 2)
        #expect(prompts == 0)
        updates.performMenuAction()
        #expect(prompts == 1)
        #expect(installs == 2)
    }

    @Test func clearDuringWaitCancelsTheOutstandingRestart() async {
        let driver = TestUpdater()
        let updates = AppUpdates(updater: driver, idleSeconds: { 0 }, busyReasons: { [] })
        defer { updates.clearInstallation() }
        var installs = 0
        updates.stageInstallation { installs += 1 }
        driver.onWait = { [weak updates] in if $0 == 2 { updates?.clearInstallation() } }
        updates.performMenuAction()
        await driver.drainRetries()
        #expect(installs == 2)
        #expect(updates.menuTitle == "Check for Updates…")
    }

    @Test func aSecondPressDoesNotStartAnotherSeries() async {
        let driver = TestUpdater()
        let updates = AppUpdates(updater: driver, idleSeconds: { 0 }, busyReasons: { [] })
        defer { updates.clearInstallation() }
        var installs = 0
        updates.stageInstallation { installs += 1 }
        driver.onWait = { [weak updates] in if $0 == 2 { updates?.performMenuAction() } }
        updates.performMenuAction()
        await driver.drainRetries()
        #expect(driver.waits == 5)
        #expect(installs == 6)
    }

    @Test func confirmedDraftDoesNotBlockRetriesButANewCommandDoes() async {
        let driver = TestUpdater()
        let activity = TestActivity()
        activity.busyReasons = [.unsentInput]
        var asks = 0
        var installs = 0
        let updates = AppUpdates(updater: driver, idleSeconds: { 0 }, busyReasons: { activity.busyReasons },
                                 confirmRestart: { asks += 1; return true })
        defer { updates.clearInstallation() }
        driver.onWait = { if $0 == 4 { activity.busyReasons.insert(.command) } }
        updates.stageInstallation { installs += 1 }
        updates.performMenuAction()
        await driver.drainRetries()
        #expect(asks == 1)
        #expect(installs == 4)
    }

    @Test func testIdlePollReadsActivityOnlyWhileWaitingAndRechecksBusyState() {
        let activity = TestActivity()
        let updates = AppUpdates(updater: TestUpdater(), idleSeconds: {
            activity.samples += 1
            return 1800
        }, busyReasons: { activity.busyReasons })
        updates.checkForIdleInstallation()
        #expect(activity.samples == 0)

        var installs = 0
        updates.stageInstallation { installs += 1 }
        updates.checkForIdleInstallation()
        #expect(installs == 0)
        activity.busyReasons = []
        updates.checkForIdleInstallation()
        #expect(installs == 1)
        updates.clearInstallation()
        updates.checkForIdleInstallation()
        #expect(activity.samples == 2)
    }
}

@MainActor
private final class TestUpdater: UpdateChecking {
    var canCheckForUpdates = true
    var waits = 0
    var onWait: (Int) -> Void = { _ in }

    func waitForRestartRetry() async throws {
        waits += 1
        onWait(waits)
    }

    func drainRetries() async {
        for _ in 0..<20 { await Task.yield() }
    }

    var checks = 0
    func checkForUpdates() { checks += 1 }
}

@MainActor
private final class TestActivity {
    var busyReasons: Set<UpdateBusyReason> = [.sheet]
    var samples = 0
}
