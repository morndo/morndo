// The brief (locked; docs/design/cockpit/ui-inventory.md, the brief; README "Attention and decision rights").

import XCTest

final class BriefTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// The brief opens first and says what the hub says: its lede, the decisions that wait, and when the next one comes.
    @MainActor func testBriefReadsLikeTheHub() async throws {
        let gtm = try await Pool.fresh("gtm")
        let brief = try await Standin(base: gtm).get("/brief")
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.page"))
        waitExists(app.el("brief.masthead"))
        waitExists(app.el("brief.artwork"))
        let written = try XCTUnwrap(brief["written"] as? [String: Any])
        waitText(app.el("brief.lede"), contains: try XCTUnwrap(written["lede"] as? String))
        waitText(app.el("brief.live"), contains: try XCTUnwrap(brief["lede"] as? String))
        let open = brief["openCount"] as? Int ?? -1
        waitText(app.el("brief.decisions"), contains: "\(open) open")
        for decision in (brief["decisions"] as? [[String: Any]]) ?? [] {
            let id = decision["id"] as? String ?? ""
            let card = app.el("brief.decision.\(id)")
            waitExists(card)
            XCTAssertTrue(card.label.contains(decision["title"] as? String ?? "?") || app.el("brief.decision.\(id).title").label.contains(decision["title"] as? String ?? "?"), "card \(id) names its decision")
            waitExists(app.el("brief.decision.\(id).approve"))
        }
        waitExists(app.el("brief.next"))
        waitExists(app.el("shell.breadcrumb"))
    }

    @MainActor func testEarlierBriefOpensItsLane() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let archive = try await hub.get("/briefs")
        let items = try XCTUnwrap(archive["items"] as? [[String: Any]])
        let edition = try XCTUnwrap(items.first { $0["state"] as? String == "here" })
        let slot = try XCTUnwrap(edition["slot"] as? String)
        let lane = try await hub.get("/lanes/brand-list")
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.page"))
        let earlier = app.el("brief.earlier")
        for _ in 0..<18 where !earlier.isHittable {
            app.el("shell.content").scroll(byDeltaX: 0, deltaY: -450)
        }
        waitExists(earlier)
        earlier.click()
        waitExists(app.el("brief.archive"))
        app.el("brief.archive.\(slot)").click()
        waitExists(app.el("brief.earlier.page"))
        let link = app.links["sample work"].firstMatch
        waitExists(link)
        link.click()
        waitText(app.el("lane.title"), contains: try XCTUnwrap(lane["title"] as? String))
    }

    /// Approving on the brief stamps the card with its done note and offers Undo; the count follows; Undo puts it back.
    @MainActor func testApproveAndUndoOnTheBrief() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let open = try await openCount(on: hub)
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.decision.d2.approve"))
        app.el("brief.decision.d2.approve").click()
        waitExists(app.el("brief.decision.d2.done"))
        waitExists(app.el("brief.decision.d2.undo"))
        waitText(app.el("brief.decisions"), contains: "\(open - 1) open")
        let after = try await hub.get("/decisions/d2")
        XCTAssertEqual(after["state"] as? String, "approved", "the hub records the approval")
        app.el("brief.decision.d2.undo").click()
        waitExists(app.el("brief.decision.d2.approve"))
        waitText(app.el("brief.decisions"), contains: "\(open) open")
        let undone = try await hub.get("/decisions/d2")
        XCTAssertEqual(undone["state"] as? String, "open", "Undo reopens it at the hub")
    }

    @MainActor func testBriefDecisionUsesOpenForItsDetailButton() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        let open = app.el("brief.decision.d1.open")
        waitExists(open)
        XCTAssertEqual(open.label, "Open")
    }

    /// "Where each topic stands" lists the hub's topics in its order, the worst first, and a row opens its topic.
    @MainActor func testTheStripListsTopicsWorstFirstAndOpensOne() async throws {
        let gtm = try await Pool.fresh("gtm")
        let brief = try await Standin(base: gtm).get("/brief")
        let topics = try XCTUnwrap(brief["topics"] as? [[String: Any]])
        let app = launchApp(gtm: gtm)
        let strip = app.el("brief.topics")
        waitExists(strip)

        // One snapshot of the strip: asking the window for every row's words took a minute.
        func rows(_ element: any XCUIElementSnapshot) -> [any XCUIElementSnapshot] {
            element.identifier.hasPrefix("brief.topic.") ? [element] : element.children.flatMap(rows)
        }
        let shown = rows(try strip.snapshot()).sorted { $0.frame.minY < $1.frame.minY }
        XCTAssertEqual(shown.map(\.identifier), topics.map { "brief.topic.\($0["id"] as? String ?? "?")" }, "the strip keeps the hub's order")
        for (row, topic) in zip(shown, topics) {
            for part in ["name", "verdict", "progress"] {
                let words = try XCTUnwrap(topic[part] as? String)
                XCTAssertTrue(row.label.contains(words), "\(row.label) says the topic's \(part), \(words)")
            }
        }

        let first = try XCTUnwrap(topics.first)
        app.el("brief.topic.\(try XCTUnwrap(first["id"] as? String))").click()
        waitText(app.el("topic.page"), contains: try XCTUnwrap(first["name"] as? String))
    }

    /// When everything is decided, the card says so.
    @MainActor func testAllDecided() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let taskId = "sample-owner-task--v1"
        let task = try await hub.get("/decisions/\(taskId)")
        let done = try XCTUnwrap(task["doneLabel"] as? String)
        var open = try await openCount(on: hub)
        try await hub.act(["type": "decision.change", "decisionId": taskId, "text": done])
        open -= 1
        let app = launchApp(gtm: gtm)
        waitText(app.el("brief.decisions"), contains: "\(open) open")
        for id in ["d1", "d2", "d3", "d4"] {
            let approve = app.el("brief.decision.\(id).approve")
            waitExists(approve)
            approve.click()
            waitExists(app.el("brief.decision.\(id).done"))
            open -= 1
            if open > 0 { waitText(app.el("brief.decisions"), contains: "\(open) open") }
        }
        waitText(app.el("brief.decisions"), contains: "All decided")
    }

    /// What another client does reaches the open brief without a reload.
    @MainActor func testLiveUpdateFromAnotherClient() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let open = try await openCount(on: hub)
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.decision.d3.approve"))
        try await hub.act(["type": "decision.approve", "decisionId": "d3"])
        waitExists(app.el("brief.decision.d3.done"), timeout: 6)
        waitText(app.el("brief.decisions"), contains: "\(open - 1) open")
    }

    @MainActor private func openCount(on hub: Standin) async throws -> Int {
        let brief = try await hub.get("/brief")
        return try XCTUnwrap(brief["openCount"] as? Int)
    }

    /// "Done while you slept" lists what agents decided overnight, each with Undo while it can still be undone: the row
    /// is undoable and its window (undoUntilAt) is still open by the hub's clock, which the hub sends as its Date header.
    @MainActor func testOvernightUndo() async throws {
        let gtm = try await Pool.fresh("gtm")
        let (brief, hubNow) = try await Standin(base: gtm).getWithClock("/brief")
        let app = launchApp(gtm: gtm)
        waitExists(app.el("brief.overnight"))
        let rows = (brief["overnight"] as? [[String: Any]]) ?? []
        XCTAssertFalse(rows.isEmpty)
        let iso = ISO8601DateFormatter()
        var open: [String] = []
        for row in rows {
            let id = row["id"] as? String ?? ""
            waitExists(app.el("brief.overnight.\(id)"))
            let until = (row["undoUntilAt"] as? String).flatMap { iso.date(from: $0) }
            let canUndo = (row["undoable"] as? Bool) == true && (until.map { $0 > hubNow } ?? false)
            let undo = app.el("brief.overnight.\(id).undo")
            if canUndo {
                open.append(id)
                XCTAssertTrue(undo.exists, "overnight \(id) offers Undo while its window is open")
            } else {
                XCTAssertFalse(undo.exists && undo.isEnabled, "overnight \(id) offers no Undo: it was sent outside or its window has passed")
            }
        }
        let first = try XCTUnwrap(open.first, "at least one overnight row can still be undone")
        app.el("brief.overnight.\(first).undo").click()
        waitExists(app.el("brief.overnight.\(first).redo"))
    }

    /// A teammate's brief covers the work shared with them and lists only decisions they may decide.
    @MainActor func testTeammateBrief() async throws {
        let gtm = try await Pool.fresh("gtm")
        let hub = Standin(base: gtm)
        let leaBrief = try await hub.get("/brief", as: "lea-brandt")
        let app = launchApp(gtm: gtm, viewer: "lea-brandt")
        waitExists(app.el("brief.page"))
        waitText(app.el("brief.lede"), contains: try XCTUnwrap(leaBrief["lede"] as? String))
        XCTAssertFalse(app.el("brief.live").exists)
        for id in ["d1", "d2", "d3", "d4"] {
            XCTAssertFalse(app.el("brief.decision.\(id).approve").exists, "Lea is offered no Approve on \(id)")
        }
    }
}
