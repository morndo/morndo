import XCTest

/// Add account's API key kind, against the stand-in. A SwiftUI text on macOS carries its words in `value`, so every
/// read joins the label and the value, as `shown()` in AccountsUsageTests does.
final class ApiKeySheetUITests: XCTestCase {
    private let sampleKey = "sk-sample-0000aaaa1111"
    /// Each launch keeps its pins and keys in a defaults suite of its own: `--reset-state` keeps a node's pin, as it
    /// keeps every other trust the app has recorded, so one test's confirmed node would skip the next test's first add.
    /// The runner cannot remove the app's defaults; apps/mac/scripts/ui-test.sh removes these suites after the run.
    private var suite = ""

    override func setUp() { continueAfterFailure = false }
    override func tearDown() async throws { await MainActor.run { quitTheApp() } }

    /// Add account shows both fingerprints and the trust-mac command, and sends only after terms, own account and a cap.
    @MainActor func testAddAccountShowsBothFingerprintsAndTheTrustMacCommandAndSendsOnlyAfterTermsOwnAccountAndACap() async throws {
        let (app, standin) = try await launch()
        let opened = try await openApiKey(in: app, standin: standin)
        let command = app.el("accounts.add.trustCommand")
        waitShown(command, contains: "morndo-node keys trust-mac \(opened.mac)")
        XCTAssertNotEqual(opened.node, opened.mac)
        let terms = app.el("accounts.add.terms")
        waitShown(terms, contains: "A key pool rotates between your own API keys.")
        XCTAssertTrue(shown(terms).contains(String(opened.terms.prefix(60))))
        let own = app.el("accounts.add.ownAccount")
        waitExists(own)
        XCTAssertTrue(shown(own).lowercased().contains("this key is from my own account"))

        let cap = app.textFields["accounts.add.cap"]
        waitExists(cap)
        let capValue = (cap.value as? String) ?? ""
        XCTAssertNil(capValue.first { $0.isNumber }, "the cap has no default, it shows \"\(shown(cap))\"")
        let send = app.buttons["accounts.add.send"]
        waitExists(send)
        waitEnabled(send, false)

        click(cap, in: app)
        cap.typeText("12")
        waitEnabled(send, false)
        click(app.el("accounts.add.termsAck"), in: app)
        waitEnabled(send, false)
        click(own, in: app)
        waitEnabled(send, false)
        try await standin.trustMac()
        click(app.buttons["accounts.add.askAgain"], in: app)
        let match = app.buttons["accounts.add.match"]
        waitExists(match)
        click(match, in: app)
        waitEnabled(send, true)
    }

    /// The trust step names the node the command runs on.
    @MainActor func testTheTrustStepSaysToRunThisOnTheNode() async throws {
        let (app, standin) = try await launch()
        _ = try await openApiKey(in: app, standin: standin)
        waitShown(app.el("accounts.add.trustHint"), contains: "Run this on finch-bay to trust this Mac, then ask again.")
    }

    /// A node that refuses an untrusted Mac shows its words with the command to run. The node forgets this Mac
    /// (`forget-mac` on the machine) after the sheet saw it trusted and before the key is sent.
    @MainActor func testUntrustedMacShowsItsWordsWithTheCommandToRun() async throws {
        let (app, standin) = try await launch()
        let opened = try await openApiKey(in: app, standin: standin)
        XCTAssertFalse(app.secureTextFields["accounts.add.key"].exists)
        waitShown(app.el("accounts.add.trustCommand"), contains: "morndo-node keys trust-mac \(opened.mac)")
        try await standin.trustMac()
        click(app.buttons["accounts.add.askAgain"], in: app)
        let match = app.buttons["accounts.add.match"]
        waitExists(match)
        click(match, in: app)
        let key = app.secureTextFields["accounts.add.key"]
        waitExists(key)
        click(key, in: app)
        key.typeText(sampleKey)
        let cap = app.textFields["accounts.add.cap"]
        click(cap, in: app)
        cap.typeText("12")
        click(app.el("accounts.add.termsAck"), in: app)
        click(app.el("accounts.add.ownAccount"), in: app)
        let send = app.buttons["accounts.add.send"]
        waitEnabled(send, true)
        try await standin.forgetMac()
        click(send, in: app)

        let failure = app.el("accounts.add.failure")
        waitShown(failure, contains: "This Mac is not trusted on this machine.")
        let words = shown(failure)
        XCTAssertTrue(words.contains("morndo-node keys trust-mac \(opened.mac)"))
        XCTAssertTrue(app.el("accounts.add.sheet").exists)
        XCTAssertFalse(words.contains(sampleKey))
        if key.exists {
            let value = (key.value as? String) ?? ""
            XCTAssertFalse(value.contains(sampleKey))
            XCTAssertFalse(value.contains("1111"))
        }
        // Typed queries over the whole app: a scan of every element's value times out on a page this size.
        let leaks = NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", sampleKey, sampleKey)
        XCTAssertFalse(app.staticTexts.matching(leaks).firstMatch.exists)
        XCTAssertFalse(app.textFields.matching(leaks).firstMatch.exists)
        XCTAssertFalse(app.secureTextFields.matching(leaks).firstMatch.exists)
    }

    /// A first add asks the node to trust this Mac, then the owner confirms the node's fingerprint, then sends.
    @MainActor func testAFirstAddAsksTheNodeToTrustThisMacThenTheOwnerConfirmsTheNodesFingerprintThenSends() async throws {
        let (app, standin) = try await launch()
        let opened = try await openApiKey(in: app, standin: standin)
        let key = app.secureTextFields["accounts.add.key"]
        XCTAssertFalse(key.exists)
        waitShown(app.el("accounts.add.trustCommand"), contains: "morndo-node keys trust-mac \(opened.mac)")
        try await standin.trustMac()
        click(app.buttons["accounts.add.askAgain"], in: app)
        waitExists(key)
        waitShown(app.el("accounts.add.fingerprintCommand"), contains: "morndo-node keys fingerprint")
        waitShown(app.el("accounts.add.nodeFingerprint"), contains: opened.node)
        click(app.buttons["accounts.add.match"], in: app)
        click(key, in: app)
        key.typeText(sampleKey)
        let cap = app.textFields["accounts.add.cap"]
        click(cap, in: app)
        cap.typeText("12")
        click(app.el("accounts.add.termsAck"), in: app)
        click(app.el("accounts.add.ownAccount"), in: app)
        let send = app.buttons["accounts.add.send"]
        waitEnabled(send, true)
        click(send, in: app)
        waitGone(app.el("accounts.add.sheet"), timeout: 15)
        // The sheet closed with the field in it; if it were still there, it must not hold the key.
        if key.exists { XCTAssertFalse(((key.value as? String) ?? "").contains(sampleKey)) }
        let leaks = NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", sampleKey, sampleKey)
        XCTAssertFalse(app.staticTexts.matching(leaks).firstMatch.exists)
    }

    /// A key added from the Mac shows on the Accounts page when the sheet closes.
    @MainActor func testAKeyAddedFromTheMacShowsOnTheAccountsPageWhenTheSheetCloses() async throws {
        let (app, standin) = try await launch()
        _ = try await openApiKey(in: app, standin: standin)
        try await standin.trustMac()
        click(app.buttons["accounts.add.askAgain"], in: app)
        let match = app.buttons["accounts.add.match"]
        waitExists(match)
        click(match, in: app)
        let key = app.secureTextFields["accounts.add.key"]
        waitExists(key)
        click(key, in: app)
        key.typeText(sampleKey)
        let cap = app.textFields["accounts.add.cap"]
        click(cap, in: app)
        cap.typeText("12")
        click(app.el("accounts.add.termsAck"), in: app)
        click(app.el("accounts.add.ownAccount"), in: app)
        let send = app.buttons["accounts.add.send"]
        waitEnabled(send, true)
        click(send, in: app)
        waitGone(app.el("accounts.add.sheet"), timeout: 15)
        // The Accounts page draws its rows lazily and the API keys come last, so scroll until the new row is drawn.
        let row = app.el("accounts.row.finch-bay/apiKey/sample-1111")
        let page = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.6))
        let deadline = Date().addingTimeInterval(20)
        while !row.exists && Date() < deadline {
            page.scroll(byDeltaX: 0, deltaY: -240)
            try await Task.sleep(for: .milliseconds(400))
        }
        waitExists(row, timeout: 5)
        // A SwiftUI text on macOS carries its words in `value`.
        let name = row.descendants(matching: .staticText).matching(NSPredicate(format: "label == %@ OR value == %@", "sample-1111", "sample-1111")).firstMatch
        waitExists(name)
        XCTAssertFalse(row.staticTexts[sampleKey].exists)
    }

    @MainActor private func launch() async throws -> (XCUIApplication, Standin) {
        suite = "com.morndo.Morndo.ui-tests.api-keys.\(UUID().uuidString.prefix(8).lowercased())"
        let dev = try await Pool.fresh("dev")
        let app = XCUIApplication()
        app.launchArguments = [
            "--hub-url-dev", dev.absoluteString, "--window-size", "1440x900", "--reset-state",
            "--defaults-suite", suite,
        ]
        app.launchInForeground()
        return (app, Standin(base: dev))
    }

    /// Opens Add account on an API key for Anthropic, on finch-bay, in sample-pool, and reads the two fingerprints.
    @MainActor private func openApiKey(in app: XCUIApplication, standin: Standin) async throws -> (node: String, mac: String, terms: String) {
        let rules = try await standin.get("/api-keys")
        let providers = rules["providers"] as? [[String: Any]] ?? []
        let terms = providers.first { $0["id"] as? String == "anthropic" }?["terms"] as? String ?? ""
        XCTAssertFalse(terms.isEmpty, "the stand-in did not serve Anthropic's terms")
        // The contract requires the Mac's introduction on every transport command. The stand-in does not check it,
        // so made-up bytes stand in for it in this helper's own read of the node's fingerprint.
        let transport = try await standin.act([
            "type": "account.apiKey.transport", "node": "finch-bay",
            "mldsaPublic": "c2FtcGxlLW1sZHNh", "p256Public": "c2FtcGxlLXAyNTY=",
            "mldsaSignature": "c2FtcGxlLXNpZw==", "p256Signature": "c2FtcGxlLXNpZw==",
        ])
        let apiKey = transport["apiKey"] as? [String: Any]
        let node = apiKey?["fingerprint"] as? String ?? ""
        XCTAssertFalse(node.isEmpty, "the stand-in did not serve a node fingerprint")

        let settings = app.el("sidebar.settings")
        waitExists(settings, timeout: 20)
        settings.click()
        waitExists(app.el("settings.page"))
        let accounts = app.buttons["settings.accounts"]
        waitShown(accounts, contains: "Accounts")
        click(accounts, in: app)
        waitExists(app.el("accounts.page"))
        let add = app.buttons["accounts.add"]
        waitShown(add, contains: "Add account")
        click(add, in: app)
        waitExists(app.el("accounts.add.sheet"))

        let kind = app.el("accounts.add.kind.apiKey")
        waitShown(kind, contains: "API key")
        click(kind, in: app)
        let provider = app.el("accounts.add.provider.anthropic")
        waitShown(provider, contains: "Anthropic")
        click(provider, in: app)
        let nodeButton = app.el("accounts.add.node.finch-bay")
        waitShown(nodeButton, contains: "finch-bay")
        click(nodeButton, in: app)
        let pool = app.textFields["accounts.add.pool"]
        waitExists(pool)
        click(pool, in: app)
        pool.typeText("sample-pool")

        let nodeEl = app.el("accounts.add.nodeFingerprint")
        waitShown(nodeEl, contains: node)
        let mac = fingerprint(in: app.el("accounts.add.macFingerprint"))
        XCTAssertFalse(mac.isEmpty, "the Mac fingerprint is not five groups of eight hex digits, it shows \"\(shown(app.el("accounts.add.macFingerprint")))\"")
        return (node, mac, terms)
    }

    @MainActor private func waitShown(_ element: XCUIElement, contains words: String, timeout: TimeInterval = 8, file: StaticString = #filePath, line: UInt = #line) {
        let predicate = NSPredicate { object, _ in
            MainActor.assumeIsolated {
                guard let element = object as? XCUIElement, element.exists else { return false }
                return shown(element).contains(words)
            }
        }
        let exp = expectation(for: predicate, evaluatedWith: element)
        let result = XCTWaiter().wait(for: [exp], timeout: timeout)
        XCTAssertEqual(result, .completed, "expected \(element.identifier) to show \"\(words)\", it shows \"\(element.exists ? shown(element) : "nothing")\"", file: file, line: line)
    }

    @MainActor private func waitEnabled(_ element: XCUIElement, _ enabled: Bool, timeout: TimeInterval = 8, file: StaticString = #filePath, line: UInt = #line) {
        let predicate = NSPredicate { object, _ in
            MainActor.assumeIsolated {
                guard let element = object as? XCUIElement, element.exists else { return false }
                return element.isEnabled == enabled
            }
        }
        let exp = expectation(for: predicate, evaluatedWith: element)
        let result = XCTWaiter().wait(for: [exp], timeout: timeout)
        XCTAssertEqual(result, .completed, "expected \(element.identifier) to be \(enabled ? "enabled" : "disabled")", file: file, line: line)
    }
}

@MainActor
private func shown(_ element: XCUIElement) -> String {
    [element.label, element.value as? String ?? ""].joined(separator: " ")
}

@MainActor
private func fingerprint(in element: XCUIElement) -> String {
    let words = shown(element)
    guard let range = words.range(of: #"([0-9a-f]{8} ){4}[0-9a-f]{8}"#, options: .regularExpression) else { return "" }
    return String(words[range])
}

@MainActor
private func click(_ button: XCUIElement, in app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
    let window = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.65, dy: 0.6))
    let sheet = app.el("accounts.add.sheet")
    // A control clipped below the sheet's visible part can still answer isHittable, and a click there lands on
    // something else (the key field at the window's bottom edge never took focus). Scroll until the control's
    // centre is inside the scroll view, as a person would, and let the scroll settle before the click.
    // Add key and Cancel sit below the scroll view, so only a control inside it has to be inside its frame.
    let scroller = sheet.exists ? sheet.scrollViews.allElementsBoundByIndex.first : nil
    let inside = scroller.map { !button.identifier.isEmpty && $0.descendants(matching: .any).matching(identifier: button.identifier).firstMatch.exists } ?? false
    let inView = {
        guard button.isHittable else { return false }
        guard inside, let scroller else { return true }
        return scroller.frame.contains(CGPoint(x: button.frame.midX, y: button.frame.midY))
    }
    var scrolled = false
    for _ in 0..<16 {
        if inView() { break }
        scrolled = true
        if sheet.exists, let scroller = sheet.scrollViews.allElementsBoundByIndex.first {
            scroller.scroll(byDeltaX: 0, deltaY: -160)
        } else if sheet.exists {
            sheet.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.45)).scroll(byDeltaX: 0, deltaY: -160)
        } else {
            window.scroll(byDeltaX: 0, deltaY: -180)
        }
    }
    XCTAssertTrue(inView(), "expected \(button.identifier) to be clickable", file: file, line: line)
    if scrolled { RunLoop.current.run(until: Date().addingTimeInterval(0.6)) }
    button.click()
}
