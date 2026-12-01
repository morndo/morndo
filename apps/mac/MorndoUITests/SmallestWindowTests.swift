// At the smallest window (860 x 560) every page fits its window: the sidebar's leading edge and the toolbar's buttons lie
// inside it, as does everything a chat has to press. The final hand walk found two pages wider than the window, so the
// window cut them on both sides: the Manager's page with its chat, and a development project's page.

import XCTest

final class SmallestWindowTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func launch(gtm: URL? = nil, dev: URL? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        var args = ["--window-size", "860x560", "--reset-state", "--defaults-suite", "com.morndo.Morndo.ui-tests"]
        if let gtm { args += ["--hub-url", gtm.absoluteString] }
        if let dev { args += ["--hub-url-dev", dev.absoluteString] }
        app.launchArguments = args
        app.launchInForeground()
        return app
    }

    /// The sidebar's leading edge and the toolbar's buttons are inside the window; the page does not run past it.
    @MainActor private func assertFits(_ app: XCUIApplication, _ ids: [String], page: String) {
        let window = app.windows.firstMatch.frame
        let sidebar = app.el("shell.sidebar")
        waitExists(sidebar)
        XCTAssertGreaterThanOrEqual(sidebar.frame.minX, window.minX - 1, "\(page): the sidebar's leading edge \(sidebar.frame) is inside the window \(window)")
        for id in ["toolbar.sidebar"] + ids {
            let element = app.el(id)
            waitExists(element)
            XCTAssertTrue(window.insetBy(dx: -1, dy: -1).contains(element.frame), "\(page): \(id) at \(element.frame) lies inside the window \(window)")
        }
    }

    @MainActor func testTheManagersPageAndItsChatFitTheSmallestWindow() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true, manager: "SCENARIO question")
        let app = launch(gtm: gtm)
        waitExists(app.el("sidebar.manager"), timeout: 20)
        app.el("sidebar.manager").click()
        waitExists(app.el("manager.page"))
        assertFits(app, ["toolbar.chat"], page: "the Manager's page")
        if !app.el("chat.panel").exists { app.el("toolbar.chat").click() }
        waitExists(app.el("chat.panel"))
        waitExists(app.el("lane.question.0"), timeout: 15)
        app.el("lane.question.0.other").click()
        app.el("lane.question.0.other").typeText("a-name.txt")
        app.el("lane.question.1.option.0").click()
        assertFits(app, ["toolbar.chat", "chat.close", "lane.action.submit"], page: "the Manager's chat")
    }

    @MainActor func testAProjectsPageFitsTheSmallestWindow() async throws {
        let dev = try await Pool.fresh("dev")
        let app = launch(dev: dev)
        let pin = app.el("sidebar.pin.p-web")
        waitExists(pin, timeout: 20)
        pin.click()
        waitExists(app.el("topic.stuck.title"))
        assertFits(app, ["toolbar.chat"], page: "the project's page")
        XCTAssertLessThanOrEqual(app.el("topic.stuck").frame.maxX, app.windows.firstMatch.frame.maxX, "the stuck box ends inside the window")
    }
}
