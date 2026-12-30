// Look captures of a coding-agent lane, not a check (look slice, rounds 02 and 06): real screenshots of Morndo's own
// window while a lane runs through its states. The lane runs in a session of the scripted CLI
// (apps/mac/scripts/look-claude.mjs) behind stand-ins that apps/mac/scripts/look-capture.sh starts and names in
// TEST_RUNNER_MORNDO_LOOK_HUB (go-to-market) and TEST_RUNNER_MORNDO_LOOK_HUB_DEV (development); without them, or without
// TEST_RUNNER_MORNDO_LOOK_DIR, the tests skip themselves.
//
// States, as attachments 80-...: the page while the lane waits on a question, then on a permission (and the chat opened at
// the ask, floating and kept as a sidebar), while it works (the chat floating and kept as a sidebar), once it is done (the
// chat, an edit opened to its diff), once it is stopped from the "..." menu; and in development the page at a question,
// its chat, and a lane without a session. Round 06's build answers in the chat ("Answer in the chat"); an earlier build
// has the conversation on the page, so the same test takes the before: a state a build cannot reach is left out and named
// in the log. Made-up names and text only.

import XCTest

final class LookChatCaptureTests: XCTestCase {
    override func setUp() { continueAfterFailure = true }

    static let ask = "Write the call plan for the Halden Freight partner call in notes/plan.md. Check prices.md first, and ask me which partner it is for."

    @MainActor func testCaptureTheLane() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let folder = env["MORNDO_LOOK_DIR"], !folder.isEmpty, let address = env["MORNDO_LOOK_HUB"], let hub = URL(string: address) else {
            throw XCTSkip("Set TEST_RUNNER_MORNDO_LOOK_DIR and TEST_RUNNER_MORNDO_LOOK_HUB (apps/mac/scripts/look-capture.sh) to capture the lane")
        }
        let capture = LaneCapture(folder: URL(fileURLWithPath: folder), test: self)
        let laneId = try await fileLane(Standin(base: hub), Self.ask, topic: "partnerships")
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url", hub.absoluteString, "--window-size", "1360x860", "--reset-state",
                               "--defaults-suite", "com.morndo.Morndo.look", "--open", "lane/\(laneId)"]
        app.launch()
        app.activate()
        waitExists(app.el("lane.page"), timeout: 20)

        // The open question: the page, then the chat at the ask.
        if await capture.wait(for: "lane-question", timeout: 45, { app.el("lane.question.0").exists || capture.standing(app).contains("asks") }) {
            try await capture.take(app, "lane-question", settle: 2)
            try await capture.openAtTheAsk(app, "lane-question-chat")
            capture.tap(app, "lane.question.0.option.0")
            capture.tap(app, "lane.action.submit")
            capture.close(app)
        }

        // The edit's permission: the page, the chat at the ask, then kept as a sidebar; Allow there.
        if await capture.wait(for: "lane-permission", timeout: 30, { app.el("lane.action.allow").exists || capture.standing(app).contains("wants to edit") }) {
            try await capture.take(app, "lane-permission", settle: 2)
            try await capture.openAtTheAsk(app, "lane-permission-chat")
            if capture.openChat(app, for: "lane-permission-docked"), let dock = capture.find(app, "chat.dock", for: "lane-permission-docked") {
                dock.click()
                try await capture.take(app, "lane-permission-docked", settle: 1.5)
            }
            capture.tap(app, "lane.action.allow")
            // The last answer streams for about fourteen seconds: the turn runs, Stop in place of Send.
            if capture.find(app, "lane.stop", for: "lane-running-docked", timeout: 10) != nil {
                try await capture.take(app, "lane-running-docked", settle: 2)
            }
            if app.el("chat.panel").exists, app.el("chat.dock").exists { app.el("chat.dock").click() }
            try await Task.sleep(for: .seconds(1))
            capture.close(app)
            try await capture.take(app, "lane-running", settle: 1.5)
            if capture.openChat(app, for: "lane-running-chat") { try await capture.take(app, "lane-running-chat", settle: 1.5) }
            capture.close(app)
        }

        // Done: the page, the chat, an edit opened to its diff.
        if await capture.wait(for: "lane-done", timeout: 40, { ["Done", "Idle"].contains { capture.state(app).contains($0) } && !app.el("lane.stop").exists }) {
            try await capture.take(app, "lane-done", settle: 2)
            if capture.openChat(app, for: "lane-done-chat") {
                try await capture.take(app, "lane-done-chat", settle: 1.5)
                if let line = capture.first(app, prefix: "lane.line.", containing: "Edited notes/plan.md", for: "lane-done-edit-open") {
                    line.click()
                    try await capture.take(app, "lane-done-edit-open", settle: 1.5)
                    line.click()
                }
            }
            capture.close(app)
        }

        // Stopped from the header's "..." menu: the page, then the chat.
        if let menu = capture.find(app, "lane.menu", for: "lane-stopped") {
            menu.click()
            let stop = app.menuItems["Stop lane"]
            if stop.waitForExistence(timeout: 4) {
                stop.click()
                let confirm = capture.find(app, "lane.close.confirm", for: "lane-stopped")
                XCTAssertNotNil(confirm)
                confirm?.click()
                if await capture.wait(for: "lane-stopped", timeout: 15, { capture.state(app).contains("Stopped") }) {
                    try await capture.take(app, "lane-stopped", settle: 2)
                    if capture.openChat(app, for: "lane-stopped-chat") { try await capture.take(app, "lane-stopped-chat", settle: 1.5) }
                    capture.close(app)
                }
            } else {
                capture.missing("lane-stopped", "menu item Stop lane")
                app.typeKey(.escape, modifierFlags: [])
            }
        }
        app.terminate()
        capture.finish("look lane capture")
    }

    /// The development module: a coding-agent lane at its question and its chat, and a lane without a session.
    @MainActor func testCaptureADevelopmentLane() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let folder = env["MORNDO_LOOK_DIR"], !folder.isEmpty, let address = env["MORNDO_LOOK_HUB_DEV"], let hub = URL(string: address) else {
            throw XCTSkip("Set TEST_RUNNER_MORNDO_LOOK_DIR and TEST_RUNNER_MORNDO_LOOK_HUB_DEV (apps/mac/scripts/look-capture.sh) to capture a development lane")
        }
        let capture = LaneCapture(folder: URL(fileURLWithPath: folder), test: self)
        let laneId = try await fileLane(Standin(base: hub), "Add a retry to the export for big accounts in src/export.ts, and ask me which limit to use.", topic: "api")
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url-dev", hub.absoluteString, "--window-size", "1360x860", "--reset-state",
                               "--defaults-suite", "com.morndo.Morndo.look", "--open", "dev/lane/\(laneId)"]
        app.launch()
        app.activate()
        waitExists(app.el("lane.page"), timeout: 20)
        if await capture.wait(for: "dev-lane-question", timeout: 45, { app.el("lane.question.0").exists || capture.standing(app).contains("asks") }) {
            try await capture.take(app, "dev-lane-question", settle: 2)
            try await capture.openAtTheAsk(app, "dev-lane-question-chat")
            capture.close(app)
        }
        let row = app.el("sidebar.lane.export-for-big-accounts")
        if !row.waitForExistence(timeout: 4), app.el("sidebar.group.api").exists { app.el("sidebar.group.api").click() }
        if let found = capture.find(app, "sidebar.lane.export-for-big-accounts", for: "dev-lane-planned") {
            found.click()
            if capture.find(app, "lane.page", for: "dev-lane-planned") != nil { try await capture.take(app, "dev-lane-planned", settle: 2) }
        }
        app.terminate()
        capture.finish("look development lane capture")
    }
}

/// Saves window screenshots, each state under its own number (so a build that cannot reach one keeps the others' names),
/// and says which states it could not reach.
@MainActor
private final class LaneCapture {
    static let numbers = [
        "lane-question": 80, "lane-question-chat": 81, "lane-permission": 82, "lane-permission-chat": 83,
        "lane-permission-docked": 84, "lane-running-docked": 85, "lane-running": 86, "lane-running-chat": 87,
        "lane-done": 88, "lane-done-chat": 89, "lane-done-edit-open": 90, "lane-stopped": 91, "lane-stopped-chat": 92,
        "dev-lane-question": 95, "dev-lane-question-chat": 96, "dev-lane-planned": 97,
    ]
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
        skipped.append("\(name) (no \(id))")
        return nil
    }

    func first(_ app: XCUIApplication, prefix: String, containing words: String, for name: String) -> XCUIElement? {
        if let element = app.all(prefix: prefix).first(where: { $0.label.contains(words) }) { return element }
        skipped.append("\(name) (no \(prefix)* with \u{201C}\(words)\u{201D})")
        return nil
    }

    func missing(_ name: String, _ what: String) { skipped.append("\(name) (no \(what))") }

    /// Waits for a condition the build can reach; a state it never reaches is named.
    func wait(for name: String, timeout: TimeInterval, _ condition: @escaping () -> Bool) async -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if condition() { return true }
            try? await Task.sleep(for: .milliseconds(250))
        }
        skipped.append("\(name) (not reached in \(Int(timeout)) s)")
        return false
    }

    func standing(_ app: XCUIApplication) -> String {
        let card = app.el("lane.standing")
        return card.exists ? card.label : ""
    }

    func state(_ app: XCUIApplication) -> String {
        let word = app.el("lane.state")
        return word.exists ? word.label : ""
    }

    /// Round 06: "Answer in the chat" opens the chat at the ask, where it is answered. An earlier build has the ask on the
    /// page: its Chat button opens the chat it had (the lane's hub thread), the before of a chat open on a lane, which is
    /// closed again so the page's own answers are not under it.
    func openAtTheAsk(_ app: XCUIApplication, _ name: String) async throws {
        let answer = app.el("lane.answer")
        let ours = answer.exists
        if ours { answer.click() } else { app.el("toolbar.chat").click() }
        if find(app, "chat.panel", for: name) != nil { try await take(app, name, settle: 1.5) }
        if !ours { close(app) }
    }

    func openChat(_ app: XCUIApplication, for name: String) -> Bool {
        if !app.el("chat.panel").exists { app.el("toolbar.chat").click() }
        return find(app, "chat.panel", for: name) != nil
    }

    /// Closes the floating chat (Escape), so the next frame is the page.
    func close(_ app: XCUIApplication) {
        if app.el("chat.panel").exists, app.el("chat.close").exists { app.typeKey(.escape, modifierFlags: []) }
    }

    /// Clicks a control of the lane's conversation: in the chat (round 06) or on the page (before); the chat opens if the
    /// control is not on screen.
    func tap(_ app: XCUIApplication, _ id: String) {
        let element = app.el(id)
        if !element.exists, !app.el("chat.panel").exists { app.el("toolbar.chat").click() }
        if element.waitForExistence(timeout: 6) { element.click() } else { skipped.append("(no \(id) to click)") }
    }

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

    func finish(_ what: String) {
        print("\(what): \(count) states" + (skipped.isEmpty ? "" : "; not reached: " + skipped.joined(separator: ", ")))
    }
}
