import Foundation
import Testing
@testable import Morndo

@MainActor struct PhoneTabsTests {
    private func thin() throws -> Cockpit.SidebarView {
        try JSONDecoder().decode(Cockpit.SidebarView.self, from: PhoneHubFixtures.sidebar)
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
        #expect(groups[0].rows.first?.words == waiting.stateWord)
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
