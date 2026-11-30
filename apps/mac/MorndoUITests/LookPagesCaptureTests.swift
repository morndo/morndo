// Look captures of the topic and project pages, Drafts, Skills and Settings, not a check (look slice, round 09): real
// screenshots of Morndo's own window in the states round 09 compares with the mock-up. It runs only when the runner is
// given a folder (TEST_RUNNER_MORNDO_LOOK_DIR, set by apps/mac/scripts/look-capture.sh); without it the test skips itself.
//
// States, as attachments: 20 the go-to-market topic Partnerships, 78 its trajectory pointed at (the day's tip), 21 the
// same page at its end; 22 the development
// project Web app and 23 at its end; 24 Drafts; 25 Skills and 26 at its end, 27 and 28 the development Skills; 29
// Settings and 75 at its end, 76 and 77 the development Settings. (74, Settings scrolled to its colours, is left out:
// the Mac app draws no colour picker, round 09's ruling.) Each page is opened the way a
// person opens it: a topic from its row's menu, a project from its pin, Drafts and Skills from their pins, Settings from
// the footer. The same test takes the before and the after; a state a build cannot reach is left out and named in the
// log. Made-up names and text only.

import XCTest

final class LookPagesCaptureTests: XCTestCase {
    override func setUp() { continueAfterFailure = true }

    @MainActor func testCaptureThePages() async throws {
        guard let folder = ProcessInfo.processInfo.environment["MORNDO_LOOK_DIR"], !folder.isEmpty else {
            throw XCTSkip("Set TEST_RUNNER_MORNDO_LOOK_DIR to capture the topic, Drafts, Skills and Settings pages")
        }
        let capture = PagesCapture(folder: URL(fileURLWithPath: folder), test: self)
        try await gtm(capture, hub: try await Pool.fresh("gtm"))
        try await dev(capture, hub: try await Pool.fresh("dev"))
        capture.finish()
    }

    @MainActor private func launch(_ flag: String, _ hub: URL) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [flag, hub.absoluteString, "--window-size", "1360x860", "--reset-state", "--defaults-suite", "com.morndo.Morndo.look"]
        app.launch()
        app.activate()
        return app
    }

    @MainActor private func gtm(_ capture: PagesCapture, hub: URL) async throws {
        let app = launch("--hub-url", hub)
        guard capture.find(app, "brief.page", for: "topic", timeout: 20) != nil else { app.terminate(); return }
        try await Task.sleep(for: .seconds(1.5))
        if let row = capture.find(app, "sidebar.group.partnerships", for: "topic") {
            row.rightClick()
            let open = app.menuItems["Open Partnerships"]
            if open.waitForExistence(timeout: 4) {
                open.click()
                try await capture.page(app, "topic")
                let chart = app.el("topic.trajectory")
                if chart.exists {
                    chart.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: 0.5)).hover()
                    try await capture.take(app, "topic-tip", rest: false)
                } else {
                    capture.missing("topic-tip", "topic.trajectory")
                }
                try await capture.page(app, "topic-end", ends: [], top: false)
            } else {
                capture.missing("topic", "menu item Open Partnerships")
                app.typeKey(.escape, modifierFlags: [])
            }
        }
        if let pin = capture.find(app, "sidebar.pin.t-drafts", for: "drafts") {
            pin.click()
            try await capture.page(app, "drafts")
        }
        if let pin = capture.find(app, "sidebar.pin.t-skills", for: "skills") {
            pin.click()
            try await capture.page(app, "skills", ends: ["skills-end"])
        }
        if let button = capture.find(app, "sidebar.settings", for: "settings") {
            button.click()
            try await capture.page(app, "settings", ends: ["settings-end"])
        }
        app.terminate()
    }

    @MainActor private func dev(_ capture: PagesCapture, hub: URL) async throws {
        let app = launch("--hub-url-dev", hub)
        guard capture.find(app, "brief.page", for: "dev-project", timeout: 20) != nil else { app.terminate(); return }
        try await Task.sleep(for: .seconds(1.5))
        if let pin = capture.find(app, "sidebar.pin.p-web", for: "dev-project") {
            pin.click()
            try await capture.page(app, "dev-project", ends: ["dev-project-end"])
        }
        if let pin = capture.find(app, "sidebar.pin.t-skills", for: "dev-skills") {
            pin.click()
            try await capture.page(app, "dev-skills", ends: ["dev-skills-end"])
        }
        if let button = capture.find(app, "sidebar.settings", for: "dev-settings") {
            button.click()
            try await capture.page(app, "dev-settings", ends: ["dev-settings-end"])
        }
        app.terminate()
    }
}

/// Saves window screenshots, each state under its own number, and says which states it could not reach.
@MainActor
private final class PagesCapture {
    static let numbers = [
        "topic": 20, "topic-end": 21, "dev-project": 22, "dev-project-end": 23, "drafts": 24, "skills": 25, "skills-end": 26,
        "dev-skills": 27, "dev-skills-end": 28, "settings": 29, "settings-colour": 74, "settings-end": 75, "dev-settings": 76,
        "dev-settings-end": 77, "topic-tip": 78,
    ]
    /// Where a page's frames scrolled part way stop: the element that stands at a height from the window's top, as the
    /// mock-up's frame scrolled one window down has it (`settings-colour`: the colour section's heading 195 points down).
    static let anchors: [String: (id: String, top: CGFloat)] = ["settings-colour": ("settings.colour", 195)]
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

    func find(_ app: XCUIApplication, _ id: String, for name: String, timeout: TimeInterval = 8) -> XCUIElement? {
        let element = app.el(id)
        if element.waitForExistence(timeout: timeout) { return element }
        missing(name, id)
        return nil
    }

    func missing(_ name: String, _ what: String) {
        skipped.append("\(name) (no \(what))")
    }

    /// The page at its top, then each further state scrolled down: to its anchor, or to the page's end. With `top` false
    /// the page is not taken at its top: the state named is the page's end.
    func page(_ app: XCUIApplication, _ name: String, ends: [String] = [], top: Bool = true) async throws {
        try await Task.sleep(for: .seconds(2))
        if top { try await take(app, name) }
        let ends = top ? ends : [name]
        let window = app.windows.firstMatch
        let column = window.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: 0.45))
        for end in ends {
            if let anchor = Self.anchors[end] {
                let element = app.el(anchor.id)
                guard element.exists else { missing(end, anchor.id); continue }
                var steps = 0
                while steps < 80, element.frame.minY - window.frame.minY > anchor.top + 12 {
                    column.scroll(byDeltaX: 0, deltaY: -40)
                    steps += 1
                }
                print("look pages capture: \(end) after \(steps) steps, \(anchor.id) at \(element.frame.minY - window.frame.minY)")
            } else {
                for _ in 0..<16 { column.scroll(byDeltaX: 0, deltaY: -230) }
            }
            try await take(app, end, settle: 1.5)
        }
    }

    /// The window as it is on screen, after the pointer has moved to the toolbar's empty middle and the window has had
    /// time to settle.
    func take(_ app: XCUIApplication, _ name: String, settle: Double = 1.2, rest: Bool = true) async throws {
        let window = app.windows.firstMatch
        if rest { window.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: 0.028)).hover() }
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
        print("look pages capture: \(count) states" + (skipped.isEmpty ? "" : "; not reached: " + skipped.joined(separator: ", ")))
    }
}
