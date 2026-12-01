// Two things the stand-ins could not reach before: Always allow when the agent offers several rules, and the model menu
// (the agent CLI reports its models when it starts). The scripted agent is scripts/fixtures/fake-claude.mjs.

import XCTest

final class LaneGrantAndModelTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func openLane(_ app: XCUIApplication, _ laneId: String) {
        let row = app.el("sidebar.lane.\(laneId)")
        if !row.waitForExistence(timeout: 4) { app.el("sidebar.group.content").click() }
        waitExists(row)
        row.click()
        waitExists(app.el("lane.page"))
        if !app.el("chat.panel").exists { app.el("toolbar.chat").click() }
        waitExists(app.el("chat.panel"))
    }

    @MainActor private func conversation(_ app: XCUIApplication) -> String {
        app.all(prefix: "lane.item.").map(\.label).joined(separator: "\n")
    }

    @MainActor private func waitConversation(_ app: XCUIApplication, contains text: String, timeout: TimeInterval = 12, file: StaticString = #filePath, line: UInt = #line) {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if conversation(app).contains(text) { return }
            RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        }
        XCTFail("the conversation never showed “\(text)”; it shows: \(conversation(app).suffix(300))", file: file, line: line)
    }

    /// A permission that offers two rules: the button says what it grants, and pressing it sends both.
    @MainActor func testAlwaysAllowWithSeveralRulesSaysSoAndGrantsThemAll() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let laneId = try await fileLane(Standin(base: gtm), "SCENARIO permissionrules")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        let always = app.el("lane.action.alwaysAllow")
        waitExists(always, timeout: 12)
        XCTAssertTrue(always.label.contains("these 2 rules"), "the button says what it grants (it reads “\(always.label)”)")
        always.click()
        waitGone(always)
        waitConversation(app, contains: "Granted 2 rules: Write(notes/**), Read(notes/**)")
    }

    /// The model menu lists the models the agent reported; choosing one sends session.setModel and the button names it.
    @MainActor func testTheModelMenuListsTheAgentsModelsAndChoosingOneSetsIt() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let laneId = try await fileLane(Standin(base: gtm), "SCENARIO hello")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        waitConversation(app, contains: "Hello from the fake.")
        let model = app.el("lane.model")
        waitExists(model)
        model.click()
        for name in ["default", "opus", "sonnet", "haiku"] {
            XCTAssertTrue(app.menuItems[name].waitForExistence(timeout: 6), "the menu lists \(name)")
        }
        app.menuItems["sonnet"].click()
        waitText(app.el("lane.model"), contains: "sonnet", timeout: 10)
    }
}
