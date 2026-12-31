import AppKit
import XCTest

final class OwnPagesUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor func testOpensBothPagesFromTheBriefAndCopiesAnOrderCode() async throws {
        let gtm = try await Pool.fresh("gtm")
        let board = NSPasteboard.withUniqueName()
        defer { board.releaseGlobally() }
        let app = launchApp(gtm: gtm, environment: ["MORNDO_TEST_PAGE_PASTEBOARD": board.name.rawValue])
        waitExists(app.el("brief.page"))
        let inventory = app.links["Juniper shed inventory"].firstMatch
        for _ in 0..<18 where !inventory.isHittable { app.el("shell.content").scroll(byDeltaX: 0, deltaY: -450) }
        waitExists(inventory)
        inventory.click()
        waitExists(app.el("page.view"))
        waitText(app.el("page.title"), contains: "Juniper shed inventory")
        let copy = app.webViews.buttons["Copy"].firstMatch
        waitExists(copy)
        copy.click()
        waitExists(app.webViews.buttons["Copied"].firstMatch, timeout: 1.4)
        XCTAssertEqual(board.string(forType: .string), "JUN-04")

        app.el("toolbar.back").click()
        let hostile = app.links["hostile sample page"].firstMatch
        for _ in 0..<18 where !hostile.isHittable { app.el("shell.content").scroll(byDeltaX: 0, deltaY: -450) }
        waitExists(hostile)
        hostile.click()
        waitText(app.el("page.title"), contains: "Hostile sample page")
        waitExists(app.webViews.staticTexts["Isolation sample"].firstMatch)
    }

    @MainActor func testFindsPagesInThePaletteAndOpensARow() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.page"))
        app.typeKey("k", modifierFlags: .command)
        let field = app.el("palette.field")
        waitExists(field)
        field.typeText("Pages")
        let entry = app.buttons["Pages"].firstMatch
        waitExists(entry)
        entry.click()

        waitExists(app.el("pages.list"))
        XCTAssertFalse(app.el("toolbar.comment").exists)
        let row = app.el("pages.row.sample-inventory")
        waitExists(row)
        row.click()
        waitExists(app.el("page.view"))
        waitText(app.el("page.title"), contains: "Juniper shed inventory")
        XCTAssertFalse(app.el("toolbar.comment").exists)
        app.typeKey("c", modifierFlags: [])
        XCTAssertFalse(app.el("comment.bar").exists)
    }
}
