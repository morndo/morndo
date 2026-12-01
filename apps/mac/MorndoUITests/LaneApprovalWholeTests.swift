// The approver sees what will run (N4): a permission card shows the tool's input whole, and says so when it cuts. These use
// the scenarios the fake agent already has; made-up data only.

import XCTest

final class LaneApprovalWholeTests: XCTestCase {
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

    /// Everything the card says: its label and the labels and values of what it holds.
    @MainActor private func cardText(_ app: XCUIApplication) -> String {
        guard let card = app.all(prefix: "lane.card.").first else { return "" }
        let inner = card.descendants(matching: .any).allElementsBoundByIndex.map { $0.label + ((($0.value as? String)) ?? "") }
        return ([card.label, (card.value as? String) ?? ""] + inner).joined(separator: "\n")
    }

    /// A Write's path is shown whole, as the tool will write it, not relative to the lane's folder.
    @MainActor func testTheCardShowsTheWholePath() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let laneId = try await fileLane(Standin(base: gtm), "SCENARIO permission")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        waitExists(app.el("lane.action.allow"), timeout: 10)
        let shown = cardText(app)
        XCTAssertNotNil(shown.range(of: #"(?:^|\s)/\S*/notes/hello\.txt"#, options: .regularExpression),
                        "the card shows the path as the agent gave it, from the root (got \(shown))")
    }

    /// A Bash call shows its description as a field of its own beside the command.
    @MainActor func testTheCardShowsEveryFieldOfABashCall() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let laneId = try await fileLane(Standin(base: gtm), "SCENARIO bash")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        waitExists(app.el("lane.action.allow"), timeout: 10)
        let shown = cardText(app)
        XCTAssertTrue(shown.contains("echo hello > notes.md"), "the command (got \(shown))")
        XCTAssertTrue(shown.contains("description"), "the description is a field on the card (got \(shown))")
    }

    /// A Write too long for its diff says how much it leaves out.
    @MainActor func testTheCardSaysWhatItCuts() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let laneId = try await fileLane(Standin(base: gtm), "SCENARIO bigpermission")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        let cut = app.el("lane.action.cut")
        waitExists(cut, timeout: 30)
        waitText(cut, contains: "more characters not shown", timeout: 30)
    }
}
