// Look captures of motion, not a check (look slice, round 05): bursts of screenshots of Morndo's own window while each
// kind of motion runs, with Reduce Motion forced off, on, or on with a ring that fades (TEST_RUNNER_MORNDO_LOOK_MOTION =
// off | on | pulse), and every duration stretched by TEST_RUNNER_MORNDO_LOOK_SLOW (a debug build's slow motion). It runs
// only when the runner is given a folder (TEST_RUNNER_MORNDO_LOOK_DIR, set by apps/mac/scripts/motion-capture.sh);
// without it the test skips itself. Frames are attachments named rm-<kind>-<mode>-NN. Made-up text only.

import XCTest

final class LookMotionCaptureTests: XCTestCase {
    override func setUp() { continueAfterFailure = true }

    private var mode: String { ProcessInfo.processInfo.environment["MORNDO_LOOK_MOTION"] ?? "off" }
    private var slow: String { ProcessInfo.processInfo.environment["MORNDO_LOOK_SLOW"] ?? "4" }
    private var frames: Int { Int(ProcessInfo.processInfo.environment["MORNDO_LOOK_FRAMES"] ?? "") ?? 14 }

    @MainActor private func launch(_ gtm: URL, open place: String? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        var args = ["--hub-url", gtm.absoluteString, "--window-size", "1360x860", "--reset-state", "--defaults-suite", "com.morndo.Morndo.look"]
        if let place { args += ["--open", place] }
        app.launchArguments = args
        app.launchEnvironment["MORNDO_REDUCE_MOTION"] = mode == "off" ? "0" : mode == "pulse" ? "pulse" : "1"
        app.launchEnvironment["MORNDO_MOTION_SLOW"] = slow
        app.launch()
        app.activate()
        return app
    }

    /// Runs `action`, then takes `frames` window screenshots one after the other, as fast as the runner can.
    @MainActor private func burst(_ app: XCUIApplication, _ kind: String, from start: Int = 0, frames: Int? = nil, _ action: () -> Void) -> Int {
        let frames = frames ?? self.frames
        let window = app.windows.firstMatch
        action()
        for index in 0..<frames {
            let png = window.screenshot().pngRepresentation
            let attachment = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
            attachment.name = String(format: "rm-%@-%@-%02d", kind, mode, start + index)
            attachment.lifetime = .keepAlways
            add(attachment)
        }
        return start + frames
    }

    @MainActor private func still(_ app: XCUIApplication, seconds: Double = 1.0) async throws {
        app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: 0.028)).hover()
        try await Task.sleep(for: .seconds(seconds))
    }

    private func guardCapture() throws {
        guard let folder = ProcessInfo.processInfo.environment["MORNDO_LOOK_DIR"], !folder.isEmpty else {
            throw XCTSkip("Set TEST_RUNNER_MORNDO_LOOK_DIR (apps/mac/scripts/motion-capture.sh) to capture motion")
        }
    }

    @MainActor func testSidebar() async throws {
        try guardCapture()
        let app = launch(try await Pool.fresh("gtm"))
        waitExists(app.el("brief.page"), timeout: 20)
        try await still(app, seconds: 2)
        var n = burst(app, "sidebar") { app.el("toolbar.sidebar").click() }
        n = burst(app, "sidebar", from: n) { app.el("toolbar.sidebar").click() }
        app.terminate()
    }

    @MainActor func testFloatingChat() async throws {
        try guardCapture()
        let app = launch(try await Pool.fresh("gtm"))
        waitExists(app.el("brief.page"), timeout: 20)
        try await still(app, seconds: 2)
        var n = burst(app, "floating-chat") { app.el("toolbar.chat").click() }
        try await still(app)
        n = burst(app, "floating-chat", from: n) { app.el("toolbar.chat").click() }
        app.terminate()
    }

    @MainActor func testDockedChat() async throws {
        try guardCapture()
        let app = launch(try await Pool.fresh("gtm"))
        waitExists(app.el("brief.page"), timeout: 20)
        app.el("toolbar.chat").click()
        waitExists(app.el("chat.dock"))
        try await Task.sleep(for: .seconds(Double(slow) ?? 4))
        var n = burst(app, "docked-chat") { app.el("chat.dock").click() }
        try await still(app, seconds: 2)
        n = burst(app, "docked-chat", from: n) { app.typeKey("j", modifierFlags: .command) }
        app.terminate()
    }

    @MainActor func testChatScroll() async throws {
        try guardCapture()
        let app = launch(try await Pool.fresh("gtm"))
        waitExists(app.el("brief.page"), timeout: 20)
        app.el("toolbar.chat").click()
        let composer = app.el("chat.composer")
        waitExists(composer)
        composer.click()
        for index in 1...6 {
            composer.click()
            app.typeText("Note \(index): keep the Halden Freight call plan short, and list the three prices still to check before Thursday.")
            app.typeKey(.return, modifierFlags: [])
            try await Task.sleep(for: .seconds((Double(slow) ?? 4) * 0.8 + 2))
        }
        app.typeText("One more: say what is stuck, in one line.")
        _ = burst(app, "chat-scroll") { app.typeKey(.return, modifierFlags: []) }
        app.terminate()
    }

    @MainActor func testBriefNote() async throws {
        try guardCapture()
        let app = launch(try await Pool.fresh("gtm"))
        waitExists(app.el("brief.decision.d2.approve"), timeout: 20)
        try await still(app, seconds: 2)
        var n = burst(app, "brief-note") { app.el("brief.decision.d2.approve").click() }
        waitExists(app.el("brief.decision.d2.undo"))
        try await still(app, seconds: Double(slow) ?? 4)
        n = burst(app, "brief-note", from: n) { app.el("brief.decision.d2.undo").click() }
        app.terminate()
    }

    @MainActor func testDecisionBarBesideTheChat() async throws {
        try guardCapture()
        let app = launch(try await Pool.fresh("gtm"), open: "decision/d1")
        waitExists(app.el("decision.change"), timeout: 20)
        try await still(app, seconds: 2)
        _ = burst(app, "decision-chat") { app.el("decision.change").click() }
        app.terminate()
    }

    @MainActor func testPalette() async throws {
        try guardCapture()
        let app = launch(try await Pool.fresh("gtm"))
        waitExists(app.el("brief.page"), timeout: 20)
        try await still(app, seconds: 2)
        _ = burst(app, "palette") { app.typeKey("k", modifierFlags: .command) }
        app.terminate()
    }

    /// The press: the mouse is held on a pill button; the app itself writes the window's frames while it is down
    /// (MORNDO_DEBUG_PRESS_DIR, a debug build's), because no screenshot can be taken while the runner holds the mouse.
    @MainActor func testPress() async throws {
        try guardCapture()
        let folder = ProcessInfo.processInfo.environment["MORNDO_LOOK_DIR"] ?? ""
        let gtm = try await Pool.fresh("gtm")
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url", gtm.absoluteString, "--window-size", "1360x860", "--reset-state", "--defaults-suite", "com.morndo.Morndo.look", "--open", "decision/d1"]
        app.launchEnvironment["MORNDO_REDUCE_MOTION"] = mode == "off" ? "0" : mode == "pulse" ? "pulse" : "1"
        app.launchEnvironment["MORNDO_DEBUG_PRESS_DIR"] = folder
        app.launchEnvironment["MORNDO_DEBUG_PRESS_MODE"] = mode
        app.launch()
        app.activate()
        let button = app.el("decision.decline")
        waitExists(button, timeout: 20)
        try await still(app, seconds: 2)
        button.press(forDuration: 3.0)
        try await Task.sleep(for: .seconds(8))
        app.terminate()
    }

    /// The starting ring: a lane filed without a session stays "Starting", and its row in the sidebar turns.
    @MainActor func testSpinner() async throws {
        try guardCapture()
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let result = try await hub.act(["type": "lane.file", "text": "Draft the spring webinar invite", "topicId": "content"])
        let laneId = result["laneId"] as? String ?? ""
        let app = launch(gtm)
        waitExists(app.el("brief.page"), timeout: 20)
        let row = app.el("sidebar.lane.\(laneId)")
        if !row.waitForExistence(timeout: 4) { app.el("sidebar.group.content").click() }
        waitExists(row)
        try await still(app, seconds: 1)
        _ = burst(app, "spinner", frames: mode == "pulse" ? 60 : 40) {}
        app.terminate()
    }

    /// A disclosure row, open and closed.
    @MainActor func testDisclosure() async throws {
        try guardCapture()
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let laneId = try await fileLane(hub, "SCENARIO permission")
        let app = launch(gtm)
        let row = app.el("sidebar.lane.\(laneId)")
        if !row.waitForExistence(timeout: 4) { app.el("sidebar.group.content").click() }
        waitExists(row)
        row.click()
        // Look round 06: the conversation is the chat panel's.
        waitExists(app.el("lane.page"))
        app.el("toolbar.chat").click()
        waitExists(app.el("chat.panel"))
        waitExists(app.el("lane.action.allow"), timeout: 15)
        app.el("lane.action.allow").click()
        let deadline = Date().addingTimeInterval(10)
        while Date() < deadline, app.all(prefix: "lane.line.").isEmpty { try await Task.sleep(for: .milliseconds(200)) }
        guard let line = app.all(prefix: "lane.line.").first else { return XCTFail("no tool line") }
        try await still(app, seconds: 2)
        var n = burst(app, "disclosure") { line.click() }
        try await still(app, seconds: Double(slow) ?? 4)
        n = burst(app, "disclosure", from: n) { (app.all(prefix: "lane.line.").first ?? line).click() }
        app.terminate()
    }
}
