// The Mac's chat with the Manager follows the Manager onto its session (plan item M6). The stand-in presents the Manager
// as a session lane when the pool is asked for one (`manager=<first message>`): a lane titled "manager" that the
// sidebar's Manager lanes list, running the scripted agent CLI. Without that the Manager is a window and the chat is the
// hub's thread, as before.

import XCTest

final class ManagerChatTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor func openManagerChat(_ app: XCUIApplication) {
        waitExists(app.el("sidebar.manager"))
        app.el("sidebar.manager").click()
        waitExists(app.el("manager.page"))
        if !app.el("chat.panel").exists { app.el("toolbar.chat").click() }
        waitExists(app.el("chat.panel"))
    }

    /// The messages the reader wrote in the hub's Manager thread, which is where the hub's queue takes them from.
    static func spoken(_ hub: Standin, _ text: String) async throws -> Int {
        let thread = try await hub.get("/threads/manager")
        let messages = (thread["messages"] as? [[String: Any]]) ?? []
        return messages.filter { ($0["text"] as? String) == text }.count
    }

    /// The Manager as a session: its conversation is in the chat, its question is answered there, and what the person
    /// writes goes through the hub's queue once.
    @MainActor func testTheManagersSessionIsTheChat() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true, manager: "SCENARIO question")
        let hub = Standin(base: gtm)
        let sidebar = try await hub.get("/sidebar")
        let manager = try XCTUnwrap(sidebar["manager"] as? [String: Any], "the stand-in names the Manager's lane")
        XCTAssertEqual(manager["kind"] as? String, "session")
        let app = launchApp(gtm: gtm)
        openManagerChat(app)
        waitExists(app.el("lane.question.0"), timeout: 15)
        XCTAssertFalse(app.el("sidebar.lane.\(manager["laneId"] as? String ?? "?")").exists, "the Manager row stays the one row")
        waitText(app.el("chat.title"), contains: "Manager")
        app.el("lane.question.0.other").click()
        app.el("lane.question.0.other").typeText("my-own-name.txt")
        app.el("lane.question.1.option.0").click()
        app.el("lane.action.submit").click()
        waitGone(app.el("lane.question.0"))
        let said = "Park the webinar lane"
        let composer = app.el("lane.composer")
        waitExists(composer)
        composer.click()
        composer.typeText(said)
        app.el("lane.send").click()
        // The hub receipt stays with the words in the session conversation.
        var shown = false
        for _ in 0..<40 {
            shown = app.all(prefix: "lane.item.").contains { $0.label == said }
            if shown { break }
            try await Task.sleep(for: .milliseconds(250))
        }
        XCTAssertTrue(shown, "the sent words “\(said)” are visible in the Manager's thread")
        waitText(app.el("chat.delivery"), contains: "Arrived")
        // The scripted Manager quotes the send in its reply. Count the owner's exact row separately.
        let reply = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier BEGINSWITH %@ AND label == %@", "lane.item.", "echo: \(said)"
        )).firstMatch
        waitExists(reply)
        XCTAssertEqual(app.all(prefix: "lane.item.").filter { $0.label == said }.count, 1, "shown once")
        var count = 0
        for _ in 0..<40 {
            count = try await Self.spoken(hub, said)
            if count > 0 { break }
            try await Task.sleep(for: .milliseconds(250))
        }
        XCTAssertEqual(count, 1, "the hub's queue took the message once")
        try await Task.sleep(for: .seconds(1))
        let again = try await Self.spoken(hub, said)
        XCTAssertEqual(again, 1, "and once only")
        XCTAssertEqual(app.el("lane.composer").value as? String ?? "", "", "the composer is empty once it was sent")
    }

    @MainActor func testManagerWindowSendAndFoldedNotes() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        openManagerChat(app)
        let first = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "chat.notes.", "2 notes between agents")).firstMatch
        waitExists(first)
        let disclosure = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "chat.notes.", "1 note between agents")).firstMatch
        let detail = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "chat.note.", "I left the checklist with Orchard."
        )).firstMatch
        waitExists(disclosure)
        disclosure.click()
        waitExists(detail)
        disclosure.click()
        waitGone(detail)
        let words = "Check the orchard gate."
        let composer = app.el("chat.composer")
        composer.click()
        composer.typeText(words)
        app.el("chat.send").click()
        waitText(app.el("chat.delivery"), contains: "Arrived")
        XCTAssertEqual(app.all(prefix: "chat.message.").filter { $0.label == "You: \(words)" }.count, 1)
        let thread = try await Standin(base: gtm).get("/threads/manager")
        let rows = try XCTUnwrap(thread["messages"] as? [[String: Any]])
        let sent = try XCTUnwrap(rows.firstIndex { ($0["text"] as? String) == words })
        let answer = try XCTUnwrap(rows.dropFirst(sent + 1).first?["text"] as? String)
        let answerRow = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "chat.message.", answer
        )).firstMatch
        waitExists(answerRow)
    }

    /// The Manager as a window: the chat is the hub's thread, as it was.
    @MainActor func testTheManagersWindowKeepsTheThread() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        openManagerChat(app)
        waitExists(app.el("chat.composer"))
        XCTAssertFalse(app.el("lane.composer").exists)
        let composer = app.el("chat.composer")
        composer.click()
        composer.typeText("What is stuck?")
        app.el("chat.send").click()
        waitText(app.el("chat.title"), contains: "Manager")
        waitExists(app.el("chat.panel"))
    }

    @MainActor func testSendingWhileReadingAnOpenGroupBringsTheOwnersRowIntoView() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        for index in 1...14 {
            try await hub.act(["type": "message.send", "threadId": "manager", "text": "Check orchard gate \(index)."])
        }
        let app = launchApp(gtm: gtm)
        openManagerChat(app)
        app.el("chat.panel").scroll(byDeltaX: 0, deltaY: 5_000)
        let disclosure = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "chat.notes.")).firstMatch
        waitExists(disclosure)
        disclosure.click()
        let composer = app.el("chat.composer")
        composer.click()
        composer.typeText("Check the path by the orchard.")
        app.el("chat.send").click()
        let row = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "chat.message.", "Check the path by the orchard."
        )).firstMatch
        waitExists(row)
        XCTAssertTrue(row.isHittable)
    }

    @MainActor private func visible(_ row: XCUIElement, in scroll: XCUIElement) {
        let shows = NSPredicate { _, _ in
            row.exists && scroll.exists && scroll.frame.contains(CGPoint(x: row.frame.midX, y: row.frame.midY))
        }
        let wait = XCTNSPredicateExpectation(predicate: shows, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [wait], timeout: 8), .completed, "The newest row is inside the chat.")
    }

    @MainActor func testOpensAtTheNewestMessageInBothChatPositions() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        for index in 1...14 {
            try await hub.act(["type": "message.send", "threadId": "manager", "text": "Check orchard gate \(index)."])
        }
        let thread = try await hub.get("/threads/manager")
        let rows = try XCTUnwrap(thread["messages"] as? [[String: Any]])
        let newest = try XCTUnwrap(rows.last?["id"] as? String)
        let app = launchApp(gtm: gtm)
        openManagerChat(app)
        let scroll = app.el("chat.messages")
        let last = app.el("chat.message.\(newest)")
        visible(last, in: scroll)
        scroll.scroll(byDeltaX: 0, deltaY: 5_000)
        app.el("chat.close").click()
        waitGone(app.el("chat.panel"))
        app.el("toolbar.chat").click()
        visible(last, in: scroll)
        app.el("chat.dock").click()
        waitGone(app.el("chat.close"))
        visible(last, in: scroll)
        scroll.scroll(byDeltaX: 0, deltaY: 5_000)
        app.el("sidebar.pin.t-brief").click()
        waitExists(app.el("brief.page"))
        app.el("sidebar.manager").click()
        waitExists(app.el("manager.page"))
        visible(last, in: scroll)
    }

    @MainActor func testOnlyNewestArrivalShowsBeneathTheRightBubble() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let first = try await hub.act(["type": "message.send", "threadId": "manager", "text": "Check the north gate."])
        let second = try await hub.act(["type": "message.send", "threadId": "manager", "text": "Check the east gate."])
        let firstId = try XCTUnwrap((first["message"] as? [String: Any])?["id"] as? String)
        let secondId = try XCTUnwrap((second["message"] as? [String: Any])?["id"] as? String)
        let app = launchApp(gtm: gtm)
        openManagerChat(app)
        let delivery = app.el("chat.delivery")
        waitText(delivery, contains: "Arrived")
        let earlier = app.el("chat.message.\(firstId)")
        let newest = app.el("chat.message.\(secondId)")
        waitExists(earlier)
        waitExists(newest)
        XCTAssertEqual(app.all(prefix: "chat.delivery").count, 1)
        XCTAssertGreaterThanOrEqual(delivery.frame.minY, newest.frame.maxY)
        XCTAssertEqual(delivery.frame.maxX, newest.frame.maxX, accuracy: 3)
    }

    @MainActor func testFileNameIsInThePillAndTheBubbleHasOnlyTheCaption() async throws {
        let gtm = try await Pool.fresh("gtm")
        let reply = try await Standin(base: gtm).act([
            "type": "message.send", "threadId": "manager", "text": "orchard.pdf — Gate plans",
            "attachment": ["name": "orchard.pdf", "url": "https://office.example/api/files/11111111111111111111111111111111"],
        ])
        let id = try XCTUnwrap((reply["message"] as? [String: Any])?["id"] as? String)
        let app = launchApp(gtm: gtm)
        openManagerChat(app)
        let pill = app.buttons.matching(identifier: "chat.file.\(id)").firstMatch
        waitText(pill, contains: "orchard.pdf")
        let caption = app.el("chat.message.\(id)")
        waitText(caption, contains: "Gate plans")
        XCTAssertFalse(caption.label.contains("orchard.pdf"))
    }

    @MainActor func testOpenedNotesGiveSenderTimeAndSummarizeTools() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        openManagerChat(app)
        let group = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS %@",
                                                    "chat.notes.", "4 notes between agents")).firstMatch
        waitExists(group)
        group.click()
        let section = app.descendants(matching: .any).matching(NSPredicate(
            format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "chat.note.", "Used Bash 2 times, Read"
        )).firstMatch
        waitText(section, contains: "Manager ·")
        XCTAssertTrue(section.label.contains("The checklist is ready."))
        XCTAssertEqual(section.label.components(separatedBy: "Manager ·").count, 2)
        XCTAssertFalse(section.label.contains("activity"))
        XCTAssertFalse(section.label.contains("lane-event"))
    }
}
