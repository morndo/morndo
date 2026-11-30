// Look round 09: Settings. Its words come from the hub's records and the mock-up's ways of writing them; its commands are
// the contract's. Made-up names and text only (the fixtures are the stand-in's own demo records).

import Foundation
import Testing
@testable import Morndo

/// Settings say the modules and who decides; How often, Between briefs, Who decides and the glass send the contract's
/// commands; the breadcrumb and the feed.
@MainActor struct SettingsTests {
    func hub() -> MockHub {
        let hub = MockHub.gtm()
        hub.reply("/settings", "settings")
        return hub
    }

    @Test func settingsSayTheModulesAndWhoDecides() {
        let view = Fixture.decode(Cockpit.SettingsView.self, "settings"), dev = Fixture.decode(Cockpit.SettingsView.self, "settings-dev")
        #expect(SettingsWords.modulesNote(view) == "2 on \u{B7} each brings its own topics or projects, decisions and skills")
        #expect(view.modules.map(\.here) == [true, false])
        #expect(dev.modules.map(\.here) == [false, true])
        #expect(view.decisionRights.map { SettingsWords.decider($0.who) } == [.you, .you, .you, .agent, .you])
        #expect(view.decisionRights.map(\.title).last == "It spends more than a topic's weekly cap on agents", "gtm-cockpit-v2's fifth right")
        #expect(SettingsWords.handOver(view.decisionRights[0]) == "Agents may then send in your name, up to")
        #expect(SettingsWords.handOver(view.decisionRights[4]) == "Agents may then spend over the cap, up to")
        var delegated = view.decisionRights[0]
        delegated.who = .agent
        delegated.dailyLimit = .n20
        #expect(SettingsWords.detail(delegated) == "An email, an offer, a post, a release \u{B7} agents, up to 20 a day")
        #expect(SettingsWords.knownRule(view.decisionRights[1].rule) == .hardToUndo)
        #expect(SettingsWords.defaultGlass(view.theme) == 25)
    }

    @Test func settingsSendPrefsAndDecisionRights() async throws {
        let hub = hub()
        let settings = SettingsModel(hub: hub)
        await settings.load()
        await settings.setBriefs(2)
        #expect(hub.sent.last?["type"] as? String == "prefs.set")
        #expect(hub.sent.last?["briefsPerDay"] as? Int == 2)
        await settings.setInterrupt(false)
        #expect(hub.sent.last?["interruptOnlyUrgent"] as? Bool == false)
        let risky = try #require(settings.view?.decisionRights.first)
        await settings.setRight(risky, who: .agent, limit: .n20)
        #expect(hub.sent.last?["type"] as? String == "decisionRight.set")
        #expect(hub.sent.last?["rule"] as? String == "inYourName")
        #expect(hub.sent.last?["who"] as? String == "agent")
        #expect(hub.sent.last?["dailyLimit"] as? Int == 20)
        await settings.setGlass(40)
        #expect((hub.sent.last?["theme"] as? [String: Any])?["glass"] as? Int == 40)
        let count = hub.sent.count
        await settings.setBriefs(3)
        #expect(hub.sent.count == count, "the view read again still says 3: nothing to send")
    }

    @Test func itsBreadcrumbIsSettingsAndWorkspace() async {
        let hub = hub()
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub })
        await model.start()
        model.navigate(to: .settings)
        await model.loadCurrentPage()
        #expect(model.breadcrumb == ["Settings", "Workspace"])
        #expect(model.settings.view?.briefsPerDay == 3)
    }

    @Test nonisolated func theFeedKeepsSettingsAndTheWorkspaceFresh() {
        func frame(_ json: String) -> Cockpit.FeedFrame { try! JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(json.utf8)) }
        #expect(FeedRouter.affected(by: frame(#"{"type":"prefs.changed","seq":1,"at":"2026-11-16T07:50:11.704Z"}"#)).isSuperset(of: [.settings, .workspace]))
        #expect(FeedRouter.Views.all.contains(.settings))
    }
}
