import XCTest

final class Round4Tests: XCTestCase {
    override func setUp() { continueAfterFailure = false }
    override func tearDown() async throws { await MainActor.run { quitTheApp() } }

    @MainActor func testLowerDecisionRefusalIsBesideTheCardAndVisible() async throws {
        let standin = try await Pool.fresh("gtm")
        let proxy = try Helper.proxy(for: standin)
        defer { proxy.stop() }
        try await proxy.control("feedoff")
        let app = launchApp(gtm: proxy.url)
        let approve = app.el("brief.decision.d4.approve")
        let content = app.el("shell.content")
        waitExists(approve)
        for _ in 0..<8 where !content.frame.contains(approve.frame) {
            content.scroll(byDeltaX: 0, deltaY: -230)
        }
        XCTAssertTrue(content.frame.contains(approve.frame), "the lower card's action is in view before pressing it")
        try await Standin(base: standin).act(["type": "decision.decline", "decisionId": "d4"])
        approve.click()

        let words = app.el("brief.failure")
        waitText(words, contains: "settled")
        let card = app.el("brief.decision.d4")
        XCTAssertTrue(card.frame.contains(words.frame), "the words belong to the refused card")
        XCTAssertTrue(content.frame.contains(words.frame), "the words can be read at the current scroll position")
    }

    @MainActor func testFailedLinkCheckIsSaidAndRetriedWhileTheCurrentHubWorks() async throws {
        let gtm = try await Pool.fresh("gtm")
        let dev = try await Pool.fresh("dev")
        let proxy = try Helper.proxy(for: dev)
        defer { proxy.stop() }
        try await proxy.control("down")
        let app = launchApp(gtm: gtm, dev: proxy.url)
        waitExists(app.el("brief.page"))

        app.launchInForeground(opening: URL(string: "morndo://dev/decision/d1")!)
        waitText(app.el("shell.link-check"), contains: "Could not check the link")
        XCTAssertFalse(app.el("decision.page").exists)
        try await proxy.control("up")

        waitExists(app.el("decision.page"), timeout: 24)
        waitGone(app.el("shell.link-check"))
    }
}
