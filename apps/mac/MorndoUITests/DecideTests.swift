// Decide and the decision page (locked; docs/design/cockpit/ui-inventory.md section 8; contract 1.2 canDecide).

import XCTest

final class DecideTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// The Decide pin opens the queue; a decision opens its page with the five sections and its buttons.
    @MainActor func testQueueAndDecisionPage() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let queue = try await hub.get("/decisions")
        let app = launchApp(gtm: gtm)
        app.el("sidebar.pin.t-decide").click()
        waitExists(app.el("decide.page"))
        for item in (queue["items"] as? [[String: Any]]) ?? [] {
            waitExists(app.el("decide.item.\(item["id"] as? String ?? "")"))
        }
        app.el("decide.item.d1").click()
        waitExists(app.el("decision.page"))
        let d1 = try await hub.get("/decisions/d1")
        waitText(app.el("decision.title"), contains: d1["title"] as? String ?? "?")
        for section in ["context", "numbers", "scenarios", "suggestion", "nextSteps"] {
            waitExists(app.el("decision.section.\(section)"))
        }
        waitExists(app.el("decision.approve"))
        waitExists(app.el("decision.decline"))
        waitExists(app.el("decision.change"))
        XCTAssertTrue(app.el("decision.approve").label.contains(d1["approveLabel"] as? String ?? "Approve"), "Approve carries the decision's own label")
        waitText(app.el("shell.breadcrumb"), contains: "Decide")
    }

    /// Approve, then Undo, on the decision page; decline with Undo too.
    @MainActor func testApproveDeclineUndo() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let app = launchApp(gtm: gtm)
        app.el("sidebar.pin.t-decide").click()
        app.el("decide.item.d1").click()
        waitExists(app.el("decision.approve"))
        app.el("decision.approve").click()
        waitExists(app.el("decision.undo"))
        waitText(app.el("decision.state"), contains: "Approved")
        let approved = try await hub.get("/decisions/d1")["state"] as? String
        XCTAssertEqual(approved, "approved")
        app.el("decision.undo").click()
        waitExists(app.el("decision.approve"))
        let reopened = try await hub.get("/decisions/d1")["state"] as? String
        XCTAssertEqual(reopened, "open")
        app.el("decision.decline").click()
        waitText(app.el("decision.state"), contains: "Declined")
        let declined = try await hub.get("/decisions/d1")["state"] as? String
        XCTAssertEqual(declined, "declined")
        app.el("decision.undo").click()
        waitExists(app.el("decision.approve"))
    }

    /// A teammate who may read a decision but not decide it sees who decides, and no Approve, Decline or Undo.
    @MainActor func testWhoDecides() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        try await hub.act(["type": "access.set", "topicId": "paid", "personId": "tom-ahrens", "access": ["kind": "all", "stages": []]])
        let d1 = try await hub.get("/decisions/d1", as: "tom-ahrens")
        XCTAssertEqual(d1["canDecide"] as? Bool, false, "precondition: Tom may read d1 but not decide it")
        let app = launchApp(gtm: gtm, viewer: "tom-ahrens")
        app.el("sidebar.pin.t-decide").click()
        waitExists(app.el("decide.item.d1"))
        app.el("decide.item.d1").click()
        waitExists(app.el("decision.page"))
        waitExists(app.el("decision.whoDecides"))
        XCTAssertFalse(app.el("decision.approve").exists, "no Approve for a reader who may not decide")
        XCTAssertFalse(app.el("decision.decline").exists, "no Decline either")
    }

    /// A decision approved elsewhere updates the open page.
    @MainActor func testLiveStateOnThePage() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let app = launchApp(gtm: gtm)
        app.el("sidebar.pin.t-decide").click()
        app.el("decide.item.d4").click()
        waitExists(app.el("decision.approve"))
        try await hub.act(["type": "decision.approve", "decisionId": "d4"])
        waitText(app.el("decision.state"), contains: "Approved", timeout: 6)
    }
}
