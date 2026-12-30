import AppKit
import XCTest

final class SingleMainWindowTests: XCTestCase {
    private let bundleIdentifier = "com.morndo.Morndo"

    override func setUp() { continueAfterFailure = false }

    @MainActor func testLinksAndDockReopenReuseTheMainWindow() async throws {
        // The app under test and the XCTest runner are siblings in the build products.
        let bundle = Bundle.main.bundleURL.deletingLastPathComponent().appendingPathComponent("Morndo.app", isDirectory: true)
            .resolvingSymlinksInPath()
        _ = try XCTUnwrap(Bundle(url: bundle).flatMap { $0.bundleIdentifier == bundleIdentifier ? $0 : nil },
                          "The built Morndo bundle must be beside the test runner")
        // Other installations are exempt by PID. Only this build's copies can be stopped.
        let otherInstallations = Set(runningCopies().filter { !isFromBuild($0, bundle: bundle) }.map(\.processIdentifier))
        stopBuildCopies(at: bundle)
        waitUntil("Earlier copies from this build have quit") {
            !self.runningCopies().contains { self.isFromBuild($0, bundle: bundle) }
        }

        let hub = try await Pool.fresh()
        let app = XCUIApplication(url: bundle)
        app.launchArguments = ["--hub-url", hub.absoluteString, "--window-size", "1440x900", "--reset-state",
                               "--defaults-suite", "com.morndo.Morndo.ui-tests"]
        defer { stopBuildCopies(at: bundle) }
        app.launch()
        waitExists(app.el("brief.page"))
        let running = try XCTUnwrap(runningCopies().first { isFromBuild($0, bundle: bundle) })
        let pid = running.processIdentifier
        assertSingleCopy(pid, excluding: otherInstallations)

        try await openLink("morndo://decide", in: bundle, pid: pid)
        waitExists(app.el("decide.page"))
        XCTAssertEqual(app.windows.count, 1)
        assertSingleCopy(pid, excluding: otherInstallations)

        app.typeKey("w", modifierFlags: .command)
        XCTAssertTrue(app.windows.firstMatch.waitForNonExistence(timeout: 5))
        let finderURL = try XCTUnwrap(NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.finder"))
        let finder = try await NSWorkspace.shared.openApplication(at: finderURL, configuration: activation())
        waitUntil("Finder is in front before the link arrives") {
            NSWorkspace.shared.frontmostApplication?.processIdentifier == finder.processIdentifier
        }

        try await openLink("morndo://decision/d1", in: bundle, pid: pid)
        waitExists(app.el("decision.page"))
        XCTAssertEqual(app.windows.count, 1)
        waitUntil("A link brings the same Morndo process to the front") {
            NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
        }
        assertSingleCopy(pid, excluding: otherInstallations)

        app.typeKey("w", modifierFlags: .command)
        XCTAssertTrue(app.windows.firstMatch.waitForNonExistence(timeout: 5))
        let reopened = try await NSWorkspace.shared.openApplication(at: bundle, configuration: activation())
        XCTAssertEqual(reopened.processIdentifier, pid)
        waitExists(app.el("decision.page"))
        XCTAssertEqual(app.windows.count, 1)
        assertSingleCopy(pid, excluding: otherInstallations)
    }

    @MainActor private func openLink(_ link: String, in bundle: URL, pid: pid_t,
                                     file: StaticString = #filePath, line: UInt = #line) async throws {
        let url = try XCTUnwrap(URL(string: link), file: file, line: line)
        // XCUIApplication.open launches a new process. Send the URL through Launch Services.
        let receiver = try await NSWorkspace.shared.open([url], withApplicationAt: bundle, configuration: activation())
        XCTAssertEqual(receiver.processIdentifier, pid, "The running app receives \(link)", file: file, line: line)
    }

    @MainActor private func activation() -> NSWorkspace.OpenConfiguration {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        configuration.createsNewApplicationInstance = false
        configuration.allowsRunningApplicationSubstitution = false
        return configuration
    }

    private func runningCopies() -> [NSRunningApplication] {
        NSRunningApplication.runningApplications(withBundleIdentifier: bundleIdentifier)
    }

    private func isFromBuild(_ app: NSRunningApplication, bundle: URL) -> Bool {
        app.bundleURL?.resolvingSymlinksInPath().path == bundle.path
    }

    private func stopBuildCopies(at bundle: URL) {
        for app in runningCopies() where isFromBuild(app, bundle: bundle) {
            _ = app.forceTerminate()
        }
    }

    private func assertSingleCopy(_ pid: pid_t, excluding otherInstallations: Set<pid_t>,
                                  file: StaticString = #filePath, line: UInt = #line) {
        let pids = Set(runningCopies().map(\.processIdentifier)).subtracting(otherInstallations)
        XCTAssertEqual(pids, [pid], "Only the Morndo process under test is running", file: file, line: line)
    }

    @MainActor private func waitUntil(_ message: String, file: StaticString = #filePath, line: UInt = #line,
                                     _ condition: @escaping @MainActor () -> Bool) {
        let predicate = NSPredicate { _, _ in MainActor.assumeIsolated { condition() } }
        let expectation = XCTNSPredicateExpectation(predicate: predicate, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [expectation], timeout: 5), .completed, message, file: file, line: line)
    }
}
