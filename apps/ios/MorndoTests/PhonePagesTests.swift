import Foundation
import Testing
@testable import Morndo

/// The Manager, the agents and usage.
@MainActor struct PhonePagesTests {
    // MARK: The roster

    @Test func aStuckAgentStandsFirstThenWaitingWorkingAndQuietWithNobodyTwice() throws {
        let view = roster([
            lane("quiet", "idle"), lane("working", "ok"), lane("waiting", "warn"), lane("stuck", "bad"),
        ], extra: [lane("stuck", "bad"), lane("working", "ok")])
        let sections = PhoneAgents.sections(view, decisions: [ask(on: "stuck")])
        #expect(sections.map(\.name) == ["Stuck", "Needs you", "Working", "Quiet"])
        #expect(sections.map { $0.rows.map(\.lane.id.rawValue) } == [["stuck"], ["waiting"], ["working"], ["quiet"]])
    }

    @Test func aJustAnsweredAgentKeepsItsReceiptUntilTheRefresh() throws {
        let view = roster([lane("fold", "warn")])
        let waiting = PhoneAgents.sections(view, decisions: [], receipts: ["fold": "Answered: Keep"])
        #expect(waiting.map(\.name) == ["Needs you"])
        #expect(waiting[0].rows[0].words == "Answered: Keep")
        let after = PhoneAgents.sections(roster([lane("fold", "ok")]), decisions: [])
        #expect(after.map(\.name) == ["Working"])
        #expect(after[0].rows[0].words == "Folds the leaflets")
    }

    @Test func aReceiptNeverCoversAnotherOpenQuestionOrAStuckAgent() {
        let open = PhoneAgents.sections(roster([lane("fold", "ok")]), decisions: [ask(on: "fold")],
                                        receipts: ["fold": "Answered: Keep"])
        #expect(open[0].rows[0].words == "Ship the sample")
        let stuck = PhoneAgents.sections(roster([lane("fold", "bad")]), decisions: [],
                                         receipts: ["fold": "Answered: Keep"])
        #expect(stuck.map(\.name) == ["Stuck"])
        #expect(stuck[0].rows[0].words == "Folds the leaflets")
    }

    // MARK: Who gets the message

    @Test(arguments: [(false, ""), (false, "Check the fold"), (true, ""), (true, "Check the fold")])
    func everyComposerStateNamesItsRecipient(focused: Bool, draft: String) {
        let place = PhoneRecipient.place(focused: focused, draft: draft)
        switch place {
        case .placeholder: #expect(!focused && draft.isEmpty)
        case .bar: #expect(focused)
        case .line: #expect(!focused && !draft.isEmpty)
        }
        #expect(PhoneRecipient.words("Folder") == "To Folder")
        #expect(PhoneRecipient.placeholder("Folder") == "Message Folder")
    }

    @Test func theManagerAndAnAgentKeepTheirDraftsApart() {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        let file = PhoneDraftFile(origin: "https://fold.example", root: root)
        #expect(file.url != file.agent("manager").url)
        #expect(file.agent("fold").url != file.agent("crease").url)
    }

    @Test(arguments: [
        (true, true, "", false, true), (true, true, "", true, false), (true, true, "Check", false, false),
        (true, false, "", false, false), (false, true, "", false, false),
    ])
    func promptsAreOfferedOnlyForAnEmptyUnfocusedManagerDraft(manager: Bool, loaded: Bool, draft: String,
                                                              focused: Bool, shown: Bool) {
        #expect(PhoneChat.offersPrompts(manager: manager, loaded: loaded, draft: draft, focused: focused) == shown)
    }

    // MARK: An agent's page

    @Test(arguments: [
        (PhoneAgent.Kind.window, true, true), (.window, false, false), (.session, true, false), (.gone, true, false),
        (.loading, true, false),
    ])
    func theSegmentStandsOnlyWithAWindowAndAWritableManager(kind: PhoneAgent.Kind, writable: Bool, shown: Bool) {
        #expect(PhoneAgentPage.offersManager(kind: kind, managerWritable: writable) == shown)
    }

    // MARK: Delivery

    @Test func onlyAFailedMessageIsTriedAgainAndAnUnconfirmedOneIsChecked() throws {
        func sent(_ state: String) throws -> Cockpit.Message {
            var message = try JSONDecoder().decode(Cockpit.Message.self, from: Data("""
                {"id":"m","author":{"kind":"person","id":"owner","name":"You","shortName":"You"},"text":"Check",
                 "at":"2026-03-02T09:04:00Z","actions":[],"audience":{"kind":"owner"}}
                """.utf8))
            message.delivery = .init(at: nil, echoId: nil, reason: nil, state: state)
            return message
        }
        #expect(PhoneChat.retryTitle(for: try sent("failed")) == "Try again")
        #expect(PhoneChat.checkTitle(for: try sent("failed")) == nil)
        for state in ["uncertain", "unheard-of"] {
            #expect(PhoneChat.retryTitle(for: try sent(state)) == nil)
            #expect(PhoneChat.checkTitle(for: try sent(state)) == "Check status")
            #expect(PhoneChat.isUnconfirmed(state))
        }
        for state in ["waiting", "arrived"] {
            #expect(PhoneChat.checkTitle(for: try sent(state)) == nil)
            #expect(!PhoneChat.isUnconfirmed(state))
        }
    }

    // MARK: Usage

    @Test func accountsWithAReadingComeFirstAndOneWithoutHasNoBar() throws {
        let view = try usage("""
            "subscriptions":[{"name":"Paper","lanes":0,"meters":[],"state":"ok"},
              {"name":"Card","lanes":1,"meters":[{"what":"Week","used":0.4}],"state":"ok"}],
            "keys":[],"missing":["codex","codex","cursor"]
            """)
        #expect(PhoneUsage.ordered(view.subscriptions).map(\.name) == ["Card", "Paper"])
        #expect(PhoneUsage.reading(view.subscriptions[0]) == "No reading yet")
        #expect(PhoneUsage.missing(view.missing) == ["ChatGPT Codex", "Cursor"])
        #expect(PhoneUsage.updated(view, zone: TimeZone(identifier: "UTC")!) == "Updated 09:40")
    }

    @Test func theCountSaysAgentsAndAPercentSaysUsed() throws {
        let view = try usage("""
            "subscriptions":[{"name":"One","lanes":1,"meters":[{"what":"Week","used":0.41},
              {"what":"Requests","used":0.6,"count":{"used":312,"of":500}}],"state":"ok"},
              {"name":"Four","lanes":4,"meters":[],"state":"ok"}],"keys":[],"missing":[]
            """)
        #expect(view.subscriptions.map(PhoneUsage.agents) == ["1 agent", "4 agents"])
        #expect(view.subscriptions[0].meters.map(PhoneUsage.value) == ["41% used", "312 of 500"])
    }

    // MARK: Fixtures

    private func usage(_ fields: String) throws -> Cockpit.UsageView {
        try JSONDecoder().decode(Cockpit.UsageView.self, from: Data(#"{"at":"2026-12-30T09:40:00Z",\#(fields)}"#.utf8))
    }

    private func lane(_ id: String, _ state: String) -> String {
        #"{"id":"\#(id)","title":"\#(id)","state":"\#(state)","stateWord":"\#(state)","fresh":false,"#
            + #""leadName":"Lead","doing":"Folds the leaflets"}"#
    }

    private func roster(_ lanes: [String], extra: [String] = []) -> Cockpit.SidebarView {
        var view = try! JSONDecoder().decode(Cockpit.SidebarView.self, from: PhoneHubFixtures.sidebar)
        view.groups = []
        view.manager = nil
        view.managerLanes = (lanes + extra).map {
            try! JSONDecoder().decode(Cockpit.SidebarLane.self, from: Data($0.utf8))
        }
        return view
    }

    private func ask(on lane: String) -> Cockpit.BriefDecision {
        var ask = try! JSONDecoder().decode(Cockpit.BriefView.self, from: PhoneHubFixtures.brief()).decisions[0]
        ask.laneId = .init(lane)
        ask.state = .open
        ask.title = "Ship the sample"
        return ask
    }
}
