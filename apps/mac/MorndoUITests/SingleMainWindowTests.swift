import AppKit
import XCTest

final class SingleMainWindowTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor func testLinksAndDockReopenReuseTheMainWindow() async throws {
        let app = launchApp(gtm: try await Pool.fresh())
        defer { app.terminate() }
        waitExists(app.el("brief.page"))
        let running = try XCTUnwrap(NSWorkspace.shared.frontmostApplication)
        XCTAssertEqual(running.bundleIdentifier, "com.morndo.Morndo")
        let bundle = try XCTUnwrap(running.bundleURL)

        app.open(try XCTUnwrap(URL(string: "morndo://decide")))
        waitExists(app.el("decide.page"))
        XCTAssertEqual(app.windows.count, 1)

        app.typeKey("w", modifierFlags: .command)
        XCTAssertTrue(app.windows.firstMatch.waitForNonExistence(timeout: 5))
        app.open(try XCTUnwrap(URL(string: "morndo://decision/d1")))
        waitExists(app.el("decision.page"))
        XCTAssertEqual(app.windows.count, 1)
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 5), "a link brings the app to the front")

        app.typeKey("w", modifierFlags: .command)
        XCTAssertTrue(app.windows.firstMatch.waitForNonExistence(timeout: 5))
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        configuration.createsNewApplicationInstance = false
        let reopened = try await NSWorkspace.shared.openApplication(at: bundle, configuration: configuration)
        XCTAssertEqual(reopened.processIdentifier, running.processIdentifier)
        waitExists(app.el("decision.page"))
        XCTAssertEqual(app.windows.count, 1)
    }
}
