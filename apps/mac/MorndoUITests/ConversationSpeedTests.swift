// Long conversations stay fast (look round 07). The app's debug probe (Morndo/App/PerfProbe.swift, MORNDO_DEBUG_PERF)
// measures the main run loop's busy portions as Apple's hang reporting does ("Understanding hangs in your app": the time
// between two waits for events; the tools report one from 250 ms) and writes them to a file this test reads, with the
// steps it is asked to time; the steps are signposts too, measured here with XCTOSSignpostMetric. The lanes run in
// sessions of the pool's scripted CLI (scripts/fixtures/fake-claude.mjs). Made-up text only.
//
// The budgets, written before anything was measured:
//   - The chat opens on a lane of 400 turns (each with thinking, tool rows, a code block and a diff) with its newest line
//     in view within 1 s.
//   - Scrolling it from the newest turn to the oldest and back never keeps the main run loop busy for 250 ms or more.
//   - While a turn streams at its end (a piece every 30 ms) and the composer is typed in, no busy portion of 250 ms or
//     more, and the run loop is idle within 2 s of the stream's end.
// Idle: a half second in which the run loop is busy for at most a tenth of it.

import XCTest

enum SpeedBudget {
    static let open = 1000.0
    static let hang = 250.0
    static let idle = 2.0
}

/// What the app's probe wrote: its busy portions (ended, and still going) and its timed steps.
struct ProbeLog {
    struct Span { var at: Double; var ms: Double; var end: Double { at + ms / 1000 } }
    struct Mark { var name: String; var at: Double; var ms: Double; var end: Double { at + ms / 1000 } }

    private(set) var spans: [Span] = []
    private(set) var marks: [Mark] = []
    /// When the file was read: what the probe had not written by then (it writes every 50 ms, and a busy portion only
    /// once it ends or passes 250 ms) is judged only up to a little before it.
    let readAt = Date().timeIntervalSince1970

    /// A fresh file for one launch, where the app may write it and the test runner may read it.
    static func path() -> String { "/tmp/morndo-perf-\(UUID().uuidString).jsonl" }

    init(path: String) {
        guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { return }
        var open: [Double: Double] = [:]
        for line in text.split(separator: "\n") {
            guard let object = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
                  let kind = object["kind"] as? String, let at = object["at"] as? Double, let ms = object["ms"] as? Double else { continue }
            switch kind {
            case "busy": spans.append(Span(at: at, ms: ms)); open[at] = nil
            case "open": open[at] = max(open[at] ?? 0, ms)
            case "mark": marks.append(Mark(name: object["name"] as? String ?? "", at: at, ms: ms))
            default: break
            }
        }
        // A busy portion still going when the file was read counts as far as it was written.
        spans += open.map { Span(at: $0.key, ms: $0.value) }
        spans.sort { $0.at < $1.at }
    }

    /// The longest busy portion that overlaps `from...to`, in ms.
    func longest(from: Double, to: Double) -> Double {
        spans.filter { $0.end >= from && $0.at <= to }.map(\.ms).max() ?? 0
    }

    /// The share of `from...to` the run loop was busy.
    func busyShare(from: Double, to: Double) -> Double {
        let busy = spans.reduce(0.0) { sum, span in sum + max(0, min(span.end, to) - max(span.at, from)) }
        return busy / max(0.001, to - from)
    }

    /// The first moment at or after `after` from which the run loop is idle for `window` seconds (busy for at most a
    /// tenth of it), if the file reaches that far.
    func idle(after: Double, window: Double = 0.5) -> Double? {
        var t = after
        while t + window <= readAt - 0.3 {
            if busyShare(from: t, to: t + window) <= 0.1 { return t }
            t += 0.05
        }
        return nil
    }

    func marks(_ name: String) -> [Mark] { marks.filter { $0.name == name } }
}

final class ConversationSpeedTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor func launch(_ gtm: URL, perf: String, longLane turns: Int? = nil, size: String = "1440x900", open place: String? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url", gtm.absoluteString, "--window-size", size, "--reset-state", "--defaults-suite", "com.morndo.Morndo.ui-tests"]
            + (place.map { ["--open", $0] } ?? [])
        app.launchEnvironment["MORNDO_DEBUG_PERF"] = perf
        if let turns { app.launchEnvironment["MORNDO_DEBUG_LONG_LANE"] = String(turns) }
        app.launch()
        return app
    }

    @MainActor func open(_ app: XCUIApplication, _ laneId: String) {
        let row = app.el("sidebar.lane.\(laneId)")
        if !row.waitForExistence(timeout: 4) { app.el("sidebar.group.content").click() }
        waitExists(row)
        row.click()
        waitExists(app.el("lane.page"))
    }

    @MainActor func chatText(_ app: XCUIApplication) -> String {
        app.el("chat.panel").descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", "lane.item."))
            .allElementsBoundByIndex.map(\.label).joined(separator: "\n")
    }

    @MainActor func waitChat(_ app: XCUIApplication, contains text: String, timeout: TimeInterval = 20, file: StaticString = #filePath, line: UInt = #line) {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if chatText(app).contains(text) { return }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        XCTFail("the chat never showed “\(text)”", file: file, line: line)
    }

    /// Waits until the probe's file holds a step that began after `after`, or `timeout` passes.
    @MainActor func waitMark(_ path: String, _ name: String, after: Double, timeout: TimeInterval) -> ProbeLog.Mark? {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if let mark = ProbeLog(path: path).marks(name).last(where: { $0.at >= after - 0.05 }) { return mark }
            RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        }
        return nil
    }

    /// Waits until the run loop has been idle for half a second, then a little more for the file to catch up.
    @MainActor func settle(_ path: String, timeout: TimeInterval = 30) {
        let start = Date().timeIntervalSince1970
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
            if let idle = ProbeLog(path: path).idle(after: max(start, Date().timeIntervalSince1970 - 1.5)), idle >= start { return }
        }
    }

    @MainActor func note(_ words: String) {
        print("speed: \(words)")
        let attachment = XCTAttachment(string: words)
        attachment.name = "speed"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// Round 06's freeze, locked: a few very tall turns (40-line messages and their 40-line echoes) beside short ones, and
    /// an open question whose line has a turning ring, in a window narrow enough that keeping the chat as a sidebar
    /// narrows it (floating 698, kept beside the page 532, so the tall turns wrap anew). The chat opens at the question,
    /// is kept as a sidebar and scrolled up past the tall turns, goes back to the question with "Answer in the chat",
    /// widens and narrows again as the sidebar is hidden and shown, then floats and is scrolled again. After each, the
    /// main run loop is idle again within 2 s. (A lazy stack's height estimate stopped settling at the first scroll in the
    /// narrower chat, and the main thread stayed busy for minutes; at 9dfc0084 the eager stack laid the whole conversation
    /// out again on every frame of the turning ring.)
    @MainActor func testTallTurnsBesideShortOnesLeaveTheChatIdle() async throws {
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let hub = Standin(base: gtm)
        let tall = { (note: Int) in
            (1...40).map { "Line \($0) of the orchard notes \(note): pick the plums, sort them by size, and write it all down." }.joined(separator: "\n")
        }
        let laneId = try await fileLane(hub, tall(1))
        let lane = try await hub.get("/lanes/\(laneId)")
        let sessionId = (lane["session"] as? [String: Any])?["sessionId"] as? String ?? ""
        let relay = try await RelayClient.connect(gtm, as: "mara-lind")
        defer { relay.close() }
        let perf = ProbeLog.path()
        let app = launch(gtm, perf: perf, size: "1100x800")
        open(app, laneId)
        // One message a turn (the CLI runs messages sent during a turn together): each is sent once the page says the
        // echo of the one before is in, so the conversation holds its tall and short turns apart.
        waitText(app.el("lane.standing"), contains: "echo: Line 1 of the orchard notes 1", timeout: 30)
        for (text, echo) in [("A short one.", "echo: A short one."), (tall(2), "echo: Line 1 of the orchard notes 2"),
                             ("Another short one.", "echo: Another short one.")] {
            _ = try await relay.call("session.send", ["sessionId": sessionId, "text": text])
            waitText(app.el("lane.standing"), contains: echo, timeout: 20)
        }
        _ = try await relay.call("session.send", ["sessionId": sessionId, "text": "SCENARIO question"])
        let answer = app.el("lane.answer")
        waitExists(answer, timeout: 20)
        settle(perf)

        // Floating, at the question.
        answer.click()
        waitExists(app.el("chat.panel"))
        try await assertIdle(perf, after: Date().timeIntervalSince1970, "opened at the question", app: app)

        // Kept as a sidebar (narrower), scrolled up past the tall turns, then back at the question.
        app.el("chat.panel").descendants(matching: .any).matching(identifier: "chat.dock").firstMatch.click()
        waitGone(app.el("chat.close"))
        try await assertIdle(perf, after: Date().timeIntervalSince1970, "kept as a sidebar", app: app)
        let docked = app.el("chat.panel").coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
        docked.scroll(byDeltaX: 0, deltaY: 3000)
        try await assertIdle(perf, after: Date().timeIntervalSince1970, "kept as a sidebar and scrolled up", app: app)
        docked.scroll(byDeltaX: 0, deltaY: 1500)
        docked.scroll(byDeltaX: 0, deltaY: -700)
        try await assertIdle(perf, after: Date().timeIntervalSince1970, "scrolled up and down again", app: app)
        app.el("lane.answer").click()
        try await assertIdle(perf, after: Date().timeIntervalSince1970, "Answer in the chat", app: app)
        // The sidebar hidden (the chat kept beside the page widens) and shown again (it narrows).
        app.el("toolbar.sidebar").click()
        try await assertIdle(perf, after: Date().timeIntervalSince1970, "the sidebar hidden", app: app)
        docked.scroll(byDeltaX: 0, deltaY: 1500)
        try await assertIdle(perf, after: Date().timeIntervalSince1970, "wider and scrolled up", app: app)
        app.el("toolbar.sidebar").click()
        try await assertIdle(perf, after: Date().timeIntervalSince1970, "the sidebar shown", app: app)

        // Floating again (wider), scrolled up.
        app.el("chat.panel").descendants(matching: .any).matching(identifier: "chat.dock").firstMatch.click()
        waitExists(app.el("chat.close"))
        let floating = app.el("chat.panel").coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
        floating.scroll(byDeltaX: 0, deltaY: 3000)
        try await assertIdle(perf, after: Date().timeIntervalSince1970, "floating and scrolled up", app: app)
    }

    /// Asserts the run loop is idle within the budget after `after`, reading the probe once the budget and a margin passed.
    @MainActor func assertIdle(_ perf: String, after: Double, _ place: String, app: XCUIApplication? = nil,
                               file: StaticString = #filePath, line: UInt = #line) async throws {
        try await Task.sleep(for: .seconds(SpeedBudget.idle + 1.5))
        let log = ProbeLog(path: perf)
        if let app, log.idle(after: after).map({ $0 - after > SpeedBudget.idle }) ?? true {
            // What the window shows while it does not settle (Morndo's own window only).
            let shot = XCTAttachment(screenshot: app.windows.firstMatch.screenshot())
            shot.name = "not idle (\(place))"
            shot.lifetime = .keepAlways
            add(shot)
        }
        let idle = log.idle(after: after)
        let longest = log.longest(from: after - 10, to: Date().timeIntervalSince1970)
        note(String(format: "%@: idle %@ after the last scroll; longest busy portion around it %.0f ms; busy share of the 2 s after it %.0f%%",
                    place, idle.map { String(format: "%.2f s", $0 - after) } ?? "never (in the file)", longest,
                    log.busyShare(from: after, to: after + SpeedBudget.idle) * 100))
        // A failure ends the test here: an app that does not settle answers XCTest slowly or not at all.
        let settled = try XCTUnwrap(idle, "the main run loop is idle again (\(place))", file: file, line: line)
        XCTAssertLessThanOrEqual(settled - after, SpeedBudget.idle, "idle within 2 s (\(place))", file: file, line: line)
        if settled - after > SpeedBudget.idle { throw NotIdle(place: place) }
    }

    struct NotIdle: Error { let place: String }

    /// The budgets on a lane of 400 made-up turns (the debug snapshot MORNDO_DEBUG_LONG_LANE): opening the chat, a sweep
    /// from the newest turn to the oldest and back plus scroll gestures, and a streamed answer while the composer is typed in.
    /// A measurement of about six minutes, so it runs only when asked (TEST_RUNNER_MORNDO_SPEED=1); the freeze test above
    /// runs in every suite.
    @MainActor func testALongConversationStaysWithinItsBudgets() async throws {
        guard ProcessInfo.processInfo.environment["MORNDO_SPEED"] == "1" else {
            throw XCTSkip("Set TEST_RUNNER_MORNDO_SPEED=1 to measure the long-conversation budgets")
        }
        let gtm = try await Pool.fresh("gtm", sessions: true)
        let laneId = try await fileLane(Standin(base: gtm), "SCENARIO hello")
        let perf = ProbeLog.path()
        let app = launch(gtm, perf: perf, longLane: 400, open: "lane/\(laneId)")
        waitExists(app.el("lane.page"), timeout: 30)
        waitText(app.el("lane.standing"), contains: "Done.", timeout: 40)
        settle(perf)

        // Opening the chat: five times, timed by the app's "Chat open" signpost (XCTOSSignpostMetric) and its probe.
        let begun = Date().timeIntervalSince1970
        let options = XCTMeasureOptions()
        options.iterationCount = 5
        measure(metrics: [XCTOSSignpostMetric(subsystem: "com.morndo.Morndo", category: "Perf", name: "Chat open")], options: options) {
            let before = Date().timeIntervalSince1970
            app.typeKey("j", modifierFlags: .command)
            _ = waitMark(perf, "chat-open", after: before, timeout: 60)
            settle(perf)
            app.typeKey("j", modifierFlags: .command)
            waitGone(app.el("chat.panel"))
            settle(perf)
        }
        let opens = ProbeLog(path: perf).marks("chat-open").filter { $0.at >= begun }
        note("chat open (ms, each time): " + opens.map { String(format: "%.0f", $0.ms) }.joined(separator: ", "))
        XCTAssertGreaterThanOrEqual(opens.count, 5, "the probe timed every opening")
        for mark in opens { XCTAssertLessThanOrEqual(mark.ms, SpeedBudget.open, "the chat opens at its newest line within 1 s") }

        // Scrolling: the sweep from the newest turn to the oldest and back, then gestures.
        app.typeKey("j", modifierFlags: .command)
        waitExists(app.el("chat.panel"))
        let opened = Date().timeIntervalSince1970
        _ = waitMark(perf, "chat-open", after: opened - 0.5, timeout: 60)
        settle(perf)
        let sweepStart = Date().timeIntervalSince1970
        app.typeKey("w", modifierFlags: [.command, .option, .control])
        let sweep = waitMark(perf, "sweep", after: sweepStart, timeout: 300)
        let top = ProbeLog(path: perf).marks("sweep-top").last { $0.at >= sweepStart - 0.05 }
        settle(perf)
        var log = ProbeLog(path: perf)
        let sweepEnd = sweep?.end ?? Date().timeIntervalSince1970
        let sweepLongest = log.longest(from: sweepStart, to: sweepEnd)
        note(String(format: "sweep: up to the oldest turn %@, down again %@; longest busy portion %.0f ms, busy %.0f%% of it",
                    top.map { String(format: "in %.1f s", $0.ms / 1000) } ?? "not reached in 300 s",
                    sweep.map { String(format: "after %.1f s in all", $0.ms / 1000) } ?? "not reached",
                    sweepLongest, log.busyShare(from: sweepStart, to: sweepEnd) * 100))
        XCTAssertNotNil(sweep, "the sweep reached the oldest turn and came back")
        XCTAssertLessThan(sweepLongest, SpeedBudget.hang, "no hang while sweeping the conversation")

        let thread = app.el("chat.panel").coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        let gestures = Date().timeIntervalSince1970
        for _ in 0..<8 { thread.scroll(byDeltaX: 0, deltaY: 2500) }
        for _ in 0..<8 { thread.scroll(byDeltaX: 0, deltaY: -2500) }
        let gesturesEnd = Date().timeIntervalSince1970
        settle(perf)
        log = ProbeLog(path: perf)
        let gestureLongest = log.longest(from: gestures, to: gesturesEnd)
        note(String(format: "16 scroll gestures of 2500: longest busy portion %.0f ms", gestureLongest))
        XCTAssertLessThan(gestureLongest, SpeedBudget.hang, "no hang while scrolling by hand")

        // Streaming at the end while the composer is typed in.
        let composer = app.el("chat.panel").descendants(matching: .any).matching(identifier: "lane.composer").firstMatch
        composer.click()
        let streamStart = Date().timeIntervalSince1970
        app.typeKey("l", modifierFlags: [.command, .option, .control])
        let typing = Date().timeIntervalSince1970
        composer.typeText("Plums, pears and quinces for Thursday, and the late orders with the next round.")
        let typed = Date().timeIntervalSince1970
        let stream = try XCTUnwrap(waitMark(perf, "stream", after: streamStart, timeout: 60), "the stream ended")
        try await Task.sleep(for: .seconds(SpeedBudget.idle + 1.5))
        log = ProbeLog(path: perf)
        let streamLongest = log.longest(from: stream.at, to: stream.end)
        let idle = log.idle(after: stream.end)
        note(String(format: "stream of 200 pieces at 30 ms: %.1f s; typing %.1f to %.1f s into it; longest busy portion %.0f ms; idle %@ after its end",
                    stream.ms / 1000, typing - stream.at, typed - stream.at, streamLongest,
                    idle.map { String(format: "%.2f s", $0 - stream.end) } ?? "never (in the file)"))
        XCTAssertLessThan(streamLongest, SpeedBudget.hang, "no hang while it streams and the composer is typed in")
        XCTAssertNotNil(idle, "idle after the stream")
        if let idle { XCTAssertLessThanOrEqual(idle - stream.end, SpeedBudget.idle, "idle within 2 s of the stream's end") }
        XCTAssertEqual((composer.value as? String) ?? "", "Plums, pears and quinces for Thursday, and the late orders with the next round.",
                       "every keystroke reached the composer")
    }
}
