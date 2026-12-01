// What a person sees when the hub is slow, down or refuses (PLAN.md, "App round 03", A11..A16): a link before the hub
// answers, a refused command, an expired decision, the workspace after an outage, a link to another module.

import XCTest

final class Round3Tests: XCTestCase {
    override func setUp() { continueAfterFailure = false }
    override func tearDown() async throws { await MainActor.run { quitTheApp() } }

    /// A link that launches the app (`app.open` starts it with the link, as a click on a morndo:// link does) before its
    /// hub answers is kept and opens the decision once the hub does: no notice that the place is closed.
    @MainActor func testLinkBeforeTheHubAnswersOpensTheDecision() async throws {
        let standin = try await Pool.fresh("gtm")
        let proxy = try Helper.proxy(for: standin)
        defer { proxy.stop() }
        try await proxy.control("pause")
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url", proxy.url.absoluteString, "--window-size", "1440x900", "--reset-state", "--defaults-suite", "com.morndo.Morndo.ui-tests"]
        app.launchInForeground(opening: URL(string: "morndo://decision/d1")!)
        sleep(3)
        XCTAssertFalse(app.el("decision.page").exists, "the hub has not answered yet")
        try await proxy.control("resume")
        waitExists(app.el("decision.page"), timeout: 25)
        let notice = app.el("shell.notice")
        XCTAssertFalse(notice.exists && notice.label.contains("link"), "no false notice about the link")
    }

    /// The same link while the hub is down: the link is kept, the hub being down is not the place being closed, and the
    /// decision opens once the hub is back (A12).
    @MainActor func testLinkWhileTheHubIsDownOpensTheDecisionWhenItIsBack() async throws {
        let standin = try await Pool.fresh("gtm")
        let proxy = try Helper.proxy(for: standin)
        defer { proxy.stop() }
        try await proxy.control("down")
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url", proxy.url.absoluteString, "--window-size", "1440x900", "--reset-state", "--defaults-suite", "com.morndo.Morndo.ui-tests"]
        app.launchInForeground(opening: URL(string: "morndo://decision/d1")!)
        waitExists(app.el("shell.notice"), timeout: 20)
        XCTAssertFalse(app.el("shell.notice").label.contains("link"), "the hub being down is not the link being closed")
        try await proxy.control("up")
        waitExists(app.el("decision.page"), timeout: 60)
    }

    /// A command the hub refuses is said on the brief, with the hub's words, and the brief shows the hub's state.
    @MainActor func testRefusedCommandOnTheBriefSaysWhy() async throws {
        let standin = try await Pool.fresh("gtm")
        let proxy = try Helper.proxy(for: standin)
        defer { proxy.stop() }
        try await proxy.control("feedoff")
        let app = launchApp(gtm: proxy.url)
        waitExists(app.el("brief.decision.d2.approve"))
        try await Standin(base: standin).act(["type": "decision.decline", "decisionId": "d2"])  // another client got there first
        app.el("brief.decision.d2.approve").click()
        waitText(app.el("brief.failure"), contains: "settled", timeout: 10)  // the hub's own words: "The decision is already settled."
        waitExists(app.el("brief.decision.d2.done"), timeout: 10)
    }

    /// The same on the decision page.
    @MainActor func testRefusedCommandOnTheDecisionPageSaysWhy() async throws {
        let standin = try await Pool.fresh("gtm")
        let proxy = try Helper.proxy(for: standin)
        defer { proxy.stop() }
        try await proxy.control("feedoff")
        let app = launchApp(gtm: proxy.url, open: "decision/d3")
        waitExists(app.el("decision.approve"))
        try await Standin(base: standin).act(["type": "decision.decline", "decisionId": "d3"])
        app.el("decision.approve").click()
        waitText(app.el("decision.failure"), contains: "settled", timeout: 10)
        waitText(app.el("decision.state"), contains: "Declined", timeout: 10)
    }

    /// A decision past its due time shows that it expired: no approval check, no done note, no Undo.
    @MainActor func testExpiredDecisionOnTheBrief() async throws {
        let standin = try Helper.clocked(at: "2026-11-16T14:30:00+01:00")
        defer { standin.stop() }
        let app = launchApp(gtm: standin.url)
        waitExists(app.el("brief.decision.d1.expired"), timeout: 10)
        XCTAssertFalse(app.el("brief.decision.d1.done").exists)
        XCTAssertFalse(app.el("brief.decision.d1.undo").exists)
        XCTAssertFalse(app.el("brief.decision.d1.approve").exists)
    }

    /// The account row and the workspace menu are right again once the hub is back after an outage at launch.
    @MainActor func testWorkspaceIsBackAfterTheHubReturns() async throws {
        let standin = try await Pool.fresh("gtm")
        let proxy = try Helper.proxy(for: standin)
        defer { proxy.stop() }
        try await proxy.control("down")
        let app = launchApp(gtm: proxy.url)
        waitExists(app.el("shell.notice"), timeout: 15)
        try await proxy.control("up")
        waitText(app.el("sidebar.account"), contains: "Mara Lind", timeout: 60)
    }

    /// A link to a place on another module that the viewer may not open leaves the module as it was.
    @MainActor func testLinkToAForbiddenPlaceOnAnotherModuleStaysOnTheModule() async throws {
        let gtm = try await Pool.fresh("gtm")
        let dev = try await Pool.fresh("dev")
        let app = launchApp(gtm: gtm, dev: dev, open: "dev/decision/does-not-exist")
        waitExists(app.el("shell.notice"), timeout: 15)
        waitExists(app.el("sidebar.group.partnerships"))
        XCTAssertFalse(app.el("sidebar.pin.t-pulls").exists, "still the go-to-market module")
    }
}
