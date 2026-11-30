// The ⌘K palette and the floating chat (locked; docs/design/cockpit/README.md "Chat").

import XCTest

final class PaletteChatTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// ⌘K opens the palette with its field ready; it offers New lane; typing narrows it; Escape closes it.
    @MainActor func testCommandK() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.page"))
        app.typeKey("k", modifierFlags: .command)
        waitExists(app.el("palette"))
        let field = app.el("palette.field")
        waitExists(field)
        XCTAssertTrue((field.value(forKey: "hasKeyboardFocus") as? Bool) ?? false, "the palette's field has the focus")
        let rows = app.all(prefix: "palette.row.")
        XCTAssertTrue(rows.contains { $0.label.contains("New lane") }, "the palette offers New lane")
        field.typeText("skill")
        let narrowed = app.all(prefix: "palette.row.")
        XCTAssertFalse(narrowed.isEmpty)
        XCTAssertLessThan(narrowed.count, rows.count, "typing narrows the palette")
        app.typeKey(.escape, modifierFlags: [])
        waitGone(app.el("palette"))
    }

    /// The chat is closed until Chat is pressed, then floats bottom right at 440 by 720 points without pushing the page.
    @MainActor func testFloatingChat() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        try requireWindow(app, atLeast: CGSize(width: 1000, height: 850), for: "the floating chat is 440 by 720 points")
        waitExists(app.el("brief.page"))
        XCTAssertFalse(app.el("chat.panel").exists, "the chat starts closed")
        let contentBefore = app.el("shell.content").frame
        app.el("toolbar.chat").click()
        let panel = app.el("chat.panel")
        waitExists(panel)
        XCTAssertEqual(panel.frame.width, 440, accuracy: 4)
        XCTAssertEqual(panel.frame.height, 720, accuracy: 4)
        let window = app.windows.firstMatch.frame
        XCTAssertLessThan(abs(window.maxX - panel.frame.maxX), 40, "the chat sits at the right")
        XCTAssertLessThan(abs(window.maxY - panel.frame.maxY), 40, "the chat sits at the bottom")
        XCTAssertEqual(app.el("shell.content").frame, contentBefore, "the chat does not push the page")
        let send = app.el("chat.send")
        waitExists(send)
        XCTAssertFalse(send.isEnabled, "Send stays grey until there is something to send")
        let composer = app.el("chat.composer")
        composer.click()
        composer.typeText("What is stuck?")
        XCTAssertTrue(send.isEnabled, "Send turns on with text")
        app.typeKey(.escape, modifierFlags: [])
        waitGone(panel)
        app.el("toolbar.chat").click()
        waitExists(app.el("chat.panel"))
        app.el("sidebar.pin.t-decide").click()
        waitGone(app.el("chat.panel"))
    }

    /// Sending in the chat posts to the page's thread at the hub and shows the answer.
    @MainActor func testChatSendsToTheHub() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.page"))
        app.el("toolbar.chat").click()
        let composer = app.el("chat.composer")
        waitExists(composer)
        composer.click()
        composer.typeText("Summarise the brief for me")
        app.el("chat.send").click()
        let brief = try await hub.get("/brief")
        let lede = String((brief["lede"] as? String ?? "?").prefix(30))
        var mine = false, reply = false
        for _ in 0..<50 where !(mine && reply) {
            let messages = app.all(prefix: "chat.message.")
            mine = messages.contains { $0.label.contains("Summarise the brief for me") }
            reply = messages.contains { $0.label.contains(lede) }
            try await Task.sleep(for: .milliseconds(200))
        }
        XCTAssertTrue(mine, "my message shows in the chat")
        XCTAssertTrue(reply, "the Manager's answer from the record shows in the chat (it starts “\(lede)”)")
        let threads = try await hub.get("/threads/general")
        let texts = ((threads["messages"] as? [[String: Any]]) ?? []).compactMap { $0["text"] as? String }
        XCTAssertTrue(texts.contains("Summarise the brief for me"), "the hub holds the message")
    }
}
