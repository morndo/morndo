import XCTest

/// Window behavior the locked lane tests do not reach: the new-lane field's keyboard, the composer's after Start,
/// and the newest line while a card is open. (Look round 03: New lane is the palette, not a sheet; these drive it.)
final class LaneWindowTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// The task field takes the first keystrokes from the sidebar and from ⌘K, without a click on the field.
    @MainActor func testNewLaneFieldTakesTheFirstKeystrokes() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.page"))
        app.el("sidebar.newLane").click()
        try await typeIntoNewLane(app, "orchard notes")
        app.typeKey(.escape, modifierFlags: [])
        waitGone(app.el("palette"))

        app.typeKey("k", modifierFlags: .command)
        waitExists(app.el("palette"))
        try await typeIntoNewLane(app, "second draft")
    }

    /// After Start (Return files the lane; the receipt's Open opens it), typing goes into the lane's composer.
    @MainActor func testStartLeavesTheComposerReadyForTyping() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.page"))
        app.el("sidebar.newLane").click()
        let field = app.el("palette.field")
        waitExists(field)
        app.all(prefix: "palette.row.").first { $0.label.contains("New lane in Content") }?.click()
        waitText(app.el("palette.topic"), contains: "Content")
        app.typeText("SCENARIO hello")
        app.typeKey(.return, modifierFlags: [])
        let open = app.el("shell.toast.open")
        waitExists(open, timeout: 8)
        open.click()
        waitGone(app.el("palette"), timeout: 8)
        // Look round 06: the lane's composer is the chat's; ⌘J opens it.
        waitExists(app.el("lane.page"), timeout: 10)
        app.typeKey("j", modifierFlags: .command)
        waitExists(app.el("chat.panel"))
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
        // Look round 06: the conversation and its requests are the chat panel's.
        app.el("toolbar.chat").click()
        waitExists(app.el("chat.panel"))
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
        let field = app.el("palette.field")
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
        XCTAssertTrue(focused, "the task field has the keyboard when New lane opens")
        app.typeText(words)
        waitText(field, contains: words, timeout: 2)
    }
}
