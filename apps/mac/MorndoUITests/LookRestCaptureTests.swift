// Look captures of the Manager and the Decide list, not a check (look slice, round 07): real screenshots of Morndo's own
// window in the states round 07 compares with the mock-up. It runs only when the runner is given a folder
// (TEST_RUNNER_MORNDO_LOOK_DIR, set by apps/mac/scripts/look-capture.sh); without it the test skips itself.
//
// States, as attachments: 16 the go-to-market Manager scrolled to its end, 17 the development Manager, 18 the development
// Decide list, 19 the development Manager scrolled to its end. (11-manager and 08-decide, go-to-market at rest, are
// LookCaptureTests'; 50 and 58, the decision page in both modules, LookDecisionCaptureTests'.) The same test takes the
// before and the after; a state a build cannot reach is left out and named in the log. Made-up names and text only.

import XCTest

final class LookRestCaptureTests: XCTestCase {
    override func setUp() { continueAfterFailure = true }

    @MainActor func testCaptureTheManagerAndTheDecideList() async throws {
        guard let folder = ProcessInfo.processInfo.environment["MORNDO_LOOK_DIR"], !folder.isEmpty else {
            throw XCTSkip("Set TEST_RUNNER_MORNDO_LOOK_DIR to capture the Manager and the Decide list")
        }
        let capture = RestCapture(folder: URL(fileURLWithPath: folder), test: self)
        try await manager(capture, flag: "--hub-url", hub: try await Pool.fresh("gtm"), prefix: "")
        try await manager(capture, flag: "--hub-url-dev", hub: try await Pool.fresh("dev"), prefix: "dev-")
        try await decide(capture, hub: try await Pool.fresh("dev"))
        capture.finish()
    }

    @MainActor private func launch(_ flag: String, _ hub: URL, open place: String? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [flag, hub.absoluteString, "--window-size", "1360x860", "--reset-state", "--defaults-suite", "com.morndo.Morndo.look"]
            + (place.map { ["--open", $0] } ?? [])
        app.launch()
        app.activate()
        return app
    }

    /// The Manager from its sidebar row: at rest (development only; go-to-market's is 11-manager), then scrolled to its end.
    @MainActor private func manager(_ capture: RestCapture, flag: String, hub: URL, prefix: String) async throws {
        let app = launch(flag, hub)
        waitExists(app.el("brief.page"), timeout: 20)
        guard let row = capture.find(app, "sidebar.manager", for: prefix + "manager") else { app.terminate(); return }
        try await Task.sleep(for: .seconds(1.5))
        row.click()
        try await Task.sleep(for: .seconds(2))
        if !prefix.isEmpty { try await capture.take(app, prefix + "manager") }
        // Down until the last section stands clear of the composer at the foot, in steps, with the pointer over the page's
        // column (the content area's own middle may fall where a scroll does not reach the page).
        let asks = app.el("manager.asks")
        let title = app.el("manager.title")
        let window = app.windows.firstMatch
        let page = window.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: 0.4))
        let top = title.exists ? title.frame.minY : 0
        var scrolls = 0
        while scrolls < 40, !(asks.exists && asks.frame.maxY <= window.frame.maxY - 100) {
            page.scroll(byDeltaX: 0, deltaY: -230)
            scrolls += 1
        }
        for _ in 0..<4 { page.scroll(byDeltaX: 0, deltaY: -230) }
        print("look rest capture: \(prefix)manager scrolled \(scrolls) times, its title from \(top) to \(title.exists ? title.frame.minY : 0)")
        try await capture.take(app, prefix + "manager-end", settle: 1.5)
        app.terminate()
    }

    /// The development Decide list.
    @MainActor private func decide(_ capture: RestCapture, hub: URL) async throws {
        let app = launch("--hub-url-dev", hub, open: "decide")
        guard capture.find(app, "decide.page", for: "dev-decide", timeout: 20) != nil else { app.terminate(); return }
        try await Task.sleep(for: .seconds(2))
        try await capture.take(app, "dev-decide")
        app.terminate()
    }
}

/// Saves window screenshots, each state under its own number, and says which states it could not reach.
@MainActor
private final class RestCapture {
    static let numbers = ["manager-end": 16, "dev-manager": 17, "dev-decide": 18, "dev-manager-end": 19]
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
        print("look rest capture: \(count) states" + (skipped.isEmpty ? "" : "; not reached: " + skipped.joined(separator: ", ")))
    }
}
