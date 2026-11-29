// Look captures of a lane's chat, not a check (look slice, round 02): real screenshots of Morndo's own window while a
// lane's conversation goes through what the chat draws. The lane runs in a session of the scripted CLI
// (apps/mac/scripts/look-claude.mjs) behind a stand-in that apps/mac/scripts/look-capture.sh starts and names in
// TEST_RUNNER_MORNDO_LOOK_HUB; without it, or without TEST_RUNNER_MORNDO_LOOK_DIR, the test skips itself.
//
// States, as attachments 20-...: the open question, the top of the conversation, the open permission with its diff,
// the running turn, the finished one, the edit opened to its diff, the lane's floating chat, the chat kept as a sidebar.
// A state the build cannot reach (a control a round has not added yet) is left out and named in the log, so the same
// test takes the before and the after. Made-up names and text only.

import XCTest

final class LookChatCaptureTests: XCTestCase {
    override func setUp() { continueAfterFailure = true }

    static let ask = "Write the call plan for the Halden Freight partner call in notes/plan.md. Check prices.md first, and ask me which partner it is for."

    @MainActor func testCaptureTheChat() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let folder = env["MORNDO_LOOK_DIR"], !folder.isEmpty, let address = env["MORNDO_LOOK_HUB"], let hub = URL(string: address) else {
            throw XCTSkip("Set TEST_RUNNER_MORNDO_LOOK_DIR and TEST_RUNNER_MORNDO_LOOK_HUB (apps/mac/scripts/look-capture.sh) to capture the chat")
        }
        let capture = ChatCapture(folder: URL(fileURLWithPath: folder), test: self)
        let laneId = try await fileLane(Standin(base: hub), Self.ask, topic: "partnerships")
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url", hub.absoluteString, "--window-size", "1360x860", "--reset-state",
                               "--defaults-suite", "com.morndo.Morndo.look", "--open", "lane/\(laneId)"]
        app.launch()
        app.activate()
        waitExists(app.el("lane.page"), timeout: 20)

        // The question, open, under the conversation so far.
        if capture.find(app, "lane.question.0", for: "lane-question", timeout: 40) != nil {
            try await capture.take(app, "lane-question", settle: 2)
            // The conversation's top: the header and the first steps (scrolled where the conversation is).
            let conversation = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.3))
            conversation.scroll(byDeltaX: 0, deltaY: 4000)
            try await capture.take(app, "lane-top", settle: 1.5)
            conversation.scroll(byDeltaX: 0, deltaY: -8000)
            try await Task.sleep(for: .seconds(1))
            app.el("lane.question.0.option.0").click()
            app.el("lane.action.submit").click()
        }

        // The edit's permission, with its diff.
        if let allow = capture.find(app, "lane.action.allow", for: "lane-permission", timeout: 30) {
            try await capture.take(app, "lane-permission", settle: 2)
            allow.click()
            // The last answer streams for about fourteen seconds: the turn runs, Stop in place of Send.
            if capture.find(app, "lane.stop", for: "lane-running", timeout: 10) != nil {
                try await capture.take(app, "lane-running", settle: 3)
            }
            let stop = app.el("lane.stop")
            _ = await XCTWaiter().fulfillment(of: [expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: stop)], timeout: 30)
            try await capture.take(app, "lane-done", settle: 2)
        }

        // A call opened to what it did: the edit's diff.
        if let line = capture.first(app, prefix: "lane.line.", containing: "Edited notes/plan.md", for: "lane-edit-open") {
            line.click()
            try await capture.take(app, "lane-edit-open", settle: 1.5)
            line.click()
        }

        // The lane's floating chat, then kept as a sidebar.
        app.el("toolbar.chat").click()
        if capture.find(app, "chat.panel", for: "lane-chat") != nil {
            try await capture.take(app, "lane-chat")
            if let dock = capture.find(app, "chat.dock", for: "lane-chat-docked") {
                dock.click()
                try await capture.take(app, "lane-chat-docked", settle: 1.5)
                app.el("chat.dock").click()
                try await Task.sleep(for: .seconds(1))
            }
            app.typeKey(.escape, modifierFlags: [])
        }
        app.terminate()
        capture.finish()
    }
}

/// Saves window screenshots, each state under its own number (so a build that cannot reach one keeps the others' names),
/// and says which states it could not reach.
@MainActor
private final class ChatCapture {
    static let numbers = ["lane-question": 20, "lane-top": 21, "lane-permission": 22, "lane-running": 23, "lane-done": 24,
                          "lane-edit-open": 25, "lane-chat": 26, "lane-chat-docked": 27]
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
        print("look chat capture: \(count) states" + (skipped.isEmpty ? "" : "; not reached: " + skipped.joined(separator: ", ")))
    }
}
