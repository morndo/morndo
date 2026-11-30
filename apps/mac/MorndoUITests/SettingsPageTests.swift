// Settings (look round 09): its controls are the hub's settings; a risky hand-over asks for a daily limit first.
// Made-up data only.

import XCTest

final class SettingsPageTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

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
}
