// Every lane's page is the mock-up's overview (look round 06, LD2a): a coding-agent lane opens on what was asked, where
// it stands and who is on it; its conversation is in the chat panel, where its asks are answered; "Answer in the chat"
// opens the chat at the ask. The lanes run in sessions of the pool's scripted CLI (scripts/fixtures/fake-claude.mjs).
// Made-up text only.

import XCTest

final class LanePageTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor func open(_ app: XCUIApplication, _ laneId: String, topic: String = "content") {
        let row = app.el("sidebar.lane.\(laneId)")
        if !row.waitForExistence(timeout: 4) { app.el("sidebar.group.\(topic)").click() }
        waitExists(row)
        row.click()
        waitExists(app.el("lane.page"))
    }

    /// The conversation's items inside the chat panel.
    @MainActor func chatText(_ app: XCUIApplication) -> String {
        app.el("chat.panel").descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "lane.item."))
            .allElementsBoundByIndex.map(\.label).joined(separator: "\n")
    }

    @MainActor func waitChat(_ app: XCUIApplication, contains text: String, timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line) {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if chatText(app).contains(text) { return }
            RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        }
        XCTFail("the chat never showed “\(text)”; it shows: \(chatText(app).suffix(300))", file: file, line: line)
    }

    @MainActor func inChat(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        app.el("chat.panel").descendants(matching: .any).matching(identifier: id).firstMatch
    }

    /// A coding-agent lane opens on its overview, from its session: the request, the state in a sentence, the agent's
    /// engine; none of its conversation is on the page. The Chat button (and ⌘J) opens the conversation in the chat panel,
    /// as wide as a diff needs.
    @MainActor func testACodingAgentLaneOpensOnItsOverviewAndItsConversationIsInTheChat() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let laneId = try await fileLane(Standin(base: gtm), "SCENARIO hello")
        let app = launchApp(gtm: gtm)
        try requireWindow(app, atLeast: CGSize(width: 1000, height: 600), for: "a coding-agent lane's chat is at least 690 points wide beside the sidebar")
        open(app, laneId)
        waitText(app.el("lane.asked"), contains: "SCENARIO hello")
        waitText(app.el("lane.asked.meta"), contains: "You to ")
        waitText(app.el("lane.standing"), contains: "Done.", timeout: 15)
        waitText(app.el("lane.standing"), contains: "Hello from the fake.")
        waitText(app.el("lane.state"), contains: "Done")
        waitText(app.el("lane.checklist.note"), contains: "wrote no to-do list")
        waitText(app.el("lane.engine"), contains: "Claude Code")
        waitExists(app.el("lane.who.agent"))
        XCTAssertFalse(app.el("chat.panel").exists, "the lane opens on its overview, the chat closed")
        XCTAssertTrue(app.all(prefix: "lane.item.").isEmpty, "none of the conversation is on the page")
        XCTAssertFalse(app.el("lane.composer").exists, "nor its composer")

        let page = app.el("lane.page").frame
        app.el("toolbar.chat").click()
        let panel = app.el("chat.panel")
        waitExists(panel)
        waitChat(app, contains: "SCENARIO hello")
        waitChat(app, contains: "Hello from the fake. Ünïcödé ✓ 日本語 🙂")
        XCTAssertTrue(inChat(app, "lane.composer").exists, "the composer is the chat's")
        XCTAssertTrue(inChat(app, "lane.model").exists, "with the engine")
        XCTAssertGreaterThanOrEqual(panel.frame.width, 690, "wide enough for an 80-column diff")
        XCTAssertEqual(app.el("lane.page").frame, page, "the floating chat does not push the page")
        app.typeKey("j", modifierFlags: .command)
        waitGone(panel)
        app.typeKey("j", modifierFlags: .command)
        waitExists(app.el("chat.panel"))
        waitChat(app, contains: "Hello from the fake.")
    }

    /// A permission is answered in the chat, where its input is shown: the page says what it waits for and offers the
    /// chat, never the answer itself.
    @MainActor func testAPermissionIsAnsweredInTheChat() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let laneId = try await fileLane(Standin(base: gtm), "SCENARIO permission")
        let app = launchApp(gtm: gtm)
        open(app, laneId)
        waitText(app.el("lane.standing"), contains: "wants to write notes/hello.txt", timeout: 15)
        waitText(app.el("lane.state"), contains: "Waits for you")
        waitExists(app.el("lane.answer"))
        XCTAssertFalse(app.el("lane.action.allow").exists, "the page never answers an ask itself")
        XCTAssertTrue(app.all(prefix: "lane.card.").isEmpty)

        app.el("toolbar.chat").click()
        waitExists(app.el("chat.panel"))
        let allow = inChat(app, "lane.action.allow")
        waitExists(allow, timeout: 10)
        let card = app.el("chat.panel").descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "lane.card.")).firstMatch
        XCTAssertTrue(card.label.contains("Write") && card.label.contains("notes/hello.txt"), "the request's bar in the chat (“\(card.label)”)")
        allow.click()
        waitGone(allow)
        waitChat(app, contains: "File created")
        waitChat(app, contains: "Created the file.")
        waitGone(app.el("lane.answer"), timeout: 10)
        waitText(app.el("lane.standing"), contains: "Created the file.", timeout: 10)
    }

    /// "Answer in the chat" opens the chat at the ask: floating, it opens with the question in view; kept as a sidebar
    /// and scrolled far up, it goes back to the newest line, the one that asks, and the question.
    @MainActor func testAnswerInTheChatLandsOnTheAsk() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        // A long first message (the CLI echoes it back), so the conversation is taller than the chat.
        let notes = (1...40).map { "Line \($0) of the orchard notes: pick the plums, sort them by size, and write it all down." }.joined(separator: "\n")
        let laneId = try await fileLane(hub, notes)
        let app = launchApp(gtm: gtm)
        open(app, laneId)
        waitText(app.el("lane.standing"), contains: "Done.", timeout: 20)
        let lane = try await hub.get("/lanes/\(laneId)")
        let sessionId = (lane["session"] as? [String: Any])?["sessionId"] as? String ?? ""
        let relay = try await RelayClient.connect(gtm, as: "mara-lind")
        defer { relay.close() }
        _ = try await relay.call("session.send", ["sessionId": sessionId, "text": "SCENARIO question"])
        let answer = app.el("lane.answer")
        waitExists(answer, timeout: 15)
        waitText(app.el("lane.standing"), contains: "Which file name should I use?")

        // Floating: the chat opens at the ask.
        answer.click()
        let panel = app.el("chat.panel")
        waitExists(panel)
        let question = inChat(app, "lane.question.0")
        waitExists(question, timeout: 10)
        XCTAssertTrue(question.isHittable, "the question is in view")
        XCTAssertTrue(panel.frame.contains(question.frame), "inside the chat")
        let asking = { app.el("chat.panel").descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "lane.line.")).allElementsBoundByIndex.first { $0.label.contains("Asking") } }
        let line = try XCTUnwrap(asking(), "the line that asks is in the chat")
        XCTAssertTrue(panel.frame.intersects(line.frame), "and in view (line \(line.frame), chat \(panel.frame))")

        // Kept as a sidebar and scrolled up, the page's button brings the chat back to the ask.
        inChat(app, "chat.dock").click()
        waitGone(app.el("chat.close"))
        let docked = app.el("chat.panel")
        waitExists(docked)
        let thread = docked.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
        for _ in 0..<4 { thread.scroll(byDeltaX: 0, deltaY: 1500) }
        try await Task.sleep(for: .seconds(1))
        let away = asking()
        XCTAssertTrue(away == nil || !docked.frame.intersects(away!.frame) || !away!.isHittable, "precondition: the line that asks is scrolled out of view")
        waitExists(app.el("lane.answer"))
        app.el("lane.answer").click()
        let end = Date().addingTimeInterval(5)
        var back = asking()
        while Date() < end, !(back.map { docked.frame.intersects($0.frame) && $0.isHittable } ?? false) {
            try await Task.sleep(for: .milliseconds(200))
            back = asking()
        }
        let landed = try XCTUnwrap(back, "the line that asks is back")
        XCTAssertTrue(docked.frame.intersects(landed.frame) && landed.isHittable, "the chat is at the ask (line \(landed.frame), chat \(docked.frame))")
        XCTAssertTrue(inChat(app, "lane.question.0").isHittable, "with the question in view")
        // Answer it there.
        inChat(app, "lane.question.0.option.0").click()
        inChat(app, "lane.question.1.option.0").click()
        inChat(app, "lane.action.submit").click()
        waitChat(app, contains: "\"Which file name should I use?\"=\"alpha.txt\"")
        waitGone(app.el("lane.answer"), timeout: 10)
    }

    /// With Reduce Motion on (round 05's debug override), "Answer in the chat" opens the chat at the ask all the same: its
    /// scroll to the ask goes through the motion helper and jumps.
    @MainActor func testAnswerInTheChatWithReduceMotionOn() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let laneId = try await fileLane(Standin(base: gtm), "SCENARIO question")
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url", gtm.absoluteString, "--window-size", "1440x900", "--reset-state",
                               "--defaults-suite", "com.morndo.Morndo.ui-tests", "--open", "lane/\(laneId)"]
        app.launchEnvironment["MORNDO_REDUCE_MOTION"] = "1"
        app.launch()
        waitExists(app.el("lane.page"), timeout: 15)
        let answer = app.el("lane.answer")
        waitExists(answer, timeout: 15)
        answer.click()
        waitExists(app.el("chat.panel"))
        let question = inChat(app, "lane.question.0")
        waitExists(question, timeout: 10)
        XCTAssertTrue(question.isHittable, "the question is in view")
        app.terminate()
    }
}
