// The generated contract types decode what the hub sends, keep what a newer hub adds from breaking them, and encode
// commands as the hub expects them.

import Foundation
import Testing
@testable import Morndo

struct ContractTests {
    @Test func theBriefDecodes() throws {
        let brief = Fixture.decode(Cockpit.BriefView.self, "brief")
        #expect(brief.openCount == 4)
        #expect(brief.decisions.map(\.id.rawValue) == ["d1", "d2", "d3", "d4"])
        #expect(brief.decisions[0].state == .open)
        #expect(brief.decisions[0].canDecide)
        #expect(brief.overnight.first?.undoable == true)
        #expect(brief.artwork.src == "/api/cockpit/brief/artwork/13/image")
        #expect(brief.spend?.cap.amountMinor == 22000)
    }

    @Test func aTeammatesBriefHasNullSpend() throws {
        let brief = Fixture.decode(Cockpit.BriefView.self, "brief-lea")
        #expect(brief.spend == nil)
        #expect(brief.decisions.isEmpty)
    }

    @Test func theSidebarDecodes() throws {
        let sidebar = Fixture.decode(Cockpit.SidebarView.self, "sidebar")
        #expect(sidebar.pins.first?.id.rawValue == "t-brief")
        #expect(sidebar.pins.first(where: { $0.id == "t-decide" })?.badgeCount == 4)
        #expect(sidebar.groups.first(where: { $0.id == "partnerships" })?.lanes.count == 6)
        #expect(sidebar.groups.first(where: { $0.id == "seo" })?.mark == nil)
        #expect(sidebar.groups.first(where: { $0.id == "content" })?.mark == "bad")
    }

    @Test func aDecisionWithAScenarioDecodes() throws {
        let decision = Fixture.decode(Cockpit.DecisionView.self, "decision-d1")
        #expect(decision.approveLabel == "Approve the shift")
        #expect(decision.opportunity?.series.count == 5)
        #expect(decision.risk?.marker?.label == "shift undone")
        #expect(decision.numbers[0].money?.amountMinor == 20000)
        #expect(decision.nextSteps.count == 5)
    }

    @Test func anUnknownEnumValueBecomesUnknownNotAFailure() throws {
        var object = Fixture.json("decisions")
        var items = object["items"] as! [[String: Any]]
        items[0]["state"] = "snoozed"
        object["items"] = items
        let data = try JSONSerialization.data(withJSONObject: object)
        let queue = try JSONDecoder().decode(Cockpit.DecisionQueueView.self, from: data)
        #expect(queue.items[0].state == .unknown("snoozed"))
        #expect(queue.items[1].state == .open)
        // and it goes back out as it came in
        let again = try JSONEncoder().encode(queue.items[0].state)
        #expect(String(decoding: again, as: UTF8.self) == "\"snoozed\"")
    }

    @Test func aFeedEventDecodesByItsTag() throws {
        let frame = Data(#"{"type":"decision.changed","decisionId":"d3","state":"approved","seq":7,"at":"2026-11-16T07:50:11.704Z"}"#.utf8)
        guard case .event(let event) = try JSONDecoder().decode(Cockpit.FeedFrame.self, from: frame) else { Issue.record("not an event"); return }
        #expect(event.seq == 7)
        guard case .decisionChanged(let body) = event.body else { Issue.record("wrong body"); return }
        #expect(body.decisionId == "d3")
        #expect(body.state == .approved)
    }

    @Test func aFeedEventOfAnUnknownTypeKeepsItsHeader() throws {
        let frame = Data(#"{"type":"galaxy.exploded","stars":3,"seq":9,"at":"2026-11-16T07:50:11.704Z"}"#.utf8)
        guard case .event(let event) = try JSONDecoder().decode(Cockpit.FeedFrame.self, from: frame) else { Issue.record("not an event"); return }
        #expect(event.seq == 9)
        #expect(event.body == .unknown("galaxy.exploded"))
    }

    @Test func aResetSignalDecodes() throws {
        let frame = Data(#"{"type":"feed.reset"}"#.utf8)
        guard case .resetSignal = try JSONDecoder().decode(Cockpit.FeedFrame.self, from: frame) else { Issue.record("not a reset"); return }
    }

    @Test func aCommandEncodesAsTheHubExpectsIt() throws {
        let approve = try JSONSerialization.jsonObject(with: JSONEncoder().encode(Cockpit.Command.decisionApprove(.init(decisionId: "d2")))) as! [String: Any]
        #expect(approve as NSDictionary == ["type": "decision.approve", "decisionId": "d2"] as NSDictionary)
        let send = Cockpit.Command.messageSend(.init(page: .init(kind: .brief, id: nil), text: "Hello", threadId: "general"))
        let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(send)) as! [String: Any]
        #expect(object["type"] as? String == "message.send")
        #expect(object["threadId"] as? String == "general")
        #expect(object["text"] as? String == "Hello")
        let page = object["page"] as! [String: Any]
        #expect(page["kind"] as? String == "brief")
        #expect(page["id"] is NSNull, "a required nullable key is sent as null, not left out")
        #expect(object["attachment"] == nil, "an optional key that is not set is left out")
    }

    @Test func aRequiredNullableFieldIsWrittenAsNull() throws {
        let brief = Fixture.decode(Cockpit.BriefView.self, "brief")
        let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(brief)) as! [String: Any]
        #expect(object.keys.contains("inWorks"))
        #expect(object["inWorks"] is NSNull)
    }

    // An older hub leaves out a nullable field that a later minor added.
    @Test func anAbsentNullableFieldReadsAsNull() throws {
        func same<T: Codable & Equatable>(_ type: T.Type, _ name: String) throws {
            let older = try JSONSerialization.data(withJSONObject: Self.withoutNulls(Fixture.json(name)))
            #expect(try JSONDecoder().decode(type, from: older) == Fixture.decode(type, name), "\(name)")
        }
        try same(Cockpit.BriefView.self, "brief")
        try same(Cockpit.BriefView.self, "brief-lea")
        try same(Cockpit.SidebarView.self, "sidebar")
        try same(Cockpit.DecisionQueueView.self, "decisions")
        try same(Cockpit.DecisionView.self, "decision-d1")
        try same(Cockpit.SettingsView.self, "settings")
        try same(Cockpit.CommandResult.self, "result-send")
        try same(Cockpit.ThreadView.self, "thread-general-after")
        try same(Cockpit.LaneView.self, "lane-session")
    }

    @Test func aNullableFieldOfTheWrongTypeIsStillRefused() throws {
        var brief = Fixture.json("brief")
        brief["inWorks"] = 7
        let data = try JSONSerialization.data(withJSONObject: brief)
        #expect(throws: DecodingError.self) { try JSONDecoder().decode(Cockpit.BriefView.self, from: data) }
    }

    @Test func anAbsentFieldThatCannotBeNullIsStillRefused() throws {
        var brief = Fixture.json("brief")
        brief["openCount"] = nil
        let data = try JSONSerialization.data(withJSONObject: brief)
        #expect(throws: DecodingError.self) { try JSONDecoder().decode(Cockpit.BriefView.self, from: data) }
    }

    private static func withoutNulls(_ value: Any) -> Any {
        if let list = value as? [Any] { return list.map(withoutNulls) }
        guard let object = value as? [String: Any] else { return value }
        return object.filter { !($0.value is NSNull) }.mapValues(withoutNulls)
    }

    @Test func aCommandResultDecodes() throws {
        let result = Fixture.decode(Cockpit.CommandResult.self, "result-approve-d2")
        #expect(result.ok)
        #expect(result.events.count == 6)
    }

    @Test func aTimestampReadsWithAndWithoutFractions() throws {
        #expect(Cockpit.Timestamp(rawValue: "2026-11-16T07:15:00+01:00").date != nil)
        #expect(Cockpit.Timestamp(rawValue: "2026-11-16T07:50:11.943Z").date != nil)
        #expect(Cockpit.Timestamp(rawValue: "nonsense").date == nil)
    }

    @Test func everyFixtureTheStandInServesDecodes() throws {
        _ = Fixture.decode(Cockpit.WorkspaceView.self, "workspace")
        _ = Fixture.decode(Cockpit.SkillsView.self, "skills")
        _ = Fixture.decode(Cockpit.ModelsView.self, "models")
        _ = Fixture.decode(Cockpit.ThreadView.self, "thread-general-after")
        _ = Fixture.decode(Cockpit.ThreadView.self, "thread-decision-d1")
        _ = Fixture.decode(Cockpit.DecisionView.self, "decision-d1-reader")
        _ = Fixture.decode(Cockpit.DecisionQueueView.self, "decisions-reader")
        _ = Fixture.decode(Cockpit.CommandResult.self, "result-send")
    }
}
