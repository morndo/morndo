// Look captures of replying to a decision and of the palette's choices, not a check (look slice, round 04): real
// screenshots of Morndo's own window. It runs only when the runner is given a folder (TEST_RUNNER_MORNDO_LOOK_DIR, set by
// apps/mac/scripts/look-capture.sh); without it the test skips itself.
//
// States, as attachments: 49 decision d1 approved (a test of its own), 50-59 the decision page (d1 with the chat
// closed, the chat floating, Change something, words typed and sent, the chat kept as a sidebar, Change something beside
// it, the chat floating in a narrow window, and the development module's decision), 60-65 New lane in go-to-market and
// 70-73 in development (at rest, words typed that find a row, an arrow key after them, Tab twice; in go-to-market also a
// click on an engine the lanes cannot run, and "/" with an arrow key). The same tests take the before and the after; a
// state a build cannot reach is left out and named in the log. Made-up names and text only.

import XCTest

final class LookDecisionCaptureTests: XCTestCase {
    override func setUp() { continueAfterFailure = true }

    @MainActor func testCaptureReplyingAndThePalette() async throws {
        guard let folder = ProcessInfo.processInfo.environment["MORNDO_LOOK_DIR"], !folder.isEmpty else {
            throw XCTSkip("Set TEST_RUNNER_MORNDO_LOOK_DIR to capture the decision and the palette")
        }
        let capture = DecisionCapture(folder: URL(fileURLWithPath: folder), test: self)
        let gtm = try await Pool.fresh("gtm")
        try await decision(capture, hub: gtm)
        try await narrow(capture, hub: try await Pool.fresh("gtm"))
        let dev = try await Pool.fresh("dev")
        try await devDecision(capture, hub: dev)
        try await palette(capture, hub: try await Pool.fresh("gtm"), flag: "--hub-url", prefix: "")
        try await palette(capture, hub: try await Pool.fresh("dev"), flag: "--hub-url-dev", prefix: "dev-")
        capture.finish()
    }

    /// Decision d1 approved: where its state reads (49), apart so a build can take it alone.
    @MainActor func testCaptureASettledDecision() async throws {
        guard let folder = ProcessInfo.processInfo.environment["MORNDO_LOOK_DIR"], !folder.isEmpty else {
            throw XCTSkip("Set TEST_RUNNER_MORNDO_LOOK_DIR to capture a settled decision")
        }
        let capture = DecisionCapture(folder: URL(fileURLWithPath: folder), test: self)
        let app = launch("--hub-url", try await Pool.fresh("gtm"), open: "decision/d1")
        if capture.find(app, "decision.approve", for: "decision-approved", timeout: 20) != nil {
            app.el("decision.approve").click()
            if capture.find(app, "decision.undo", for: "decision-approved", timeout: 8) != nil {
                try await capture.take(app, "decision-approved", settle: 1.5)
            }
        }
        app.terminate()
        capture.finish()
    }

    @MainActor private func launch(_ flag: String, _ hub: URL, size: String = "1360x860", open place: String? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [flag, hub.absoluteString, "--window-size", size, "--reset-state", "--defaults-suite", "com.morndo.Morndo.look"]
            + (place.map { ["--open", $0] } ?? [])
        app.launch()
        app.activate()
        return app
    }

    /// Decision d1 in go-to-market: closed, the chat floating, Change something with words typed and sent, then the chat
    /// kept as a sidebar and Change something beside it.
    @MainActor private func decision(_ capture: DecisionCapture, hub: URL) async throws {
        let app = launch("--hub-url", hub, open: "decision/d1")
        guard capture.find(app, "decision.page", for: "decision", timeout: 20) != nil else { app.terminate(); return }
        try await Task.sleep(for: .seconds(2))
        try await capture.take(app, "decision")
        if let chat = capture.find(app, "toolbar.chat", for: "decision-chat") {
            chat.click()
            if capture.find(app, "chat.panel", for: "decision-chat") != nil { try await capture.take(app, "decision-chat") }
            app.typeKey(.escape, modifierFlags: [])
            waitGone(app.el("chat.panel"))
        }
        if let change = capture.find(app, "decision.change", for: "decision-change") {
            change.click()
            if capture.find(app, "chat.composer", for: "decision-change") != nil {
                try await capture.take(app, "decision-change")
                app.typeText("Keep €400 a week on LinkedIn for the people who already know us")
                try await capture.take(app, "decision-change-typed")
                app.typeKey(.return, modifierFlags: [])
                try await capture.take(app, "decision-change-sent", settle: 2.5)
            }
        }
        if let dock = capture.find(app, "chat.dock", for: "decision-docked") {
            dock.click()
            try await capture.take(app, "decision-docked", settle: 2)
            if let change = capture.find(app, "decision.change", for: "decision-change-docked") {
                change.click()
                try await capture.take(app, "decision-change-docked")
            }
        }
        app.terminate()
    }

    /// The chat floating on the decision in a narrow window (900 by 760).
    @MainActor private func narrow(_ capture: DecisionCapture, hub: URL) async throws {
        let app = launch("--hub-url", hub, size: "900x760", open: "decision/d1")
        guard capture.find(app, "decision.page", for: "decision-chat-narrow", timeout: 20) != nil else { app.terminate(); return }
        try await Task.sleep(for: .seconds(1.5))
        if let chat = capture.find(app, "toolbar.chat", for: "decision-chat-narrow") {
            chat.click()
            if capture.find(app, "chat.panel", for: "decision-chat-narrow") != nil { try await capture.take(app, "decision-chat-narrow") }
        }
        app.terminate()
    }

    /// Decision d1 in development, closed and after Change something.
    @MainActor private func devDecision(_ capture: DecisionCapture, hub: URL) async throws {
        let app = launch("--hub-url-dev", hub, open: "decision/d1")
        guard capture.find(app, "decision.page", for: "dev-decision", timeout: 20) != nil else { app.terminate(); return }
        try await Task.sleep(for: .seconds(2))
        try await capture.take(app, "dev-decision")
        if let change = capture.find(app, "decision.change", for: "dev-decision-change") {
            change.click()
            if capture.find(app, "chat.panel", for: "dev-decision-change") != nil { try await capture.take(app, "dev-decision-change") }
        }
        app.terminate()
    }

    /// New lane: at rest, words typed, an arrow key after them, Tab twice, a click on an engine the lanes cannot run (the
    /// second hub engine after Auto and the first), and "/" with an arrow key.
    @MainActor private func palette(_ capture: DecisionCapture, hub: URL, flag: String, prefix: String) async throws {
        let app = launch(flag, hub)
        waitExists(app.el("brief.page"), timeout: 20)
        waitExists(app.el("sidebar.newLane"), timeout: 10)
        try await Task.sleep(for: .seconds(2))
        app.el("sidebar.newLane").click()
        guard capture.find(app, "palette.field", for: prefix + "palette") != nil else { app.terminate(); return }
        try await Task.sleep(for: .seconds(1))
        try await capture.take(app, prefix + "palette")
        // Words that find a row (a skill by its one line, a project by its agents): Return files them all the same.
        app.typeText(prefix.isEmpty ? "weekly update" : "review")
        try await capture.take(app, prefix + "palette-typed")
        app.typeKey(.downArrow, modifierFlags: [])
        try await capture.take(app, prefix + "palette-arrow")
        app.typeKey("a", modifierFlags: .command)
        app.typeKey(.delete, modifierFlags: [])
        app.typeKey(.tab, modifierFlags: [])
        app.typeKey(.tab, modifierFlags: [])
        try await capture.take(app, prefix + "palette-tab")
        guard prefix.isEmpty else { app.terminate(); return }
        // GPT: an engine the hub lists that the session runtime cannot run.
        if let row = capture.first(app, prefix: "palette.row.", containing: "GPT", for: "palette-unavailable") {
            row.click()
            try await capture.take(app, "palette-unavailable")
        }
        app.typeText("/")
        app.typeKey(.downArrow, modifierFlags: [])
        try await capture.take(app, "palette-slash-arrow")
        app.terminate()
    }
}

/// Saves window screenshots, each state under its own number, and says which states it could not reach.
@MainActor
private final class DecisionCapture {
    static let numbers = ["decision-approved": 49, "decision": 50, "decision-chat": 51, "decision-change": 52, "decision-change-typed": 53,
                          "decision-change-sent": 54, "decision-docked": 55, "decision-change-docked": 56,
                          "decision-chat-narrow": 57, "dev-decision": 58, "dev-decision-change": 59,
                          "palette": 60, "palette-typed": 61, "palette-arrow": 62, "palette-tab": 63, "palette-unavailable": 64,
                          "palette-slash-arrow": 65, "dev-palette": 70, "dev-palette-typed": 71, "dev-palette-arrow": 72,
                          "dev-palette-tab": 73]
    private let folder: URL
    private unowned let test: XCTestCase
    private var count = 0
    private var skipped: [String] = []
    private let writable: Bool

    init(folder: URL, test: XCTestCase) {
        self.folder = folder
        self.test = test
        writable = (try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)) != nil
            && FileManager.default.isWritableFile(atPath: folder.path)
    }

    func find(_ app: XCUIApplication, _ id: String, for name: String, timeout: TimeInterval = 6) -> XCUIElement? {
        let element = app.el(id)
        if element.waitForExistence(timeout: timeout) { return element }
        missing(name, id)
        return nil
    }

    func first(_ app: XCUIApplication, prefix: String, containing words: String, for name: String) -> XCUIElement? {
        if let element = app.all(prefix: prefix).first(where: { $0.label.contains(words) }) { return element }
        missing(name, "\(prefix)* with \u{201C}\(words)\u{201D}")
        return nil
    }

    func missing(_ name: String, _ what: String) {
        skipped.append("\(name) (no \(what))")
    }

    /// The window as it is on screen, after the pointer has moved to the toolbar's empty middle and the window has had
    /// time to settle.
    func take(_ app: XCUIApplication, _ name: String, settle: Double = 1.2) async throws {
        let window = app.windows.firstMatch
        window.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: 0.028)).hover()
        try await Task.sleep(for: .seconds(settle))
        let png = window.screenshot().pngRepresentation
        let label = String(format: "%02d-%@", Self.numbers[name] ?? 99, name)
        count += 1
        if writable { try? png.write(to: folder.appending(path: label + ".png")) }
        let attachment = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
        attachment.name = label
        attachment.lifetime = .keepAlways
        test.add(attachment)
    }

    func finish() {
        print("look decision capture: \(count) states" + (skipped.isEmpty ? "" : "; not reached: " + skipped.joined(separator: ", ")))
    }
}
