// The Mac app signs in (sign-in part B), against the stand-in's auth mode (apps/mac/scripts/standin-auth.mjs): sign in
// through the debug hook that hands the app the page's callback without the system sheet, signed out when the hub
// revokes the session, a step-up and then the retried command, and Sign out from Settings. Each run keeps its token
// under a Keychain service of its own and ends signed out, so nothing stays behind. Made-up names only.

import Foundation
import XCTest

/// A stand-in in auth mode, with its test controls (`/__auth/revoke`, `/__auth/step-up-next`, `/__auth/log`). On the
/// main actor, as the tests that use it are.
@MainActor
struct AuthStandin {
    let helper: Helper

    var url: URL { helper.url }

    /// How the window names this hub: its host and port.
    var name: String { "\(url.host() ?? ""):\(url.port ?? 0)" }

    /// A fresh stand-in, stopped when `test` ends, passed or failed: an async test that fails stops where it failed and
    /// runs none of its defers, but XCTest runs the teardown blocks.
    static func start(module: String = "gtm", for test: XCTestCase) throws -> AuthStandin {
        let helper = try Helper(script: "standin-auth.mjs", arguments: [
            Helper.root.appending(path: "apps/cockpit-standin/src/main.ts").path, "--module", module,
        ])
        let stopper = Stopper(helper)
        test.addTeardownBlock { stopper.stop() }
        return AuthStandin(helper: helper)
    }

    func control(_ name: String) async throws {
        var request = URLRequest(url: url.appending(path: "__auth/\(name)"))
        request.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw StandinError.http((response as? HTTPURLResponse)?.statusCode ?? 0, name) }
    }

    func log() async throws -> [String: Any] {
        let (data, _) = try await URLSession.shared.data(from: url.appending(path: "__auth/log"))
        return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    func stop() { helper.stop() }
}

/// Stops a helper from a teardown block; `Process.terminate()` may be sent from any thread.
private final class Stopper: @unchecked Sendable {
    private let helper: Helper
    init(_ helper: Helper) { self.helper = helper }
    func stop() { helper.stop() }
}

final class SignInUITests: XCTestCase {
    /// This run's own Keychain service: the app's items, and another run's, are never touched.
    private let service = "com.morndo.Morndo.ui-tests.\(UUID().uuidString)"

    override func setUp() { continueAfterFailure = false }

    @MainActor private func launch(_ standin: AuthStandin) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [
            "--hub-url", standin.url.absoluteString, "--window-size", "1440x900", "--reset-state",
            "--defaults-suite", "com.morndo.Morndo.ui-tests", "--keychain-service", service,
            "--auth-sheet-hook", "--device-name", "Fixture Mac",
        ]
        app.launch()
        return app
    }

    /// The signed-out state, then Sign in through the hook, until the hub's pages show.
    @MainActor private func signIn(_ app: XCUIApplication, _ standin: AuthStandin) {
        waitExists(app.el("signin.page"), timeout: 20)
        waitText(app.el("signin.hub"), contains: standin.name)
        app.el("signin.button").click()
        waitExists(app.el("sidebar.settings"), timeout: 20)
        XCTAssertFalse(app.el("signin.page").exists)
    }

    /// Polls the stand-in's log until the condition holds.
    @MainActor private func logWhen(_ standin: AuthStandin, timeout: TimeInterval = 10, _ holds: ([String: Any]) -> Bool) async throws -> [String: Any] {
        let deadline = Date().addingTimeInterval(timeout)
        var log = try await standin.log()
        while !holds(log), Date() < deadline {
            try await Task.sleep(for: .milliseconds(200))
            log = try await standin.log()
        }
        return log
    }

    @MainActor func testSigningInThroughTheHookOpensTheHub() async throws {
        let standin = try AuthStandin.start(for: self)
        let app = launch(standin)
        waitExists(app.el("signin.page"), timeout: 20)
        XCTAssertFalse(app.el("signin.line").exists, "never signed in here: the address and Sign in, no line")
        signIn(app, standin)
        let log = try await standin.log()
        XCTAssertEqual(log["exchanges"] as? Int, 1, "one exchange of the page's code")
        let pairs = log["pairs"] as? [[String: Any]] ?? []
        XCTAssertEqual(pairs.count, 1)
        XCTAssertEqual(pairs.first?["device"] as? String, "Fixture Mac", "the page carries this Mac's name")
        XCTAssertNotNil(pairs.first?["install"] as? String, "and this install's id")
        // Ends signed out, so the Keychain keeps nothing of this run.
        try await standin.control("revoke")
        waitExists(app.el("signin.page"), timeout: 20)
    }

    @MainActor func testARevokedSessionSignsOutWithItsLineAndOpensNoSheet() async throws {
        let standin = try AuthStandin.start(for: self)
        let app = launch(standin)
        signIn(app, standin)
        try await standin.control("revoke")
        waitExists(app.el("signin.page"), timeout: 20)
        waitText(app.el("signin.line"), contains: "You were signed out of \(standin.name).")
        try await Task.sleep(for: .seconds(2))
        let log = try await standin.log()
        XCTAssertEqual((log["pairs"] as? [Any])?.count, 1, "no second sheet opened on its own")
        XCTAssertTrue(app.el("signin.page").exists, "and the window stays signed out: no reconnect")
    }

    @MainActor func testAStepUpThenTheCommandIsSentAgainWithItsOwnKey() async throws {
        let standin = try AuthStandin.start(for: self)
        let app = launch(standin)
        signIn(app, standin)
        app.el("sidebar.settings").click()
        waitExists(app.el("settings.page"))
        try await standin.control("step-up-next")
        app.el("settings.briefs.Twice").click()
        let log = try await logWhen(standin) { log in
            let commands = log["commands"] as? [[String: Any]] ?? []
            return commands.contains { $0["status"] as? Int == 200 } && (log["stepUps"] as? Int ?? 0) >= 1
        }
        let commands = log["commands"] as? [[String: Any]] ?? []
        let refused = try XCTUnwrap(commands.first { $0["status"] as? Int == 403 }, "the command was asked for a step-up")
        let key = try XCTUnwrap(refused["key"] as? String)
        let same = commands.filter { $0["key"] as? String == key }
        XCTAssertEqual(same.map { $0["status"] as? Int }, [403, 200], "sent once more after the step-up, with its own key")
        XCTAssertEqual(log["stepUps"] as? Int, 1)
        XCTAssertFalse(app.el("signin.page").exists, "still signed in")
        try await standin.control("revoke")
        waitExists(app.el("signin.page"), timeout: 20)
    }

    @MainActor func testSignOutFromSettings() async throws {
        let standin = try AuthStandin.start(for: self)
        let app = launch(standin)
        signIn(app, standin)
        app.el("sidebar.settings").click()
        waitExists(app.el("settings.page"))
        let row = app.el("settings.signedin")
        waitExists(row)
        waitText(row, contains: "Signed in to \(standin.name) on this Mac")
        app.el("settings.signout").click()
        waitExists(app.el("signin.page"), timeout: 20)
        waitText(app.el("signin.line"), contains: "You signed out of \(standin.name) on this Mac.")
        let log = try await logWhen(standin) { ($0["signOuts"] as? Int ?? 0) >= 1 }
        XCTAssertEqual(log["signOuts"] as? Int, 1, "the hub was told")
    }
}
