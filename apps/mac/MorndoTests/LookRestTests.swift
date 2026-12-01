// Look round 07: the Manager's page, the Decide list, the decision page's proof and balanced titles. Made-up names and
// text only (the fixtures are the stand-in's own demo records).

import Foundation
import Testing
@testable import Morndo

/// The Manager page's words, from its lanes and asks and the hub's clock.
struct ManagerWordsTests {
    /// The hub's now: Monday 16 November, 10:40 on the workspace's clock (+01:00).
    static let now = ISO8601DateFormatter().date(from: "2026-11-16T09:40:00Z")!

    func lane(next: String, at: String?) throws -> Cockpit.ManagerLane {
        let at = at.map { "\"\($0)\"" } ?? "null"
        return try JSONDecoder().decode(Cockpit.ManagerLane.self, from: Data(
            #"{"id":"orchard","leadName":"Picker","next":"\#(next)","nextAt":\#(at),"reason":null,"state":"ok","stateWord":"Working","title":"Orchard rows","topicId":"orchard","topicName":"Orchard"}"#.utf8))
    }

    @Test func theNextReportIsTheHubsWordsWithTheDayOfItsTime() throws {
        #expect(ManagerWords.next(try lane(next: "Now, needs your call", at: nil), now: Self.now) == "Now, needs your call", "the hub's words alone")
        #expect(ManagerWords.next(try lane(next: "once Jonas answers", at: "2026-11-16T17:00:00+01:00"), now: Self.now) == "Today, once Jonas answers")
        #expect(ManagerWords.next(try lane(next: "when it ends", at: "2026-11-19T17:00:00+01:00"), now: Self.now) == "Thursday, when it ends")
        #expect(ManagerWords.next(try lane(next: "After your OK", at: "2026-11-16T17:00:00+01:00"), now: Self.now) == "After your OK",
                "words that say when themselves stand alone")
        #expect(ManagerWords.next(try lane(next: "", at: "2026-11-16T18:00:00+01:00"), now: Self.now) == "Today, 18:00")
        #expect(ManagerWords.next(try lane(next: "", at: "2026-11-17T08:00:00+01:00"), now: Self.now) == "Tomorrow, 08:00")
        #expect(ManagerWords.next(try lane(next: "", at: "2026-11-19T17:00:00+01:00"), now: Self.now) == "Thu 19 Nov")
        #expect(ManagerWords.next(try lane(next: "", at: nil), now: Self.now) == "")
    }

    @Test func anAskSaysWhenWhereAndWhereItWent() throws {
        let view = Fixture.decode(Cockpit.ManagerView.self, "manager")
        #expect(ManagerWords.asked(view.asks[0], now: Self.now) == "Today 08:30 \u{B7} in the Partnerships chat \u{B7} thread Outreach, wave 2 \u{B7} Sender owns it")
        #expect(ManagerWords.asked(view.asks[1], now: Self.now) == "Monday 19 October \u{B7} Partnerships \u{B7} a topic of its own \u{B7} you lead",
                "older than a week: its day and date")
        #expect(Clock.askedDay("2026-11-13T09:30:00+01:00", now: Self.now) == "Friday 09:30")
        #expect(Clock.askedDay("2026-11-15T18:40:00+01:00", now: Self.now) == "Yesterday 18:40")
    }

    @Test func aStateHasTheMockupsMark() {
        #expect(ManagerWords.mark(.bad) == .flame)
        #expect(ManagerWords.mark(.done) == .check)
        #expect(ManagerWords.mark(.warn) == .dot(.warn))
        #expect(ManagerWords.mark(.ok) == .dot(.ok))
        #expect(ManagerWords.mark(.parked) == .pause, "the development mock-up's table")
        #expect(ManagerWords.mark(.new) == .ring)
        #expect(ManagerWords.mark(.idle) == .hollow)
        #expect(ManagerWords.mark(.next) == .hollow)
        #expect(ManagerWords.lanes(1) == "1 lane")
        #expect(ManagerWords.lanes(3) == "3 lanes")
    }

    @Test func aParkedLanesReasonSaysSoFirst() throws {
        func lane(_ state: String, _ reason: String?) throws -> Cockpit.ManagerLane {
            let reason = reason.map { "\"\($0)\"" } ?? "null"
            return try JSONDecoder().decode(Cockpit.ManagerLane.self, from: Data(
                #"{"id":"orchard","leadName":"Picker","next":"","nextAt":null,"reason":\#(reason),"state":"\#(state)","stateWord":"Parked until Thu","title":"Orchard rows","topicId":"orchard","topicName":"Orchard"}"#.utf8))
        }
        #expect(ManagerWords.reason(try lane("parked", "The cider press is booked until Thursday.")) == "Parked: the cider press is booked until Thursday.")
        #expect(ManagerWords.reason(try lane("parked", "Mara is away until Thursday.")) == "Parked: Mara is away until Thursday.", "a name keeps its capital")
        #expect(ManagerWords.reason(try lane("parked", "Parked until the frost ends.")) == "Parked until the frost ends.", "never twice")
        #expect(ManagerWords.reason(try lane("warn", "The pears wait for a buyer.")) == "The pears wait for a buyer.", "only a parked lane's")
        #expect(ManagerWords.reason(try lane("parked", nil)) == nil)
        #expect(ManagerWords.reason(try lane("parked", "  ")) == nil)
    }
}

/// A decision's meta row on the brief and the Decide list: why it is the reader's, else its reading time.
struct DueWordsTests {
    @Test func aDecisionWithoutAReasonGivesItsReadingTime() {
        let brief = Fixture.decode(Cockpit.BriefView.self, "brief")
        var first = brief.decisions[0]
        #expect(DueWords.why(first) == "Yours: over \u{20AC}500")
        first.whyYours = ""
        #expect(DueWords.why(first) == "2 min", "the development mock-up's cards: \"3 min\"")
    }
}

/// The Manager page reads the hub's `/manager` view; a lane's change on the feed reads it again.
@MainActor
struct ManagerPageTests {
    @Test func theManagerReadsItsViewFromTheHub() async {
        let hub = MockHub.gtm()
        hub.reply("/manager", "manager")
        let model = ManagerModel(hub: hub)
        await model.load()
        #expect(model.view?.lanes.count == 5)
        #expect(model.view?.summary == "16 lanes in 5 topics \u{B7} 5 wait for you")
        #expect(model.failure == nil)
        let down = MockHub.gtm()
        down.fail("/manager", HubFailure.unreachable("The hub is down."))
        let failed = ManagerModel(hub: down)
        await failed.load()
        #expect(failed.view == nil)
        #expect(failed.failure != nil)
    }

    @Test func itsBreadcrumbIsTheMockupsAndTheFeedKeepsItFresh() async {
        let hub = MockHub.gtm()
        hub.reply("/manager", "manager")
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await model.start()
        model.navigate(to: .manager)
        await model.loadCurrentPage()
        #expect(model.breadcrumb == ["Manager", "Everything in motion"])
        #expect(model.manager.view?.lanes.first?.title == "Webinar on Thursday")
        let frame = try! JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(#"{"type":"lane.changed","laneId":"webinar","seq":1,"at":"2026-11-16T07:50:11.704Z"}"#.utf8))
        #expect(FeedRouter.affected(by: frame).contains(.manager))
        #expect(FeedRouter.Views.all.contains(.manager))
    }
}

/// A development decision proves itself: its proof is a section of its own, from the decision's own data.
struct DecisionProofTests {
    @Test func aDecisionWithProofHasTheProofSectionAfterItsContext() {
        let view = Fixture.decode(Cockpit.DecisionView.self, "decision-dev-d1")
        #expect(view.proof?.items.map(\.label) == ["Tests", "Fresh review", "Run on staging", "Checks"])
        #expect(DecisionModel.sections(of: view) == [.context, .proof, .scenarios, .suggestion, .nextSteps])
        let numbers = Fixture.decode(Cockpit.DecisionView.self, "decision-d1")
        #expect(!DecisionModel.sections(of: numbers).contains(.proof), "a decision without proof has none: nothing is invented")
    }

    @Test func aReferenceAndAChangesSizeAreSetInTheMonospacedFace() {
        #expect(DecisionModel.proofPartIsCode("#412"))
        #expect(DecisionModel.proofPartIsCode("9 files, +312 \u{2212}87"))
        #expect(!DecisionModel.proofPartIsCode("No database change"))
        #expect(!DecisionModel.proofPartIsCode("Rollback tried on staging: 2 minutes"))
    }
}

/// A serif page title's lines balanced as CSS's `text-wrap: balance` sets them.
struct BalancedLinesTests {
    /// A made-up text of `length` points on lines of 44 points.
    func height(_ length: CGFloat) -> (CGFloat) -> CGFloat {
        { width in (length / width).rounded(.up) * 44 }
    }

    @Test func theNarrowestWidthThatKeepsTheNumberOfLines() {
        let two = BalancedLines.balancedWidth(760, height: height(900))
        #expect(abs(two - 450) <= 0.25, "two lines of about equal length (\(two))")
        let one = BalancedLines.balancedWidth(760, height: height(500))
        #expect(abs(one - 500) <= 0.25, "one line: its own length (\(one))")
        let three = BalancedLines.balancedWidth(760, height: height(1700))
        #expect(abs(three - 1700.0 / 3) <= 0.25, "three lines (\(three))")
        #expect(BalancedLines.balancedWidth(0, height: height(900)) == 0)
    }
}

/// A long conversation draws its newest turns, then a stretch of at most `most` that moves with the reader.
struct TimelineWindowTests {
    let ids = (1...100).map { "turn-\($0)" }
    typealias Span = TimelineWindow.Span

    @Test func itStartsWithTheNewestTurnsAndStaysWhereItStarts() {
        #expect(TimelineWindow.span(ids, first: nil, last: nil) == Span(start: 100 - TimelineWindow.initial, end: 100),
                "the newest turns when the chat opens")
        #expect(TimelineWindow.span(ids, first: "turn-40", last: nil) == Span(start: 39, end: 100),
                "where it started, as the conversation grows at its end")
        #expect(TimelineWindow.span(ids, first: "gone", last: nil).start == 100 - TimelineWindow.initial, "a turn no longer there: the newest again")
        #expect(TimelineWindow.span(Array(ids.prefix(10)), first: nil, last: nil) == Span(start: 0, end: 10), "a short conversation: all of it")
        #expect(TimelineWindow.span(ids, first: "turn-11", last: "turn-58") == Span(start: 10, end: 58), "a stretch in the middle")
    }

    @Test func itTakesInADozenTurnsAtATimeAndLetsGoPastItsMost() {
        #expect(TimelineWindow.most == 48 && TimelineWindow.step == 12)
        #expect(TimelineWindow.up(Span(start: 76, end: 100)) == Span(start: 64, end: 100), "earlier turns come in at the top")
        #expect(TimelineWindow.up(Span(start: 5, end: 53)) == Span(start: 0, end: 53), "never past the oldest")
        #expect(TimelineWindow.up(Span(start: 0, end: 48)) == nil, "nothing earlier to draw")
        #expect(TimelineWindow.down(Span(start: 40, end: 88), count: 100) == Span(start: 40, end: 100), "later turns come in at the bottom")
        #expect(TimelineWindow.down(Span(start: 52, end: 100), count: 100) == nil, "the newest is drawn")
        #expect(TimelineWindow.trimmed(Span(start: 40, end: 100), fromStart: false) == Span(start: 40, end: 88),
                "near the top, the latest let go")
        #expect(TimelineWindow.trimmed(Span(start: 40, end: 100), fromStart: true) == Span(start: 52, end: 100),
                "near the newest, the earliest let go")
        #expect(TimelineWindow.trimmed(Span(start: 52, end: 100), fromStart: true) == nil, "within 48 nothing lets go")
        #expect(TimelineWindow.near(40, visible: 600))
        #expect(!TimelineWindow.near(900, visible: 600))
    }
}

/// A conversation's tool rows keep their words across builds: the same words, and new ones when the call changes.
struct ToolSummaryCacheTests {
    func call(_ old: String, _ new: String) -> SessionAPI.ItemToolUse {
        SessionAPI.ItemToolUse(input: .object(["file_path": .string("/orchard/rows.md"), "old_string": .string(old), "new_string": .string(new)]),
                               itemId: "item-1", toolName: "Edit", toolUseId: "tool-1")
    }

    @Test func aCallsWordsAreKeptAndFollowItsInput() {
        let cache = ToolSummaryCache()
        let first = call("pears\n", "pears\nplums\n")
        let words = cache.summary(of: first, folder: "/orchard", running: false)
        #expect(words == ToolWords.summary(toolName: "Edit", input: first.input, folder: "/orchard", running: false))
        #expect(cache.summary(of: first, folder: "/orchard", running: false) == words)
        let changed = call("pears\n", "quinces\n")
        #expect(cache.summary(of: changed, folder: "/orchard", running: false)
                == ToolWords.summary(toolName: "Edit", input: changed.input, folder: "/orchard", running: false), "a changed input: new words")
        #expect(cache.summary(of: first, folder: "/orchard", running: true).verb == "Editing", "while it runs")
    }
}
