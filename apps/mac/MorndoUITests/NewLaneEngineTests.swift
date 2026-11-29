// New lane's engines and Return (look round 04, rulings 5 to 7): an engine the session runtime cannot run stays on the
// list, says "Not in lanes yet" and is never chosen, by a click, Tab, the arrows or Return, so no lane is filed with
// it; Return files what was typed unless an arrow key picked a row; Terminal starts a terminal lane. Made-up text.

import XCTest

final class NewLaneEngineTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// GPT, Gemini and Grok (the hub's models the lanes cannot run) show, say so, and take no click; Tab goes round
    /// Auto, Claude and Terminal; the arrows pass over them; with only GPT's row showing, Return files the words with Auto.
    @MainActor func testEnginesTheLanesCannotRunAreNeverChosen() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.page"))
        app.el("sidebar.newLane").click()
        waitExists(app.el("palette.field"))
        let engine = app.el("palette.engine")
        waitText(engine, contains: "Auto")
        let gpt = try await row(app, "GPT")
        for name in ["GPT", "Gemini", "Grok"] {
            let line = try await row(app, name)
            XCTAssertTrue(line.label.contains("Not in lanes yet"), "\(name) says it does not run in lanes (“\(line.label)”)")
            XCTAssertFalse(line.label.contains("Connected") || line.label.contains("Add key"), "\(name) shows no sign-in state")
            XCTAssertFalse(line.isEnabled, "\(name) cannot be chosen")
        }

        gpt.click()
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertTrue(engine.label.hasSuffix("Auto"), "a click on GPT chooses nothing (the engine is “\(engine.label)”)")

        var seen: [String] = []
        for _ in 0..<3 {
            app.typeKey(.tab, modifierFlags: [])
            try await Task.sleep(for: .milliseconds(300))
            seen.append(engine.label)
        }
        XCTAssertEqual(seen, ["Model Claude", "Model Terminal", "Model Auto"], "Tab goes round the engines the lanes run")

        app.typeKey(.downArrow, modifierFlags: [])
        app.typeKey(.downArrow, modifierFlags: [])
        try await Task.sleep(for: .milliseconds(300))
        let selected = app.all(prefix: "palette.row.").filter(\.isSelected)
        XCTAssertEqual(selected.count, 1)
        XCTAssertTrue(selected.first?.label.contains("Terminal") ?? false, "two Downs from Auto: Claude, then Terminal, past GPT, Gemini and Grok")

        app.typeText("gpt")
        app.typeKey(.downArrow, modifierFlags: [])
        app.typeKey(.return, modifierFlags: [])
        try await waitEmpty(app.el("palette.field"))
        let lane = try await laneTitled("gpt", at: hub)
        XCTAssertTrue(lane["model"] == nil || lane["model"] is NSNull, "filed with Auto, not with GPT (model \(String(describing: lane["model"])))")
    }

    /// Words that find a row are still filed when Return is pressed; after an arrow key, Return makes the row's choice.
    @MainActor func testReturnFilesWhatIsTyped() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.page"))
        app.el("sidebar.newLane").click()
        let field = app.el("palette.field")
        waitExists(field)
        _ = try await row(app, "/weekly-summary")
        app.typeText("weekly update")
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(app.all(prefix: "palette.row.").contains { $0.label.contains("/weekly-summary") }, "the words find the skill")
        XCTAssertTrue(app.all(prefix: "palette.row.").filter(\.isSelected).isEmpty, "no row is selected while Return files the words")
        app.typeKey(.return, modifierFlags: [])
        try await waitEmpty(field)
        _ = try await laneTitled("weekly update", at: hub)

        app.typeText("research")
        app.typeKey(.downArrow, modifierFlags: [])
        app.typeKey(.return, modifierFlags: [])
        waitText(app.el("palette.topic"), contains: "Research")
        XCTAssertEqual((field.value as? String) ?? "", "", "the words only found the row")
    }

    /// Terminal, chosen with Tab, files the words as a terminal lane; its page opens on a shell.
    @MainActor func testTerminalStartsATerminalLane() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.page"))
        app.el("sidebar.newLane").click()
        waitExists(app.el("palette.field"))
        let engine = app.el("palette.engine")
        _ = try await row(app, "Terminal")
        app.typeKey(.tab, modifierFlags: [])
        app.typeKey(.tab, modifierFlags: [])
        waitText(engine, contains: "Terminal")
        app.typeText("A shell for the footfall checks")
        app.typeKey(.return, modifierFlags: [])
        let open = app.el("shell.toast.open")
        waitExists(open, timeout: 10)
        open.click()
        let terminal = app.el("lane.terminal")
        waitExists(terminal, timeout: 15)
        terminal.click()
        terminal.typeText("echo morndo-$((40+2))\r")
        let end = Date().addingTimeInterval(8)
        var screen = ""
        while Date() < end {
            screen = (terminal.value as? String) ?? ""
            if screen.contains("morndo-42") { break }
            try await Task.sleep(for: .milliseconds(200))
        }
        XCTAssertTrue(screen.contains("morndo-42"), "the lane is a shell (got “\(screen.suffix(200))”)")
    }

    /// A row of the palette by its title, once the hub's rows have come.
    @MainActor private func row(_ app: XCUIApplication, _ title: String, file: StaticString = #filePath, line: UInt = #line) async throws -> XCUIElement {
        let deadline = Date().addingTimeInterval(8)
        while Date() < deadline {
            if let found = app.all(prefix: "palette.row.").first(where: { $0.label.contains(title) }) { return found }
            try await Task.sleep(for: .milliseconds(150))
        }
        XCTFail("no palette row “\(title)”", file: file, line: line)
        throw StandinError.noURL(title)
    }

    @MainActor private func waitEmpty(_ field: XCUIElement, file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = Date().addingTimeInterval(8)
        while Date() < deadline {
            if ((field.value as? String) ?? "").isEmpty { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTFail("the field still holds “\(field.value as? String ?? "")” after Return", file: file, line: line)
    }

    /// The lane with this title at the hub, wherever it was filed.
    @MainActor private func laneTitled(_ title: String, at hub: Standin, file: StaticString = #filePath, line: UInt = #line) async throws -> [String: Any] {
        let deadline = Date().addingTimeInterval(8)
        while Date() < deadline {
            let sidebar = try await hub.get("/sidebar")
            let lanes = ((sidebar["groups"] as? [[String: Any]]) ?? []).flatMap { ($0["lanes"] as? [[String: Any]]) ?? [] }
                + ((sidebar["managerLanes"] as? [[String: Any]]) ?? [])
            if let found = lanes.first(where: { $0["title"] as? String == title }), let id = found["id"] as? String {
                return try await hub.get("/lanes/\(id)")
            }
            try await Task.sleep(for: .milliseconds(200))
        }
        XCTFail("no lane “\(title)” at the hub", file: file, line: line)
        throw StandinError.noURL(title)
    }
}
