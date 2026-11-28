import XCTest

/// Window behavior the locked lane tests do not reach: the new-lane field's keyboard, the composer's after Start,
/// and the newest line while a card is open.
final class LaneWindowTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// The task field takes the first keystrokes from the sidebar and from ⌘K, without a click on the field.
    @MainActor func testNewLaneFieldTakesTheFirstKeystrokes() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.page"))
        app.el("sidebar.newLane").click()
        try await typeIntoNewLane(app, "orchard notes")
        app.buttons["Cancel"].click()
        waitGone(app.el("newLane.sheet"))

        app.typeKey("k", modifierFlags: .command)
        waitExists(app.el("palette"))
        app.typeKey(.return, modifierFlags: [])
        try await typeIntoNewLane(app, "second draft")
    }

    /// After Start, typing goes into the lane's composer.
    @MainActor func testStartLeavesTheComposerReadyForTyping() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.page"))
        app.el("sidebar.newLane").click()
        let field = app.el("newLane.text")
        waitExists(field)
        field.click()
        field.typeText("SCENARIO hello")
        app.el("newLane.topic").click()
        app.menuItems["Content"].click()
        app.el("newLane.start").click()
        waitGone(app.el("newLane.sheet"), timeout: 8)
        let composer = app.el("lane.composer")
        waitExists(composer, timeout: 10)
        let deadline = Date().addingTimeInterval(2)
        var focused = false
        while Date() < deadline {
            if (composer.value(forKey: "hasKeyboardFocus") as? Bool) == true {
                focused = true
                break
            }
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTAssertTrue(focused, "after Start the composer has the keyboard")
        app.typeText("orchard follow up")
        waitText(composer, contains: "orchard follow up", timeout: 2)
    }

    /// A line sent while a permission is open stays on screen, above the card.
    @MainActor func testNewestLineStaysAboveAnOpenCard() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let laneId = try await fileLane(hub, "SCENARIO permissionfold")
        let app = launchApp(gtm: gtm)
        let row = app.el("sidebar.lane.\(laneId)")
        if !row.waitForExistence(timeout: 4) { app.el("sidebar.group.content").click() }
        waitExists(row)
        row.click()
        waitExists(app.el("lane.page"))
        waitExists(app.el("lane.action.allow"), timeout: 10)
        let composer = app.el("lane.composer")
        composer.click()
        composer.typeText("still watching the end")
        app.el("lane.send").click()
        let deadline = Date().addingTimeInterval(8)
        var line: XCUIElement?
        while Date() < deadline {
            line = app.all(prefix: "lane.item.").first { $0.label.contains("still watching the end") }
            if line != nil { break }
            try await Task.sleep(for: .milliseconds(200))
        }
        let item = try XCTUnwrap(line, "the sent line never joined the conversation")
        let settle = Date().addingTimeInterval(2)
        var above = false
        var itemFrame = item.frame
        var cardFrame = CGRect.zero
        while Date() < settle {
            itemFrame = item.frame
            cardFrame = app.all(prefix: "lane.card.").first { $0.exists }?.frame ?? .zero
            let window = app.windows.firstMatch.frame
            if window.intersects(itemFrame), cardFrame.height > 1, itemFrame.maxY <= cardFrame.minY + 2 {
                above = true
                break
            }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertTrue(above, "the newest line sits under the card (line \(itemFrame), card \(cardFrame))")
    }

    @MainActor private func typeIntoNewLane(_ app: XCUIApplication, _ words: String) async throws {
        let field = app.el("newLane.text")
        waitExists(field)
        let deadline = Date().addingTimeInterval(2)
        var focused = false
        while Date() < deadline {
            if (field.value(forKey: "hasKeyboardFocus") as? Bool) == true {
                focused = true
                break
            }
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTAssertTrue(focused, "the task field has the keyboard when the sheet opens")
        app.typeText(words)
        waitText(field, contains: words, timeout: 2)
    }
}
