import Foundation
import XCTest
@testable import Morndo

final class DecideRealAsksTests: XCTestCase {
    @MainActor
    func testAQueueFromTheHubShowsEachAskWithItsApproveLabel() async {
        let hub = MockHub()
        hub.reply(Path.decisions, fixture: "decisions") { reply in
            reply["items"] = [
                queueItem(id: "ny-pricing", title: "Pricing page launch"),
                queueItem(id: "ny-colour", title: "Which colour should the sample cover use?")
            ]
            reply["open"] = 2
            reply["total"] = 2
        }
        serveAsk(on: hub, id: "ny-pricing", title: "Pricing page launch", label: "Wait a day")
        serveAsk(on: hub, id: "ny-colour", title: "Which colour should the sample cover use?", label: "Use blue")

        let queue = QueueModel(hub: hub)
        await queue.load()

        XCTAssertEqual(queue.openCount, 2)
        XCTAssertEqual(queue.items.map(\.id.rawValue), ["ny-pricing", "ny-colour"])
        XCTAssertEqual(queue.items.map(\.title), ["Pricing page launch", "Which colour should the sample cover use?"])
        XCTAssertEqual(queue.approveLabel(for: "ny-pricing"), "Wait a day")
        XCTAssertEqual(queue.approveLabel(for: "ny-colour"), "Use blue")
    }

    @MainActor
    func testAnAskForTheScreenOffersOpenTheLaneNotApprove() async throws {
        let hub = MockHub()
        serveAsk(on: hub, id: "q-sample-print-settings", title: "Choose print settings", label: "Use A4",
                 lane: "sample-print-lane", canDecide: false)
        let decision = DecisionModel(hub: hub, id: "q-sample-print-settings")
        await decision.load()

        let view = try XCTUnwrap(decision.view)
        XCTAssertEqual(view.state, .open)
        XCTAssertFalse(decision.actions.contains(.approve))
        XCTAssertEqual(decision.openLaneTarget, Page.lane("sample-print-lane"))
    }

    @MainActor
    func testChangeSendsTheOwnersWords() async throws {
        let hub = MockHub()
        serveAsk(on: hub, id: "ny-pricing", title: "Pricing page launch", label: "Wait a day")
        let decision = DecisionModel(hub: hub, id: "ny-pricing")
        await decision.load()
        XCTAssertTrue(decision.actions.contains(.change))

        // The ask has a decision page and can take an answer without a separate chat thread.
        let chat = ChatModel(hub: hub)
        chat.open(decision.page)
        chat.startChange(decision.id)
        let words = "Ship it after the counters are checked."
        chat.draft = words
        let sent = await chat.sendReporting()

        XCTAssertTrue(sent)
        XCTAssertEqual(hub.sent.count, 1)
        let command = try XCTUnwrap(hub.sent.first)
        XCTAssertEqual(command["type"] as? String, "decision.change")
        XCTAssertEqual(command["decisionId"] as? String, "ny-pricing")
        XCTAssertEqual(command["text"] as? String, words)
        XCTAssertNil(chat.failure, "An accepted answer should leave the composer without an error.")
    }

    @MainActor
    func testAnOpenAskOffersApprovalAndWords() async {
        let hub = MockHub()
        serveAsk(on: hub, id: "ny-pricing", title: "Pricing page launch", label: "Wait a day")
        let decision = DecisionModel(hub: hub, id: "ny-pricing")
        await decision.load()
        XCTAssertEqual(decision.actions, [.approve, .change])
    }

    @MainActor
    func testAnAnsweredAskShowsTheOptionSent() async {
        let hub = MockHub()
        serveAsk(on: hub, id: "ny-pricing", title: "Pricing page launch", label: "Wait a day", canDecide: false,
                 sent: "Sent: Yes, ship it")
        let decision = DecisionModel(hub: hub, id: "ny-pricing")
        await decision.load()
        XCTAssertEqual(decision.stateWord, "Sent: Yes, ship it")
        XCTAssertTrue(decision.actions.isEmpty)
    }

    @MainActor
    func testReadingTimeAppearsOnlyWhenKnown() {
        var card = Fixture.decode(Cockpit.BriefView.self, "brief").decisions[0]
        card.minutes = 0
        card.whyYours = ""
        XCTAssertEqual(DueWords.why(card), "")
        XCTAssertEqual(BriefModel.headline(open: 1, minutes: 0), "1 open")
        card.minutes = 2
        XCTAssertEqual(DueWords.why(card), "2 min")
        XCTAssertEqual(BriefModel.headline(open: 1, minutes: 2), "1 open · about 2 minutes")
    }

    private func queueItem(id: String, title: String) -> [String: Any] {
        [
            "id": id, "title": title, "state": "open", "topicName": "Sample storefront",
            "target": ["kind": "decision", "id": id], "goalChange": NSNull(),
            "proposer": NSNull(), "canDecide": true
        ]
    }

    private func serveAsk(on hub: MockHub, id: String, title: String, label: String, lane: String? = nil, canDecide: Bool = true,
                          sent: String? = nil) {
        hub.reply(Path.decision(id), fixture: "decision-d1") { reply in
            for key in ["provenance", "opportunity", "risk", "suggestion", "rule", "proposer", "guardrail"] {
                reply[key] = NSNull()
            }
            reply["id"] = id
            reply["shortTitle"] = title
            reply["title"] = title
            reply["topicId"] = "owner-asks"
            reply["topicName"] = "Sample storefront"
            reply["whyYours"] = NSNull()
            reply["contextLine"] = "Sample storefront"
            reply["cardContext"] = "The checkout preview is ready for one last look."
            reply["context"] = reply["cardContext"]
            reply["state"] = sent == nil ? "open" : "answered"
            reply["doneNote"] = sent ?? ""
            reply["ifNoAnswer"] = NSNull()
            reply["laneId"] = lane.map { $0 as Any } ?? NSNull()
            reply["canDecide"] = canDecide
            reply["approveLabel"] = label
            reply["options"] = nil
            reply["numbers"] = [] as [String]
            reply["nextSteps"] = [] as [String]
        }
    }
}
