// The Mac app signs in (sign-in part B), against the stand-in's auth mode (apps/mac/scripts/standin-auth.mjs): sign in
// through the debug hook that hands the app the page's callback without the system sheet, signed out when the hub
// revokes the session, a step-up and then the retried command, and Sign out from Settings. Each run keeps its token
// under Keychain services of its own (the token's and the pin's) and removes them at its end through the app's own code, so
// nothing stays behind. Made-up names only.

import CryptoKit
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

    /// The hubs this test launched the app against, for the Keychain clean-up at its end.
    private var hubs: [URL] = []

    override func setUp() { continueAfterFailure = false }

    /// Nothing stays behind: the token, an owed sign-out and the hub's identity pin are removed through the app's own code.
    @MainActor override func tearDown() async throws {
        quitTheApp()
        forgetKeychain(service: service, hubs: hubs)
    }

    @MainActor private func launch(_ standin: AuthStandin) -> XCUIApplication { launch(url: standin.url) }

    @MainActor private func launch(url: URL) -> XCUIApplication {
        if !hubs.contains(url) { hubs.append(url) }
        let app = XCUIApplication()
        app.launchArguments = [
            "--hub-url", url.absoluteString, "--window-size", "1440x900", "--reset-state",
            "--defaults-suite", "com.morndo.Morndo.ui-tests", "--keychain-service", service,
            "--auth-sheet-hook", "--device-name", "Fixture Mac",
        ]
        app.launch()
        return app
    }

    /// The signed-out state, then Sign in through the hook, until the hub's pages show.
    @MainActor private func signIn(_ app: XCUIApplication, _ standin: AuthStandin) { signIn(app, name: standin.name) }

    @MainActor private func signIn(_ app: XCUIApplication, name: String) {
        waitExists(app.el("signin.page"), timeout: 20)
        waitText(app.el("signin.hub"), contains: name)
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

    /// A lane the hub's relay refuses a passkey check for, on a call nobody pressed: the terminal's size when it attaches.
    @MainActor func testALaneWaitsForAPasskeyCheckAndOpensNoSheetUntilItsButtonIsPressed() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true, auth: true)
        let name = "\(gtm.host() ?? ""):\(gtm.port ?? 0)"
        let laneId = try await Self.fileTerminalLane(on: gtm)
        let app = launch(url: gtm)
        signIn(app, name: name)
        func stepUps() async throws -> Int {
            let (data, _) = try await URLSession.shared.data(from: gtm.appending(path: "__auth/log"))
            return ((try JSONSerialization.jsonObject(with: data) as? [String: Any])?["stepUps"] as? Int) ?? -1
        }
        func control(_ name: String) async throws {
            var request = URLRequest(url: gtm.appending(path: "__auth/\(name)"))
            request.httpMethod = "POST"
            _ = try await URLSession.shared.data(for: request)
        }
        // The hub wants a passkey from here on, for anything that acts on a session, the terminal's size included.
        try await control("step-up-next")
        let row = app.el("sidebar.lane.\(laneId)")
        if !row.waitForExistence(timeout: 4) { app.el("sidebar.group.content").click() }
        waitExists(row)
        row.click()
        waitExists(app.el("lane.page"))
        waitExists(app.el("lane.stepup"), timeout: 15)
        try await Task.sleep(for: .seconds(2))
        let before = try await stepUps()
        XCTAssertEqual(before, 0, "the sheet did not open for a call nobody pressed")
        XCTAssertFalse(app.el("signin.page").exists, "and the Mac is still signed in")
        app.el("lane.stepup.confirm").click()
        waitGone(app.el("lane.stepup"), timeout: 15)
        let after = try await stepUps()
        XCTAssertEqual(after, 1, "the button opened the check once")
        try await control("revoke")
        waitExists(app.el("signin.page"), timeout: 20)
    }

    /// The address field says why a plain http address beyond this Mac cannot sign in, and not for one on this Mac.
    @MainActor func testTheAddressFieldSaysWhyAPlainHttpAddressIsNotSecure() async throws {
        let standin = try AuthStandin.start(for: self)
        let app = launch(standin)
        waitExists(app.el("signin.page"), timeout: 20)
        app.el("signin.address").click()
        // The sheet's own identifier covers its children in the accessibility tree, so they are found by kind and words.
        let sheet = app.sheets.firstMatch
        waitExists(sheet)
        let field = sheet.textFields.firstMatch
        waitExists(field)
        let warning = sheet.staticTexts["This hub's address is not secure. Use its https address."]
        XCTAssertFalse(warning.exists, "the stand-in's own address is on this Mac")
        field.click()
        field.typeKey("a", modifierFlags: .command)
        field.typeText("http://hub.example.test")
        waitExists(warning)
        field.typeKey("a", modifierFlags: .command)
        field.typeText("https://hub.example.test")
        waitGone(warning)
    }

    /// A terminal lane filed on a stand-in in auth mode: this test's own sign-in (the registered sheet, the stand-in's known code, the S256
    /// verifier) gets a token, and the lane is filed with it.
    private static func fileTerminalLane(on hub: URL) async throws -> String {
        let verifier = "fixture-verifier-for-the-lane-0123456789abcdef"
        let challenge = Data(SHA256.hash(data: Data(verifier.utf8))).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        // The sheet is registered first, as the app does (no token, no Origin); its page carries only the flow.
        let sheet = try await Self.post(hub.appending(path: "api/cockpit/auth/sheet"), body: [
            "codeChallenge": challenge, "codeChallengeMethod": "S256", "state": "fixture-state-direct", "deviceName": "Direct Fixture",
        ], bearer: nil)
        let page = try XCTUnwrap((sheet["url"] as? String).flatMap(URL.init(string:)), "the hub registered the sheet")
        // The page answers a redirect to the app's scheme: read it, never follow it.
        _ = try await URLSession(configuration: .ephemeral, delegate: NoRedirect(), delegateQueue: nil).data(from: page)
        let token = try await Self.post(hub.appending(path: "api/cockpit/auth/token"), body: [
            "code": "standin-test-code", "codeVerifier": verifier, "deviceName": "Direct Fixture",
        ], bearer: nil)["token"] as? String ?? ""
        XCTAssertFalse(token.isEmpty, "the direct sign-in gave a token")
        let filed = try await Self.post(hub.appending(path: "api/cockpit/actions"), body: [
            "type": "lane.file", "text": "A shell for checks", "topicId": "content", "engine": "pty",
        ], bearer: token)
        return filed["laneId"] as? String ?? ""
    }

    private static func post(_ url: URL, body: [String: Any], bearer: String?) async throws -> [String: Any] {
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.setValue(UUID().uuidString, forHTTPHeaderField: "idempotency-key")
        if let bearer { request.setValue("Bearer \(bearer)", forHTTPHeaderField: "authorization") }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, _) = try await URLSession.shared.data(for: request)
        return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }
}

/// Keeps a session from following a redirect (to the app's own scheme).
private final class NoRedirect: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? { nil }
}
