// Replying to a decision (look round 04, rulings 1 and 4): Change something opens the decision's chat beside the
// decision with the keyboard in a composer that asks "What should change?"; what is sent is the decision's change
// request at the hub (`decision.change`); the decide bar's buttons stay whole, clear of the chat and in reach. Made-up
// text.

import XCTest

final class DecisionReplyTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor func testChangeSomethingRepliesBesideTheDecision() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let app = launchApp(gtm: gtm, open: "decision/d1")
        waitExists(app.el("decision.page"), timeout: 15)
        let change = app.el("decision.change")
        waitExists(change)
        change.click()
        let panel = app.el("chat.panel")
        waitExists(panel)
        let composer = app.el("chat.composer")
        waitExists(composer)
        try await waitFocused(composer)
        XCTAssertEqual(composer.placeholderValue, "What should change?")
        waitExists(app.el("chat.change"))

        for id in ["decision.change", "decision.option.half", "decision.option.keep", "decision.option.shift"] {
            let button = app.el(id)
            XCTAssertTrue(button.isHittable, "\(id) can be pressed with the chat open")
            XCTAssertFalse(button.frame.intersects(panel.frame), "\(id) is not under the chat (\(button.frame) and \(panel.frame))")
            XCTAssertLessThanOrEqual(button.frame.maxX, panel.frame.minX - 12 + 1, "\(id) ends left of the chat")
        }

        let words = "Keep €400 a week on LinkedIn for the people who already know us"
        app.typeText(words)
        app.typeKey(.return, modifierFlags: [])
        waitText(app.el("chat.changeRequest"), contains: words, timeout: 8)
        let d1 = try await hub.get("/decisions/d1")
        XCTAssertEqual(d1["changeRequest"] as? String, words, "the hub holds it as the decision's change request")
        let thread = try await hub.get("/threads/decision:d1")
        let texts = ((thread["messages"] as? [[String: Any]]) ?? []).compactMap { $0["text"] as? String }
        XCTAssertFalse(texts.contains(words), "it went to the decision, not into the chat as a message")
        XCTAssertNotEqual(composer.placeholderValue, "What should change?", "sent: the composer asks again")
    }

    /// Kept as a sidebar, the chat stands beside the page; Change something writes there, with the keyboard.
    @MainActor func testChangeSomethingBesideTheChatKeptAsASidebar() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let app = launchApp(gtm: gtm, open: "decision/d1")
        waitExists(app.el("decision.page"), timeout: 15)
        app.el("toolbar.chat").click()
        let dock = app.el("chat.dock")
        waitExists(dock)
        dock.click()
        waitGone(app.el("chat.close"))
        app.el("decision.change").click()
        let composer = app.el("chat.composer")
        try await waitFocused(composer)
        XCTAssertEqual(composer.placeholderValue, "What should change?")
        let panel = app.el("chat.panel")
        for id in ["decision.change", "decision.option.half", "decision.option.keep", "decision.option.shift"] {
            XCTAssertTrue(app.el(id).isHittable, "\(id) can be pressed")
            XCTAssertFalse(app.el(id).frame.intersects(panel.frame), "\(id) is beside the chat, not under it")
        }
        app.typeText("Make it a two-week test first")
        app.typeKey(.return, modifierFlags: [])
        waitText(app.el("chat.changeRequest"), contains: "two-week test", timeout: 8)
        let d1 = try await hub.get("/decisions/d1")
        XCTAssertEqual(d1["changeRequest"] as? String, "Make it a two-week test first")
    }

    @MainActor private func waitFocused(_ field: XCUIElement, file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = Date().addingTimeInterval(4)
        while Date() < deadline {
            if (field.value(forKey: "hasKeyboardFocus") as? Bool) == true { return }
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTFail("the composer does not have the keyboard", file: file, line: line)
    }
}
