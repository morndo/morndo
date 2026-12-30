import XCTest

final class LaneCloseUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor func testCloseFromTheLanePageHeader() async throws {
        let base = try await Pool.fresh("gtm")
        let hub = Standin(base: base)
        let laneID = "brand-list"
        let view = try await hub.get("/lanes/\(laneID)")
        let title = try XCTUnwrap(view["title"] as? String)
        XCTAssertEqual(view["stateWord"] as? String, "Working")

        let app = launchApp(gtm: base)
        defer { app.terminate() }
        let row = sidebarLane(laneID, group: "partnerships", in: app)
        row.click()
        waitExists(app.el("lane.page"))
        waitText(app.el("lane.title"), contains: title)
        let close = app.el("lane.close")
        waitExists(close)
        XCTAssertTrue(close.isHittable)
        XCTAssertEqual(close.label, "Close lane")

        close.click()
        let confirm = app.el("lane.close.confirm")
        waitExists(confirm)
        waitExists(app.staticTexts["\(title) is still working. Close it? The agent stops."].firstMatch)
        XCTAssertTrue(row.exists)
        confirm.click()

        waitExists(app.staticTexts["Closed \(title)"].firstMatch)
        waitExists(app.el("brief.page"))
        waitGone(app.el("lane.page"))
        waitGone(row)
    }

    @MainActor func testCloseFromTheManagerTablesContextMenu() async throws {
        let base = try await Pool.fresh("gtm")
        let hub = Standin(base: base)
        let title = "Sort the sample notes"
        let result = try await hub.act(["type": "lane.file", "text": title, "topicId": "content"])
        let laneID = try XCTUnwrap(result["laneId"] as? String)

        let app = launchApp(gtm: base)
        defer { app.terminate() }
        let sidebarRow = sidebarLane(laneID, group: "content", in: app)
        app.el("sidebar.manager").click()
        waitExists(app.el("manager.lanes"))
        let row = app.el("manager.lane.\(laneID)")
        waitExists(row)
        row.rightClick()
        let close = app.el("lane.row.close")
        waitExists(close)
        XCTAssertEqual(close.title, "Close lane")   // a macOS menu item shows its text as its title
        close.click()

        let confirm = app.el("lane.close.confirm")
        waitExists(confirm)
        waitExists(app.staticTexts["Close \(title)? The agent stops."].firstMatch)
        XCTAssertEqual(confirm.label, "Close")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(confirm.exists)
        app.typeKey(.escape, modifierFlags: [])
        waitGone(confirm)
        XCTAssertTrue(row.exists)
        XCTAssertTrue(sidebarRow.exists)

        row.rightClick()
        waitExists(close)
        close.click()
        waitExists(confirm)
        confirm.click()

        waitExists(app.staticTexts["Closed \(title)"].firstMatch)
        waitGone(row)
        waitGone(sidebarRow)
        XCTAssertFalse(app.el("lane.close.confirm").exists)
        waitExists(app.el("manager.page"))
    }

    @MainActor private func sidebarLane(_ id: String, group: String, in app: XCUIApplication) -> XCUIElement {
        let row = app.el("sidebar.lane.\(id)")
        if !row.waitForExistence(timeout: 4) {
            let header = app.el("sidebar.group.\(group)")
            waitExists(header)
            header.click()
        }
        waitExists(row)
        return row
    }
}
