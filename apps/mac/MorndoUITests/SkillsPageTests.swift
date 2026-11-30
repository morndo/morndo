// Skills and setup (look round 09): a guardrail's switch is the hub's, and a skill's Run opens New lane with it.
// Made-up data only.

import XCTest

final class SkillsPageTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// Skills: a guardrail's switch turns it off at the hub, and a skill's Run opens New lane with the skill typed.
    @MainActor func testSkillsSwitchAGuardrailAndRunASkill() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        let pin = app.el("sidebar.pin.t-skills")
        waitExists(pin, timeout: 20)
        pin.click()
        let spend = app.el("skills.guardrail.spend")
        waitExists(spend)
        XCTAssertEqual(spend.value as? String, "on")
        spend.click()
        let standin = Standin(base: gtm)
        let deadline = Date().addingTimeInterval(8)
        var on = true
        while Date() < deadline {
            let guardrails = (try await standin.get("/skills"))["guardrails"] as? [[String: Any]] ?? []
            on = guardrails.first { $0["id"] as? String == "spend" }?["on"] as? Bool ?? true
            if !on { break }
            try await Task.sleep(for: .milliseconds(200))
        }
        XCTAssertFalse(on, "the switch turned the hub's guardrail off")
        let off = expectation(for: NSPredicate(format: "value == 'off'"), evaluatedWith: spend)
        XCTAssertEqual(XCTWaiter().wait(for: [off], timeout: 8), .completed, "the page shows the switch off")
        let card = app.el("skills.icp-refresh")
        card.hover()
        let run = app.el("skills.icp-refresh.run")
        waitExists(run)
        run.click()
        waitExists(app.el("palette"))
    }
}
