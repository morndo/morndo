// Settings (look round 09): its controls are the hub's settings; a risky hand-over asks for a daily limit first.
// Made-up data only.

import XCTest

final class SettingsPageTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }
    override func tearDown() async throws { await MainActor.run { quitTheApp() } }

    /// Settings: How often sends the briefs a day; handing a risky decision to the agent asks for a daily limit first,
    /// and Allow sends it with that limit.
    @MainActor func testSettingsSendBriefsAndAskForALimitBeforeARiskyHandOver() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        let button = app.el("sidebar.settings")
        waitExists(button, timeout: 20)
        button.click()
        waitExists(app.el("settings.page"))
        waitText(app.el("shell.breadcrumb"), contains: "Workspace")
        app.el("settings.briefs.Twice").click()
        let standin = Standin(base: gtm)
        var briefs = 0
        let deadline = Date().addingTimeInterval(8)
        while Date() < deadline {
            briefs = (try await standin.get("/settings"))["briefsPerDay"] as? Int ?? 0
            if briefs == 2 { break }
            try await Task.sleep(for: .milliseconds(200))
        }
        XCTAssertEqual(briefs, 2, "How often is the hub's briefs a day")
        app.el("settings.right.0.The agent").click()
        let allow = app.el("settings.confirm.allow")
        waitExists(allow)
        allow.click()
        waitGone(allow)
        var right: [String: Any] = [:]
        let later = Date().addingTimeInterval(8)
        while Date() < later {
            right = ((try await standin.get("/settings"))["decisionRights"] as? [[String: Any]])?.first ?? [:]
            if right["who"] as? String == "agent" { break }
            try await Task.sleep(for: .milliseconds(200))
        }
        XCTAssertEqual(right["who"] as? String, "agent")
        XCTAssertEqual(right["dailyLimit"] as? Int, 20, "a risky decision goes to the agent with its daily limit")
    }

    private enum Wait {
        case id(String), strengthAbove(Int), glassIsNumber, glassIsNull

        func met(_ theme: [String: Any]) -> Bool {
            switch self {
            case .id(let id): theme["id"] as? String == id
            case .strengthAbove(let value): (theme["strength"] as? Int ?? 0) > value
            case .glassIsNumber: theme["glass"] is Int
            case .glassIsNull: theme["glass"] is NSNull
            }
        }
    }

    /// The hub's theme, read from its settings until it says what is waited for.
    @MainActor private func hubTheme(_ standin: Standin, until wait: Wait) async throws -> [String: Any] {
        var theme: [String: Any] = [:]
        let deadline = Date().addingTimeInterval(8)
        while Date() < deadline {
            theme = (try await standin.get("/settings"))["theme"] as? [String: Any] ?? [:]
            if wait.met(theme) { break }
            try await Task.sleep(for: .milliseconds(200))
        }
        return theme
    }

    /// Settings: the themes grid and the Strength control send the contract's `prefs.set`; going back to Glass's default
    /// point clears the person's own Glass at the hub instead of sending a number.
    @MainActor func testSettingsPickAThemeSetItsStrengthAndClearTheGlass() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        let standin = Standin(base: gtm)
        let button = app.el("sidebar.settings")
        waitExists(button, timeout: 20)
        button.click()
        waitExists(app.el("settings.theme.moss"))
        app.el("settings.theme.moss").click()
        var theme = try await hubTheme(standin, until: .id("moss"))
        XCTAssertEqual(theme["id"] as? String, "moss", "the grid's choice is the hub's theme")
        XCTAssertEqual(theme["strength"] as? Int, 55, "a colour starts at the default strength")
        let strength = app.el("settings.strength.slider")
        waitExists(strength)
        try await Task.sleep(for: .seconds(1.5))
        strength.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.62)).click()
        theme = try await hubTheme(standin, until: .strengthAbove(60))
        XCTAssertGreaterThan(theme["strength"] as? Int ?? 0, 70, "the strength the slider was let go at")
        let glass = app.el("settings.glass.slider")
        let column = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: 0.45))
        for _ in 0..<12 { column.scroll(byDeltaX: 0, deltaY: -230) }
        try await Task.sleep(for: .seconds(1))
        glass.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.62)).click()
        theme = try await hubTheme(standin, until: .glassIsNumber)
        XCTAssertNotNil(theme["glass"] as? Int, "the person's own glass is set")
        // moss's default is a half: the point sits at the middle of the track
        glass.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.62)).click()
        theme = try await hubTheme(standin, until: .glassIsNull)
        XCTAssertTrue(theme["glass"] is NSNull, "the default point clears the person's own glass")
        XCTAssertEqual(theme["effectiveGlass"] as? Int, 50)
    }

    /// The workspace menu's quick picker: a swatch is the hub's theme, and its Strength is dimmed in Ink.
    @MainActor func testTheQuickPickerChoosesTheWorkspaceColour() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        let standin = Standin(base: gtm)
        waitExists(app.el("toolbar.workspace"), timeout: 20)
        app.el("toolbar.workspace").click()
        waitExists(app.el("workspace.pop"))
        waitText(app.el("workspace.pop.colour"), contains: "Ink")
        app.el("workspace.theme.iris").click()
        let theme = try await hubTheme(standin, until: .id("iris"))
        XCTAssertEqual(theme["id"] as? String, "iris")
        waitText(app.el("workspace.pop.colour"), contains: "Iris")
        app.el("workspace.pop.settings").click()
        waitGone(app.el("workspace.pop"))
        waitExists(app.el("settings.page"))
    }
}
