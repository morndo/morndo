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
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub })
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

/// A long conversation draws its newest turns, and earlier ones a batch at a time as the reader nears the top.
struct TimelineWindowTests {
    let ids = (1...100).map { "turn-\($0)" }

    @Test func itStartsWithTheNewestTurnsAndStaysWhereItStarts() {
        #expect(TimelineWindow.start(ids, first: nil) == 100 - TimelineWindow.initial, "the newest turns when the chat opens")
        #expect(TimelineWindow.start(ids, first: "turn-40") == 39, "where it started, as the conversation grows at its end")
        #expect(TimelineWindow.start(ids, first: "gone") == 100 - TimelineWindow.initial, "a turn no longer there: the newest again")
        #expect(TimelineWindow.start(Array(ids.prefix(10)), first: nil) == 0, "a short conversation: all of it")
    }

    @Test func nearTheTopItTakesInTheEarlierTurns() {
        #expect(TimelineWindow.grown(ids, from: 76) == "turn-\(76 - TimelineWindow.step + 1)")
        #expect(TimelineWindow.grown(ids, from: 10) == "turn-1", "never past the oldest")
        #expect(TimelineWindow.grown(ids, from: 0) == nil, "nothing earlier to draw")
        #expect(TimelineWindow.nearTop(offset: 40, visible: 600))
        #expect(!TimelineWindow.nearTop(offset: 900, visible: 600))
    }
}
