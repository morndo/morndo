// New lane as the mock-up's palette (look round 03; .keryx/runs/mac-foundation/PLAN.md, LD3): Return files what was
// typed as its own lane with the chosen engine and topic, and the palette stays open for the next one. Made-up text.

import XCTest

final class NewLaneTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// Tab changes the engine, a topic's row chooses the topic, and each Return files one lane there: the field is empty
    /// again and keeps the keyboard, so several go in a row. Escape closes the palette.
    @MainActor func testSeveralInARow() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.page"))
        app.el("sidebar.newLane").click()
        let field = app.el("palette.field")
        waitExists(field)
        waitText(app.el("palette.engine"), contains: "Auto")
        app.typeKey(.tab, modifierFlags: [])
        waitText(app.el("palette.engine"), contains: "Claude")
        let content = app.all(prefix: "palette.row.").first { $0.label.contains("New lane in Content") }
        XCTAssertNotNil(content, "the palette lists the topics")
        content?.click()
        waitText(app.el("palette.topic"), contains: "Content")

        let asks = ["Draft three subject lines for the spring webinar invite", "List five speakers for the spring webinar"]
        for ask in asks {
            try await waitFocused(field)
            app.typeText(ask)
            waitText(field, contains: ask, timeout: 2)
            app.typeKey(.return, modifierFlags: [])
            try await waitEmpty(field)
            XCTAssertTrue(app.el("palette").exists, "the palette stays open for the next one")
            let receipt = app.el("shell.toast").descendants(matching: .staticText)
                .matching(NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", "Filed under Content", "Filed under Content")).firstMatch
            XCTAssertTrue(receipt.waitForExistence(timeout: 8), "the receipt says where the lane went")
        }

        let sidebar = try await hub.get("/sidebar")
        let group = (sidebar["groups"] as? [[String: Any]])?.first { $0["id"] as? String == "content" }
        let lanes = (group?["lanes"] as? [[String: Any]]) ?? []
        for ask in asks {
            let lane = try XCTUnwrap(lanes.first { $0["title"] as? String == ask }, "“\(ask)” is a lane under Content")
            let id = try XCTUnwrap(lane["id"] as? String)
            let view = try await hub.get("/lanes/\(id)")
            XCTAssertEqual(view["model"] as? String, "claude", "the lane has the engine Tab chose")
        }
        app.typeKey(.escape, modifierFlags: [])
        waitGone(app.el("palette"))
    }

    @MainActor private func waitFocused(_ field: XCUIElement, file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline {
            if (field.value(forKey: "hasKeyboardFocus") as? Bool) == true { return }
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTFail("the palette's field does not have the keyboard", file: file, line: line)
    }

    @MainActor private func waitEmpty(_ field: XCUIElement, file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = Date().addingTimeInterval(8)
        while Date() < deadline {
            if ((field.value as? String) ?? "").isEmpty { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTFail("the field still holds “\(field.value as? String ?? "")” after Return", file: file, line: line)
    }
}
