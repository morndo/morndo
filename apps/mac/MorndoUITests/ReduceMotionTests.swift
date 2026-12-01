// Reduce Motion (look round 05, LD6): the flows the setting touches, driven with the debug override on
// (MORNDO_REDUCE_MOTION=1) so nothing breaks, and the override's two values told apart by the sidebar's slide, which a
// slow-motion factor (`--motion-slow 20`, debug builds only) stretches to about five seconds. The suite's other tests
// run with the override unset, which is today's motion. Made-up text only.

import XCTest

final class ReduceMotionTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func launch(_ gtm: URL, reduce: String, slow: String? = nil, open place: String? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        var args = ["--hub-url", gtm.absoluteString, "--window-size", "1440x900", "--reset-state", "--defaults-suite", "com.morndo.Morndo.ui-tests"]
        if let place { args += ["--open", place] }
        if let slow { args += ["--motion-slow", slow] }
        app.launchArguments = args
        app.launchEnvironment["MORNDO_REDUCE_MOTION"] = reduce
        app.launchInForeground()
        return app
    }

    /// With the setting on the page takes the sidebar's room as soon as the sidebar is asked to go, and gives it back as
    /// soon as it is asked back; with it off, twenty times slower, the page is still on its way (the slide is today's
    /// motion). The page's left edge tells: a sliding sidebar's room is taken back a little at a time.
    /// The page's left edge, from the window's.
    @MainActor private func edge(_ app: XCUIApplication) -> CGFloat {
        app.el("shell.content").frame.minX - app.windows.firstMatch.frame.minX
    }

    @MainActor func testTheSidebarCollapsesAtOnceWithTheSettingOnAndSlidesWithItOff() async throws {
        try skipWhenTheSystemReducesMotion()
        let gtm = try await Pool.fresh("gtm")
        let on = launch(gtm, reduce: "1", slow: "20")
        waitExists(on.el("shell.sidebar"))
        let wide = edge(on)
        XCTAssertGreaterThan(wide, 100, "the sidebar stands at the page's left")
        on.el("toolbar.sidebar").click()
        let closed = edge(on)
        XCTAssertLessThan(closed, 20, "no slide: the page has the room at once (left edge \(closed))")
        on.el("toolbar.sidebar").click()
        XCTAssertGreaterThan(edge(on), wide - 20, "and gives it back at once")
        on.terminate()

        let off = launch(gtm, reduce: "0", slow: "20")
        waitExists(off.el("shell.sidebar"))
        off.el("toolbar.sidebar").click()
        let moving = edge(off)
        XCTAssertGreaterThan(moving, 60, "off: the page is still on its way a moment after the click (left edge \(moving))")
        XCTAssertLessThan(moving, wide + 1)
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline, edge(off) > 20 { try await Task.sleep(for: .milliseconds(300)) }
        XCTAssertLessThan(edge(off), 20, "and gets there")
        off.terminate()
    }

    /// Waits until an element stops moving: two reads of its frame half a second apart agree. A frame read mid-change
    /// measured 441 against a bound of 441 on a runner (CI run 46597959453).
    @MainActor private func waitStill(_ element: XCUIElement, timeout: TimeInterval = 20) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        var last = element.frame
        while Date() < deadline {
            try await Task.sleep(for: .milliseconds(500))
            let now = element.frame
            if abs(now.minX - last.minX) < 0.5, abs(now.minY - last.minY) < 0.5, abs(now.width - last.width) < 0.5 { return }
            last = now
        }
    }

    /// Open the chat, keep it as a sidebar, close it: with the setting on.
    @MainActor func testTheChatOpensDocksAndClosesWithTheSettingOn() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launch(gtm, reduce: "1")
        waitExists(app.el("brief.page"))
        app.el("toolbar.chat").click()
        let panel = app.el("chat.panel")
        waitExists(panel)
        XCTAssertEqual(panel.frame.width, 440, accuracy: 4, "floating")
        app.el("chat.dock").click()
        let docked = app.el("chat.panel")
        waitExists(docked)
        try await waitStill(docked)
        XCTAssertLessThanOrEqual(docked.frame.width, 440 + 4, "docked, no wider than floating")
        XCTAssertEqual(docked.frame.maxX, app.windows.firstMatch.frame.maxX, accuracy: 4, "kept at the window's right edge")
        app.typeKey("j", modifierFlags: .command)
        waitGone(app.el("chat.panel"))
        app.typeKey("j", modifierFlags: .command)
        waitExists(app.el("chat.panel"))
        app.typeKey(.escape, modifierFlags: [])
        app.terminate()
    }

    /// The brief's Approve note and its Undo, with the setting on.
    @MainActor func testApproveAndUndoOnTheBriefWithTheSettingOn() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let app = launch(gtm, reduce: "1")
        waitExists(app.el("brief.decision.d2.approve"))
        app.el("brief.decision.d2.approve").click()
        waitExists(app.el("brief.decision.d2.done"))
        waitExists(app.el("brief.decision.d2.undo"))
        let after = try await hub.get("/decisions/d2")
        XCTAssertEqual(after["state"] as? String, "approved")
        app.el("brief.decision.d2.undo").click()
        waitExists(app.el("brief.decision.d2.approve"))
        let undone = try await hub.get("/decisions/d2")
        XCTAssertEqual(undone["state"] as? String, "open")
        app.terminate()
    }

    /// A disclosure row ("what it did") opens and closes with the setting on.
    @MainActor func testADisclosureOpensAndClosesWithTheSettingOn() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let laneId = try await fileLane(hub, "SCENARIO permission")
        let app = launch(gtm, reduce: "1")
        let row = app.el("sidebar.lane.\(laneId)")
        if !row.waitForExistence(timeout: 4) { app.el("sidebar.group.content").click() }
        waitExists(row)
        row.click()
        // Look round 06: the conversation is the chat panel's.
        waitExists(app.el("lane.page"))
        app.el("toolbar.chat").click()
        waitExists(app.el("chat.panel"))
        waitExists(app.el("lane.action.allow"), timeout: 10)
        app.el("lane.action.allow").click()
        let deadline = Date().addingTimeInterval(10)
        var line: XCUIElement?
        while Date() < deadline, line == nil {
            line = app.all(prefix: "lane.line.").first
            if line == nil { try await Task.sleep(for: .milliseconds(200)) }
        }
        let tool = try XCTUnwrap(line, "the finished call shows as a line")
        let before = tool.label
        XCTAssertFalse(before.hasSuffix(", open"))
        tool.click()
        waitText(app.all(prefix: "lane.line.").first ?? tool, contains: ", open", timeout: 5)
        (app.all(prefix: "lane.line.").first ?? tool).click()
        // The call can finish while the row is open ("Writing …" becomes "Wrote …"), so "closed" is the label without
        // its ", open", not the label it had before.
        let closing = Date().addingTimeInterval(5)
        while Date() < closing, (app.all(prefix: "lane.line.").first ?? tool).label.hasSuffix(", open") {
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertFalse((app.all(prefix: "lane.line.").first ?? tool).label.hasSuffix(", open"), "closed again")
        app.terminate()
    }
}
