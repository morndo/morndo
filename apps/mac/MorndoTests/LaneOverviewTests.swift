// Every lane's page is the mock-up's overview (look round 06, LD2a). For a coding-agent lane: the request it was filed
// with and who sent it to whom and when, the state in one sentence from the session's own state, the agent's own to-do
// list with who and when each row last changed, and who is on it; its conversation is the chat's, as wide as an 80-column
// diff and the permission bar need. Made-up names, folders and text only.

import AppKit
import Foundation
import SwiftUI
import Testing
@testable import Morndo

@MainActor
struct LaneOverviewTests {
    static let folder = "/tmp/orchard-lane"
    /// The hub's now: 10:40 on the lane's day, on the clock the lane was opened on (+01:00).
    static let hubNow = ISO8601DateFormatter().date(from: "2026-11-16T09:40:00Z")!

    /// A moment of the lane's day on this Mac's clock, as the session's items come.
    static func at(_ hour: Int, _ minute: Int, day: Int = 16) -> Date {
        Calendar.current.date(from: DateComponents(year: 2026, month: 11, day: day, hour: hour, minute: minute))!
    }

    func item(_ json: String) throws -> SessionAPI.Item {
        try JSONDecoder().decode(SessionAPI.Item.self, from: Data(json.utf8))
    }

    func action(_ json: String) throws -> SessionAPI.PendingAction {
        try JSONDecoder().decode(SessionAPI.PendingAction.self, from: Data(json.utf8))
    }

    func view(_ change: (inout Cockpit.LaneView) -> Void = { _ in }) -> Cockpit.LaneView {
        var lane = Fixture.decode(Cockpit.LaneView.self, "lane-session")
        change(&lane)
        return lane
    }

    var me: Cockpit.Actor { Fixture.decode(Cockpit.WorkspaceView.self, "workspace").me }

    func session(_ json: String = "") throws -> SessionAPI.SessionInfo {
        try JSONDecoder().decode(SessionAPI.SessionInfo.self, from: Data(
            #"{"createdAt":"2026-11-16T08:12:00.000Z","cwd":"/tmp/orchard-lane","engine":"claude","lastSeq":40,"pendingActions":0,"sessionId":"session-orchard","state":"running","title":"Orchard call"\#(json)}"#.utf8
        ))
    }

    func inputs(_ items: [SessionAPI.Item], state: SessionAPI.SessionState? = .running, actions: [SessionAPI.PendingAction] = [],
                view: Cockpit.LaneView? = nil, session: SessionAPI.SessionInfo? = nil, models: [SessionAPI.ServerModel] = [],
                attached: Bool = true, older: Bool = false, people: PersonNames? = nil,
                times: [String: Date] = [:]) -> LaneOverview.Inputs {
        var transcript = LaneTranscript()
        transcript.replace(with: items)
        return LaneOverview.Inputs(
            transcript: transcript, older: older, attached: attached, state: attached ? state : nil, actions: actions,
            session: session, models: models, view: view ?? self.view(), me: me, people: people ?? PersonNames(me: me),
            folder: Self.folder, hubNow: Self.hubNow, now: Self.at(10, 0), time: { times[$0.id] }
        )
    }

    var ask: SessionAPI.Item {
        get throws { try item(#"{"kind":"user","itemId":"u1","text":"Write the call plan for the orchard partner call in /tmp/orchard-lane/notes/plan.md. Ask me which partner first.","by":"cockpit-standin"}"#) }
    }

    // MARK: 01 What you asked

    @Test func theRequestIsTheFirstMessageWithWhoSentItToWhomAndWhen() throws {
        let overview = LaneOverview(inputs([try ask]))
        #expect(overview.request.text == "Write the call plan for the orchard partner call in notes/plan.md. Ask me which partner first.",
                "the lane's first message, its paths relative to the lane's folder")
        #expect(overview.request.meta == "You to Notetaker, today 09:12", "the hub sent it for the reader, to the lane's agent, when the lane opened")
        #expect(overview.agent == "Notetaker")

        let lea = try JSONDecoder().decode(Cockpit.Member.self, from: Data(
            #"{"access":[],"email":null,"invitedAt":null,"joinedAt":null,"owner":false,"person":{"kind":"person","id":"lea-brandt","name":"Lea Brandt","shortName":"Lea","avatar":null,"engine":null,"record":null,"role":null,"skill":null,"state":null,"text":null,"word":null},"role":null}"#.utf8))
        let byLea = try item(#"{"kind":"user","itemId":"u1","text":"Plan the orchard call.","by":"lea-brandt"}"#)
        #expect(LaneOverview(inputs([byLea], people: PersonNames(me: me, members: [lea]))).request.meta == "Lea Brandt to Notetaker, today 09:12")
        let byMe = try item(#"{"kind":"user","itemId":"u1","text":"Plan the orchard call.","by":"mara-lind"}"#)
        #expect(LaneOverview(inputs([byMe])).request.meta == "You to Notetaker, today 09:12")
    }

    @Test func withoutAnAgentLeadTheAgentIsClaudeAndWithoutTheStartTheAskIsTheHubs() throws {
        let noLead = view { $0.lead.kind = .person; $0.lead.name = "Mara Lind" }
        #expect(LaneOverview(inputs([try ask], view: noLead)).request.meta == "You to Claude, today 09:12")
        let later = view { $0.openedAt = "2026-11-13T17:30:00+01:00" }
        #expect(LaneOverview(inputs([try ask], view: later)).request.meta == "You to Notetaker, Friday 17:30")
        let partial = LaneOverview(inputs([try item(#"{"kind":"user","itemId":"u9","text":"Also add the date.","by":"mara-lind"}"#)], older: true))
        #expect(partial.request.text == "Write the call plan for the orchard partner call in notes/plan.md. Ask me which partner first.",
                "the conversation's start is not loaded: the hub's record of the ask")
        #expect(LaneOverview(inputs([], attached: false)).request.text.hasPrefix("Write the call plan"), "before the session is read")
    }

    // MARK: The agent's name (look round 07)

    /// The real hub names the owner, not an agent, as a coding-agent lane's lead: the name comes from the session's engine.
    @Test func withoutAnAgentLeadTheSessionsEngineNamesTheAgent() throws {
        let noLead = view { $0.lead.kind = .person; $0.lead.name = "Mara Lind" }
        let overview = LaneOverview(inputs([try ask], view: noLead))
        #expect(overview.agent == "Claude", "the header chip says “Claude leads”: Claude Code runs Claude")
        #expect(overview.engine == "Claude Code")
        #expect(overview.request.meta == "You to Claude, today 09:12")
        #expect(overview.cards[0].name == "Claude", "the Who is on it card")
        #expect(overview.cards[0].initial == "C")
        #expect(overview.cards[0].footer == "Claude Code", "its engine (no model named yet)")
        #expect(LaneOverview.chatSubtitle(noLead) == "You and Claude, in Claude Code. Nothing else lives here.", "the chat's subtitle")
        #expect(LaneOverview(inputs([], state: .starting, view: noLead)).status.detail == "Claude is starting in Claude Code.")
        #expect(LaneOverview.chatSubtitle(view()) == "You and Notetaker, in Claude Code. Nothing else lives here.",
                "an agent the hub names leads, in its engine")
    }

    @Test func anEngineTheAppDoesNotKnowShowsItsIdAndNeverAnotherEnginesName() throws {
        let other = view { $0.lead.kind = .person; $0.lead.name = "Mara Lind"; $0.session?.engine = .unknown("orchard-cli") }
        let overview = LaneOverview(inputs([try ask], view: other))
        #expect(overview.agent == "orchard-cli", "the engine's id as the hub sends it")
        #expect(overview.engine == "orchard-cli")
        #expect(overview.request.meta == "You to orchard-cli, today 09:12")
        #expect(overview.cards[0].name == "orchard-cli")
        #expect(overview.cards[0].footer == "orchard-cli")
        #expect(LaneOverview.chatSubtitle(other) == "You and orchard-cli. Nothing else lives here.")
        let starting = LaneOverview(inputs([], state: .starting, view: other)).status
        #expect(starting.detail == "orchard-cli is starting.")
        let crashed = LaneOverview(inputs([try ask], state: .exited, view: other,
                                          session: try session(#","exit":{"at":"2026-11-16T08:30:00.000Z","code":3}"#))).status
        #expect(crashed.detail == "orchard-cli ended with exit code 3. Restart it from the \u{2026} menu to go on; the conversation stays.")
        let words = [overview.agent, overview.engine ?? "", overview.request.meta, overview.status.headline, overview.status.detail ?? "",
                     LaneOverview.chatSubtitle(other), starting.detail ?? "", crashed.detail ?? ""]
            + overview.cards.flatMap { [$0.name, $0.text ?? "", $0.footer ?? ""] }
        #expect(!words.joined(separator: " ").contains("Claude"), "no other engine's name anywhere: \(words)")
        #expect(LaneOverview.engineName(nil) == nil, "no session, no engine")
        #expect(LaneOverview.engineName(.pty) == "Terminal")
    }

    // MARK: 02 Where it stands

    @Test func workingSaysTheLatestStep() throws {
        let edit = try item(#"{"kind":"toolUse","itemId":"e1","toolName":"Edit","toolUseId":"tool-e","input":{"file_path":"/tmp/orchard-lane/notes/plan.md","old_string":"a\n","new_string":"b\n"}}"#)
        let working = LaneOverview(inputs([try ask, edit])).status
        #expect(working.kind == .working)
        #expect(working.headline == "It is working.")
        #expect(working.detail == "Editing notes/plan.md.", "a call under way, as the chat's line says it")
        #expect(working.word == "Working")
        #expect(working.mark == .dot(.ok))
        #expect(!working.answers)

        let bash = try item(#"{"kind":"toolUse","itemId":"b1","toolName":"Bash","toolUseId":"tool-b","input":{"command":"npm run check-prices"}}"#)
        let ran = try item(#"{"kind":"toolResult","itemId":"r1","toolUseId":"tool-b","isError":false,"text":"12 prices checked"}"#)
        #expect(LaneOverview(inputs([try ask, bash, ran])).status.detail == "Ran npm run check-prices.")
        let thinking = try item(#"{"kind":"thinking","itemId":"t1","complete":false,"text":"Which partner"}"#)
        #expect(LaneOverview(inputs([try ask, bash, ran, thinking])).status.detail == "Ran npm run check-prices.")
        let words = try item(#"{"kind":"assistant","itemId":"a1","complete":false,"text":"The plan is"}"#)
        #expect(LaneOverview(inputs([try ask, bash, ran, words])).status.detail == "Writing its answer.")
        let outcome = LaneTranscript.Entry(id: "outcome-1", kind: .notice, text: "Allowed by Mara.")
        var transcript = LaneTranscript()
        transcript.replace(with: [try ask, edit])
        transcript.recordOutcome(outcome.text, marker: LaneTranscript.outcomeMarker, about: nil)
        #expect(LaneOverview.latestStep(transcript.items, folder: Self.folder) == "Editing notes/plan.md.", "an answer's note is not a step")
        #expect(LaneOverview(inputs([try ask], state: .waiting)).status.kind == .working, "waiting with no open ask is working")
    }

    @Test func thinkingKeepsTheCallUntilSomeoneSpeaks() throws {
        let message = try ask
        let thought = try item(#"{"kind":"thinking","itemId":"idea","complete":false,"text":"Check the fruit"}"#)
        let call = try item(#"{"kind":"toolUse","itemId":"check","toolUseId":"check-fruit","toolName":"Bash","input":{"command":"count pears"}}"#)
        let answer = try item(#"{"kind":"assistant","itemId":"reply","complete":true,"text":"Six pears."}"#)
        let followUp = try item(#"{"kind":"user","itemId":"more","text":"And apples?"}"#)

        #expect(LaneOverview(inputs([message, thought])).status.detail == "Thinking.")
        #expect(LaneOverview(inputs([message, call, thought])).status.detail == "Running count pears.")
        #expect(LaneOverview(inputs([message, call, answer, thought])).status.detail == "Thinking.")
        #expect(LaneOverview(inputs([message, call, followUp, thought])).status.detail == "Thinking.")
    }

    private struct Frame: Decodable {
        let event: SessionAPI.Event?

        private enum Keys: CodingKey { case event, type }

        init(from decoder: any Decoder) throws {
            let frame = try decoder.container(keyedBy: Keys.self)
            let payload = try frame.superDecoder(forKey: .event)
            let fields = try payload.container(keyedBy: Keys.self)
            // The recording omits usage on turn completion, after the last step.
            let type = try fields.decode(String.self, forKey: .type)
            event = type == "turn.completed" ? nil : try SessionAPI.Event(from: payload)
        }
    }

    @Test func recordedStepsNeverGoBackWhileWorking() throws {
        let recording = Fixture.decode([Frame].self, "lane-chat-burst")
        var transcript = LaneTranscript()
        var running = false
        var sawTool = false
        var calls = 0
        var previous: String?
        var shown = Set<String>()
        for (index, frame) in recording.enumerated() {
            guard let event = frame.event else { continue }
            if case .state(let state) = event { running = state.state == .running }
            transcript.apply(event, at: "2026-01-01T00:00:00.000Z")
            guard running else { continue }
            if case .itemCompleted(let completed) = event, case .toolUse = completed.item {
                sawTool = true
                calls += 1
            }
            let step = try #require(LaneOverview.latestStep(transcript.items, folder: Self.folder))
            if step == "Thinking." {
                #expect(!sawTool, "Thinking displaced a tool at event \(index)")
            }
            guard step != previous else { continue }
            // The agent writes twice. Each answer starts a new stretch of work.
            if step == "Writing its answer." {
                shown.removeAll()
                sawTool = false
            }
            #expect(shown.insert(step).inserted, "Returned to \(step) at event \(index)")
            previous = step
        }
        #expect(calls == 12)
        #expect(previous == "Writing its answer.")
    }

    private func height(of view: some View, width: CGFloat) -> CGFloat {
        let rect = NSRect(x: 0, y: 0, width: width, height: 400)
        let window = NSWindow(contentRect: rect, styleMask: .borderless, backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        defer { window.close() }

        let host = NSHostingView(rootView: view.frame(width: width).fixedSize(horizontal: false, vertical: true))
        host.frame = rect
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        return host.fittingSize.height
    }

    @Test func workingAgentCardKeepsItsHeight() throws {
        let call = try item(#"{"kind":"toolUse","itemId":"check","toolUseId":"check-fruit","toolName":"Bash","input":{"command":"count pears apples plums cherries peaches apricots grapes figs and berries"}}"#)
        let message = try ask
        let short = try #require(LaneOverview(inputs([message])).cards.first)
        let long = try #require(LaneOverview(inputs([message, call])).cards.first)
        let shortHeight = height(of: PersonCard(card: short), width: 220)
        try #require(shortHeight > 0)
        #expect(height(of: PersonCard(card: long), width: 220) == shortHeight)
    }

    private func standingHeight(_ status: LaneOverview.Status, width: CGFloat) -> CGFloat {
        let card = StatusCard(status: status, buttonBeside: OverviewMetrics(width: width).buttonBeside, button: nil)
        return height(of: card, width: width)
    }

    private var longStep: String {
        String(repeating: "Count the pears and apples in each row of the orchard. ", count: 6)
    }

    @Test(arguments: [260, 320, 700])
    func workingStatusKeepsItsHeight(width: Int) throws {
        var status = LaneOverview(inputs([try ask])).status
        try #require(status.kind == .working)
        status.detail = "Thinking."
        let short = standingHeight(status, width: CGFloat(width))
        try #require(short > 0)
        status.detail = longStep
        #expect(standingHeight(status, width: CGFloat(width)) == short)
    }

    @Test func doneStatusStillWraps() throws {
        let reply = try item(#"{"kind":"assistant","itemId":"count","complete":true,"text":"Done. Six pears."}"#)
        var status = LaneOverview(inputs([try ask, reply], state: .idle)).status
        try #require(status.kind == .done)
        let short = standingHeight(status, width: 320)
        try #require(short > 0)
        status.detail = longStep
        #expect(standingHeight(status, width: 320) > short)
    }

    @Test func laneHeaderUsesNoFittingCandidates() throws {
        let page = try #require(MotionGuard.sources().first { $0.path == "Views/LanePage.swift" })
        let start = try #require(page.text.range(of: "struct LaneHeader: View"))
        let end = try #require(page.text[start.upperBound...].range(of: "\n}"))
        let header = page.text[start.lowerBound..<end.upperBound]
        #expect(!header.contains("ViewThatFits"), "Nested fitting passes multiplied the cost of opening terminal lanes.")
    }

    @Test func headerShapesFollowTheAvailableColumn() {
        let opened = "Opened today at 09:12"
        let agent = LaneHeaderLayout(topic: "Harvest planning", state: "Working", mark: .dot(.ok),
                                     lead: "Notetaker leads", opened: opened)
        let planned = LaneHeaderLayout(topic: "Pears", state: "Idle", mark: .dot(.muted),
                                       lead: "Orchard coordinator leads", opened: opened)
        let terminal = LaneHeaderLayout(topic: "Harvest planning", state: "Working", mark: .dot(.ok),
                                        engine: "Terminal", program: String(repeating: "pear-count ", count: 30),
                                        opened: opened)
        let widths: [CGFloat] = [260, 320, 700, 860, 1100]
        for lane in [agent, planned, terminal] {
            let measured = lane.measured()
            #expect(measured.fit(width: 0).shape == .oneLine)
            let expected: [LaneHeaderLayout.Shape] = [
                .shortTopic, lane == planned ? .withoutLead : .shortTopic, .oneLine, .oneLine, .oneLine,
            ]
            #expect(widths.map { measured.fit(width: $0).shape } == expected)
            let shapes = (240...1200).map { measured.fit(width: CGFloat($0)).shape }
            let runs = shapes.indices.filter { $0 == 0 || shapes[$0] != shapes[$0 - 1] }.map { shapes[$0] }
            #expect(Set(runs).count == runs.count, "A header shape returned as the page grew: \(runs)")
            if lane != terminal {
                #expect(runs == [.shortTopic, .withoutLead, .openedBelow, .oneLine])
            }
        }
        let measured = terminal.measured()
        let at700 = measured.fit(width: 700)
        #expect(at700.programWidth > 0)
        #expect(at700.programWidth < measured.programWidth)
        #expect(measured.fit(width: 860).programWidth > at700.programWidth)
        #expect(measured.fit(width: 1100) == measured.fit(width: 860), "The column stops growing at its maximum.")
    }

    @Test func narrowHeaderKeepsEachStateOnOneLine() async throws {
        let hub = MockHub()
        hub.reply("/lanes/lane-orchard-call", fixture: "lane-session") { lane in
            lane["id"] = "lane-orchard-call"
            lane["title"] = "Pear count"
        }
        let lane = LaneModel(hub: hub, id: "lane-orchard-call")
        defer { lane.close() }
        await lane.load()
        try #require(lane.view != nil)

        let permission = try action(#"{"actionId":"req-fruit","kind":"permission","toolName":"Bash","toolUseId":"check-fruit","title":"Bash","requestedAt":"2026-11-16T08:20:00.000Z","input":{}}"#)
        let reply = try item(#"{"kind":"assistant","itemId":"count","complete":true,"text":"Done. Six pears."}"#)
        let states = [
            inputs([]), inputs([], state: .waiting, actions: [permission]), inputs([], state: .starting),
            inputs([], state: .exited), inputs([try ask, reply], state: .idle), inputs([], state: .idle),
            inputs([], state: .failed),
        ].map { LaneOverview($0) }
        #expect(states.map { $0.status.word } == ["Working", "Waits for you", "Starting", "Stopped", "Done", "Idle", "Failed"])
        for overview in states {
            let header = LaneHeader(lane: lane, topic: "Orchard harvest planning and fruit deliveries",
                                    overview: overview, width: 320, closeLane: {})
            // The short title fits. Keep the opened date's own row in both measurements.
            let oneLine = height(of: header.lineLimit(1), width: 320)
            try #require(oneLine > 0)
            #expect(height(of: header, width: 320) == oneLine, "\(overview.status.word) wrapped")
        }
    }

    @Test func waitingSaysTheAskInOneLineAndOffersTheChat() throws {
        let permission = try action(#"{"actionId":"req-1","kind":"permission","toolName":"Edit","toolUseId":"tool-e","title":"Edit","requestedAt":"2026-11-16T08:20:00.000Z","input":{"file_path":"/tmp/orchard-lane/notes/plan.md","old_string":"a","new_string":"b"}}"#)
        let waiting = LaneOverview(inputs([try ask], state: .waiting, actions: [permission])).status
        #expect(waiting.kind == .waiting)
        #expect(waiting.headline == "It waits for you.")
        #expect(waiting.detail == "Notetaker wants to edit notes/plan.md.")
        #expect(waiting.word == "Waits for you")
        #expect(waiting.mark == .dot(.warn))
        #expect(waiting.answers, "Answer in the chat")

        let question = try action(#"{"actionId":"req-2","kind":"question","toolName":"AskUserQuestion","toolUseId":"tool-q","title":"Questions","requestedAt":"2026-11-16T08:20:00.000Z","input":{},"questions":[{"question":"Which partner is the call for?","header":"Partner","options":[{"label":"Halden"},{"label":"Northwind"}]}]}"#)
        #expect(LaneOverview(inputs([try ask], state: .waiting, actions: [question])).status.detail == "Notetaker asks: \u{201C}Which partner is the call for?\u{201D}")
        let command = try action(#"{"actionId":"req-3","kind":"permission","toolName":"Bash","toolUseId":"tool-b","title":"Bash","requestedAt":"2026-11-16T08:20:00.000Z","input":{"command":"npm run check-prices"}}"#)
        #expect(LaneOverview(inputs([try ask], state: .waiting, actions: [command, question])).status.detail ==
                "Notetaker wants to run \u{201C}npm run check-prices\u{201D}. One more ask after it.")
        let plan = try action(##"{"actionId":"req-4","kind":"plan","toolName":"ExitPlanMode","toolUseId":"tool-p","title":"Plan","requestedAt":"2026-11-16T08:20:00.000Z","input":{},"plan":"# Plan"}"##)
        #expect(LaneOverview(inputs([try ask], state: .waiting, actions: [plan])).status.detail == "Notetaker has a plan to approve or send back.")

        let forLea = view { lane in
            lane.waitsFor = try? JSONDecoder().decode(Cockpit.Actor.self, from: Data(#"{"kind":"person","id":"lea-brandt","name":"Lea Brandt","shortName":"Lea","avatar":null,"engine":null,"record":null,"role":null,"skill":null,"state":null,"text":null,"word":null}"#.utf8))
        }
        let lea = LaneOverview(inputs([try ask], state: .waiting, actions: [permission], view: forLea)).status
        #expect(lea.headline == "It waits for Lea.")
        #expect(lea.word == "Waits for Lea")
    }

    @Test func doneSaysItsLastResultLine() throws {
        let last = try item(#"{"kind":"assistant","itemId":"a9","complete":true,"text":"Done. The plan in /tmp/orchard-lane/notes/plan.md has four steps.\n\nTell me if the call moves."}"#)
        let done = LaneOverview(inputs([try ask, last], state: .idle)).status
        #expect(done.kind == .done)
        #expect(done.headline == "Done.")
        #expect(done.detail == "The plan in notes/plan.md has four steps.", "its own leading Done. goes (the headline says it), its paths are the lane's")
        let long = try item(#"{"kind":"assistant","itemId":"a9","complete":true,"text":"Done. The plan in notes/plan.md has four steps: open with restocking, walk through the partner price of 102 a seat, close with a follow-up call on Friday 20 November, and send the deck the same day. Tell me if the call moves and I will change the date."}"#)
        #expect(LaneOverview(inputs([try ask, long], state: .idle)).status.detail ==
                "The plan in notes/plan.md has four steps: open with restocking, walk through the partner price of 102 a seat, close with a follow-up call on Friday 20 November, and send the deck the same day.",
                "the first sentences that keep the card to a line or two")
        #expect(done.word == "Done")
        #expect(done.mark == .check)

        let markdown = try item(###"{"kind":"assistant","itemId":"a9","complete":true,"text":"## What I found\n\n- **Halden** sells to about 9,000 retailers; they ask about `restocking`."}"###)
        #expect(LaneOverview(inputs([try ask, markdown], state: .idle)).status.detail == "Halden sells to about 9,000 retailers; they ask about restocking.",
                "the first line that says something, without markdown")
        #expect(LaneOverview.resultLine(String(repeating: "word ", count: 80))?.count ?? 0 <= 240)
        let toolOnly = try item(#"{"kind":"toolUse","itemId":"w1","toolName":"Write","toolUseId":"tool-w","input":{"file_path":"/tmp/orchard-lane/a.md","content":"x"}}"#)
        #expect(LaneOverview(inputs([try ask, toolOnly], state: .idle)).status.detail == "Notetaker finished its turn.")
    }

    @Test func idleSaysWhetherTheLastTurnWasStopped() throws {
        let partial = try item(#"{"kind":"assistant","itemId":"a1","complete":true,"text":"Reading the price list"}"#)
        let stopped = try item(#"{"kind":"notice","itemId":"notice:n1","text":"[Request interrupted by user]"}"#)
        let interrupted = LaneOverview(inputs([try ask, partial, stopped], state: .idle)).status
        #expect(interrupted.kind == .idle)
        #expect(interrupted.headline == "Its last turn was stopped.")
        #expect(interrupted.word == "Idle")
        #expect(interrupted.mark == .hollow)
        let fresh = LaneOverview(inputs([], state: .idle)).status
        #expect(fresh.headline == "It is ready.")
        #expect(LaneOverview(inputs([try ask], state: .idle)).status.kind == .idle, "the message is not answered yet")
    }

    @Test func stoppedAndFailedSayHowItEndedAndPointToTheMenu() throws {
        let crashed = LaneOverview(inputs([try ask], state: .exited, session: try session(#","exit":{"at":"2026-11-16T08:30:00.000Z","code":3}"#))).status
        #expect(crashed.kind == .stopped)
        #expect(crashed.headline == "It stopped.")
        #expect(crashed.detail == "Claude Code ended with exit code 3. Restart it from the \u{2026} menu to go on; the conversation stays.")
        #expect(crashed.word == "Stopped")
        #expect(crashed.mark == .hollow)
        #expect(LaneOverview.ended(.init(at: "2026-11-16T08:30:00.000Z", signal: "SIGTERM")) == "The session was stopped.")
        #expect(LaneOverview.ended(.init(at: "2026-11-16T08:30:00.000Z", code: 143)) == "The session was stopped.", "a signal's exit code")
        #expect(LaneOverview.ended(.init(at: "2026-11-16T08:30:00.000Z", code: 0)) == "The session ended.")
        #expect(LaneOverview.ended(nil) == "The session ended.")

        let failed = LaneOverview(inputs([], state: .failed)).status
        #expect(failed.kind == .failed)
        #expect(failed.headline == "It could not start.")
        #expect(failed.detail == "Restart it from the \u{2026} menu to try again.")
        #expect(failed.word == "Failed")
        #expect(failed.mark == .flame)
    }

    @Test func beforeTheSessionIsReadItSaysSoAndTheStartIsARing() {
        let connecting = LaneOverview(inputs([], attached: false)).status
        #expect(connecting.kind == .connecting)
        #expect(connecting.headline == "Connecting to the session.")
        #expect(connecting.word == "Working", "the hub's word until the session's own state is known")
        let starting = LaneOverview(inputs([], state: .starting)).status
        #expect(starting.headline == "Starting.")
        #expect(starting.detail == "Notetaker is starting in Claude Code.")
        #expect(starting.mark == .ring)
    }

    // MARK: The checklist

    func todos(_ id: String, _ rows: [(String, String)], parent: String? = nil) throws -> SessionAPI.Item {
        let list = rows.map { #"{"content":"\#($0.0)","status":"\#($0.1)","activeForm":"x"}"# }.joined(separator: ",")
        let under = parent.map { #","parentToolUseId":"\#($0)""# } ?? ""
        return try item(#"{"kind":"toolUse","itemId":"\#(id)","toolName":"TodoWrite","toolUseId":"tool-\#(id)","input":{"todos":[\#(list)]}\#(under)}"#)
    }

    @Test func theChecklistIsTheAgentsOwnLatestToDoListWithWhoAndWhenEachRowLastChanged() throws {
        let first = try todos("t1", [("Read the price list", "in_progress"), ("Write notes/plan.md", "pending"), ("Add the follow-up date", "pending")])
        let second = try todos("t2", [("Read the price list", "completed"), ("Write notes/plan.md", "in_progress"), ("Add the follow-up date", "pending")])
        let times = ["t1": Self.at(9, 10), "t2": Self.at(9, 14)]
        let list = try #require(LaneOverview(inputs([try ask, first, second], times: times)).checklist)
        #expect(list.rows.map(\.text) == ["Read the price list", "Write notes/plan.md", "Add the follow-up date"])
        #expect(list.rows.map(\.mark) == [.done, .now, .open], "done with a check, in progress with a dot, open with a ring")
        #expect(list.rows.map(\.who) == ["Notetaker \u{B7} 09:14", "Notetaker \u{B7} 09:14", "Notetaker \u{B7} 09:10"],
                "the last row has not changed since the first list")
        #expect(list.note == "Done means all 3. Notetaker keeps this list.")

        let untimed = try #require(LaneOverview(inputs([try ask, second])).checklist)
        #expect(untimed.rows.first?.who == "Notetaker", "a row whose change this app did not see has no time")
        let yesterday = try #require(LaneOverview(inputs([try ask, second], times: ["t2": Self.at(18, 40, day: 15)])).checklist)
        #expect(yesterday.rows.first?.who == "Notetaker \u{B7} yesterday")
    }

    @Test func aLaneWhoseAgentWroteNoListSaysSoAndNoRowIsInvented() throws {
        let none = try #require(LaneOverview(inputs([try ask])).checklist)
        #expect(none.rows.isEmpty)
        #expect(none.note == "Notetaker wrote no to-do list.")
        let subagent = try todos("s1", [("Count the retailers", "in_progress")], parent: "tool-agent")
        let agent = try item(#"{"kind":"toolUse","itemId":"g1","toolName":"Agent","toolUseId":"tool-agent","input":{"description":"Count Halden's retailers"}}"#)
        #expect(LaneOverview(inputs([try ask, agent, subagent])).checklist?.rows.isEmpty == true, "a subagent's list is not the agent's")
        #expect(LaneOverview(inputs([try ask], older: true)).checklist?.note == "No to-do list in the newest part of the conversation.")
        #expect(LaneOverview(inputs([], attached: false)).checklist == nil, "nothing before the conversation is read")
    }

    // MARK: 03 Who is on it

    @Test func whoIsOnItIsTheAgentWithItsEngineAndModelAndYou() throws {
        let edit = try item(#"{"kind":"toolUse","itemId":"e1","toolName":"Edit","toolUseId":"tool-e","input":{"file_path":"/tmp/orchard-lane/notes/plan.md","old_string":"a","new_string":"b"}}"#)
        let running = LaneOverview(inputs([try ask, edit], session: try session(#","claude":{"model":"sonnet"}"#),
                                          models: [.init(displayName: "Sonnet", value: "sonnet")]))
        #expect(running.cards.count == 2)
        let agent = running.cards[0]
        #expect(agent.kind == .agent)
        #expect(agent.name == "Notetaker")
        #expect(agent.initial == "N")
        #expect(agent.word == "Working")
        #expect(agent.mark == .dot(.ok))
        #expect(agent.text == "Editing notes/plan.md.")
        #expect(agent.footer == "Claude Code \u{B7} Sonnet", "its engine and model")
        let you = running.cards[1]
        #expect(you.kind == .person)
        #expect(you.name == "Mara Lind")
        #expect(you.initial == "M")
        #expect(you.word == nil)
        #expect(you.text == "You asked for this lane.")
        #expect(you.footer == "Head of GTM")

        let permission = try action(#"{"actionId":"req-1","kind":"permission","toolName":"Edit","toolUseId":"tool-e","title":"Edit","requestedAt":"2026-11-16T08:20:00.000Z","input":{"file_path":"/tmp/orchard-lane/notes/plan.md"}}"#)
        let waiting = LaneOverview(inputs([try ask, edit], state: .waiting, actions: [permission]))
        #expect(waiting.cards[0].word == "Waits for you")
        #expect(waiting.cards[0].footer == "Claude Code \u{B7} Auto", "before Claude Code names its model, the hub's for the lead")
        #expect(waiting.cards[1].word == "Answer due")
        #expect(waiting.cards[1].mark == .dot(.warn))
        #expect(waiting.cards[1].text == "Notetaker waits for your answer in the chat.")

        let withLea = view { lane in
            lane.crew.append(try! JSONDecoder().decode(Cockpit.Actor.self, from: Data(#"{"kind":"person","id":"lea-brandt","name":"Lea Brandt","shortName":"Lea","avatar":null,"engine":null,"record":null,"role":"GTM associate","skill":null,"state":"warn","text":"Checks the plan","word":"Review due"}"#.utf8)))
        }
        let three = LaneOverview(inputs([try ask], view: withLea)).cards
        #expect(three.map(\.name) == ["Notetaker", "Mara Lind", "Lea Brandt"], "anyone else the hub names on the lane")
        #expect(three[2].word == "Review due")
        #expect(three[2].footer == "GTM associate")
    }

    // MARK: The chat's width

    @Test func theChatIsWideEnoughForAnEightyColumnDiffAndThePermissionsThreeButtons() {
        let advance = ("0" as NSString).size(withAttributes: [.font: NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)]).width
        #expect(abs(ChatWidth.advance - advance) < 0.01)
        #expect(abs(ChatWidth.diff - (26 + 80 * advance + 12)) < 0.1)
        #expect(ChatWidth.laneFloating == ceil(16 + 34 + ChatWidth.diff + 16), "the panel's sides, a turn's indent and the diff")
        #expect(ChatWidth.laneDocked == ChatWidth.laneFloating, "the docked chat keeps the same sides")
        #expect(ChatWidth.laneFloating > 440, "wider than the mock-up's 440 for a thread")
        #expect(ChatWidth.turnIndent == ConversationMetrics.indent, "the width is computed from the turn's own indent")
        #expect(ChatWidth.diffSize == CGFloat(Tokens.FontSize.fsXs), "the mock-up's code face, 12 points")

        // The permission bar's three buttons on one row, with the longest grant Always allow shows (28 characters).
        let medium = Fonts.nsFont(Fonts.sansRegular, size: Tokens.FontSize.fsUi, weight: 500, optical: false)
        let semibold = Fonts.nsFont(Fonts.sansRegular, size: Tokens.FontSize.fsUi, weight: 600, optical: false)
        func width(_ text: String, _ font: NSFont) -> CGFloat { ceil((text as NSString).size(withAttributes: [.font: font]).width) }
        let grant = "Bash(npm run check-prices:*)"
        #expect(grant.count == 28)
        let buttons = (width("Deny", medium) + 34) + (width("Always allow \(grant)", medium) + 34) + (16 + 7 + width("Allow", semibold) + 34)
        let row = buttons + 2 * 8 + 2 * 10
        #expect(row <= ChatWidth.laneFloating - 2 * ChatWidth.panelSides, "the buttons fit beside each other (\(row))")

        #expect(ChatWidth.floating(lane: false, page: 1112) == 440, "a thread's chat stays the mock-up's")
        #expect(ChatWidth.floating(lane: true, page: 1112) == ChatWidth.laneFloating)
        #expect(ChatWidth.floating(lane: true, page: 600) == 572, "never more than the page less its margins")
        #expect(ChatWidth.docked(lane: false, workspace: 380, room: 1112) == 380)
        #expect(ChatWidth.docked(lane: true, workspace: 380, room: 1112) == ChatWidth.laneDocked)
        #expect(ChatWidth.docked(lane: true, workspace: 380, room: 900) == 900 - ChatWidth.pageMinimum, "the page keeps its minimum")
        #expect(ChatWidth.docked(lane: true, workspace: 380, room: 600) == 380, "and the chat never less than the workspace's")
    }
}

/// The window: a coding-agent lane's conversation is the chat's; "Answer in the chat" opens the chat at the ask.
@MainActor
struct LaneChatWindowTests {
    func started(lane fixture: (inout [String: Any]) -> Void = { _ in }) async -> AppModel {
        let hub = MockHub.gtm()
        hub.reply("/lanes/lane-orchard-call", fixture: "lane-session", change: fixture)
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await model.start()
        model.navigate(to: .lane("lane-orchard-call"))
        await model.lane?.load()
        return model
    }

    @Test func aCodingAgentLanesConversationIsTheChatsAndAnswerInTheChatOpensItAtTheAsk() async {
        let model = await started()
        let lane = model.lane
        #expect(lane?.converses == true)
        #expect(model.conversationLane === lane)
        #expect(!model.chatOpen, "the lane opens on its overview")
        model.answerInChat()
        #expect(model.chatOpen)
        #expect(lane?.answerNonce == 1, "the chat goes to the ask")
        model.answerInChat()
        #expect(model.chatOpen, "a second press keeps it open")
        #expect(lane?.answerNonce == 2)
        #expect(model.dockedChatWidth(room: 1112) == ChatWidth.laneDocked)
        model.toggleChat()
        #expect(!model.chatOpen)
        model.toggleChat()
        #expect(model.chatOpen)
        #expect((lane?.composerFocusNonce ?? 0) > 0, "opening the chat on the lane gives its composer the keyboard")
    }

    /// The conversation's author for the agent's words: the agent lead the hub names, else the engine's agent.
    @Test func theConversationsAuthorIsTheAgentLeadOrTheEnginesAgent() async {
        let named = await started()
        #expect(named.lane?.agent == .agent("Notetaker"))
        let claude = await started { lane in
            var lead = lane["lead"] as? [String: Any] ?? [:]
            lead["kind"] = "person"; lead["name"] = "Mara Lind"; lead["id"] = "mara-lind"
            lane["lead"] = lead
        }
        #expect(claude.lane?.agent == .agent("Claude"))
        let other = await started { lane in
            var lead = lane["lead"] as? [String: Any] ?? [:]
            lead["kind"] = "person"; lead["name"] = "Mara Lind"; lead["id"] = "mara-lind"
            lane["lead"] = lead
            lane["session"] = ["engine": "orchard-cli", "host": "local", "sessionId": "session-orchard", "state": "running"]
        }
        #expect(other.lane?.agent == .agent("orchard-cli"), "an engine this app does not know, by its id")
        #expect(other.lane?.converses == true)
    }

    @Test func aLaneWithoutASessionKeepsTheThreadInTheChat() async {
        let model = await started { $0["session"] = NSNull() }
        #expect(model.lane?.converses == false)
        #expect(model.conversationLane == nil)
        model.answerInChat()
        #expect(!model.chatOpen, "nothing to answer")
        #expect(model.dockedChatWidth(room: 1112) == 380)
        let terminal = await started { $0["session"] = ["engine": "pty", "host": "local", "sessionId": "session-shell", "state": "running"] }
        #expect(terminal.conversationLane == nil, "a terminal lane keeps its terminal on the page")
    }
}
