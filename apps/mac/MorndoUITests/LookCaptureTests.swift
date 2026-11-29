// Look captures, not a check (.keryx/runs/mac-foundation/PLAN.md, "Slice mac-foundation-look"): real screenshots of
// Morndo's own window in the states the look rounds compare with the mock-up frames. A real capture shows what lies
// behind the window, which a drawn snapshot (MORNDO_DEBUG_SCRIPT) cannot: the sidebar's glass.
//
// It runs only when the runner is given a folder, so the normal suite is not slowed:
//   apps/mac/scripts/look-capture.sh <derived-data> <folder> -skipPackagePluginValidation
// which sets TEST_RUNNER_MORNDO_LOOK_DIR=<folder> for this test. The window is the mock-up's (1360 x 860), the workspace
// the stand-in's go-to-market module. Each state is kept as an attachment named <nn>-<state> of the test result, and
// written to <folder>/<nn>-<state>.png where the runner may write. Xcode's UI test runner is sandboxed and may only read
// outside its container, so the script exports the attachments into the folder. A state the build does not have yet (a
// control a later round adds) is left out and named in the log, so the same test captures the before and the after.

import XCTest

final class LookCaptureTests: XCTestCase {
    override func setUp() { continueAfterFailure = true }

    @MainActor func testCaptureTheLook() async throws {
        guard let folder = ProcessInfo.processInfo.environment["MORNDO_LOOK_DIR"], !folder.isEmpty else {
            throw XCTSkip("Set TEST_RUNNER_MORNDO_LOOK_DIR to capture the look")
        }
        let capture = try Capture(folder: URL(fileURLWithPath: folder), test: self)
        let gtm = try await Pool.fresh("gtm")
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url", gtm.absoluteString, "--window-size", "1360x860", "--reset-state", "--defaults-suite", "com.morndo.Morndo.look"]
        app.launch()
        app.activate()

        // The brief, and the sidebar beside it, with nothing pointed at.
        waitExists(app.el("brief.page"), timeout: 20)
        waitExists(app.el("sidebar.lane.outreach-wave-2"), timeout: 10)
        try await capture.take(app, "brief", settle: 3)

        // A row pointed at: the word it shows then, and its light.
        for (name, id) in [("brief-hover-lane", "sidebar.lane.outreach-wave-2"), ("brief-hover-topic", "sidebar.group.content"), ("brief-hover-manager", "sidebar.manager")] {
            let row = app.el(id)
            guard row.exists else { capture.missing(name, id); continue }
            row.hover()
            try await capture.take(app, name, rest: false)
        }

        // The palette (Command-K) and New lane.
        app.typeKey("k", modifierFlags: .command)
        try await capture.take(app, "palette")
        app.typeKey(.escape, modifierFlags: [])
        // New lane is the palette since round 03 (the sheet before it); LookNewLaneCaptureTests takes its states.
        if let row = capture.find(app, "sidebar.newLane", for: "newlane") {
            row.click()
            let sheet = app.el("newLane.sheet"), palette = app.el("palette")
            let deadline = Date().addingTimeInterval(6)
            while Date() < deadline, !sheet.exists, !palette.exists { try await Task.sleep(for: .milliseconds(100)) }
            if sheet.exists || palette.exists {
                let open = sheet.exists ? sheet : palette
                try await capture.take(app, "newlane")
                app.typeKey(.escape, modifierFlags: [])
                waitGone(open)
            } else {
                capture.missing("newlane", "newLane.sheet or palette")
            }
        }

        // Decision d1, then Change something on it.
        if let open = capture.find(app, "brief.decision.d1.open", for: "decision-d1") {
            open.click()
            if capture.find(app, "decision.page", for: "decision-d1") != nil {
                try await capture.take(app, "decision-d1")
                if let change = capture.find(app, "decision.change", for: "decision-d1-change") {
                    change.click()
                    try await capture.take(app, "decision-d1-change")
                    app.typeKey(.escape, modifierFlags: [])
                }
            }
        }

        // The Decide queue, from its pin.
        if let pin = capture.find(app, "sidebar.pin.t-decide", for: "decide") {
            pin.click()
            try await capture.take(app, "decide")
        }

        // The lane, then its chat.
        if let row = capture.find(app, "sidebar.lane.outreach-wave-2", for: "lane-outreach-wave-2") {
            row.click()
            if capture.find(app, "lane.page", for: "lane-outreach-wave-2") != nil {
                try await capture.take(app, "lane-outreach-wave-2", settle: 2)
                app.el("toolbar.chat").click()
                try await capture.take(app, "lane-outreach-wave-2-chat")
                app.typeKey(.escape, modifierFlags: [])
            }
        }

        // The Manager, a topic (its row's menu opens it), and the pages the pins and the footer open.
        if let row = capture.find(app, "sidebar.manager", for: "manager") {
            row.click()
            try await capture.take(app, "manager")
        }
        if let row = capture.find(app, "sidebar.group.partnerships", for: "topic-partnerships") {
            row.rightClick()
            let open = app.menuItems["Open Partnerships"]
            if open.waitForExistence(timeout: 4) {
                open.click()
                try await capture.take(app, "topic-partnerships")
            } else {
                capture.missing("topic-partnerships", "menu item Open Partnerships")
                app.typeKey(.escape, modifierFlags: [])
            }
        }
        for (name, id) in [("drafts", "sidebar.pin.t-drafts"), ("skills", "sidebar.pin.t-skills"), ("settings", "sidebar.settings")] {
            guard let control = capture.find(app, id, for: name) else { continue }
            control.click()
            try await capture.take(app, name)
        }
        app.terminate()
        capture.finish()
    }
}

/// Saves window screenshots in order, and says which states it could not reach.
@MainActor
private final class Capture {
    private let folder: URL
    private unowned let test: XCTestCase
    private var count = 0
    private var skipped: [String] = []
    /// Whether the folder takes files from this process (Xcode's sandboxed runner refuses it; the attachments carry them).
    private let writable: Bool

    init(folder: URL, test: XCTestCase) throws {
        self.folder = folder
        self.test = test
        writable = (try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)) != nil
            && FileManager.default.isWritableFile(atPath: folder.path)
    }

    /// The element with this identifier once it is there (within a few seconds); if it does not come, the state is
    /// noted as not reached. Nothing of a missing element is read: XCTest fails a test that asks.
    func find(_ app: XCUIApplication, _ id: String, for name: String) -> XCUIElement? {
        let element = app.el(id)
        if element.waitForExistence(timeout: 6) { return element }
        missing(name, id)
        return nil
    }

    func missing(_ name: String, _ what: String) {
        skipped.append("\(name) (no \(what))")
    }

    /// The window as it is on screen, after the pointer has moved to the toolbar's empty middle (unless the state is a
    /// pointed-at row) and the page has had time to settle.
    func take(_ app: XCUIApplication, _ name: String, rest: Bool = true, settle: Double = 1.2) async throws {
        let window = app.windows.firstMatch
        if rest { window.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: 0.028)).hover() }
        try await Task.sleep(for: .seconds(settle))
        let png = window.screenshot().pngRepresentation
        let label = String(format: "%02d-%@", count, name)
        count += 1
        if writable {
            do {
                try png.write(to: folder.appending(path: label + ".png"))
            } catch {
                XCTFail("could not write \(label).png into \(folder.path): \(error)")
            }
        }
        let attachment = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
        attachment.name = label
        attachment.lifetime = .keepAlways
        test.add(attachment)
    }

    func finish() {
        let place = writable ? "in \(folder.path)" : "as attachments (the runner may not write to \(folder.path))"
        print("look capture: \(count) states \(place)" + (skipped.isEmpty ? "" : "; not reached: " + skipped.joined(separator: ", ")))
    }
}
