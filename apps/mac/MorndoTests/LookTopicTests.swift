// Look round 09: the topic and project pages. Its words come from the hub's records and the mock-up's ways of writing them; its commands are
// the contract's. Made-up names and text only (the fixtures are the stand-in's own demo records).

import Foundation
import Testing
@testable import Morndo

/// The hub's now: Monday 16 November, 10:00 on the workspace's clock (+01:00).
private let now = ISO8601DateFormatter().date(from: "2026-11-16T09:00:00Z")!

/// A topic with a goal reads as the mock-up's overview: the line over the verdict, the numbers, the rows, what needs you.
struct TopicWordsTests {
    let view = Fixture.decode(Cockpit.TopicView.self, "topic-partnerships")
    var goal: Cockpit.Goal { view.goal! }

    @Test func theLineOverTheVerdictSaysWhereTheTopicIsAndWhatItsAgentsCost() {
        #expect(TopicWords.eyebrow(view, goal: goal)
            == "Partnerships \u{B7} Week 5 of 15 \u{B7} updated 07:45, forecast unchanged since yesterday \u{B7} agents \u{20AC}38 of \u{20AC}60 this week")
        #expect(TopicWords.when(view.when) == "Week 5 of 15")
        #expect(TopicWords.when(.time(.init(at: "2026-11-19T17:00:00+01:00"))) == "next milestone Thu 19 Nov")
        #expect(goal.verdict.word == "Behind plan")
        #expect(TopicWords.actionIsUrgent(goal.verdict.state), "Action needed is in the warning colour")
        #expect(!TopicWords.actionIsUrgent(.idle))
    }

    @Test func theNumbersAreTheGoalsFigures() {
        let figures = goal.figures.map(TopicWords.figure)
        #expect(figures.map(\.value) == ["0", "1", "2"])
        #expect(figures.map(\.of) == ["/3", nil, nil])
        let seo = Fixture.decode(Cockpit.TopicView.self, "topic-seo").goal!
        #expect(TopicWords.figure(seo.figures[1]).value == "\u{2013}", "a figure the hub has no number for yet")
    }

    @Test func theRowsHaveTheirTrackAndTheirForecastWord() {
        #expect(TopicWords.rowsHeading(goal) == ("Deals", "One for each of the 3 \u{B7} replied to signed"))
        #expect(TopicWords.milestones(goal, deal: goal.deals[0]) == [.done, .done, .done, .now, .later], "Halden: the offer is the step it is at")
        #expect(TopicWords.milestones(goal, deal: goal.deals[1]) == [.done, .now, .later, .later, .later])
        #expect(goal.deals.compactMap(TopicWords.confidence).map(\.kind) == [.likely, .possible, .early])
        let paid = Fixture.decode(Cockpit.TopicView.self, "topic-paid").goal!
        #expect(TopicWords.rowsHeading(paid) == ("Where the leads come from", "Each channel \u{B7} last 14 days \u{B7} cost per lead"))
        #expect(TopicWords.milestones(paid, deal: paid.deals[0]) == nil, "a channel has a value, not milestones")
        #expect(paid.deals[0].value.map(MeasuredWords.text) == "40 leads")
        #expect(TopicWords.confidence(paid.deals[0])?.word == "\u{20AC}80 a lead")
        #expect(TopicWords.confidence(paid.deals[0])?.kind == .words)
    }

    @Test func needsYouShowsTwoBlockersAndHowManyMore() {
        let (shown, more) = TopicWords.blockers(goal)
        #expect(shown.map(\.who) == ["Lea Brandt", "Sender"])
        #expect(more == 1)
        #expect(goal.decision?.approveLabel == "Send the offer")
    }

    /// Approve while the decision is open and the reader may take it, Undo once it is taken, nothing for a reader the hub
    /// gives no label.
    @Test func needsYouOffersApproveThenUndo() throws {
        let decision = try #require(goal.decision)
        #expect(!TopicWords.settled(decision))
        #expect(TopicWords.offer(decision) == .approve("d4", "Send the offer"))
        // As the hub sends it once approved (the stand-in's view after decision.approve d4): named by its done.
        var approved = decision
        approved.title = "Halden offer approved"
        approved.detail = "It goes out tomorrow at 09:00."
        approved.approveLabel = nil
        #expect(TopicWords.settled(approved), "a check in place of the dot")
        #expect(TopicWords.offer(approved) == .undo("d4"))
        // Open, but the hub gives this reader no approve label: the decision is someone else's to take.
        var theirs = decision
        theirs.approveLabel = nil
        #expect(!TopicWords.settled(theirs))
        #expect(TopicWords.offer(theirs) == .nothing)
    }

    /// Undo is the reader's to press only when the hub says the reader may decide (`canDecide`): a teammate without the
    /// decision right sees the settled decision and no Undo, and so is not sent into a 403.
    @Test func undoIsOfferedOnlyToAReaderWhoMayDecide() throws {
        var approved = try #require(goal.decision)
        approved.title = "Halden offer approved"
        approved.detail = "It goes out tomorrow at 09:00."
        approved.approveLabel = nil
        approved.canDecide = true
        #expect(TopicWords.offer(approved) == .undo("d4"), "the reader holds the right: Undo")
        approved.canDecide = false
        #expect(TopicWords.settled(approved), "still shown as taken")
        #expect(TopicWords.offer(approved) == .nothing, "a reader without the right gets no Undo")
    }

    @Test func theFunnelSaysSinceWhenItsChangesAndItsRatesAgainstThePlan() throws {
        let funnel = try #require(goal.funnel)
        #expect(TopicWords.funnelSince(funnel) == "Since 19 October \u{B7} change this week \u{B7} rate against the plan")
        #expect(funnel.steps.map(TopicWords.change) == ["+9", nil, "+2", "+1", nil, "+1", nil])
        #expect(TopicWords.rate(funnel.steps[2]) == "21% \u{B7} plan 15%")
        #expect(TopicWords.rate(funnel.steps[5]) == "plan 2 by 30 Nov")
        #expect(TopicWords.rate(funnel.steps[6]) == "plan 1 by 18 Dec")
        #expect(TopicWords.funnelShares(funnel.steps) == [1, 0.81, 0.17, 0.08, 0.03, 0.03, 0.03], "a share of the largest, at least 3%")
    }

    @Test func theGuardrailsAreMetersAgainstTheirLimitsWithTheAgentsSpend() {
        let meters = TopicWords.meters(goal, spend: view.spend)
        #expect(meters.map(\.what) == ["Bounces", "Asked to stop", "Sent unchecked", "Terms", "Agents this week"])
        #expect(meters.map(\.value) == ["1.2%", "0 of 52", "0", "standard 15%", "\u{20AC}38"])
        #expect(meters.map(\.limit) == ["limit 4%", "limit 2%", "none allowed", "no discount without you", "cap \u{20AC}60, then they pause and ask"])
        #expect(meters[2].ratio == nil, "a rule without a number says Held")
        #expect(meters[4].ratio.map { ($0 * 1000).rounded() } == 633)
        #expect(meters[0].mark == 0.8, "the limit's mark at 1 of 1.25")
        #expect(TopicWords.guardrailsSub(goal, meters: meters) == "What reaching 3 must not cost \u{B7} all held")
        let over = TopicWords.Meter(what: "Cost", value: "\u{20AC}90", ratio: 1.5, over: true, limit: "")
        #expect(over.span == 1.5 && over.fill == 1, "a reading past the limit runs over the mark")
    }

    @Test func theFoldsSayWhatTheyHold() {
        #expect(TopicWords.recovery(goal) == ("Recovery plan", "3 steps to reach 3, and what each forecast rests on"))
        #expect(TopicWords.details(view) == "8 lanes \u{B7} 3 people, 6 agents")
        #expect(TopicWords.history(view.history!, now: now) == "14 new since yesterday at 18:20")
        #expect(TopicWords.laneLine(view.lanes[0], now: now) == "Jonas leads \u{B7} next report after your OK")
        #expect(TopicWords.laneLine(view.lanes[2], now: now) == "Brand scout leads \u{B7} next report today, 18:00")
    }

    @Test func aLanesNextReportKeepsTheCapitalOfAWeekday() throws {
        #expect(TopicWords.laneLine(view.lanes[3], now: now) == "Contact finder leads \u{B7} next report tomorrow, 08:00")
        #expect(TopicWords.laneLine(view.lanes[4], now: now) == "Sender leads \u{B7} next report Wed 18 Nov")
        let paid = Fixture.decode(Cockpit.TopicView.self, "topic-paid")
        let ends = try #require(paid.lanes.first { $0.next == "when it ends" })
        #expect(TopicWords.laneLine(ends, now: now) == "\(ends.leadName) leads \u{B7} next report Thursday, when it ends")
    }
}

/// The trajectory is the mock-up's 900 by 170 drawing: the same places for the same days and values.
struct TrajectoryGeometryTests {
    let geometry = TrajectoryGeometry(trajectory: Fixture.decode(Cockpit.TopicView.self, "topic-partnerships").goal!.trajectory)

    @Test func daysAndValuesStandWhereTheMockupPutsThem() {
        #expect(geometry.x(0) == 22)
        #expect(geometry.x(104) == 780)
        #expect(geometry.y(3) == 12)
        #expect(geometry.y(0) == 146)
        #expect(geometry.gridValues == [0, 1, 2, 3])
    }

    @Test func pointingAtADayShowsItsPlanAndWhatHappenedOrItsForecast() {
        let x = (22 + 29.0 / 104 * 758) * 908 / 900
        #expect(geometry.day(atX: x, width: 908) == 29)
        #expect(geometry.day(atX: 5, width: 908) == nil, "left of the first day")
        // The start (19 October) and 29 days, as the mock-up's tip counts them.
        #expect(geometry.tip(day: 29) == ["Tue 17 Nov", "Plan 0", "Signed 0"])
        #expect(geometry.tip(day: 60) == ["Fri 18 Dec", "Plan 1", "Forecast 1, range 0 to 1"])
        #expect(TrajectoryGeometry.value(geometry.trajectory.high, on: 96) == 2)
    }

    @Test func aSeriesHoldsUntilItChangesAndTheRangeClosesOnItself() {
        let plan = TrajectoryGeometry.steps(geometry.trajectory.plan)
        #expect(plan.map(\.0) == [0, 60, 60, 88, 88, 104, 104])
        #expect(plan.map(\.1) == [0, 0, 1, 1, 2, 2, 3])
        let high = TrajectoryGeometry.steps(geometry.trajectory.high).count, low = TrajectoryGeometry.steps(geometry.trajectory.low).count
        #expect(geometry.band.count == high + low)
        #expect(geometry.forecastLabelY.map { ($0 * 100).rounded() } == 10533, "under the forecast's end: it does not touch the plan's label")
        #expect(geometry.summary == "Signed partners against the plan: 0 so far; forecast 1 by 31 Jan, range 0 to 2; plan 3.")
    }
}

/// A project's page: what stops it, the failing test as the run logged it, and its tasks' next reports.
struct ProjectWordsTests {
    let view = Fixture.decode(Cockpit.TopicView.self, "topic-web")

    @Test func theStuckBoxSaysSinceWhenAndWhatItBlocks() throws {
        let stuck = try #require(view.stuck)
        #expect(TopicWords.stuckMeta(stuck) == "Red since 06:40 \u{B7} blocks the shipment filters")
        #expect(TopicWords.stuckLog(try #require(stuck.log)) == [
            "\u{2717} sign-in \u{203A} keeps a saved session after a restart",
            "  expected status 200, got 401",
            "  at tests/e2e/sign-in.spec.ts:48 \u{B7} 3 runs, 3 failures",
        ])
        #expect(stuck.actions.map(\.label) == ["Pin the old session library", "Allow one more try", "Open the run"])
    }

    @Test func aTasksNextReportIsTheHubsWordsOrItsTime() {
        #expect(view.tasks.map { TopicWords.taskNext($0, now: now) }
            == ["Now, needs your call", "After your pick", "Today, 11:30", "Thu 19 Nov", "Today, 03:05"])
        #expect(view.goal == nil && view.kind == .project, "a project without a goal is drawn as the development page")
    }
}

/// The topic page's commands are the contract's; it reads its view again after one; its breadcrumb and the feed.
@MainActor struct TopicModelTests {
    func hub() -> MockHub {
        let hub = MockHub.gtm()
        hub.reply("/topics/partnerships", "topic-partnerships")
        hub.reply(Path.decision("d4"), "decision-d1")
        return hub
    }

    @Test func aTopicsApproveSendsItsDecisionAndReadsThePageAgain() async {
        let hub = hub()
        let topic = TopicModel(hub: hub, id: "partnerships")
        await topic.load()
        #expect(topic.view?.name == "Partnerships")
        await topic.approve("d4")
        #expect(hub.sent.last?["type"] as? String == "decision.approve")
        #expect(hub.sent.last?["decisionId"] as? String == "d4")
        #expect(hub.reads == ["/topics/partnerships", "/topics/partnerships"])
    }

    @Test func undoTakesTheDecisionBack() async {
        let hub = hub()
        let topic = TopicModel(hub: hub, id: "partnerships")
        await topic.undo("d4")
        #expect(hub.sent.last?["type"] as? String == "decision.undo")
        #expect(hub.sent.last?["decisionId"] as? String == "d4")
    }

    @Test func aStuckLanesWayOnIsTheLanesAct() async throws {
        let hub = MockHub.gtm()
        hub.reply("/topics/web", "topic-web")
        let topic = TopicModel(hub: hub, id: "web")
        await topic.load()
        let action = try #require(topic.view?.stuck?.actions.first)
        await topic.act(action)
        #expect(hub.sent.last?["type"] as? String == "lane.act")
        #expect(hub.sent.last?["act"] as? String == "pin-the-old-session-library")
        #expect(hub.sent.last?["laneId"] as? String == "red-main")
    }

    @Test func itsBreadcrumbIsTheTopicAndItsCrumb() async {
        let hub = hub()
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await model.start()
        model.navigate(to: .topic("partnerships"))
        #expect(model.breadcrumb == ["Partnerships"], "before the page is read: the sidebar's name")
        await model.loadCurrentPage()
        #expect(model.breadcrumb == ["Partnerships", "Big-brand partners"])
        model.navigate(to: .brief)
        #expect(model.topic == nil, "the topic's page is let go")
    }

    @Test nonisolated func theFeedKeepsTheTopicFresh() {
        func frame(_ json: String) -> Cockpit.FeedFrame { try! JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(json.utf8)) }
        #expect(FeedRouter.affected(by: frame(#"{"type":"topic.changed","topicId":"partnerships","seq":1,"at":"2026-11-16T07:50:11.704Z"}"#)).contains(.topic))
        #expect(FeedRouter.affected(by: frame(#"{"type":"decision.changed","decisionId":"d4","state":"approved","seq":1,"at":"2026-11-16T07:50:11.704Z"}"#)).contains(.topic))
        #expect(FeedRouter.Views.all.contains(.topic))
    }
}
