// What the final hand walk found, as tests: words that come back keep the caret at their end with nothing selected, and a
// deal's comment count sits inside its row, vertically centred. Made-up data only (the stand-in's demo records).

import XCTest

final class FinalWalkTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor private func launch(_ hub: URL, size: String = "1440x900") -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url", hub.absoluteString, "--window-size", size, "--reset-state", "--defaults-suite", "com.morndo.Morndo.ui-tests"]
        app.launchInForeground()
        return app
    }

    @MainActor private func openPartnerships(_ app: XCUIApplication) {
        let row = app.el("sidebar.group.partnerships")
        waitExists(row, timeout: 20)
        row.rightClick()
        let open = app.menuItems["Open Partnerships"]
        XCTAssertTrue(open.waitForExistence(timeout: 4))
        open.click()
        waitText(app.el("topic.verdict"), contains: "Behind plan")
        waitExists(app.el("topic.deal.1"))
    }

    /// A comment's words kept when its box closes come back when the box opens again: the caret is at their end and nothing
    /// is selected, so the next keystroke adds to them instead of replacing them.
    @MainActor func testARestoredCommentDraftComesBackWithTheCaretAtItsEnd() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launch(gtm)
        openPartnerships(app)
        app.el("toolbar.comment").click()
        let deal = app.el("comment.target.item.deal.Brightmoor Retail")
        waitExists(deal)
        app.reveal(deal)
        deal.click()
        let field = app.el("comment.box.field")
        waitExists(field)
        field.typeText("Half a thought")
        app.typeKey(.escape, modifierFlags: [])
        waitGone(app.el("comment.box"))
        app.reveal(deal)
        deal.click()
        waitExists(field)
        XCTAssertEqual(field.value as? String, "Half a thought", "the words come back")
        try await Task.sleep(for: .milliseconds(500))
        app.typeText(" and more")
        XCTAssertEqual(field.value as? String, "Half a thought and more", "typing goes after the words, none are selected")
    }

    /// The chat's unsent words, back after the chat was closed and opened again: caret at their end, nothing selected.
    @MainActor func testTheChatsRestoredWordsComeBackWithTheCaretAtTheirEnd() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launch(gtm)
        waitExists(app.el("brief.page"), timeout: 20)
        app.el("toolbar.chat").click()
        let composer = app.el("chat.composer")
        waitExists(composer)
        composer.click()
        composer.typeText("Half a thought")
        app.el("toolbar.chat").click()
        waitGone(app.el("chat.panel"))
        app.el("toolbar.chat").click()
        waitExists(composer)
        XCTAssertEqual(composer.value as? String, "Half a thought", "the words come back")
        try await Task.sleep(for: .milliseconds(500))
        app.typeText(" and more")
        XCTAssertEqual(composer.value as? String, "Half a thought and more", "typing goes after the words, none are selected")
    }

    /// A deal's comment count stands inside its row, vertically centred on it: not on the divider between two rows.
    @MainActor func testADealsCommentCountSitsInsideItsRowCentred() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let target: [String: Any] = ["kind": "item", "item": ["kind": "deal", "id": "Brightmoor Retail", "label": "Brightmoor Retail"]]
        try await hub.act(["type": "comment.create", "page": ["kind": "topic", "id": "partnerships"], "target": target,
                           "text": "Who owns partners there? Please check before the call."])
        let app = launch(gtm)
        openPartnerships(app)
        let pin = app.el("comment.pin.item.deal.Brightmoor Retail")
        waitExists(pin)
        let row = app.el("topic.deal.1").frame
        XCTAssertTrue(row.insetBy(dx: -1, dy: -1).contains(pin.frame), "the count \(pin.frame) lies inside its row \(row)")
        XCTAssertEqual(pin.frame.midY, row.midY, accuracy: 2, "and is centred on it (count \(pin.frame), row \(row))")
    }
}
