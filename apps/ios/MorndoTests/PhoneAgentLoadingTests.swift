import Foundation
import Testing
@testable import Morndo

private actor AgentListHub: Hub {
    nonisolated let actionKeys = ActionKeys()
    nonisolated var clockOffset: TimeInterval? { nil }
    private var briefAvailable = true
    private var duringBriefRead: (@MainActor @Sendable () -> Void)?

    nonisolated func subscribe(_ receive: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription {
        NoSubscription()
    }
    nonisolated func close() {}

    func setBriefAvailable(_ available: Bool) { briefAvailable = available }
    func duringNextBriefRead(_ check: @escaping @MainActor @Sendable () -> Void) { duringBriefRead = check }

    func get(_ path: String) async throws -> Data {
        switch path {
        case "/sidebar":
            var roster = try JSONDecoder().decode(Cockpit.SidebarView.self, from: PhoneHubFixtures.sidebar)
            roster.managerLanes[0].state = .ok
            roster.managerLanes[0].stateWord = "working"
            return try JSONEncoder().encode(roster)
        case "/brief":
            let check = duringBriefRead
            duringBriefRead = nil
            await check?()
            guard briefAvailable else { throw HubFailure.unreachable("fixture") }
            var brief = try JSONDecoder().decode(Cockpit.BriefView.self, from: PhoneHubFixtures.brief())
            brief.decisions[0].laneId = "paper-382635c9"
            brief.decisions[0].canDecide = false
            return try JSONEncoder().encode(brief)
        default:
            throw HubFailure.http(status: 404, problem: nil)
        }
    }

    func act(_ data: Data, key: String) async throws -> Data {
        throw HubFailure.http(status: 404, problem: nil)
    }
}

@MainActor struct PhoneAgentLoadingTests {
    @Test func theRosterWaitsForTheFirstBrief() async throws {
        let workspace = PhoneWorkspace(hub: AgentListHub())
        await workspace.sidebar.load()
        #expect(workspace.sidebar.view?.managerLanes.first?.stateWord == "working")
        #expect(workspace.agentsRoster == nil)
        #expect(workspace.agentQuestionsFailure == nil)

        await workspace.brief.load()
        let row = try #require(rows(in: workspace).first)
        #expect(row.spokenWords == "needs you, Ship the sample")
    }

    @Test func aFailedFirstBriefShowsTheRosterWithAWarning() async throws {
        let hub = AgentListHub()
        let workspace = PhoneWorkspace(hub: hub)
        await hub.setBriefAvailable(false)
        await workspace.sidebar.load()
        await workspace.brief.load()

        #expect(workspace.brief.view == nil)
        #expect(workspace.agentQuestionsFailure == "The hub cannot be reached. Questions from the brief may be missing.")
        let row = try #require(rows(in: workspace).first)
        #expect(row.spokenWords == "working")
    }

    @Test func aLaterRefreshKeepsTheLastReadList() async throws {
        let hub = AgentListHub()
        let workspace = PhoneWorkspace(hub: hub)
        await workspace.sidebar.load()
        await workspace.brief.load()

        await hub.duringNextBriefRead {
            #expect(rows(in: workspace).first?.spokenWords == "needs you, Ship the sample")
        }
        await hub.setBriefAvailable(false)
        await workspace.brief.load()
        #expect(workspace.brief.readFailure != nil)
        #expect(rows(in: workspace).first?.spokenWords == "needs you, Ship the sample")
    }

    private func rows(in workspace: PhoneWorkspace) -> [PhoneAgents.Row] {
        guard let roster = workspace.agentsRoster else { return [] }
        return PhoneAgents.sections(roster, decisions: workspace.decisionRows).flatMap(\.rows)
    }
}
