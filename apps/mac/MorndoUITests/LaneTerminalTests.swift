// The terminal inside a lane (mac-foundation-terminal; the owner, 2026-11-30: "the shell in morndo needs a better design
// based on our current design"): a terminal lane's page as a person meets it, against a stand-in connected to a real
// session daemon (`/fresh?module=gtm&sessions=1`), whose terminal lanes run a login shell. The terminal sits under the
// lane's header in the page's column, as the mock-up's log box does; Command-C and Command-V copy and paste through the
// lane; scrolled up, Jump to bottom brings the end back; Command-K clears the view's scroll-back and never the pane; the
// program's title shows in the header; a pane that is gone says so, and Reattach brings it back. The person's pasteboard
// is put back as it was after the test that uses it. Made-up text only.

import AppKit
import XCTest

final class LaneTerminalTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// A terminal lane filed through the hub, as another client would, and its page open with the terminal holding the
    /// keyboard and its shell answering.
    @MainActor func openTerminal(_ text: String = "A shell for checks") async throws -> (XCUIApplication, XCUIElement) {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let result = try await Standin(base: gtm).act(["type": "lane.file", "text": text, "topicId": "content", "engine": "pty"])
        let laneId = try XCTUnwrap(result["laneId"] as? String, "lane.file returned no laneId: \(result)")
        let app = launchApp(gtm: gtm, open: "lane/\(laneId)")
        waitExists(app.el("lane.page"), timeout: 15)
        let terminal = app.el("lane.terminal")
        waitExists(terminal, timeout: 15)
        terminal.click()
        terminal.typeText("echo ready-$((20+1))\r")
        waitScreen(terminal, contains: "ready-21", timeout: 15)
        return (app, terminal)
    }

    /// The rows the terminal shows now: its accessibility value.
    @MainActor func screen(_ terminal: XCUIElement) -> String { (terminal.value as? String) ?? "" }

    @MainActor func waitScreen(_ terminal: XCUIElement, contains text: String, timeout: TimeInterval = 10,
                               file: StaticString = #filePath, line: UInt = #line) {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if screen(terminal).contains(text) { return }
            RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        }
        XCTFail("the terminal never showed “\(text)”; it shows: \(screen(terminal).suffix(400))", file: file, line: line)
    }

    /// Four screenfuls of numbered rows, so the terminal has scroll-back. A loaded Mac streams them in several seconds.
    @MainActor func printRows(_ terminal: XCUIElement) {
        terminal.typeText("seq -f 'row-%g' 1 150\r")
        waitScreen(terminal, contains: "row-150", timeout: 30)
    }

    /// Scrolls the terminal up with the wheel, as a person does.
    @MainActor func scrollUp(_ terminal: XCUIElement) {
        for _ in 0..<4 { terminal.scroll(byDeltaX: 0, deltaY: 400) }
    }

    /// The terminal sits in the page as the mock-up's log box does: under the lane's header, starting where the header
    /// starts, in the page's column, its text inset 12 by 14, and down to the page's foot.
    @MainActor func testTheTerminalSitsUnderTheHeaderAsTheLogBoxDoes() async throws {
        let (app, terminal) = try await openTerminal()
        let box = app.el("lane.terminal.box")
        let title = app.el("lane.title")
        waitExists(box)
        waitExists(title)
        XCTAssertEqual(box.frame.minX, title.frame.minX, accuracy: 1.5, "the box starts where the header does (box \(box.frame), title \(title.frame))")
        XCTAssertGreaterThan(box.frame.minY, title.frame.maxY, "under the header")
        XCTAssertLessThanOrEqual(box.frame.width, 760.5, "in the page's column")
        XCTAssertEqual(terminal.frame.minX - box.frame.minX, 14, accuracy: 1.5, "inset 14 at the leading side (terminal \(terminal.frame))")
        XCTAssertEqual(box.frame.maxX - terminal.frame.maxX, 14, accuracy: 1.5, "and at the trailing side")
        XCTAssertEqual(terminal.frame.minY - box.frame.minY, 12, accuracy: 1.5, "inset 12 above")
        XCTAssertEqual(box.frame.maxY - terminal.frame.maxY, 12, accuracy: 1.5, "and below")
        XCTAssertGreaterThan(box.frame.height, 300, "the terminal takes the page down to its foot")
        let page = app.el("lane.page").frame
        XCTAssertLessThan(page.maxY - box.frame.maxY, 60, "with the page's own margin under it (page \(page))")
    }

    /// Command-C copies the selection; Command-V types the pasteboard into the lane, which runs it.
    @MainActor func testCommandCCopiesAndCommandVPastesThroughTheLane() async throws {
        let saved = SavedPasteboard()
        defer { saved.restore() }
        let (app, terminal) = try await openTerminal()
        terminal.typeText("echo plum-$((6*7))\r")
        waitScreen(terminal, contains: "plum-42")
        NSPasteboard.general.clearContents()
        app.typeKey("a", modifierFlags: .command)
        app.typeKey("c", modifierFlags: .command)
        let end = Date().addingTimeInterval(5)
        while Date() < end, !(NSPasteboard.general.string(forType: .string) ?? "").contains("plum-42") {
            try await Task.sleep(for: .milliseconds(200))
        }
        XCTAssertTrue((NSPasteboard.general.string(forType: .string) ?? "").contains("plum-42"),
                      "Command-C put the selection on the pasteboard (“\((NSPasteboard.general.string(forType: .string) ?? "").suffix(200))”)")
        XCTAssertFalse(app.el("palette.field").exists, "the keys stayed the terminal's")

        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString("echo pasted-$((5+5))", forType: .string)
        app.typeKey("v", modifierFlags: .command)
        terminal.typeText("\r")
        waitScreen(terminal, contains: "pasted-10")
    }

    /// Scrolled up, a "Jump to bottom" button appears, as the chat's does; it brings the end back and goes.
    @MainActor func testScrolledUpJumpToBottomBringsTheEndBack() async throws {
        let (app, terminal) = try await openTerminal()
        printRows(terminal)
        let jump = app.el("lane.terminal.jump")
        XCTAssertFalse(jump.exists, "at the bottom there is nothing to jump to")
        scrollUp(terminal)
        waitExists(jump)
        XCTAssertEqual(jump.label, "Jump to bottom")
        XCTAssertFalse(screen(terminal).contains("row-150"), "scrolled up, the end is out of view")
        jump.click()
        waitGone(jump)
        waitScreen(terminal, contains: "row-150")
    }

    /// Command-K in the terminal clears the view's scroll-back and nothing else: the palette stays shut, the screen stays,
    /// the shell goes on as it was.
    @MainActor func testCommandKClearsTheScrollBackOnlyNeverThePane() async throws {
        let (app, terminal) = try await openTerminal()
        printRows(terminal)
        app.typeKey("k", modifierFlags: .command)
        XCTAssertFalse(app.el("palette.field").waitForExistence(timeout: 1.5), "Command-K in the terminal is the terminal's")
        XCTAssertTrue(screen(terminal).contains("row-150"), "the screen stays")
        scrollUp(terminal)
        XCTAssertFalse(app.el("lane.terminal.jump").waitForExistence(timeout: 1.5), "no scroll-back left to scroll into")
        terminal.typeText("echo still-$((2+3))\r")
        waitScreen(terminal, contains: "still-5")
    }

    /// The title the program sets shows in the lane's header.
    @MainActor func testTheProgramsTitleShowsInTheHeader() async throws {
        let (app, terminal) = try await openTerminal()
        XCTAssertFalse(app.el("lane.terminal.title").exists && app.el("lane.terminal.title").label.contains("orchard-"), "no such title yet")
        terminal.typeText("printf '\\033]0;orchard-%s\\007' $((40+2)); sleep 5\r")
        waitText(app.el("lane.terminal.title"), contains: "orchard-42")
    }

    /// The chat's "Jump to latest", which the terminal's button is: scrolled up in a long conversation, it appears; it
    /// brings the newest line back and goes.
    @MainActor func testTheChatsJumpToLatestIsTheButtonTheTerminalShares() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        // A long first message (the scripted CLI says it back), so the conversation is taller than the chat.
        let notes = (1...40).map { "Line \($0) of the orchard notes: pick the plums, sort them by size, and write it all down." }.joined(separator: "\n")
        let laneId = try await fileLane(Standin(base: gtm), notes)
        let app = launchApp(gtm: gtm, open: "lane/\(laneId)")
        waitExists(app.el("lane.page"), timeout: 15)
        waitText(app.el("lane.standing"), contains: "Done.", timeout: 20)
        app.el("toolbar.chat").click()
        let panel = app.el("chat.panel")
        waitExists(panel)
        let jump = app.el("lane.jump")
        XCTAssertFalse(jump.exists, "following the newest line: no button")
        let thread = panel.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
        for _ in 0..<4 { thread.scroll(byDeltaX: 0, deltaY: 1500) }
        waitExists(jump)
        XCTAssertEqual(jump.label, "Jump to latest")
        jump.click()
        waitGone(jump)
    }

    /// The pane gone (its shell exited), the box says so in one line with Reattach, which brings the shell back.
    @MainActor func testAPaneThatIsGoneSaysSoAndReattachBringsItBack() async throws {
        let (app, terminal) = try await openTerminal()
        terminal.typeText("exit\r")
        let note = app.el("lane.terminal.note")
        waitText(note, contains: "The terminal has ended", timeout: 15)
        let reattach = app.el("lane.terminal.reattach")
        waitExists(reattach)
        reattach.click()
        waitGone(reattach, timeout: 20)
        XCTAssertFalse(app.el("lane.terminal.note").exists, "a live terminal says nothing of its own")
        terminal.click()
        terminal.typeText("echo back-$((1+1))\r")
        waitScreen(terminal, contains: "back-2", timeout: 15)
    }
}

/// The person's pasteboard as it was before a test, every item and type, to put back after it.
struct SavedPasteboard {
    private let items: [[NSPasteboard.PasteboardType: Data]]

    init() {
        items = (NSPasteboard.general.pasteboardItems ?? []).map { item in
            Dictionary(item.types.compactMap { type in item.data(forType: type).map { (type, $0) } }, uniquingKeysWith: { first, _ in first })
        }
    }

    func restore() {
        NSPasteboard.general.clearContents()
        let restored = items.map { saved -> NSPasteboardItem in
            let item = NSPasteboardItem()
            for (type, data) in saved { item.setData(data, forType: type) }
            return item
        }
        if !restored.isEmpty { NSPasteboard.general.writeObjects(restored) }
    }
}
