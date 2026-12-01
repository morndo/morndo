// The topic and project pages (look round 09): each opens the way a person opens it and shows what the hub holds;
// Needs you's approve is the decision's. Made-up data only.

import XCTest

final class TopicPageTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// A topic's page: the verdict and its numbers, its rows, and Needs you's approve, which the hub then holds, and its
    /// Undo.
    @MainActor func testATopicsPageShowsItsGoalAndApprovesItsDecision() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        let row = app.el("sidebar.group.partnerships")
        waitExists(row, timeout: 20)
        row.rightClick()
        let open = app.menuItems["Open Partnerships"]
        XCTAssertTrue(open.waitForExistence(timeout: 4))
        open.click()
        waitText(app.el("topic.verdict"), contains: "Behind plan")
        waitText(app.el("topic.eyebrow"), contains: "Week 5 of 15")
        waitText(app.el("shell.breadcrumb"), contains: "Big-brand partners")
        waitExists(app.el("topic.deal.0"))
        waitText(app.el("topic.decision"), contains: "Approve the Halden offer")
        app.el("topic.decision.approve").click()
        let standin = Standin(base: gtm)
        let deadline = Date().addingTimeInterval(8)
        var state = ""
        while Date() < deadline {
            state = (try await standin.get("/decisions/d4"))["state"] as? String ?? ""
            if state == "approved" { break }
            try await Task.sleep(for: .milliseconds(200))
        }
        XCTAssertEqual(state, "approved", "the page's approve is the decision's")
        // The page reads the topic again: the decision as done, with Undo in place of the approve.
        waitText(app.el("topic.decision"), contains: "Halden offer approved")
        waitExists(app.el("topic.decision.undo"))
        XCTAssertFalse(app.el("topic.decision.approve").exists, "no second approve")
        // Undo takes it back: the decision is open again, and so is its approve.
        app.el("topic.decision.undo").click()
        let back = Date().addingTimeInterval(8)
        while Date() < back {
            state = (try await standin.get("/decisions/d4"))["state"] as? String ?? ""
            if state == "open" { break }
            try await Task.sleep(for: .milliseconds(200))
        }
        XCTAssertEqual(state, "open", "the page's Undo is the decision's")
        waitText(app.el("topic.decision"), contains: "Approve the Halden offer")
        waitExists(app.el("topic.decision.approve"))
    }

    /// At the smallest window (860 x 560) the page's two columns stack: the deals keep room for whole words in their names
    /// and next steps (no "Bright/moor"), and Needs you's buttons keep their whole label ("Send the offer", not "Send th...").
    @MainActor func testTheTopicPageStacksItsColumnsAtTheSmallestWindowAndCutsNoWord() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url", gtm.absoluteString, "--window-size", "860x560", "--reset-state", "--defaults-suite", "com.morndo.Morndo.ui-tests"]
        app.launchInForeground()
        let row = app.el("sidebar.group.partnerships")
        waitExists(row, timeout: 20)
        row.rightClick()
        let open = app.menuItems["Open Partnerships"]
        XCTAssertTrue(open.waitForExistence(timeout: 4))
        open.click()
        waitText(app.el("topic.verdict"), contains: "Behind plan")
        waitExists(app.el("topic.deal.2"))
        let deals = app.el("topic.deals").frame, needs = app.el("topic.needs").frame
        XCTAssertGreaterThanOrEqual(needs.minY, deals.maxY - 1, "the columns stack: Needs you under the deals (deals \(deals), needs \(needs))")
        XCTAssertGreaterThanOrEqual(deals.width, 480, "the deals have the room whole words need (deals \(deals))")
        XCTAssertGreaterThanOrEqual(needs.width, 480, "and so does Needs you (needs \(needs))")
        let button = app.el("topic.decision.approve")
        waitExists(button)
        let label = (button.label as NSString).size(withAttributes: [.font: NSFont.systemFont(ofSize: 12, weight: .semibold)]).width
        XCTAssertGreaterThanOrEqual(button.frame.width, label + 13 + 7 + 22 - 8, "the button keeps its whole label “\(button.label)” (frame \(button.frame))")
    }

    /// A project's page: what stops it, the failing test, the lanes' agents and the tasks this week.
    @MainActor func testAProjectsPageShowsWhatStopsItAndItsTasks() async throws {
        let dev = try await Pool.fresh("dev")
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url-dev", dev.absoluteString, "--window-size", "1440x900", "--reset-state", "--defaults-suite", "com.morndo.Morndo.ui-tests"]
        app.launch()
        let pin = app.el("sidebar.pin.p-web")
        waitExists(pin, timeout: 20)
        pin.click()
        waitText(app.el("topic.stuck.title"), contains: "Main is red and needs your call")
        waitExists(app.el("topic.stuck.log"))
        waitText(app.el("shell.breadcrumb"), contains: "This week")
        for index in 0..<5 { waitExists(app.el("topic.task.\(index)")) }
        let parked = app.el("topic.task.3")
        XCTAssertTrue(parked.label.contains("Parked") || ((parked.value as? String) ?? "").contains("Parked"),
                      "the parked task says so (it reads “\(parked.label)”, \(parked.elementType.rawValue))")
    }
}
