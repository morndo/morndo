// The Mac app against a stand-in whose identity changes (S8a, H50-H52), through the debug sheet hook: the hub's key is
// kept at the first sign-in, and a hub that shows another one stops the window before the token goes out. The link
// sign-in with a phone (S8b) adds its own tests to this file. Each run uses Keychain services of its own. Made-up names
// only.

import Foundation
import XCTest

final class SignInLinkTests: XCTestCase {
    /// This run's own Keychain service: the app's items, and another run's, are never touched. The pin is kept under
    /// this name plus ".pin".
    private let service = "com.morndo.Morndo.ui-tests.\(UUID().uuidString)"

    override func setUp() { continueAfterFailure = false }

    /// The hubs this test launched the app against, for the Keychain clean-up at its end.
    private var hubs: [URL] = []

    /// Nothing stays behind: the token and the hub's identity pin are removed through the app's own Keychain code.
    @MainActor override func tearDown() async throws {
        quitTheApp()
        forgetKeychain(service: service, hubs: hubs)
    }

    @MainActor private func app(for standin: AuthStandin, reset: Bool) -> XCUIApplication {
        if !hubs.contains(standin.url) { hubs.append(standin.url) }
        let app = XCUIApplication()
        app.launchArguments = [
            "--hub-url", standin.url.absoluteString, "--window-size", "1440x900",
            "--defaults-suite", "com.morndo.Morndo.ui-tests", "--keychain-service", service,
            "--auth-sheet-hook", "--device-name", "Fixture Mac",
        ] + (reset ? ["--reset-state"] : [])
        return app
    }

    /// The fingerprint the stand-in proves now, in the console's form (groups of four): its own `GET /identity`, asked
    /// as the core asks, with a nonce of sixteen random bytes.
    @MainActor private func fingerprint(of standin: AuthStandin) async throws -> String {
        let nonce = Data((0..<16).map { _ in UInt8.random(in: 0...255) }).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        var page = URLComponents(url: standin.url.appending(path: "api/cockpit/identity"), resolvingAgainstBaseURL: false)!
        page.queryItems = [URLQueryItem(name: "nonce", value: nonce)]
        let (data, _) = try await URLSession.shared.data(from: page.url!)
        let hex = try XCTUnwrap((try JSONSerialization.jsonObject(with: data) as? [String: Any])?["fingerprint"] as? String)
        return stride(from: 0, to: hex.count, by: 4).map { hex[hex.index(hex.startIndex, offsetBy: $0)..<hex.index(hex.startIndex, offsetBy: min($0 + 4, hex.count))] }
            .joined(separator: " ")
    }

    /// Signs in through the hook, quits, lets the hub change its identity key, and starts the app again: the window
    /// stops on the page with both fingerprints, and the stand-in counts no request that carried the token after the change.
    @MainActor func testAHubWhoseIdentityChangedStopsBeforeTheTokenIsSent() async throws {
        let standin = try AuthStandin.start(for: self)
        let pinned = try await fingerprint(of: standin)
        let app = app(for: standin, reset: true)
        app.launchInForeground()
        waitExists(app.el("signin.page"), timeout: 20)
        app.el("signin.button").click()
        waitExists(app.el("sidebar.settings"), timeout: 20)
        // The key the hub proved at this first sign-in is shown in Settings, in the console's form.
        app.el("sidebar.settings").click()
        waitExists(app.el("settings.page"))
        waitText(app.el("settings.pin"), contains: pinned)
        app.terminate()
        _ = app.wait(for: .notRunning, timeout: 10)

        // The count is read once the app is gone: nothing after it can be the first app's.
        let sent = try await standin.log()["bearerRequests"] as? Int ?? -1
        XCTAssertGreaterThan(sent, 0, "the signed-in window sent its token to the hub")
        try await standin.control("identity-change")
        let presented = try await fingerprint(of: standin)
        XCTAssertNotEqual(presented, pinned, "the stand-in now proves another key")

        // Started again, with the token and the pin kept from before.
        let again = self.app(for: standin, reset: false)
        again.launchInForeground()
        waitExists(again.el("signin.page"), timeout: 20)
        waitText(again.el("signin.identity.pinned"), contains: pinned)
        waitText(again.el("signin.identity.presented"), contains: presented)
        XCTAssertTrue(again.el("signin.tryagain").exists, "until the phone path exists (S8b), the stop offers Try again")
        // Sign in with your phone: S8b adds it, and its assert, here.
        XCTAssertFalse(again.el("sidebar.settings").exists, "no page of the hub shows")
        try await Task.sleep(for: .seconds(2))
        let log = try await standin.log()
        XCTAssertEqual(log["bearerRequests"] as? Int, sent, "no request carrying the token after the change")
        XCTAssertEqual((log["pairs"] as? [Any])?.count, 1, "no second sheet registered or opened")
    }
}
