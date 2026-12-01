// Look round 09: Skills and setup. Its words come from the hub's records and the mock-up's ways of writing them; its commands are
// the contract's. Made-up names and text only (the fixtures are the stand-in's own demo records).

import Foundation
import Testing
@testable import Morndo

/// Skills say what they need, connections where they stand; the switches and Add key send the contract's commands.
@MainActor struct SkillsTests {
    func hub() -> MockHub {
        let hub = MockHub.gtm()
        return hub
    }

    @Test func skillsSayWhatTheyNeedAndConnectionsWhereTheyStand() {
        let gtm = Fixture.decode(Cockpit.SkillsView.self, "skills"), dev = Fixture.decode(Cockpit.SkillsView.self, "skills-dev")
        #expect(SkillWords.skillsNote(gtm) == "9 built in \u{B7} type / in any chat to use one")
        #expect(SkillWords.connectionsNote(gtm) == "5 of 6 connected")
        #expect(gtm.skills.compactMap(SkillWords.needs) == ["Needs a Seedance key"])
        #expect(dev.skills.compactMap(SkillWords.needs) == ["Needs a Sentry key"])
        #expect(gtm.connections.map(SkillWords.state) == [.done("Connected"), .done("Connected"), .done("Connected"), .done("Connected"), .done("Connected"), .button("Add key")])
        #expect(dev.connections.map(SkillWords.state)[1] == .done("Signed in"))
        #expect(SkillWords.purpose(dev.connections[4]) == "Lanes run here \u{B7} 3 of 8 busy")
        #expect(SkillWords.letter("Supabase") == "S")
        #expect(SkillWords.rulesNote(gtm) == "What agents may do on their own is set in one place.", "the review fix's note, with the way to Settings")
        #expect(SkillWords.rulesNote(dev) == nil, "the line under Guardrails says it already")
    }

    @Test func skillsSwitchAGuardrailAndConnect() async throws {
        let hub = hub()
        let skills = SkillsModel(hub: hub)
        await skills.load()
        let spend = try #require(skills.view?.guardrails.first { $0.id == "spend" })
        await skills.setGuardrail(spend, on: false)
        #expect(hub.sent.last?["type"] as? String == "guardrail.set")
        #expect(hub.sent.last?["id"] as? String == "spend")
        #expect(hub.sent.last?["on"] as? Bool == false)
        let seedance = try #require(skills.view?.connections.last)
        await skills.connect(seedance)
        #expect(hub.sent.last?["type"] as? String == "connection.connect")
        #expect(hub.sent.last?["connectionId"] as? String == "seedance")
    }

    @Test func itsBreadcrumbIsSkillsAndSetup() async {
        let hub = hub()
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await model.start()
        model.navigate(to: .skills)
        #expect(model.breadcrumb == ["Skills", "Skills and setup"])
    }

    @Test nonisolated func theFeedKeepsSkillsFresh() {
        func frame(_ json: String) -> Cockpit.FeedFrame { try! JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(json.utf8)) }
        #expect(FeedRouter.affected(by: frame(#"{"type":"skills.changed","seq":1,"at":"2026-11-16T07:50:11.704Z"}"#)) == .skills)
        #expect(FeedRouter.Views.all.contains(.skills))
    }
}
