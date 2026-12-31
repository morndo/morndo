import Foundation
import Testing
@testable import Morndo

@MainActor struct PhoneTabsTests {
    private func thin() throws -> Cockpit.SidebarView {
        try JSONDecoder().decode(Cockpit.SidebarView.self, from: PhoneHubFixtures.sidebar)
    }

    @Test func usageReadAndResetUseOneOfficeClock() throws {
        let berlin = try #require(TimeZone(identifier: "Europe/Berlin"))
        let york = try #require(TimeZone(identifier: "America/New_York"))
        var view = try JSONDecoder().decode(Cockpit.UsageView.self, from: PhoneHubFixtures.usage)
        view.at = "2026-12-29T22:41:00Z"
        let now = try #require(view.at.date)
        let meter = try JSONDecoder().decode(Cockpit.Meter.self, from: Data("""
            {"what":"Day","used":0.41,"note":null,"resetsAt":"2026-12-29T23:41:00Z",
             "spend":null,"cap":null,"count":null}
            """.utf8))
        #expect(UsageWords.intro(view, zone: berlin).hasSuffix("23:41"))
        #expect(UsageWords.intro(view, zone: york).hasSuffix("17:41"))
        #expect(UsageWords.meterState(meter, now: now, zone: berlin) == "resets Wed 00:41")
        #expect(UsageWords.reset(meter, now: now, zone: york) == "resets 18:41")
    }

    @Test func anEmptyOfficeHasNoSections() throws {
        var view = try thin()
        view.managerLanes = []
        #expect(PhoneAgents.sections(view, decisions: []).isEmpty)
    }

    @Test func allLanesAppearOnceWithTheNewestFirst() throws {
        var view = try thin()
        var working = view.managerLanes[0]
        working.id = "sort"
        working.state = .ok
        working.doing = "Sorting pages"
        var newer = working
        newer.id = "write"
        newer.changedAt = "2026-12-30T09:18:00Z"
        var away = newer
        away.id = "away"
        away.state = .parked
        away.stateWord = "offline"
        var waiting = working
        waiting.id = "check"
        waiting.state = .warn
        waiting.doing = nil
        var question = try JSONDecoder().decode(Cockpit.BriefView.self, from: PhoneHubFixtures.brief()).decisions[0]
        question.laneId = waiting.id
        view.groups = [.init(kind: .project, id: "ink", icon: "pen", lanes: [working, waiting], mark: nil,
                             name: "Ink", open: false, stateWord: "Working")]
        view.managerLanes += [newer, away]
        let groups = PhoneAgents.sections(view, decisions: [question])
        #expect(groups.map(\.name) == ["Needs you", "Working", "Quiet"])
        #expect(groups.flatMap(\.rows).map(\.lane.id) == ["check", "write", "sort", "away", "paper-382635c9"])
        #expect(groups[0].rows.first?.decision == question.id)
        #expect(groups[0].rows.first?.words == question.title)
        #expect(groups[1].rows.last?.project == "Ink")
        #expect(groups[1].rows.last?.words == "Sorting pages")
        #expect(groups[2].rows.first?.words == "offline")
        #expect(groups[2].rows.last?.words == "idle")
        #expect(groups[2].rows.last?.project == nil)
        view.managerLanes.append(working)
        #expect(PhoneAgents.sections(view, decisions: []).flatMap(\.rows).count == 5)
        question.state = .answered
        #expect(PhoneAgents.sections(view, decisions: [question]).flatMap(\.rows).allSatisfy { $0.decision == nil })
    }

    @Test(arguments: [Cockpit.LaneState.ok, .idle, .parked, .warn])
    func openDecisionWinsOverRosterState(state: Cockpit.LaneState) throws {
        var office = try thin()
        var lane = try #require(office.managerLanes.first)
        lane.state = state
        lane.doing = "Sorting pages"
        lane.stateWord = state == .parked ? "offline" : "working"
        office.managerLanes = [lane]
        var first = try JSONDecoder().decode(Cockpit.BriefView.self, from: PhoneHubFixtures.brief()).decisions[0]
        first.laneId = lane.id
        var second = first
        second.id = "another"
        second.title = "Check the cover"
        let sections = PhoneAgents.sections(office, decisions: [first, second])
        #expect(sections.map(\.name) == ["Needs you"])
        let row = try #require(sections.first?.rows.first)
        #expect(row.decision == first.id)
        #expect(row.words == (state == .warn ? "Sorting pages" : first.title))
        #expect(row.needsYou)
        #expect(row.spokenWords == (state == .parked ? "needs you, offline, " : "needs you, ") + row.words)
        first.state = .answered
        let after = PhoneAgents.sections(office, decisions: [first])
        #expect(after.first?.rows.first?.decision == nil)
        #expect(after.first?.name == (state == .warn ? "Needs you" : state == .ok ? "Working" : "Quiet"))
    }

    @Test func aWarningAloneIsStaticAndTheManagerIsExcluded() throws {
        var office = try thin()
        var lane = try #require(office.managerLanes.first)
        lane.state = .warn
        office.managerLanes = [lane]
        let waiting = try #require(PhoneAgents.sections(office, decisions: []).first)
        #expect(waiting.name == "Needs you")
        #expect(waiting.rows.first?.decision == nil)
        office.manager = .init(kind: .session, laneId: lane.id)
        #expect(PhoneAgents.sections(office, decisions: []).isEmpty)
    }

    @Test func changesUseTheOfficeDayAcrossMidnight() throws {
        let zone = try #require(TimeZone(identifier: "Asia/Tokyo"))
        let stamp = Cockpit.Timestamp("2026-12-27T14:59:00Z")
        let midnight = try #require(Cockpit.Timestamp("2026-12-27T15:00:00Z").date)
        #expect(Clock.agentChange(stamp, now: midnight.addingTimeInterval(-1), zone: zone) == "23:59")
        #expect(Clock.agentChange(stamp, now: midnight, zone: zone) == "Yesterday")
        #expect(Clock.agentChange(stamp, now: midnight.addingTimeInterval(86400), zone: zone) == "27 Dec")
        #expect(Clock.agentChange("2026-12-27T15:03:00Z", now: midnight, zone: zone) == "00:03")
    }

    @Test func unusedAccountsStandByUnlessTheyAreAtTheLimit() throws {
        let usage = try JSONDecoder().decode(Cockpit.UsageView.self, from: PhoneHubFixtures.usage)
        var account = try #require(usage.subscriptions.first)
        account.lanes = 0
        for state in [Cockpit.UsageState.ok, .standingBy, .unknown("paused")] {
            account.state = state
            #expect(PhoneUsage.agents(account) == "Standing by")
        }
        account.state = .limit
        #expect(PhoneUsage.agents(account) == "0 agents")
        account.lanes = 1
        #expect(PhoneUsage.agents(account) == "1 agent")
        account.lanes = 4
        #expect(PhoneUsage.agents(account) == "4 agents")
    }

    @Test func noReadingAndFutureStatesStayInWords() throws {
        let usage = try JSONDecoder().decode(Cockpit.UsageView.self, from: PhoneHubFixtures.usage)
        var account = try #require(usage.subscriptions.first)
        #expect(UsageWords.missing(usage.missing)?.contains("Cursor") == true)
        #expect(PhoneUsage.reading(account) == "No reading yet")
        account.state = .unknown("paused")
        #expect(PhoneUsage.reading(account) == "paused")
        account.state = .near
        #expect(PhoneUsage.reading(account) == "Close")
        #expect(UsageWords.pressure(account.state) == .close)
        account.state = .limit
        #expect(PhoneUsage.reading(account) == "Limit reached")
        #expect(UsageWords.pressure(account.state) == .full)
    }

    @Test func returningToAgentsKeepsItsPlaceAndOpeningADecisionHidesTabs() {
        var tabs = PhoneTabs()
        tabs.select(.agents)
        tabs.path = ["sample"]
        #expect(!tabs.barVisible)
        tabs.path.removeAll()
        #expect(tabs.barVisible)
        #expect(tabs.selected == .agents)
        let before = tabs.topRequest
        tabs.select(.usage)
        tabs.select(.agents)
        #expect(tabs.topRequest == before)
        tabs.select(.agents)
        #expect(tabs.topRequest != before)
    }
}
