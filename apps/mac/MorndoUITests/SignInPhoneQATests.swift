// Hand QA of the sign-in with a phone (S8b), kept as real tests: each step takes a screenshot of Morndo's own window
// (kept always, as an attachment) and asserts what it shows. Against the stand-in in auth mode, through the debug sheet hook.
// Made-up names only.

import Foundation
import XCTest

final class SignInPhoneQATests: XCTestCase {
    private let service = "com.morndo.Morndo.ui-tests.\(UUID().uuidString)"
    private var hubs: [URL] = []

    override func setUp() { continueAfterFailure = false }

    @MainActor override func tearDown() async throws {
        quitTheApp()
        forgetKeychain(service: service, hubs: hubs)
    }

    @MainActor private func app(for standin: AuthStandin, reset: Bool, size: String = "1440x900") -> XCUIApplication {
        if !hubs.contains(standin.url) { hubs.append(standin.url) }
        let app = XCUIApplication()
        app.launchArguments = [
            "--hub-url", standin.url.absoluteString, "--window-size", size,
            "--defaults-suite", "com.morndo.Morndo.ui-tests", "--keychain-service", service,
            "--auth-sheet-hook", "--device-name", "Fixture Mac",
        ] + (reset ? ["--reset-state"] : [])
        return app
    }

    /// The window as it is, kept with the run.
    @MainActor private func shoot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.windows.firstMatch.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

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

    /// The address the QR draws (its accessibility value), and the key its fragment carries.
    @MainActor private func qr(_ app: XCUIApplication) throws -> (address: String, key: String, request: String) {
        let element = app.el("signin.link.qr")
        waitExists(element)
        let address = try XCTUnwrap(element.value as? String)
        let fragment = try XCTUnwrap(address.split(separator: "#", maxSplits: 1).dropFirst().first.map(String.init))
        let parts = fragment.split(separator: "&").map(String.init)
        let key = try XCTUnwrap(parts.first { $0.hasPrefix("k=") }.map { String($0.dropFirst(2)) })
        let request = try XCTUnwrap(parts.first { $0.hasPrefix("r=") }.map { String($0.dropFirst(2)) })
        return (address, key, request)
    }

    /// The person's other device approves the newest request: with the key (it vouches), or without (it vouches for nothing).
    @MainActor private func approve(_ standin: AuthStandin, key: String?) async throws {
        var request = URLRequest(url: standin.url.appending(path: "__auth/link-approve"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: key.map { ["k": $0] } ?? [:])
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
    }

    /// The element sits inside the window, whole.
    @MainActor private func assertInside(_ element: XCUIElement, _ window: XCUIElement, _ what: String) {
        XCTAssertTrue(window.frame.insetBy(dx: -1, dy: -1).contains(element.frame), "\(what) is whole inside the window: \(element.frame) in \(window.frame)")
    }

    // MARK: Steps

    /// The plain page offers the phone; the sheet shows the QR and the code, centred and readable; the approval signs in.
    @MainActor func testThePageTheSheetAndTheApproval() async throws {
        let standin = try AuthStandin.start(for: self)
        let app = app(for: standin, reset: true)
        app.launchInForeground()
        waitExists(app.el("signin.page"), timeout: 20)
        waitExists(app.el("signin.phone"))
        XCTAssertEqual(app.el("signin.phone").label, "Sign in with your phone")
        XCTAssertTrue(app.el("signin.button").exists)
        shoot(app, "1 sign-in page")

        app.el("signin.phone").click()
        waitExists(app.el("signin.link.sheet"), timeout: 20)
        waitText(app.el("signin.link.code"), contains: "135790")
        let (_, key, _) = try qr(app)
        let window = app.windows.firstMatch
        let sheet = app.el("signin.link.sheet")
        assertInside(sheet, window, "the sheet")
        assertInside(app.el("signin.link.code"), sheet, "the code")
        XCTAssertEqual(sheet.frame.midX, window.frame.midX, accuracy: 40, "the sheet is centred")
        waitText(app.el("signin.link.words"), contains: "same six digits")
        XCTAssertFalse(app.el("signin.link.words").label.lowercased().contains("type"), "no second way")
        waitText(app.el("signin.link.nodevice"), contains: "passkey sign-in")
        shoot(app, "2 phone sheet, default size")

        try await approve(standin, key: key)
        waitExists(app.el("sidebar.settings"), timeout: 20)
        XCTAssertFalse(app.el("signin.link.sheet").exists)
        XCTAssertFalse(app.el("signin.page").exists)
        shoot(app, "3 signed in after the approval")
    }

    @MainActor func testTheSheetAtTheSmallestWindow() async throws {
        let standin = try AuthStandin.start(for: self)
        let app = app(for: standin, reset: true, size: "860x560")
        app.launchInForeground()
        waitExists(app.el("signin.page"), timeout: 20)
        shoot(app, "4a sign-in page, smallest window")
        app.el("signin.phone").click()
        waitExists(app.el("signin.link.sheet"), timeout: 20)
        waitText(app.el("signin.link.code"), contains: "135790")
        let window = app.windows.firstMatch
        let sheet = app.el("signin.link.sheet")
        assertInside(sheet, window, "the sheet")
        assertInside(app.el("signin.link.code"), sheet, "the code")
        XCTAssertTrue(app.el("signin.link.close").isHittable, "Cancel can be pressed")
        XCTAssertEqual(sheet.frame.midX, window.frame.midX, accuracy: 40, "the sheet is centred")
        shoot(app, "4 phone sheet, smallest window")
    }

    /// Closing the sheet before the approval ends the request; the next sheet is a new request (the stand-in always says
    /// the same six digits, so the request id in the QR's address is what differs).
    @MainActor func testClosingTheSheetThenOpeningItAgainMakesANewRequest() async throws {
        let standin = try AuthStandin.start(for: self)
        let app = app(for: standin, reset: true)
        app.launchInForeground()
        waitExists(app.el("signin.page"), timeout: 20)
        app.el("signin.phone").click()
        waitExists(app.el("signin.link.sheet"), timeout: 20)
        let first = try qr(app)
        app.el("signin.link.close").click()
        waitGone(app.el("signin.link.sheet"))
        XCTAssertTrue(app.el("signin.page").exists)
        XCTAssertFalse(app.el("signin.line").exists, "closing is not a failure: no line")
        shoot(app, "5 sheet closed before the approval")
        // The old request ended: the stand-in has none waiting, so an approval now finds nothing.
        var late = URLRequest(url: standin.url.appending(path: "__auth/link-approve"))
        late.httpMethod = "POST"
        late.httpBody = try JSONSerialization.data(withJSONObject: ["k": first.key])
        let (_, response) = try await URLSession.shared.data(for: late)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 404, "no request is left waiting")

        app.el("signin.phone").click()
        waitExists(app.el("signin.link.sheet"), timeout: 20)
        var second = try qr(app)
        for _ in 0..<20 where second.request == first.request {
            try await Task.sleep(for: .milliseconds(250))
            second = try qr(app)
        }
        XCTAssertNotEqual(second.request, first.request, "a new request")
        XCTAssertNotEqual(second.key, first.key, "with a new key")
        waitText(app.el("signin.link.code"), contains: "135790")
        shoot(app, "6 sheet opened again: a new request")
    }

    /// The stop page: three buttons' worth of room; then a vouched sign-in replaces the pin and ends the stop.
    @MainActor func testTheStopPageOffersThePhoneAndAVouchedSignInEndsIt() async throws {
        let standin = try AuthStandin.start(for: self)
        let pinned = try await fingerprint(of: standin)
        let first = app(for: standin, reset: true)
        first.launchInForeground()
        waitExists(first.el("signin.page"), timeout: 20)
        first.el("signin.button").click()
        waitExists(first.el("sidebar.settings"), timeout: 20)
        first.terminate()
        _ = first.wait(for: .notRunning, timeout: 10)
        try await standin.control("identity-change")
        let presented = try await fingerprint(of: standin)

        for size in ["1440x900", "860x560"] {
            let again = self.app(for: standin, reset: false, size: size)
            again.launchInForeground()
            waitExists(again.el("signin.page"), timeout: 20)
            waitText(again.el("signin.identity.pinned"), contains: pinned)
            let window = again.windows.firstMatch
            for id in ["signin.tryagain", "signin.phone", "signin.hub", "signin.identity.pinned", "signin.identity.presented", "signin.line"] {
                XCTAssertTrue(again.el(id).exists, "\(id) is on the stop page")
                assertInside(again.el(id), window, id)
            }
            XCTAssertFalse(again.el("signin.button").exists)
            // The buttons sit side by side without overlapping.
            XCTAssertLessThanOrEqual(again.el("signin.tryagain").frame.maxX, again.el("signin.phone").frame.minX + 1, "Try again and the phone do not overlap")
            XCTAssertEqual(again.el("signin.phone").label, "Sign in with your phone")
            shoot(again, "7 stop page, \(size) (dark: the app has no light theme)")
            if size == "860x560" { again.terminate(); _ = again.wait(for: .notRunning, timeout: 10) }
        }

        let again = self.app(for: standin, reset: false)
        again.launchInForeground()
        waitExists(again.el("signin.page"), timeout: 20)
        waitText(again.el("signin.identity.presented"), contains: presented)
        again.el("signin.phone").click()
        waitExists(again.el("signin.link.sheet"), timeout: 20)
        XCTAssertTrue(again.el("signin.identity.pinned").exists, "the stop stays while the sheet waits")
        let (_, key, _) = try qr(again)
        shoot(again, "8 phone sheet over the stop")
        try await approve(standin, key: key)
        waitExists(again.el("sidebar.settings"), timeout: 20)
        XCTAssertFalse(again.el("signin.identity.pinned").exists, "the stop ended")
        again.el("sidebar.settings").click()
        waitExists(again.el("settings.page"))
        waitText(again.el("settings.pin"), contains: presented)
        shoot(again, "9 after the vouched sign-in: the pin is the new key")
    }

    /// An approval that vouches for nothing: the Mac does not sign in, and says why.
    @MainActor func testAnApprovalThatVouchesForNothingSaysWhy() async throws {
        let standin = try AuthStandin.start(for: self)
        let app = app(for: standin, reset: true)
        app.launchInForeground()
        waitExists(app.el("signin.page"), timeout: 20)
        app.el("signin.phone").click()
        waitExists(app.el("signin.link.sheet"), timeout: 20)
        _ = try qr(app)
        try await approve(standin, key: nil)
        waitExists(app.el("signin.line"), timeout: 20)
        waitText(app.el("signin.line"), contains: "did not vouch")
        XCTAssertFalse(app.el("signin.link.sheet").exists)
        XCTAssertFalse(app.el("sidebar.settings").exists, "not signed in")
        assertInside(app.el("signin.line"), app.windows.firstMatch, "the line")
        shoot(app, "10 a vouch the core refuses: the line")
    }

    /// The hub forgets the new token before its first request (the stand-in ends every session as fast as it is asked): the
    /// sign-in shows again with the plain sentence.
    @MainActor func testALapsedSignInSaysSoPlainly() async throws {
        let standin = try AuthStandin.start(for: self)
        let app = app(for: standin, reset: true)
        app.launchInForeground()
        waitExists(app.el("signin.page"), timeout: 20)
        app.el("signin.phone").click()
        waitExists(app.el("signin.link.sheet"), timeout: 20)
        let (_, key, _) = try qr(app)
        try await approve(standin, key: key)
        // Every session ends the moment it exists, until the Mac's first request has been refused.
        let deadline = Date().addingTimeInterval(8)
        while Date() < deadline, !app.el("signin.line").exists {
            try? await standin.control("revoke")
            try await Task.sleep(for: .milliseconds(5))
        }
        waitText(app.el("signin.line"), contains: "That sign-in lapsed before this Mac could use it. Sign in again.")
        XCTAssertTrue(app.el("signin.page").exists)
        shoot(app, "11 a lapsed sign-in")
    }
}
