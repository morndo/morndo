// Helpers for the Mac app's UI tests (locked with them; .keryx/runs/mac-foundation-app/PLAN.md lists the
// accessibility identifiers and launch arguments the app provides).
//
// Each test asks the stand-in pool (apps/mac/scripts/standin-pool.mjs, started by apps/mac/scripts/ui-test.sh) for a
// fresh cockpit stand-in, so no two tests share state, and launches the app against it with:
//   --hub-url <url>            the cockpit API of the go-to-market module (the stand-in plays the hub)
//   --hub-url-dev <url>        the same for the development module (the workspace menu switches between them)
//   --viewer <personId>        read and act as that person (the stand-in's ?as=); omitted for the owner
//   --window-size 1440x900     the window's content size
//   --reset-state              start without saved window, sidebar or chat state
//   --defaults-suite <name>    keep everything the app saves in that suite, window frames included, never in the app's
//                              own domain: a UI run on a person's Mac never touches their settings (A23)
//   --open <place>             open a place at launch, as a morndo:// link would: decision/<id>, lane/<id>, brief, decide

import AppKit
import Foundation
import XCTest

enum Pool {
    static var url: URL {
        guard let value = ProcessInfo.processInfo.environment["MORNDO_STANDIN_POOL"], let url = URL(string: value) else {
            fatalError("MORNDO_STANDIN_POOL is not set; run the UI tests with apps/mac/scripts/ui-test.sh")
        }
        return url
    }

    /// A fresh stand-in; with `sessions` it is connected to a session daemon whose agent CLI is the scripted one
    /// (scripts/fixtures/fake-claude.mjs), so lanes filed with an engine run in live sessions.
    static func fresh(_ module: String = "gtm", sessions: Bool = false, auth: Bool = false, manager: String? = nil, letters: Bool = false) async throws -> URL {
        var items = [URLQueryItem(name: "module", value: module)]
        if letters { items.append(URLQueryItem(name: "letters", value: "1")) }
        if sessions { items.append(URLQueryItem(name: "sessions", value: "1")) }
        if auth { items.append(URLQueryItem(name: "auth", value: "1")) }
        // The Manager as a session lane (needs sessions): its first message, which the scripted agent CLI acts on.
        if let manager { items.append(URLQueryItem(name: "manager", value: manager)) }
        var request = URLRequest(url: url.appending(path: "fresh").appending(queryItems: items))
        request.httpMethod = "POST"
        let (data, _) = try await URLSession.shared.data(for: request)
        let body = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard let value = body?["url"] as? String, let standin = URL(string: value) else { throw StandinError.noURL(String(decoding: data, as: UTF8.self)) }
        return standin
    }

    /// Freezes a stand-in for some seconds (SIGSTOP, then SIGCONT), as a hub does that stops answering.
    static func pause(_ standin: URL, seconds: Int) async throws {
        var request = URLRequest(url: url.appending(path: "pause").appending(queryItems: [
            URLQueryItem(name: "url", value: standin.absoluteString.hasSuffix("/") ? String(standin.absoluteString.dropLast()) : standin.absoluteString),
            URLQueryItem(name: "seconds", value: String(seconds)),
        ]))
        request.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw StandinError.http((response as? HTTPURLResponse)?.statusCode ?? 0, "pause refused") }
    }
}

enum StandinError: Error { case noURL(String), http(Int, String) }

/// Talks to a stand-in directly, as another client would: to read what the app should show, and to change state behind its back.
struct Standin {
    let base: URL

    func get(_ path: String, as viewer: String? = nil) async throws -> [String: Any] {
        var components = URLComponents(url: base.appending(path: "api/cockpit" + path), resolvingAgainstBaseURL: false)!
        if let viewer { components.queryItems = [URLQueryItem(name: "as", value: viewer)] }
        let (data, response) = try await URLSession.shared.data(from: components.url!)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else { throw StandinError.http(status, String(decoding: data, as: UTF8.self)) }
        return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    /// A view together with the hub's clock, which the hub sends as the HTTP Date header.
    func getWithClock(_ path: String, as viewer: String? = nil) async throws -> (body: [String: Any], hubNow: Date) {
        var components = URLComponents(url: base.appending(path: "api/cockpit" + path), resolvingAgainstBaseURL: false)!
        if let viewer { components.queryItems = [URLQueryItem(name: "as", value: viewer)] }
        let (data, response) = try await URLSession.shared.data(from: components.url!)
        let http = response as? HTTPURLResponse
        guard http?.statusCode == 200 else { throw StandinError.http(http?.statusCode ?? 0, String(decoding: data, as: UTF8.self)) }
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(identifier: "GMT")
        formatter.dateFormat = "EEE, dd MMM yyyy HH:mm:ss zzz"
        guard let header = http?.value(forHTTPHeaderField: "Date"), let hubNow = formatter.date(from: header) else { throw StandinError.noURL("no Date header") }
        return ((try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:], hubNow)
    }

    /// The stand-in's test control. Until this, transport answers `macTrusted: false`. It does not accept a transfer.
    /// The test control's DELETE: the node forgets the Mac, as `morndo-node keys forget-mac` does on the machine.
    func forgetMac() async throws {
        var request = URLRequest(url: base.appending(path: "__trust-mac"))
        request.httpMethod = "DELETE"
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else { throw StandinError.http(status, String(decoding: data, as: UTF8.self)) }
    }

    func trustMac() async throws {
        var request = URLRequest(url: base.appending(path: "__trust-mac"))
        request.httpMethod = "POST"
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else { throw StandinError.http(status, String(decoding: data, as: UTF8.self)) }
    }

    @discardableResult
    func act(_ command: [String: Any], as viewer: String? = nil) async throws -> [String: Any] {
        var components = URLComponents(url: base.appending(path: "api/cockpit/actions"), resolvingAgainstBaseURL: false)!
        if let viewer { components.queryItems = [URLQueryItem(name: "as", value: viewer)] }
        var request = URLRequest(url: components.url!)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        // Every command carries its own key, as the app's do: the hub refuses a comment command without one.
        request.setValue(UUID().uuidString, forHTTPHeaderField: "idempotency-key")
        request.httpBody = try JSONSerialization.data(withJSONObject: command)
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else { throw StandinError.http(status, String(decoding: data, as: UTF8.self)) }
        return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }
}

@MainActor
func launchApp(gtm: URL, dev: URL? = nil, viewer: String? = nil, open place: String? = nil,
               windowSize: String = "1440x900", environment: [String: String] = [:]) -> XCUIApplication {
    let app = XCUIApplication()
    var args = ["--hub-url", gtm.absoluteString, "--window-size", windowSize, "--reset-state", "--defaults-suite", "com.morndo.Morndo.ui-tests"]
    if let dev { args += ["--hub-url-dev", dev.absoluteString] }
    if let viewer { args += ["--viewer", viewer] }
    if let place { args += ["--open", place] }
    app.launchArguments = args
    app.launchEnvironment.merge(environment) { _, value in value }
    if ProcessInfo.processInfo.environment["MORNDO_UI_SOFTWARE_KEYS"] == "1",
       app.launchEnvironment["MORNDO_DEBUG_LETTERS"] == nil {
        app.launchEnvironment["MORNDO_DEBUG_LETTERS"] = "setup"
    }
    app.launchInForeground()
    return app
}

extension XCUIApplication {
    /// Launches the app (or opens a link with it, as a click on a morndo:// link does) and waits until a test can use it: the
    /// app is the foreground app, so the first click is not refused with "not foreground and does not allow background
    /// interaction", and its window exists and answers XCUITest. An instance the last test left running is quit first, so the
    /// new one is not racing it for the front (the log of a failed run showed each such launch terminating the last test's app
    /// and the new app's first click coming 1.5 seconds later). If the app is not in front after ten seconds it is activated
    /// once more; if it never gets there, or never shows a window, the test fails with a sentence saying what it waited for.
    @MainActor func launchInForeground(opening link: URL? = nil, file: StaticString = #filePath, line: UInt = #line) {
        if state != .notRunning {
            terminate()
            _ = wait(for: .notRunning, timeout: 10)
        }
        if let link { open(link) } else { launch() }
        if !wait(for: .runningForeground, timeout: 10) {
            activate()
            if !wait(for: .runningForeground, timeout: 10) {
                XCTFail("The app was launched and activated again, and twenty seconds later it is still \(stateName), not in the foreground, so no test can click it.", file: file, line: line)
                return
            }
        }
        if !windows.firstMatch.waitForExistence(timeout: 20) {
            XCTFail("The app is in the foreground, but its window did not appear and answer XCUITest within twenty seconds (the app is \(stateName)).", file: file, line: line)
        }
    }

    private var stateName: String {
        switch state {
        case .notRunning: "not running"
        case .runningBackground: "running in the background"
        case .runningForeground: "running in the foreground"
        default: "in an unknown state"
        }
    }
}

/// Quits the app a test left running, so the next test's launch does not start by terminating it (call from `tearDown`).
@MainActor func quitTheApp() { XCUIApplication().terminate() }

/// A test that measures an animation has nothing to measure where the system reduces motion (the app then opens a panel at
/// once, as it should). Decided from the system's own option when the test runs; never passes silently.
@MainActor func skipWhenTheSystemReducesMotion() throws {
    if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
        throw XCTSkip("This machine has Reduce Motion on, so the app opens and closes its panels at once and there is no animation to measure.")
    }
}

extension XCUIApplication {
    /// The element with this accessibility identifier, whatever its type.
    @MainActor func el(_ id: String) -> XCUIElement { descendants(matching: .any).matching(identifier: id).firstMatch }
    @MainActor func all(prefix: String) -> [XCUIElement] {
        descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", prefix)).allElementsBoundByIndex
    }
}

extension XCTestCase {
    /// A test whose assertions were written for a large window skips where the screen could not give it one. The app fits
    /// its window to the screen's visible frame, so this reads the window the app really got, when the test runs.
    @MainActor func requireWindow(_ app: XCUIApplication, atLeast need: CGSize, for reason: String) throws {
        let window = app.windows.firstMatch
        XCTAssertTrue(window.waitForExistence(timeout: 10), "the app has a window")
        let got = window.frame.size
        if got.width + 1 < need.width || got.height + 1 < need.height {
            throw XCTSkip("Needs a window of at least \(Int(need.width)) x \(Int(need.height)) points (\(reason)); this screen gave \(Int(got.width)) x \(Int(got.height)).")
        }
    }

    /// Waits until the element's label (or value) contains the text.
    @MainActor func waitText(_ element: XCUIElement, contains text: String, timeout: TimeInterval = 8, file: StaticString = #filePath, line: UInt = #line) {
        // XCTest evaluates the predicate on the main thread while it waits.
        let predicate = NSPredicate { object, _ in
            MainActor.assumeIsolated {
                guard let e = object as? XCUIElement, e.exists else { return false }
                return e.label.contains(text) || ((e.value as? String)?.contains(text) ?? false)
            }
        }
        let exp = expectation(for: predicate, evaluatedWith: element)
        let result = XCTWaiter().wait(for: [exp], timeout: timeout)
        XCTAssertEqual(result, .completed, "expected \(element.identifier) to show “\(text)”, it shows “\(element.exists ? element.label : "nothing")”", file: file, line: line)
    }

    @MainActor func waitGone(_ element: XCUIElement, timeout: TimeInterval = 5, file: StaticString = #filePath, line: UInt = #line) {
        let exp = expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: element)
        XCTAssertEqual(XCTWaiter().wait(for: [exp], timeout: timeout), .completed, "expected \(element.identifier) to go away", file: file, line: line)
    }

    @MainActor func waitExists(_ element: XCUIElement, timeout: TimeInterval = 8, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: timeout), "expected \(element.identifier) to exist", file: file, line: line)
    }
}
