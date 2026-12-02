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
        XCTAssertTrue(again.el("signin.tryagain").exists, "the stop offers Try again")
        XCTAssertTrue(again.el("signin.phone").exists, "and Sign in with your phone, the one way to vouch for the new key")
        XCTAssertFalse(again.el("signin.button").exists, "and no sheet for a hub that did not show its key")
        XCTAssertFalse(again.el("sidebar.settings").exists, "no page of the hub shows")
        try await Task.sleep(for: .seconds(2))
        let log = try await standin.log()
        XCTAssertEqual(log["bearerRequests"] as? Int, sent, "no request carrying the token after the change")
        XCTAssertEqual((log["pairs"] as? [Any])?.count, 1, "no second sheet registered or opened")
    }

    /// The Mac shows a QR and a code; the person's other device approves it (the stand-in's `/__auth/link-approve`, with
    /// the key `k` the QR carries in its fragment, as the accessibility value of the QR gives it), and the Mac is signed
    /// in, with the key the other device vouched for kept as its pin.
    @MainActor func testSignInWithAPhoneShowsAQRAndACodeAndSignsIn() async throws {
        let standin = try AuthStandin.start(for: self)
        let shown = try await fingerprint(of: standin)
        let app = app(for: standin, reset: true)
        app.launchInForeground()
        waitExists(app.el("signin.page"), timeout: 20)
        app.el("signin.phone").click()
        waitExists(app.el("signin.link.sheet"), timeout: 20)
        waitText(app.el("signin.link.code"), contains: "135790")
        let qr = app.el("signin.link.qr")
        waitExists(qr)
        let address = try XCTUnwrap(qr.value as? String, "the QR's accessibility value is the address it draws")
        let hubAddress = standin.url.absoluteString.hasSuffix("/") ? String(standin.url.absoluteString.dropLast()) : standin.url.absoluteString
        XCTAssertTrue(address.hasPrefix(hubAddress + "/"), "the address is the hub's own page: \(address)")
        let fragment = try XCTUnwrap(address.split(separator: "#", maxSplits: 1).dropFirst().first.map(String.init), "a fragment: \(address)")
        let key = try XCTUnwrap(fragment.split(separator: "&").first { $0.hasPrefix("k=") }.map { String($0.dropFirst(2)) }, "the key rides in the fragment")
        XCTAssertGreaterThanOrEqual(key.count, 22)
        XCTAssertFalse(app.el("sidebar.settings").exists, "nothing signed in before the approval")

        var approval = URLRequest(url: standin.url.appending(path: "__auth/link-approve"))
        approval.httpMethod = "POST"
        approval.setValue("application/json", forHTTPHeaderField: "Content-Type")
        approval.httpBody = try JSONSerialization.data(withJSONObject: ["k": key])
        let (_, response) = try await URLSession.shared.data(for: approval)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)

        waitExists(app.el("sidebar.settings"), timeout: 20)
        XCTAssertFalse(app.el("signin.link.sheet").exists, "the sheet is gone once signed in")
        app.el("sidebar.settings").click()
        waitExists(app.el("settings.page"))
        waitText(app.el("settings.pin"), contains: shown)
        let log = try await standin.log()
        XCTAssertGreaterThan(log["bearerRequests"] as? Int ?? 0, 0, "the first request with the token went out")
    }

    /// The other device refuses: the sheet goes, the page says so, and nothing is stored or sent with a token.
    @MainActor func testWhenThePhoneDeniesTheMacSaysSoAndKeepsNothing() async throws {
        let standin = try AuthStandin.start(for: self)
        let app = app(for: standin, reset: true)
        app.launchInForeground()
        waitExists(app.el("signin.page"), timeout: 20)
        app.el("signin.phone").click()
        waitExists(app.el("signin.link.sheet"), timeout: 20)
        try await standin.control("link-deny")
        waitGone(app.el("signin.link.sheet"), timeout: 15)
        waitText(app.el("signin.line"), contains: "did not approve")
        XCTAssertFalse(app.el("sidebar.settings").exists, "not signed in")
        let attachment = XCTAttachment(screenshot: app.windows.firstMatch.screenshot())
        attachment.name = "phone denied"
        attachment.lifetime = .keepAlways
        add(attachment)
        app.terminate()
        _ = app.wait(for: .notRunning, timeout: 10)
        let log = try await standin.log()
        XCTAssertEqual(log["bearerRequests"] as? Int, 0, "no request carried a token")
        // Started again with nothing reset: still no token, so the sign-in page.
        let again = self.app(for: standin, reset: false)
        again.launchInForeground()
        waitExists(again.el("signin.page"), timeout: 20)
        XCTAssertFalse(again.el("sidebar.settings").exists, "nothing was stored")
    }
}
