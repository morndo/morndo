// Decide and the decision page (locked; docs/design/cockpit/ui-inventory.md section 8; contract 1.2 canDecide).

import XCTest

final class DecideTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// The Decide pin opens the queue; a decision opens its page with its sections and option buttons.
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
        for (id, label) in [("decision.figure.today", "Today, 52 of 100 leave the form, Last 14 days"),
                            ("decision.figure.after", "After, About 38 leave the form, Estimate, small test")] {
            let figure = app.el(id)
            waitExists(figure)
            XCTAssertEqual(figure.label, label)
        }
        waitExists(app.el("decision.option.shift"))
        waitExists(app.el("decision.option.half"))
        waitExists(app.el("decision.option.keep"))
        waitText(app.el("decision.change"), contains: "Answer in my own words")
        waitText(app.el("shell.breadcrumb"), contains: "Decide")
    }

    /// Approve, then Undo, on the decision page; decline with Undo too.
    @MainActor func testApproveDeclineUndo() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let app = launchApp(gtm: gtm)
        app.el("sidebar.pin.t-decide").click()
        app.el("decide.item.d2").click()
        waitExists(app.el("decision.approve"))
        app.el("decision.approve").click()
        waitExists(app.el("decision.undo"))
        waitText(app.el("decision.state"), contains: "Approved")
        let approved = try await hub.get("/decisions/d2")["state"] as? String
        XCTAssertEqual(approved, "approved")
        app.el("decision.undo").click()
        waitExists(app.el("decision.approve"))
        let reopened = try await hub.get("/decisions/d2")["state"] as? String
        XCTAssertEqual(reopened, "open")
        app.el("decision.decline").click()
        waitText(app.el("decision.state"), contains: "Declined")
        let declined = try await hub.get("/decisions/d2")["state"] as? String
        XCTAssertEqual(declined, "declined")
        app.el("decision.undo").click()
        waitExists(app.el("decision.approve"))
    }

    @MainActor func testChooseUndoAndAskAQuestion() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm, open: "decision/d1")
        let second = app.el("decision.option.half")
        waitExists(second)
        second.click()
        waitText(app.el("decision.note"), contains: "Sent: Move €600 for now")
        waitGone(second)
        let undo = app.el("decision.undo")
        waitExists(undo)
        undo.click()
        for option in ["shift", "half", "keep"] { waitExists(app.el("decision.option.\(option)")) }

        let field = app.el("decision.questions.field")
        let content = app.el("shell.content")
        // A field below the window still counts as hittable, and the bar floats over the end of the page.
        let bar = app.el("decision.option.half")
        for _ in 0..<40 where !field.isHittable || field.frame.maxY > bar.frame.minY - 60 {
            content.scroll(byDeltaX: 0, deltaY: -230)
        }
        waitExists(field)
        XCTAssertEqual(field.placeholderValue, "Ask about this decision")
        field.click()
        let question = "What would we learn from moving half?"
        field.typeText(question)
        let send = app.el("decision.questions.send")
        XCTAssertTrue(send.isEnabled)
        app.typeKey(.return, modifierFlags: [])
        let messages = app.el("decision.questions").descendants(matching: .any)
        waitExists(messages.matching(NSPredicate(format: "label CONTAINS %@", question)).firstMatch)
        for option in ["shift", "half", "keep"] { waitExists(app.el("decision.option.\(option)")) }
    }

    /// A teammate who may read a decision but not decide it sees who decides, and no Approve, Decline or Undo. A
    /// teammate has no Decide pin (the hub gives pins to the owner), so the decision is opened as a link would open it.
    @MainActor func testWhoDecides() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        try await hub.act(["type": "access.set", "topicId": "paid", "personId": "tom-ahrens", "access": ["kind": "all", "stages": []]])
        let d1 = try await hub.get("/decisions/d1", as: "tom-ahrens")
        XCTAssertEqual(d1["canDecide"] as? Bool, false, "precondition: Tom may read d1 but not decide it")
        let app = launchApp(gtm: gtm, viewer: "tom-ahrens", open: "decision/d1")
        waitExists(app.el("decision.page"), timeout: 10)
        waitText(app.el("decision.title"), contains: d1["title"] as? String ?? "?")
        waitText(app.el("decision.whoDecides"), contains: d1["whyYours"] as? String ?? "decides")
        XCTAssertFalse(app.el("decision.approve").exists, "no Approve for a reader who may not decide")
        XCTAssertFalse(app.el("decision.decline").exists, "no Decline either")
        XCTAssertFalse(app.el("decision.undo").exists, "no Undo either")
    }

    /// A link to a decision the person may not read opens nothing and says so quietly.
    @MainActor func testLinkToAForbiddenDecision() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm, viewer: "jonas-falk", open: "decision/d1")
        waitExists(app.el("shell.notice"), timeout: 10)
        XCTAssertFalse(app.el("decision.page").exists, "no decision page for someone who may not read it")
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

    @MainActor func testSharedLaterAndOptionsFitANarrowDecisionColumn() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url", gtm.absoluteString, "--window-size", "960x700", "--reset-state",
                               "--defaults-suite", "com.morndo.Morndo.ui-tests", "--open", "decision/d1"]
        app.launch()
        let later = app.el("decision.later")
        assertButtonsFitPage(["decision.later", "decision.option.shift", "decision.option.half", "decision.option.keep"], in: app)

        later.click()
        waitExists(app.menuItems.matching(NSPredicate(format: "title BEGINSWITH %@", "In an hour")).firstMatch)
        XCTAssertFalse(app.menuItems["Choose a date…"].exists)
        app.typeKey(.escape, modifierFlags: [])

        app.el("sidebar.pin.t-decide").click()
        for kind in ["decisions", "tasks", "later"] { waitExists(app.el("decide.group.\(kind)")) }
        let parked = app.el("decide.item.sample-cover--v1")
        waitExists(parked)
        parked.click()
        waitExists(app.el("decision.bringBack"))
    }

    @MainActor func testFiledTaskSectionsAndActionsFitANarrowDecisionColumn() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url", gtm.absoluteString, "--window-size", "960x700", "--reset-state",
                               "--defaults-suite", "com.morndo.Morndo.ui-tests", "--open", "decision/sample-owner-task--v1"]
        app.launch()

        assertButtonsFitPage(["decision.later", "decision.approve", "decision.change"], in: app)

        for (id, label) in [("decision.section.1", "Why only you"), ("decision.section.2", "Steps"),
                            ("decision.examples", "Examples"), ("decision.section.4", "If you do nothing")] {
            let section = app.el(id)
            waitExists(section)
            XCTAssertEqual(section.label, label)
        }
    }

    @MainActor private func assertButtonsFitPage(
        _ ids: [String], in app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line
    ) {
        let page = app.el("shell.content")
        waitExists(page, file: file, line: line)
        var frames: [(id: String, frame: CGRect)] = []
        for id in ids {
            let button = app.el(id)
            waitExists(button, file: file, line: line)
            XCTAssertTrue(button.isHittable, "\(id) is hittable", file: file, line: line)
            let frame = button.frame
            XCTAssertTrue(page.frame.contains(frame), "\(id) fits inside the page", file: file, line: line)
            for other in frames {
                XCTAssertTrue(frame.intersection(other.frame).isEmpty, "\(id) overlaps \(other.id)", file: file, line: line)
            }
            frames.append((id, frame))
        }
    }

    @MainActor func testTaskAndLaterPagesShowTheirDueAndTaskWords() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        app.el("sidebar.pin.t-decide").click()
        let task = app.el("decide.item.sample-owner-task--v1")
        waitExists(task)
        XCTAssertEqual(task.value as? String, "Sample office · 3 min · Due Wednesday")
        task.click()

        waitText(app.el("decision.state"), contains: "Due Wednesday")
        waitText(app.el("decision.approve"), contains: "I called")
        waitText(app.el("decision.change"), contains: "Answer in my own words")
        waitText(app.el("decision.note"), contains: "If you do nothing: The print slot goes to the next customer.")
        let field = app.el("decision.questions.field")
        let content = app.el("shell.content")
        for _ in 0..<12 where !field.isHittable { content.scroll(byDeltaX: 0, deltaY: -180) }
        waitExists(field)
        XCTAssertEqual(field.placeholderValue, "Ask about this task")
        waitText(app.el("decision.questions.note"), contains: "A question is not an answer. The task stays open.")

        app.el("sidebar.pin.t-decide").click()
        let parked = app.el("decide.item.sample-cover--v1")
        waitExists(parked)
        parked.click()
        waitText(app.el("decision.state"), contains: "Due Wednesday")
        waitExists(app.el("decision.bringBack"))
    }

}
