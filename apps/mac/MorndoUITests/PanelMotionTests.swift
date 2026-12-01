// Motion with Reduce Motion off (look round 08, LD7): a panel moved from the keyboard snaps, and the same move started by
// a click eases out. Told apart by where an edge stands a moment after the key or the click: the slow-motion factor
// (`--motion-slow 40`, debug builds only) stretches a click's 0.18 s to about seven seconds, and a key's move has no
// animation to stretch. Made-up text only.

import XCTest

final class PanelMotionTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func launch(_ gtm: URL, open place: String? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        var args = ["--hub-url", gtm.absoluteString, "--window-size", "1440x900", "--reset-state", "--defaults-suite", "com.morndo.Morndo.ui-tests", "--motion-slow", "40"]
        if let place { args += ["--open", place] }
        app.launchArguments = args
        app.launchEnvironment["MORNDO_REDUCE_MOTION"] = "0"
        app.launchInForeground()
        return app
    }

    /// The page's left edge, from the window's.
    @MainActor private func left(_ app: XCUIApplication) -> CGFloat {
        app.el("shell.content").frame.minX - app.windows.firstMatch.frame.minX
    }

    /// How far the page's right edge stands from the window's.
    @MainActor private func right(_ app: XCUIApplication) -> CGFloat {
        app.windows.firstMatch.frame.maxX - app.el("shell.content").frame.maxX
    }

    /// Waits until `value` comes within a point or two of `target`.
    @MainActor private func settle(_ value: () -> CGFloat, at target: CGFloat, timeout: TimeInterval = 20) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline, abs(value() - target) > 2 { try await Task.sleep(for: .milliseconds(300)) }
    }

    /// Waits until an element stops moving: two reads of its frame half a second apart agree.
    @MainActor private func still(_ element: XCUIElement, timeout: TimeInterval = 20) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        var last = element.frame
        while Date() < deadline {
            try await Task.sleep(for: .milliseconds(500))
            let now = element.frame
            if abs(now.minX - last.minX) < 0.5, abs(now.minY - last.minY) < 0.5, abs(now.width - last.width) < 0.5 { return }
            last = now
        }
    }

    @MainActor func testTheSidebarSnapsFromTheKeyboardAndEasesFromAClick() async throws {
        try skipWhenTheSystemReducesMotion()
        let app = launch(try await Pool.fresh("gtm"))
        waitExists(app.el("shell.sidebar"))
        let wide = left(app)
        XCTAssertGreaterThan(wide, 100, "the sidebar stands at the page's left")

        app.typeKey("s", modifierFlags: [.command, .control])
        let hidden = left(app)
        XCTAssertLessThan(hidden, 20, "⌃⌘S: the page has the sidebar's room at once (left edge \(hidden))")
        app.typeKey("s", modifierFlags: [.command, .control])
        let back = left(app)
        XCTAssertGreaterThan(back, wide - 20, "and gives it back at once (left edge \(back))")

        app.el("toolbar.sidebar").click()
        let moving = left(app)
        XCTAssertGreaterThan(moving, 20, "a click: the page is still on its way a moment after (left edge \(moving))")
        XCTAssertLessThan(moving, wide + 1)
        try await settle({ left(app) }, at: hidden)
        XCTAssertLessThan(left(app), 20, "and gets there")
        app.terminate()
    }

    @MainActor func testTheDockedChatSnapsFromTheKeyboardAndEasesFromAClick() async throws {
        try skipWhenTheSystemReducesMotion()
        let app = launch(try await Pool.fresh("gtm"))
        waitExists(app.el("brief.page"))
        XCTAssertLessThan(right(app), 2, "no chat beside the page")
        app.typeKey("j", modifierFlags: .command)
        waitExists(app.el("chat.dock"))
        XCTAssertLessThan(right(app), 2, "the floating chat does not push the page")
        try await still(app.el("chat.dock"))

        app.el("chat.dock").click()
        // The first read can land at the very start of the move; a moment later it is under way.
        try await Task.sleep(for: .milliseconds(600))
        let docking = right(app)
        XCTAssertGreaterThan(docking, 10, "Keep as a sidebar, a click: the page is narrowing (\(docking) from its right)")
        try await Task.sleep(for: .seconds(9))
        let docked = right(app)
        XCTAssertGreaterThan(docked, docking + 10, "and goes on narrowing to the chat's width (\(docked))")
        XCTAssertGreaterThan(docked, 300)

        app.typeKey("j", modifierFlags: .command)
        let closed = right(app)
        XCTAssertLessThan(closed, 2, "⌘J: the docked chat goes at once (\(closed))")
        app.typeKey("j", modifierFlags: .command)
        let open = right(app)
        XCTAssertEqual(open, docked, accuracy: 2, "⌘J again: back at once (\(open))")
        app.terminate()
    }

    /// The floating chat grows from .96 at the lower right as it fades in: its frame (the accessibility frame follows the
    /// scale) is whole at once when a key opens it, and still growing a moment after a click.
    @MainActor func testTheFloatingChatOpensAtOnceFromTheKeyboardAndEasesFromAClick() async throws {
        try skipWhenTheSystemReducesMotion()
        let app = launch(try await Pool.fresh("gtm"))
        waitExists(app.el("brief.page"))
        let panel = app.el("chat.panel")

        app.typeKey("j", modifierFlags: .command)
        waitExists(panel)
        let whole = panel.frame
        XCTAssertGreaterThan(whole.width, 439, "⌘J: the chat is whole at once (\(whole.width) wide)")
        try await Task.sleep(for: .seconds(1))
        XCTAssertEqual(panel.frame.minY, whole.minY, accuracy: 1, "and did not grow after (\(panel.frame.minY) from \(whole.minY))")

        app.typeKey(.escape, modifierFlags: [])
        waitGone(panel)

        app.el("toolbar.chat").click()
        waitExists(panel)
        let growing = panel.frame
        XCTAssertLessThan(growing.width, whole.width - 3, "a click: still growing a moment after (\(growing.width) of \(whole.width))")
        try await settle({ panel.frame.width }, at: whole.width)
        XCTAssertEqual(panel.frame.width, whole.width, accuracy: 2, "and gets there")
        app.terminate()
    }
}
