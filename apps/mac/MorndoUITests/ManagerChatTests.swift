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
        let rows = (sidebar["managerLanes"] as? [[String: Any]]) ?? []
        let managerRow = try XCTUnwrap(rows.first { ($0["title"] as? String) == "manager" }, "the stand-in lists the Manager's session lane")
        let app = launchApp(gtm: gtm)
        openManagerChat(app)
        waitExists(app.el("lane.question.0"), timeout: 15)
        XCTAssertFalse(app.el("sidebar.lane.\(managerRow["id"] as? String ?? "?")").exists, "the Manager row stays the one row")
        XCTAssertEqual(app.el("chat.title").label, "Manager")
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
}
