import XCTest

final class AccountsUsageTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }
    override func tearDown() async throws { await MainActor.run { quitTheApp() } }

    @MainActor func testUsageListsSubscriptionsAndKeysApartWithTheirMeters() async throws {
        let app = try await launch()
        openUsage(app)
        waitExists(app.el("usage.page"))

        let subscriptions = app.el("usage.subscriptions")
        let keys = app.el("usage.keys")
        waitText(subscriptions, contains: "Subscriptions")
        waitText(keys, contains: "API keys")

        let claude = child("usage.account.Claude Max", in: subscriptions)
        waitExists(text("Claude Max", in: claude))
        waitExists(text("6 lanes", in: claude))
        // The window that is nearly full says so, not the one with room.
        waitText(child("usage.meter.reset", in: child("usage.meter.0", in: claude)), contains: "Close · resets")
        XCTAssertFalse(shown(child("usage.meter.reset", in: child("usage.meter.1", in: claude))).contains("Close"))
        expectMeter(in: claude, index: 0, what: "5 hours", used: "86%", resetAt: "2026-11-16T14:20:00+01:00")
        expectMeter(in: claude, index: 1, what: "Week", used: "41%", resetAt: "2026-11-16T17:00:00+01:00")

        let cursor = child("usage.account.Cursor Pro", in: subscriptions)
        let requests = child("usage.meter.0", in: cursor)
        waitExists(text("Requests this month", in: requests))
        waitText(text("312", in: requests), contains: "500")
        // The month ends in December. The hour alone would read as today's.
        waitText(child("usage.meter.reset", in: requests), contains: "resets 1 Dec")

        let key = child("usage.account.Anthropic API", in: keys)
        waitExists(text("Anthropic API", in: key))
        waitExists(text("Standing by", in: key))
        let spend = child("usage.meter.0", in: key)
        waitExists(text("This month", in: spend))
        let budget = text("96", in: spend)
        waitText(budget, contains: "150")
        XCTAssertTrue(shown(budget).contains("€") || shown(budget).contains("EUR"), "the budget shows its currency")
        XCTAssertFalse(child("usage.account.Anthropic API", in: subscriptions).exists)
        XCTAssertFalse(child("usage.account.Claude Max", in: keys).exists)

        let missing = app.el("usage.missing")
        waitText(missing, contains: "ChatGPT Codex")
        waitText(missing, contains: "Mistral")
        for name in ["ChatGPT Codex", "Mistral"] {
            XCTAssertEqual(shown(missing).components(separatedBy: name).count, 2, "\(name) is named once")
        }
    }

    @MainActor func testManageAccountsOpensKindGroupsWithEmailPlanAndState() async throws {
        let app = try await launch()
        openUsage(app)
        let manage = app.buttons["usage.manageAccounts"]
        waitText(manage, contains: "Manage accounts")
        click(manage, in: app)
        waitExists(app.el("accounts.page"))

        let claude = app.el("accounts.group.claude")
        let cursor = app.el("accounts.group.cursor")
        let keys = app.el("accounts.group.apiKey")
        waitText(claude, contains: "Claude plans")
        waitText(cursor, contains: "Cursor")
        waitText(keys, contains: "API keys")

        let paper = row("finch-bay/claude/paper-kite", in: claude)
        for value in ["paper-kite", "finch-bay", "kite@example.com", "Max", "Signed in", "6 lanes"] {
            waitExists(text(value, in: paper))
        }
        waitExists(text("Signed out", in: row("kite-bay/claude/field-kit", in: claude)))
        waitExists(text("Retired", in: row("kite-bay/claude/archive-kit", in: claude)))
        waitExists(text("quill@example.com", in: row("kite-bay/cursor/quill-kit", in: cursor)))
        waitExists(text("At its limit", in: row("kite-bay/apiKey/quill-budget", in: keys)))
    }

    @MainActor func testSignedOutAccountOffersSignInForItsLoginAndNode() async throws {
        let app = try await launch()
        openAccountsFromSettings(app)

        let field = row("kite-bay/claude/field-kit", in: app.el("accounts.group.claude"))
        waitExists(text("Signed out", in: field))
        let signIn = field.buttons["accounts.signIn"]
        waitText(signIn, contains: "Sign in")
        click(signIn, in: app)

        waitExists(app.el("clisignin.sheet"))
        waitText(app.el("clisignin.target"), contains: "Claude field-kit on kite-bay")
    }

    /// Add account picks a kind and a node and starts that login's sign-in.
    @MainActor func testAddAccountPicksAKindAndANodeAndStartsThatLoginsSignIn() async throws {
        let app = try await launch()
        addNorthWind(in: app)
        let target = app.el("clisignin.target")
        for value in ["Codex", "north-wind", "finch-bay"] {
            waitText(target, contains: value)
        }
    }

    @MainActor func testTheNameFieldSaysWhatTheNameIsFor() async throws {
        let app = try await launch()
        openAccountsFromSettings(app)
        click(app.buttons["accounts.add"], in: app)
        waitExists(app.el("accounts.add.sheet"))
        click(app.el("accounts.add.kind.codex"), in: app)
        let hint = app.el("accounts.add.nameHint")
        waitText(hint, contains: "Names this login for its lanes.")
        click(app.el("accounts.add.node.finch-bay"), in: app)

        waitText(hint, contains: "Names this login for lanes on finch-bay")
        waitText(hint, contains: "1–31")
        waitText(hint, contains: "lowercase letters, digits or dashes")
        waitText(hint, contains: "starting with a letter or digit")

        // The check says what the words say: no node starts a lane under a name with an underscore.
        let name = app.textFields["accounts.add.name"]
        let start = app.buttons["accounts.add.start"]
        click(name, in: app)
        name.typeText("north_wind")
        XCTAssertFalse(start.isEnabled)
        name.typeKey("a", modifierFlags: .command)
        name.typeText("north-wind")
        XCTAssertTrue(start.isEnabled)
    }

    /// A login added from the Mac shows on the Accounts page once it is signed in.
    @MainActor func testALoginAddedFromTheMacShowsOnTheAccountsPageOnceItIsSignedIn() async throws {
        let app = try await launch()
        addNorthWind(in: app)
        waitText(app.el("clisignin.words"), contains: "Signed in", timeout: 15)
        click(app.el("clisignin.close"), in: app)
        waitGone(app.el("clisignin.sheet"))
        let added = row("finch-bay/codex/north-wind", in: app.el("accounts.group.codex"))
        for value in ["north-wind", "finch-bay", "north-wind@example.com", "Plus", "Signed in"] {
            waitExists(text(value, in: added), timeout: 15)
        }
    }

    @MainActor func testBothLoginsNameTheOtherLoginOfTheirSubscription() async throws {
        let app = try await launch()
        openAccountsFromSettings(app)

        let group = app.el("accounts.group.claude")
        let paper = row("finch-bay/claude/paper-kite", in: group)
        let spare = row("kite-bay/claude/spare-kite", in: group)
        let paperSameAs = child("accounts.sameAs", in: paper)
        let spareSameAs = child("accounts.sameAs", in: spare)
        waitText(paperSameAs, contains: "Same")
        waitText(paperSameAs, contains: "spare-kite")
        waitText(paperSameAs, contains: "kite-bay")
        waitText(spareSameAs, contains: "Same")
        waitText(spareSameAs, contains: "paper-kite")
        waitText(spareSameAs, contains: "finch-bay")
    }

    @MainActor private func launch() async throws -> XCUIApplication {
        let dev = try await Pool.fresh("dev")
        let app = XCUIApplication()
        app.launchArguments = [
            "--hub-url-dev", dev.absoluteString, "--window-size", "1440x900", "--reset-state",
            "--defaults-suite", "com.morndo.Morndo.ui-tests",
        ]
        app.launchInForeground()
        return app
    }

    @MainActor private func openUsage(_ app: XCUIApplication) {
        let usage = app.buttons["sidebar.usage"]
        waitExists(usage, timeout: 20)
        usage.click()
    }

    /// Opens Add account, picks ChatGPT Codex on finch-bay, names it north-wind, and starts that sign-in.
    /// Labels and values are both read: a SwiftUI text on macOS carries its words in `value`.
    @MainActor private func addNorthWind(in app: XCUIApplication) {
        openAccountsFromSettings(app)
        let add = app.buttons["accounts.add"]
        waitText(add, contains: "Add account")
        click(add, in: app)
        waitExists(app.el("accounts.add.sheet"))
        for kind in [("claude", "Claude plan"), ("codex", "ChatGPT Codex"), ("cursor", "Cursor")] {
            waitText(app.el("accounts.add.kind.\(kind.0)"), contains: kind.1)
        }
        click(app.el("accounts.add.kind.codex"), in: app)
        let node = app.el("accounts.add.node.finch-bay")
        waitText(node, contains: "finch-bay")
        click(node, in: app)
        let name = app.textFields["accounts.add.name"]
        waitExists(name)
        name.click()
        name.typeText("north-wind")
        click(app.buttons["accounts.add.start"], in: app)
        waitExists(app.el("clisignin.sheet"))
    }

    @MainActor private func openAccountsFromSettings(_ app: XCUIApplication) {
        let settings = app.el("sidebar.settings")
        waitExists(settings, timeout: 20)
        settings.click()
        waitExists(app.el("settings.page"))
        let accounts = app.buttons["settings.accounts"]
        waitText(accounts, contains: "Accounts")
        click(accounts, in: app)
        waitExists(app.el("accounts.page"))
    }

    @MainActor private func child(_ id: String, in parent: XCUIElement) -> XCUIElement {
        parent.descendants(matching: .any).matching(identifier: id).firstMatch
    }

    @MainActor private func row(_ id: String, in group: XCUIElement) -> XCUIElement {
        child("accounts.row.\(id)", in: group)
    }

    /// What an element shows: a SwiftUI text on macOS carries its words in `value`, a container in its label.
    @MainActor private func shown(_ element: XCUIElement) -> String {
        [element.label, element.value as? String ?? ""].joined(separator: " ")
    }

    @MainActor private func text(_ words: String, in element: XCUIElement) -> XCUIElement {
        // A SwiftUI text on macOS carries its words in `value`, and a static text has no children to contain them.
        element.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", words, words)).firstMatch
    }

    @MainActor private func click(_ button: XCUIElement, in app: XCUIApplication) {
        let page = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.65, dy: 0.6))
        for _ in 0..<12 {
            if button.isHittable { break }
            page.scroll(byDeltaX: 0, deltaY: -180)
        }
        XCTAssertTrue(button.isHittable, "expected \(button.identifier) to be clickable")
        button.click()
    }

    @MainActor private func expectMeter(in account: XCUIElement, index: Int, what: String, used: String, resetAt: String) {
        let meter = child("usage.meter.\(index)", in: account)
        waitExists(text(what, in: meter))
        waitExists(text(used, in: meter))

        let reset = child("usage.meter.reset", in: meter)
        waitExists(reset)
        guard let date = ISO8601DateFormatter().date(from: resetAt) else {
            XCTFail("invalid fixture reset \(resetAt)")
            return
        }
        let clock = DateFormatter()
        clock.locale = Locale(identifier: "en_US_POSIX")
        let timeZone = TimeZone.current
        let demoZone = TimeZone(secondsFromGMT: 3600)!
        let times = [timeZone, demoZone].flatMap { zone in
            clock.timeZone = zone
            return ["HH:mm", "h:mm"].map { format in
                clock.dateFormat = format
                return clock.string(from: date)
            }
        }
        let words = shown(reset)
        XCTAssertTrue(times.contains { words.contains($0) }, "expected \(what) to show its reset time, got \(words)")
    }
}
