// Look captures of New lane, not a check (look slice, round 03): real screenshots of Morndo's own window while New lane
// is open, in both modules. It runs only when the runner is given a folder (TEST_RUNNER_MORNDO_LOOK_DIR, set by
// apps/mac/scripts/look-capture.sh); without it the test skips itself.
//
// States, as attachments 30-34 (go-to-market) and 40-44 (development): New lane opened from the sidebar, with an ask
// typed, with "/" typed, with a topic (a project) chosen, and after filing one lane. A build with the old sheet takes
// the same states in the sheet (and "/" in the Command-K palette, which had the skills), so one test takes the before
// and the after; a state a build cannot reach is left out and named in the log. Made-up names and text only.

import XCTest

final class LookNewLaneCaptureTests: XCTestCase {
    override func setUp() { continueAfterFailure = true }

    @MainActor func testCaptureNewLane() async throws {
        guard let folder = ProcessInfo.processInfo.environment["MORNDO_LOOK_DIR"], !folder.isEmpty else {
            throw XCTSkip("Set TEST_RUNNER_MORNDO_LOOK_DIR to capture New lane")
        }
        let capture = NewLaneCapture(folder: URL(fileURLWithPath: folder), test: self)
        let gtm = try await Pool.fresh("gtm")
        try await walk(capture, hub: gtm, flag: "--hub-url", prefix: "", topic: "Partnerships",
                       ask: "Draft three subject lines for the spring webinar invite")
        let dev = try await Pool.fresh("dev")
        try await walk(capture, hub: dev, flag: "--hub-url-dev", prefix: "dev-", topic: "Web app",
                       ask: "Add a retry to the export job when the upload times out")
        capture.finish()
    }

    /// One module: launch on its stand-in, then walk New lane through its states.
    @MainActor private func walk(_ capture: NewLaneCapture, hub: URL, flag: String, prefix: String, topic: String, ask: String) async throws {
        let app = XCUIApplication()
        app.launchArguments = [flag, hub.absoluteString, "--window-size", "1360x860", "--reset-state", "--defaults-suite", "com.morndo.Morndo.look"]
        app.launch()
        app.activate()
        waitExists(app.el("brief.page"), timeout: 20)
        waitExists(app.el("sidebar.newLane"), timeout: 10)
        try await Task.sleep(for: .seconds(2))

        app.el("sidebar.newLane").click()
        let sheet = app.el("newLane.sheet")
        let palette = app.el("palette")
        let deadline = Date().addingTimeInterval(6)
        while Date() < deadline, !sheet.exists, !palette.exists { try await Task.sleep(for: .milliseconds(100)) }
        if palette.exists {
            try await walkPalette(capture, app, prefix: prefix, topic: topic, ask: ask)
        } else if sheet.exists {
            try await walkSheet(capture, app, prefix: prefix, topic: topic, ask: ask)
        } else {
            capture.missing(prefix + "newlane", "palette or newLane.sheet")
        }
        app.terminate()
    }

    /// New lane as the mock-up's palette.
    @MainActor private func walkPalette(_ capture: NewLaneCapture, _ app: XCUIApplication, prefix: String, topic: String, ask: String) async throws {
        let field = app.el("palette.field")
        waitExists(field)
        try await capture.take(app, prefix + "newlane")
        app.typeText(ask)
        try await capture.take(app, prefix + "newlane-typed")
        app.typeKey("a", modifierFlags: .command)
        app.typeKey(.delete, modifierFlags: [])
        app.typeText("/")
        try await capture.take(app, prefix + "newlane-slash")
        app.typeKey(.delete, modifierFlags: [])
        guard let row = capture.first(app, prefix: "palette.row.", containing: topic, for: prefix + "newlane-topic") else { return }
        row.click()
        try await capture.take(app, prefix + "newlane-topic")
        app.typeText(ask)
        app.typeKey(.return, modifierFlags: [])
        if capture.find(app, "shell.toast", for: prefix + "newlane-filed", timeout: 8) != nil {
            try await capture.take(app, prefix + "newlane-filed", settle: 1.5)
        }
        app.typeKey(.escape, modifierFlags: [])
        waitGone(app.el("palette"))
    }

    /// New lane as the old sheet, with "/" in the Command-K palette (the before).
    @MainActor private func walkSheet(_ capture: NewLaneCapture, _ app: XCUIApplication, prefix: String, topic: String, ask: String) async throws {
        try await capture.take(app, prefix + "newlane")
        app.typeText(ask)
        try await capture.take(app, prefix + "newlane-typed")
        app.typeKey(.escape, modifierFlags: [])
        waitGone(app.el("newLane.sheet"))
        app.typeKey("k", modifierFlags: .command)
        if capture.find(app, "palette", for: prefix + "newlane-slash") != nil {
            app.typeText("/")
            try await capture.take(app, prefix + "newlane-slash")
            app.typeKey(.escape, modifierFlags: [])
            waitGone(app.el("palette"))
        }
        app.el("sidebar.newLane").click()
        guard capture.find(app, "newLane.sheet", for: prefix + "newlane-topic") != nil else { return }
        app.typeText(ask)
        app.el("newLane.topic").click()
        let item = app.menuItems[topic]
        guard item.waitForExistence(timeout: 4) else {
            capture.missing(prefix + "newlane-topic", "menu item \(topic)")
            app.typeKey(.escape, modifierFlags: [])
            return
        }
        item.click()
        try await capture.take(app, prefix + "newlane-topic")
        app.el("newLane.start").click()
        waitGone(app.el("newLane.sheet"), timeout: 8)
        try await capture.take(app, prefix + "newlane-filed", settle: 2)
    }
}

/// Saves window screenshots, each state under its own number (so a build that cannot reach one keeps the others' names),
/// and says which states it could not reach.
@MainActor
private final class NewLaneCapture {
    static let numbers = ["newlane": 30, "newlane-typed": 31, "newlane-slash": 32, "newlane-topic": 33, "newlane-filed": 34,
                          "dev-newlane": 40, "dev-newlane-typed": 41, "dev-newlane-slash": 42, "dev-newlane-topic": 43,
                          "dev-newlane-filed": 44]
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

    /// The window as it is on screen, after the pointer has moved to the toolbar's empty middle (above the palette, so
    /// no row is pointed at) and the window has had time to settle.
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
        print("look new lane capture: \(count) states" + (skipped.isEmpty ? "" : "; not reached: " + skipped.joined(separator: ", ")))
    }
}
