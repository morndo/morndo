// The window, the sidebar and the module switch (locked; docs/design/cockpit/README.md "The window", "The sidebar").

import XCTest

final class ShellTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// The sidebar shows the pin grid, the Manager, New lane and every topic with its lanes, from the hub.
    @MainActor func testSidebarFromTheHub() async throws {
        let gtm = try await Pool.fresh("gtm")
        let sidebar = try await Standin(base: gtm).get("/sidebar")
        let app = launchApp(gtm: gtm)
        waitExists(app.el("shell.sidebar"))
        waitExists(app.el("sidebar.pins"))
        let pins = (sidebar["pins"] as? [[String: Any]]) ?? []
        XCTAssertFalse(pins.isEmpty)
        for pin in pins {
            let id = pin["id"] as? String ?? ""
            let label = pin["label"] as? String ?? ""
            let element = app.el("sidebar.pin.\(id)")
            waitExists(element)
            XCTAssertTrue(element.label.contains(label), "pin \(id) reads “\(label)” (got “\(element.label)”)")
        }
        waitExists(app.el("sidebar.manager"))
        waitExists(app.el("sidebar.newLane"))
        for group in (sidebar["groups"] as? [[String: Any]]) ?? [] {
            let id = group["id"] as? String ?? ""
            let row = app.el("sidebar.group.\(id)")
            waitExists(row)
            XCTAssertTrue(row.label.contains(group["name"] as? String ?? "?"), "topic \(id) shows its name")
        }
        // a topic opens to show its lanes
        let partnerships = app.el("sidebar.group.partnerships")
        if !app.el("sidebar.lane.halden-offer").exists { partnerships.click() }
        waitExists(app.el("sidebar.lane.halden-offer"))
        waitExists(app.el("sidebar.account"))
    }

    /// A sidebar row is one icon and one name: its label is exactly the name the hub gives it, with no count or
    /// status word added; a colour mark appears only where it matters and says what it means to VoiceOver.
    @MainActor func testSidebarRowsAndMarks() async throws {
        let gtm = try await Pool.fresh("gtm")
        let sidebar = try await Standin(base: gtm).get("/sidebar")
        let app = launchApp(gtm: gtm)
        waitExists(app.el("sidebar.group.partnerships"))
        if !app.el("sidebar.lane.halden-offer").exists { app.el("sidebar.group.partnerships").click() }
        waitExists(app.el("sidebar.lane.halden-offer"))
        for group in (sidebar["groups"] as? [[String: Any]]) ?? [] {
            let id = group["id"] as? String ?? ""
            let row = app.el("sidebar.group.\(id)")
            XCTAssertEqual(row.label, group["name"] as? String, "topic row \(id) reads its name and nothing else")
            for lane in (group["lanes"] as? [[String: Any]]) ?? [] {
                let laneId = lane["id"] as? String ?? ""
                let laneRow = app.el("sidebar.lane.\(laneId)")
                guard laneRow.exists else { continue }
                XCTAssertEqual(laneRow.label, lane["title"] as? String, "lane row \(laneId) reads its title and nothing else")
                if let word = lane["stateWord"] as? String, !word.isEmpty {
                    XCTAssertFalse(laneRow.label.contains(word), "lane row \(laneId) carries no status word (“\(word)”)")
                }
            }
        }
        for mark in app.all(prefix: "sidebar.mark.") {
            XCTAssertTrue(["stuck", "waiting", "working"].contains(mark.value as? String ?? ""), "mark \(mark.identifier) has value stuck, waiting or working (got \(String(describing: mark.value)))")
        }
    }

    /// The sidebar resizes by its edge between 224 and 380 points; a double-click resets it; arrow keys move it.
    @MainActor func testSidebarResize() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        let sidebar = app.el("shell.sidebar")
        let edge = app.el("shell.sidebar.edge")
        waitExists(edge)
        let initial = sidebar.frame.width
        let start = edge.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.1, thenDragTo: start.withOffset(CGVector(dx: -600, dy: 0)))
        XCTAssertEqual(sidebar.frame.width, 224, accuracy: 2, "the sidebar stops at 224 points")
        let start2 = edge.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start2.press(forDuration: 0.1, thenDragTo: start2.withOffset(CGVector(dx: 900, dy: 0)))
        XCTAssertEqual(sidebar.frame.width, 380, accuracy: 2, "the sidebar stops at 380 points")
        edge.doubleClick()
        XCTAssertEqual(sidebar.frame.width, initial, accuracy: 2, "a double-click resets the width")
        edge.click()
        let before = sidebar.frame.width
        app.typeKey(.leftArrow, modifierFlags: [])
        XCTAssertLessThan(sidebar.frame.width, before, "the left arrow narrows the focused edge")
    }

    /// The window frame and the sidebar never move; only content scrolls.
    @MainActor func testFrameStaysWhileContentScrolls() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        let toolbar = app.el("shell.toolbar")
        let sidebar = app.el("shell.sidebar")
        let content = app.el("shell.content")
        waitExists(app.el("brief.page"))
        let toolbarFrame = toolbar.frame
        let sidebarFrame = sidebar.frame
        content.scroll(byDeltaX: 0, deltaY: -1600)
        content.scroll(byDeltaX: 0, deltaY: 900)
        XCTAssertEqual(toolbar.frame, toolbarFrame, "the toolbar does not move")
        XCTAssertEqual(sidebar.frame, sidebarFrame, "the sidebar does not move")
        XCTAssertEqual(toolbar.frame.height, 48, accuracy: 1, "the toolbar is 48 points high")
    }

    /// The workspace menu switches between the go-to-market and the development module.
    @MainActor func testModuleSwitch() async throws {
        let gtm = try await Pool.fresh("gtm")
        let dev = try await Pool.fresh("dev")
        let devSidebar = try await Standin(base: dev).get("/sidebar")
        let app = launchApp(gtm: gtm, dev: dev)
        waitExists(app.el("sidebar.group.partnerships"))
        app.el("toolbar.workspace").click()
        // the same choice may also sit in the menu bar; take the one in the menu the toolbar button opened
        let item = app.windows.firstMatch.menuItems["Development"]
        waitExists(item)
        item.click()
        for group in (devSidebar["groups"] as? [[String: Any]]) ?? [] {
            waitExists(app.el("sidebar.group.\(group["id"] as? String ?? "")"))
        }
        waitGone(app.el("sidebar.group.partnerships"))
        waitExists(app.el("sidebar.pin.t-pulls"), timeout: 5)
    }

    /// Every button a person can press has a name VoiceOver can read.
    @MainActor func testEveryButtonHasALabel() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.page"))
        // The window's close, minimise and full-screen buttons are macOS's own (identifiers "_XCUI:..."), which VoiceOver
        // names by their role; every button the app itself draws needs a label.
        let unnamed = app.buttons.allElementsBoundByIndex.filter {
            $0.isHittable && !$0.identifier.hasPrefix("_XCUI:") && $0.label.trimmingCharacters(in: .whitespaces).isEmpty
        }
        XCTAssertTrue(unnamed.isEmpty, "buttons without a label: \(unnamed.map { $0.identifier.isEmpty ? $0.debugDescription.prefix(160).description : $0.identifier })")
    }
}
