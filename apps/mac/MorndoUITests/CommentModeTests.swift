// The comment mode (comments, slice 2), against the stand-in's comments and its agent, which answers each comment after
// a moment: the way in and out, an item's box and thread, words, sections, Resolve and Undo, the panel, the marks
// outside the mode, the keyboard, and the badge rule at the smallest window. Made-up data only (the stand-in's demo
// records).

import AppKit
import XCTest

/// The stand-in's comment reads, as another client sees them.
@MainActor
private struct CommentsOnStandin {
    let base: URL

    func list(_ kind: String = "topic", _ id: String) async throws -> [[String: Any]] {
        var components = URLComponents(url: base.appending(path: "api/cockpit/comments"), resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "kind", value: kind), URLQueryItem(name: "id", value: id)]
        let (data, response) = try await URLSession.shared.data(from: components.url!)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw StandinError.http((response as? HTTPURLResponse)?.statusCode ?? 0, "comments") }
        return ((try JSONSerialization.jsonObject(with: data) as? [String: Any])?["items"] as? [[String: Any]]) ?? []
    }

    /// Waits until the page's comments satisfy `done`, and returns them.
    func wait(_ id: String, kind: String = "topic", timeout: TimeInterval = 8, until done: ([[String: Any]]) -> Bool) async throws -> [[String: Any]] {
        let deadline = Date().addingTimeInterval(timeout)
        var items: [[String: Any]] = []
        while Date() < deadline {
            items = try await list(kind, id)
            if done(items) { return items }
            try await Task.sleep(for: .milliseconds(200))
        }
        return items
    }

    /// A comment made by another client (to start a test with one in place).
    @discardableResult
    func create(_ target: [String: Any], text: String, on id: String = "partnerships", to recipient: String? = nil) async throws -> String {
        var command: [String: Any] = ["type": "comment.create", "page": ["kind": "topic", "id": id], "target": target, "text": text]
        if let recipient { command["recipientId"] = recipient }
        var request = URLRequest(url: base.appending(path: "api/cockpit/actions"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.setValue(UUID().uuidString, forHTTPHeaderField: "idempotency-key")
        request.httpBody = try JSONSerialization.data(withJSONObject: command)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw StandinError.http((response as? HTTPURLResponse)?.statusCode ?? 0, String(decoding: data, as: UTF8.self)) }
        let result = (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        return ((result["comment"] as? [String: Any])?["id"] as? String) ?? ""
    }
}

extension XCUIApplication {
    /// Scrolls the page until the element stands inside it, clear of its edges: on macOS a click does not scroll to what
    /// it clicks.
    @MainActor func reveal(_ element: XCUIElement) {
        let page = el("shell.content")
        guard page.waitForExistence(timeout: 4), element.waitForExistence(timeout: 4) else { return }
        var step: CGFloat = -60
        for _ in 0..<40 {
            let shown = page.frame.insetBy(dx: 0, dy: 40)
            let frame = element.frame
            if frame.minY >= shown.minY, frame.maxY <= shown.maxY || frame.height > shown.height { return }
            let down = frame.maxY > shown.maxY
            page.scroll(byDeltaX: 0, deltaY: down ? step : -step)
            let moved = element.frame.minY - frame.minY
            // Content that moved the wrong way: the other sign scrolls the way it should.
            if (down && moved > 0) || (!down && moved < 0) { step = -step }
        }
    }
}

private var brightmoor: [String: Any] { ["kind": "item", "item": ["kind": "deal", "id": "Brightmoor Retail", "label": "Brightmoor Retail"]] }

final class CommentModeTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// Opens Partnerships from its sidebar row, as a person does.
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

    @MainActor private func launch(_ hub: URL, size: String = "1440x900", dev: Bool = false) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [dev ? "--hub-url-dev" : "--hub-url", hub.absoluteString, "--window-size", size, "--reset-state",
                               "--defaults-suite", "com.morndo.Morndo.ui-tests"]
        app.launchInForeground()
        return app
    }

    /// 1. Comment in the toolbar beside Chat and the key C; the bar says what to do; Esc and Done leave.
    @MainActor func testTheModeComesFromTheToolbarAndTheKeyAndEscapeLeavesIt() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launch(gtm)
        openPartnerships(app)
        let comment = app.el("toolbar.comment")
        waitExists(comment)
        XCTAssertTrue(comment.label.contains("Comment"), "the button says Comment (got “\(comment.label)”)")
        XCTAssertLessThan(comment.frame.maxX, app.el("toolbar.chat").frame.minX, "Comment stands before Chat")
        XCTAssertFalse(app.el("comment.bar").exists)
        comment.click()
        waitText(app.el("comment.bar"), contains: "Select text or click anything to comment")
        waitText(app.el("comment.bar"), contains: "Esc to leave")
        XCTAssertEqual(comment.value as? String, "on")
        app.typeKey(.escape, modifierFlags: [])
        waitGone(app.el("comment.bar"))
        XCTAssertEqual(comment.value as? String, "off")
        app.typeKey("c", modifierFlags: [])
        waitExists(app.el("comment.bar"))
        waitExists(app.el("comment.section.funnel"))
        app.el("comment.bar.done").click()
        waitGone(app.el("comment.bar"))
        XCTAssertFalse(app.el("comment.section.funnel").exists, "the section buttons are the mode's")
    }

    /// 2. An item outlines and names itself under the pointer; a click opens a box anchored to it (under it, or above it
    /// where what shows of the page has no room under it) that says who it goes to before sending; sent, it is the thread
    /// where it sits, and the agent's answer comes into it.
    @MainActor func testAnItemTakesACommentInABoxAnchoredToIt() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launch(gtm)
        openPartnerships(app)
        app.el("toolbar.comment").click()
        let deal = app.el("comment.target.item.deal.Brightmoor Retail")
        waitExists(deal)
        app.reveal(deal)
        deal.hover()
        waitText(app.el("comment.badge"), contains: "Deal")
        deal.click()
        let box = app.el("comment.box")
        waitExists(box)
        waitText(app.el("comment.box.title"), contains: "Deal \u{B7} Brightmoor Retail")
        waitText(app.el("comment.box.to"), contains: "Call prep")
        // At 1440 x 900 the deal sits low in what shows, so the box opens above it (`CommentBoxPlacement`).
        let (item, opened) = (deal.frame, box.frame)
        XCTAssertTrue(opened.minY >= item.maxY || opened.maxY <= item.minY, "the box opens under its item or above it, never over it (box \(opened), item \(item))")
        XCTAssertLessThanOrEqual(min(abs(opened.minY - item.maxY), abs(item.minY - opened.maxY)), 12, "the box opens at its item (box \(opened), item \(item))")
        XCTAssertEqual(opened.minX, item.minX, accuracy: 2, "the box opens at its item's left edge")
        let field = app.el("comment.box.field")
        field.typeText("Find out who owns partners there before the call.")
        field.typeKey(.return, modifierFlags: [])
        waitText(app.el("comment.box.message.0"), contains: "Find out who owns partners there before the call.")
        waitText(app.el("comment.box.sent"), contains: "Sent to Call prep")
        // The stand-in's agent answers after a moment; the answer comes into the thread where it sits.
        waitText(app.el("comment.box.message.1"), contains: "I\u{2019}ll check this.", timeout: 10)
        let items = try await CommentsOnStandin(base: gtm).wait("partnerships") { $0.count == 1 }
        let target = items.first?["target"] as? [String: Any]
        XCTAssertEqual(target?["kind"] as? String, "item")
        XCTAssertEqual((target?["item"] as? [String: Any])?["id"] as? String, "Brightmoor Retail")
        XCTAssertEqual((items.first?["recipient"] as? [String: Any])?["id"] as? String, "partner-calls", "the lane the deal sits on, as the hub names the recipient")
        // The item carries its count.
        waitText(app.el("comment.pin.item.deal.Brightmoor Retail"), contains: "2")
    }

    /// 2. Who it goes to can be changed before sending: a section's box, the To menu, Sender.
    @MainActor func testASectionsCommentGoesToTheAgentChosenBeforeSending() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launch(gtm)
        openPartnerships(app)
        app.typeKey("c", modifierFlags: [])
        let pill = app.el("comment.section.funnel")
        waitExists(pill)
        XCTAssertTrue(pill.label.contains("Comment on this section"), "the pill says so (got “\(pill.label)”)")
        app.reveal(pill)
        pill.click()
        waitText(app.el("comment.box.title"), contains: "Section \u{B7} Funnel")
        waitText(app.el("comment.box.to"), contains: "Manager")
        app.el("comment.box.to").click()
        // The menu offers what the hub takes: the Manager and the page's lanes, never an agent's own id.
        waitExists(app.el("comment.box.to.manager"))
        XCTAssertFalse(app.el("comment.box.to.sender").exists, "an agent's id is not a recipient the hub takes")
        let sender = app.el("comment.box.to.outreach-wave-2")
        waitExists(sender)
        sender.click()
        waitText(app.el("comment.box.to"), contains: "Sender")
        let field = app.el("comment.box.field")
        field.click()
        field.typeText("Why is booking below plan?")
        app.el("comment.box.send").click()
        waitText(app.el("comment.box.sent"), contains: "Sent to Sender")
        let items = try await CommentsOnStandin(base: gtm).wait("partnerships") { $0.count == 1 }
        XCTAssertEqual((items.first?["recipient"] as? [String: Any])?["id"] as? String, "outreach-wave-2")
        XCTAssertEqual((items.first?["target"] as? [String: Any])?["sectionId"] as? String, "funnel")
        // Sender's answer comes after a moment: the section's count is the thread's two messages.
        waitText(app.el("comment.count.section.funnel"), contains: "2", timeout: 10)
    }

    /// 3. Selected words in an item offer a Comment bubble; the comment keeps the words lit, with a marker in the margin.
    @MainActor func testSelectedWordsTakeACommentAndStayLit() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launch(gtm)
        openPartnerships(app)
        app.el("toolbar.comment").click()
        let words = app.el("comment.words.insight")
        waitExists(words)
        app.reveal(words)
        // A double-click selects the line's first word, “Only”.
        words.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.5)).doubleClick()
        let bubble = app.el("comment.bubble")
        waitExists(bubble)
        bubble.click()
        waitText(app.el("comment.box.title"), contains: "Words in Forecast vs goal")
        waitText(app.el("comment.box.quote"), contains: "Only")
        let field = app.el("comment.box.field")
        field.typeText("Only Halden? Say why.")
        field.typeKey(.return, modifierFlags: [])
        let items = try await CommentsOnStandin(base: gtm).wait("partnerships") { $0.count == 1 }
        let target = items.first?["target"] as? [String: Any]
        XCTAssertEqual(target?["kind"] as? String, "words")
        let anchor = target?["words"] as? [String: Any]
        XCTAssertEqual(anchor?["field"] as? String, "insight")
        XCTAssertEqual(anchor?["quote"] as? String, "Only")
        XCTAssertEqual(anchor?["start"] as? Int, 0)
        XCTAssertEqual(anchor?["end"] as? Int, 4)
        let id = items.first?["id"] as? String ?? ""
        waitExists(app.el("comment.marker.\(id)"))
        // Outside the mode the words keep their mark, and a click on the marker still opens their thread.
        app.typeKey(.escape, modifierFlags: [])
        app.typeKey(.escape, modifierFlags: [])
        waitGone(app.el("comment.bar"))
        waitGone(app.el("comment.box"))
        waitExists(app.el("comment.marker.\(id)"))
        app.reveal(app.el("comment.marker.\(id)"))
        app.el("comment.marker.\(id)").click()
        waitText(app.el("comment.box.quote"), contains: "Only")
    }

    /// 5. A thread where it sits: Reply, then Resolve, whose note offers Undo, which reopens it.
    @MainActor func testResolveClosesTheThreadAndUndoReopensIt() async throws {
        let gtm = try await Pool.fresh("gtm")
        let standin = CommentsOnStandin(base: gtm)
        let id = try await standin.create(brightmoor, text: "Find out who owns partners there before the call.")
        _ = try await standin.wait("partnerships") { (($0.first?["messages"] as? [Any])?.count ?? 0) == 2 }
        let app = launch(gtm)
        openPartnerships(app)
        // Outside the mode the item's count opens its thread.
        let pin = app.el("comment.pin.item.deal.Brightmoor Retail")
        waitText(pin, contains: "2")
        app.reveal(pin)
        pin.click()
        waitText(app.el("comment.box.message.1"), contains: "I\u{2019}ll check this.")
        let field = app.el("comment.box.field")
        field.click()
        field.typeText("And when is their budget set?")
        field.typeKey(.return, modifierFlags: [])
        waitText(app.el("comment.box.message.2"), contains: "And when is their budget set?")
        waitText(app.el("comment.box.message.3"), contains: "I\u{2019}ll check that too.", timeout: 10)
        app.el("comment.box.resolve").click()
        waitGone(app.el("comment.box"))
        let undo = app.el("comment.undo.button")
        waitExists(undo)
        waitGone(app.el("comment.pin.item.deal.Brightmoor Retail"))
        var items = try await standin.wait("partnerships") { $0.first?["state"] as? String == "resolved" }
        XCTAssertEqual(items.first?["state"] as? String, "resolved")
        undo.click()
        items = try await standin.wait("partnerships") { $0.first?["state"] as? String == "open" }
        XCTAssertEqual(items.first?["state"] as? String, "open")
        XCTAssertEqual(items.first?["id"] as? String, id)
        waitExists(app.el("comment.pin.item.deal.Brightmoor Retail"))
    }

    /// 5. The Comments panel where the chat docks: open ones first, each naming what it points at; choosing one opens its
    /// thread where it sits.
    @MainActor func testThePanelListsOpenCommentsFirstAndOpensOne() async throws {
        let gtm = try await Pool.fresh("gtm")
        let standin = CommentsOnStandin(base: gtm)
        let deal = try await standin.create(brightmoor, text: "Find out who owns partners there before the call.")
        let section = try await standin.create(["kind": "section", "sectionId": "funnel", "label": "Funnel"], text: "Why is booking below plan?", to: "outreach-wave-2")
        try await Standin(base: gtm).act(["type": "comment.resolve", "commentId": section])
        let app = launch(gtm)
        openPartnerships(app)
        let count = app.el("toolbar.comment.count")
        waitText(count, contains: "1")
        count.click()
        let panel = app.el("comment.panel")
        waitExists(panel)
        waitText(app.el("comment.panel.entry.0"), contains: "Deal \u{B7} Brightmoor Retail")
        waitText(app.el("comment.panel.entry.1"), contains: "Section \u{B7} Funnel")
        waitText(app.el("comment.panel.entry.1"), contains: "Resolved")
        XCTAssertGreaterThan(panel.frame.minX, app.el("topic.verdict").frame.maxX, "the panel stands at the right, where the chat docks")
        app.el("comment.panel.entry.0").click()
        waitText(app.el("comment.box.message.0"), contains: "Find out who owns partners there before the call.")
        XCTAssertTrue(panel.exists, "the panel stays")
        XCTAssertFalse(deal.isEmpty)
    }

    /// 5b. The panel belongs to the page it was opened on, and never takes the chat's place: Chat shows the chat, and
    /// another page has no Comments panel.
    @MainActor func testThePanelClosesWithItsPageAndChatShowsTheChat() async throws {
        let gtm = try await Pool.fresh("gtm")
        let standin = CommentsOnStandin(base: gtm)
        try await standin.create(brightmoor, text: "Find out who owns partners there before the call.")
        let app = launch(gtm)
        openPartnerships(app)
        let count = app.el("toolbar.comment.count")
        waitText(count, contains: "1")
        count.click()
        waitExists(app.el("comment.panel"))
        app.el("toolbar.chat").click()
        waitExists(app.el("chat.panel"))
        waitGone(app.el("comment.panel"))
        count.click()
        waitExists(app.el("comment.panel"))
        app.el("toolbar.back").click()
        waitGone(app.el("comment.panel"))
        app.el("toolbar.forward").click()
        waitExists(app.el("topic.verdict"))
        XCTAssertFalse(app.el("comment.panel").exists, "back on the page, the panel stays closed")
    }

    /// 7. The keyboard: C lands on the first thing in view, Tab goes from item to item with its name, Return opens the box
    /// with the keyboard in it, Escape closes it and the keyboard is back on the item, Escape again leaves.
    @MainActor func testTheKeyboardReachesEveryItemAndComesBackFromTheBox() async throws {
        let dev = try await Pool.fresh("dev")
        let app = launch(dev, dev: true)
        let pin = app.el("sidebar.pin.p-web")
        waitExists(pin, timeout: 20)
        pin.click()
        waitText(app.el("topic.stuck.title"), contains: "Main is red")
        app.typeKey("c", modifierFlags: [])
        waitExists(app.el("comment.bar"))
        let badge = app.el("comment.badge")
        waitExists(badge)
        var names: [String] = [badge.label]
        for _ in 0..<6 {
            app.typeKey(.tab, modifierFlags: [])
            names.append(badge.label)
        }
        XCTAssertTrue(names.contains("Check"), "Tab reaches the checks (got \(names))")
        // On to the failing check (the keyboard's target is the selected one), then Return.
        let failing = app.el("comment.target.item.check.check-5")
        while !failing.isSelected, names.count < 30 {
            app.typeKey(.tab, modifierFlags: [])
            names.append(badge.label)
        }
        XCTAssertTrue(failing.isSelected, "Tab reached the failing check (got \(names))")
        app.typeKey(.return, modifierFlags: [])
        waitText(app.el("comment.box.title"), contains: "Check \u{B7} Sign-in, end to end")
        // The real hub sends no crew on a project, so the stand-in sends none: the check's answer goes to the Manager.
        waitText(app.el("comment.box.to"), contains: "Manager")
        app.typeText("Pin it.")
        XCTAssertEqual(app.el("comment.box.field").value as? String, "Pin it.", "the keyboard is in the box")
        app.typeKey(.escape, modifierFlags: [])
        waitGone(app.el("comment.box"))
        XCTAssertTrue(failing.isSelected, "the keyboard is back on the check")
        XCTAssertEqual(badge.label, "Check")
        app.typeKey(.escape, modifierFlags: [])
        waitGone(app.el("comment.bar"))
    }

    /// 7. VoiceOver: the mode's targets, the marks and the thread each have a name that says what they are.
    @MainActor func testEveryTargetAndMarkHasALabel() async throws {
        let gtm = try await Pool.fresh("gtm")
        try await CommentsOnStandin(base: gtm).create(brightmoor, text: "Find out who owns partners there before the call.")
        let app = launch(gtm)
        openPartnerships(app)
        let pin = app.el("comment.pin.item.deal.Brightmoor Retail")
        waitExists(pin)
        XCTAssertTrue(pin.label.contains("Deal \u{B7} Brightmoor Retail"), "the count says what it is on (got “\(pin.label)”)")
        XCTAssertTrue(pin.label.contains("message"), "and how many messages (got “\(pin.label)”)")
        app.el("toolbar.comment").click()
        let targets = app.all(prefix: "comment.target.")
        XCTAssertGreaterThanOrEqual(targets.count, 5, "the chart, the deals and the sections")
        for target in targets {
            XCTAssertFalse(target.label.isEmpty, "\(target.identifier) has a name")
            XCTAssertTrue(target.label.contains(":"), "\(target.identifier) says its kind and name (got “\(target.label)”)")
        }
        XCTAssertTrue(app.el("comment.target.item.deal.Brightmoor Retail").label.contains("Open its comments"))
        XCTAssertTrue(app.el("comment.target.item.deal.Halden Freight Network").label.contains("Comment on it"))
    }

    /// 6. The owner's two bugs: one target badge at a time (the one under the pointer or the keyboard), always inside the
    /// window, never under or clipped by a section's pill, at the smallest window.
    @MainActor func testOneBadgeInsideTheWindowAndClearOfThePillsAtTheSmallestSize() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launch(gtm, size: "860x560")
        openPartnerships(app)
        app.el("toolbar.comment").click()
        waitExists(app.el("comment.bar"))
        let window = app.windows.firstMatch
        let content = app.el("shell.content")
        var checked = 0
        for _ in 0..<12 {
            app.typeKey(.tab, modifierFlags: [])
            let badges = app.descendants(matching: .any).matching(identifier: "comment.badge").allElementsBoundByIndex
            XCTAssertLessThanOrEqual(badges.count, 1, "one badge at a time")
            guard let badge = badges.first, badge.exists else { continue }
            checked += 1
            XCTAssertTrue(window.frame.contains(badge.frame), "the badge \(badge.label) at \(badge.frame) is inside the window \(window.frame)")
            XCTAssertTrue(content.frame.insetBy(dx: -1, dy: -1).contains(badge.frame), "and inside the page, under the bar (\(badge.frame) in \(content.frame))")
            for pill in app.all(prefix: "comment.section.") where pill.exists && pill.isHittable {
                XCTAssertFalse(pill.frame.intersects(badge.frame), "the badge \(badge.label) \(badge.frame) is clear of \(pill.identifier) \(pill.frame)")
            }
        }
        XCTAssertGreaterThan(checked, 4, "the badge was checked on several targets")
        // The pointer on one target, the keyboard on another: still one badge, the pointer's while it moved last.
        let deal = app.el("comment.target.item.deal.Halden Freight Network")
        if deal.isHittable {
            deal.hover()
            waitText(app.el("comment.badge"), contains: "Deal")
            XCTAssertEqual(app.descendants(matching: .any).matching(identifier: "comment.badge").count, 1)
        }
    }

    /// 8. Keyboard focus in the mode brings its target into view: Tab goes round the page at the smallest window and each
    /// target it lands on is on the page, with its badge by it, not clamped at the window's edge. (Round 09: Tab 3 to 8
    /// and 13 and 14 left the target below the fold.)
    @MainActor func testTabBringsTheFocusedTargetIntoViewWithItsBadgeBesideIt() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launch(gtm, size: "860x560")
        openPartnerships(app)
        app.el("toolbar.comment").click()
        waitExists(app.el("comment.bar"))
        let content = app.el("shell.content")
        let badge = app.el("comment.badge")
        var seen: [String] = []
        for tab in 1...14 {
            app.typeKey(.tab, modifierFlags: [])
            waitExists(badge)
            try await Task.sleep(for: .milliseconds(350))
            guard let target = app.all(prefix: "comment.target.").first(where: { $0.exists && $0.isSelected }) else {
                XCTFail("Tab \(tab): no target is the keyboard's")
                continue
            }
            seen.append(target.identifier)
            let page = content.frame.insetBy(dx: -1, dy: -1)
            let frame = target.frame
            XCTAssertTrue(page.contains(frame) || (frame.height > page.height && page.intersects(frame)),
                          "Tab \(tab): \(target.identifier) at \(frame) is on the page \(content.frame)")
            XCTAssertTrue(frame.insetBy(dx: -16, dy: -16).intersects(badge.frame),
                          "Tab \(tab): the badge \(badge.frame) sits by its target \(target.identifier) at \(frame)")
        }
        XCTAssertGreaterThan(Set(seen).count, 8, "Tab went round the page (got \(seen))")
    }

    /// 9. With the Comments panel docked the page keeps its width rules: the words over the chart wrap in their column,
    /// never narrower than readable, and nothing is drawn over the chart. (Round 09, w-21 and w-22.)
    @MainActor func testTheWordsOverTheChartKeepAReadableColumnWithThePanelDocked() async throws {
        let gtm = try await Pool.fresh("gtm")
        try await CommentsOnStandin(base: gtm).create(brightmoor, text: "Find out who owns partners there before the call.")
        let app = launch(gtm, size: "1360x860")
        openPartnerships(app)
        app.el("toolbar.comment").click()
        waitExists(app.el("comment.bar"))
        app.el("toolbar.comment.count").click()
        waitExists(app.el("comment.panel"))
        try await Task.sleep(for: .milliseconds(800))
        let words = app.el("comment.words.insight")
        waitExists(words)
        app.reveal(words)
        let chart = app.el("comment.target.item.chart.forecast")
        waitExists(chart)
        XCTAssertGreaterThanOrEqual(words.frame.width, 240, "the words are a readable column (got \(words.frame))")
        XCTAssertLessThanOrEqual(words.frame.maxY, chart.frame.minY + 1, "the words end above the chart (words \(words.frame), chart \(chart.frame))")
        XCTAssertLessThan(words.frame.height, 130, "a few lines, not one word per line (got \(words.frame))")
    }

    /// 4 and the project page: words in the stuck box, a check's default recipient, a section's count.
    @MainActor func testAProjectsWordsAndChecksTakeComments() async throws {
        let dev = try await Pool.fresh("dev")
        let app = launch(dev, dev: true)
        let pin = app.el("sidebar.pin.p-web")
        waitExists(pin, timeout: 20)
        pin.click()
        waitText(app.el("topic.stuck.title"), contains: "Main is red")
        app.el("toolbar.comment").click()
        let check = app.el("comment.target.item.check.check-5")
        waitExists(check)
        app.reveal(check)
        check.click()
        // The real hub sends no crew on a project, so the stand-in sends none: the check's answer goes to the Manager.
        waitText(app.el("comment.box.to"), contains: "Manager")
        app.typeKey(.escape, modifierFlags: [])
        waitGone(app.el("comment.box"))
        let words = app.el("comment.words.detail")
        waitExists(words)
        app.reveal(words)
        words.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.2)).doubleClick()
        waitExists(app.el("comment.bubble"))
        app.el("comment.bubble").click()
        waitText(app.el("comment.box.quote"), contains: "The")
        // The real hub sends no crew on a project, so the stand-in sends none: the check's answer goes to the Manager.
        waitText(app.el("comment.box.to"), contains: "Manager")
        app.el("comment.box.field").typeText("Since when exactly?")
        app.el("comment.box.send").click()
        let items = try await CommentsOnStandin(base: dev).wait("web") { $0.count == 1 }
        let target = items.first?["target"] as? [String: Any]
        XCTAssertEqual((target?["item"] as? [String: Any])?["kind"] as? String, "blocker")
        XCTAssertEqual((target?["words"] as? [String: Any])?["field"] as? String, "detail")
        XCTAssertEqual((items.first?["recipient"] as? [String: Any])?["id"] as? String, "red-main")
    }

    /// With the chat open behind the Comments panel, the first press of Chat shows the chat.
    @MainActor func testTheFirstPressOfChatWithTheChatBehindThePanelShowsTheChat() async throws {
        let gtm = try await Pool.fresh("gtm")
        let standin = CommentsOnStandin(base: gtm)
        try await standin.create(brightmoor, text: "Find out who owns partners there before the call.")
        let app = launch(gtm)
        openPartnerships(app)
        app.el("toolbar.chat").click()
        waitExists(app.el("chat.panel"))
        let count = app.el("toolbar.comment.count")
        waitText(count, contains: "1")
        count.click()
        waitExists(app.el("comment.panel"))
        app.el("toolbar.chat").click()
        waitExists(app.el("chat.panel"))
        waitGone(app.el("comment.panel"))
        XCTAssertEqual(app.el("toolbar.chat").value as? String, "open", "the first press showed the chat; it did not close it")
    }

    /// Skips the test where keyboard navigation (System Settings, Keyboard, "Keyboard navigation") is off for this user.
    /// The setting is the global default `AppleKeyboardUIMode` (bit 2 = all controls); a launch argument of the same name
    /// does not turn it on for the app under test, so these tests run only where it is really on, and CI turns it on.
    @MainActor func requireKeyboardNavigation() throws {
        let mode = UserDefaults.standard.integer(forKey: "AppleKeyboardUIMode")
        try XCTSkipUnless(NSApplication.shared.isFullKeyboardAccessEnabled || (mode & 2) != 0,
                          "keyboard navigation is off on this Mac; CI turns it on for the runner")
    }

    /// Full Keyboard Access (it must be on for the user, see `requireKeyboardNavigation`): when
    /// a control of the box has the keyboard, Tab and Space are the control's. Tab from the comment's field goes to the
    /// To chip, and Space opens its menu, where the mode would have taken Space for the target the keyboard is on.
    @MainActor func testWithFullKeyboardAccessAControlOfTheBoxKeepsTabAndSpace() async throws {
        try requireKeyboardNavigation()
        let gtm = try await Pool.fresh("gtm")
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url", gtm.absoluteString, "--window-size", "1440x900", "--reset-state",
                               "--defaults-suite", "com.morndo.Morndo.ui-tests"]
        app.launchInForeground()
        openPartnerships(app)
        app.typeKey("c", modifierFlags: [])
        waitExists(app.el("comment.bar"))
        waitExists(app.el("comment.badge"))
        app.typeKey(.return, modifierFlags: [])
        waitExists(app.el("comment.box"))
        let field = app.el("comment.box.field")
        field.typeText("Who owns partners there?")
        app.typeKey(.tab, modifierFlags: [])
        let chip = app.el("comment.box.to")
        XCTAssertTrue(chip.waitForExistence(timeout: 4))
        // `hasKeyboardFocus` is not read here: on macOS 26 it kept naming the sidebar's first lane through every Tab (probe
        // 2026-12-01), so it cannot tell where the keyboard is. Space opening the chip's menu below is the proof that the
        // chip had it and the mode did not take Space.
        app.typeKey(" ", modifierFlags: [])
        waitExists(app.el("comment.box.to.manager"))
        XCTAssertEqual(app.el("comment.box.field").value as? String, "Who owns partners there?", "the draft stays")
    }

    /// Full Keyboard Access, after a mouse click on a toolbar button: the click does not leave the button holding Tab,
    /// Space and Return. With the mode on, Tab goes to the page's first target and Return opens its box.
    @MainActor func testWithFullKeyboardAccessAMouseClickOnAToolbarButtonLeavesTheKeysToTheMode() async throws {
        try requireKeyboardNavigation()
        let gtm = try await Pool.fresh("gtm")
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url", gtm.absoluteString, "--window-size", "1440x900", "--reset-state",
                               "--defaults-suite", "com.morndo.Morndo.ui-tests"]
        app.launchInForeground()
        openPartnerships(app)
        app.el("toolbar.comment").click()
        waitExists(app.el("comment.bar"))
        app.typeKey(.tab, modifierFlags: [])
        waitExists(app.el("comment.badge"))
        app.typeKey(.return, modifierFlags: [])
        waitExists(app.el("comment.box"))
        app.typeKey(.escape, modifierFlags: [])
        waitGone(app.el("comment.box"))
        app.typeKey(" ", modifierFlags: [])
        waitExists(app.el("comment.box"))
    }
}
