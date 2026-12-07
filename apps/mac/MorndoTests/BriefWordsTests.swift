import Foundation
import Testing
@testable import Morndo

@MainActor struct BriefWordsTests {
    private func overnight(rule: String?, id: String = "sample-action") throws -> Cockpit.OvernightAction {
        let json = """
        {
          "id": "\(id)", "at": "2026-10-01T18:05:00+02:00", "laneId": "sample-lane", "outcome": null,
          "relatedLaneIds": [], "rule": \(rule.map { "\"\($0)\"" } ?? "null"), "text": "Filed the sample brief.",
          "topicId": "sample-topic", "topicName": "Sample topic", "undoUntilAt": null, "undoable": false, "undone": false
        }
        """
        return try JSONDecoder().decode(Cockpit.OvernightAction.self, from: Data(json.utf8))
    }

    private func burn(target: String) throws -> Cockpit.Burn {
        let json = """
        {
          "blocks": null, "detail": "Waiting for a sample answer", "dueAt": null, "laneId": "sample-lane",
          "stuckAt": "2026-10-01T18:00:00+02:00", "target": \(target), "title": "Check the sample proof",
          "topicId": "sample-topic", "topicName": "Sample topic"
        }
        """
        return try JSONDecoder().decode(Cockpit.Burn.self, from: Data(json.utf8))
    }

    private func topic(amountMinor: Int = 3800, verdict: String = "Needs you", progress: String = "3 lanes, 1 at work") throws -> Cockpit.BriefTopic {
        let json = """
        {
          "id": "sample-topic", "name": "Sample topic", "progress": "\(progress)",
          "spend": {"amountMinor": \(amountMinor), "currency": "EUR"}, "state": "warn", "verdict": "\(verdict)"
        }
        """
        return try JSONDecoder().decode(Cockpit.BriefTopic.self, from: Data(json.utf8))
    }

    @Test("the overnight card says agents decided only when every row has a rule")
    func overnightSubtitle() throws {
        let ruled = try overnight(rule: "inYourName")
        let unruled = try overnight(rule: nil, id: "sample-answer")
        #expect(BriefModel.overnightSubtitle(rows: [ruled], since: "18:00") == "Decided by agents inside your rules, since 18:00")
        #expect(BriefModel.overnightSubtitle(rows: [ruled, unruled], since: "18:00") == "What happened since 18:00")
        #expect(BriefModel.overnightSubtitle(rows: [], since: "18:00") == "What happened since 18:00")
    }

    @Test("a burn's button names what it opens")
    func burnAction() throws {
        #expect(try BriefModel.burnActionTitle(burn(target: #"{"kind":"lane","id":"sample-lane"}"#)) == "Open the lane")
        #expect(try BriefModel.burnActionTitle(burn(target: #"{"kind":"topic","id":"sample-topic"}"#)) == "Go to Sample topic")
        #expect(try BriefModel.burnActionTitle(burn(target: #"{"kind":"decision","id":"sample-decision"}"#)) == "Open")
    }

    @Test("a topic's spend shows only when there is one")
    func topicSpend() throws {
        #expect(try BriefModel.topicSpend(topic(amountMinor: 3800)) == "\u{20AC}38 this week")
        #expect(try BriefModel.topicSpend(topic(amountMinor: 0)) == nil)
    }

    @Test("the strip is named after the workspace's word for a topic")
    func stripTitle() {
        #expect(BriefModel.topicsTitle(kindWord: "Project", module: .dev) == "Where each project stands")
        #expect(BriefModel.topicsTitle(kindWord: "Topic", module: .gtm) == "Where each topic stands")
        #expect(BriefModel.topicsTitle(kindWord: "Topic", module: .dev) == "Where each topic stands")
        #expect(BriefModel.topicsTitle(kindWord: "", module: .dev) == "Where each project stands")
    }

    @Test("a topic's row reads what it shows in one sentence")
    func topicAccessibilityLabel() throws {
        #expect(try BriefModel.topicAccessibilityLabel(topic()) == "Sample topic, Needs you, 3 lanes, 1 at work, \u{20AC}38 this week.")
        #expect(try BriefModel.topicAccessibilityLabel(topic(amountMinor: 0, verdict: "Needs you", progress: "")) == "Sample topic, Needs you.")
    }
}
