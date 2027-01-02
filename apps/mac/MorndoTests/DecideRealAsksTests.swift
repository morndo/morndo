import Foundation
import XCTest
@testable import Morndo

final class DecideRealAsksTests: XCTestCase {
    @MainActor
    func testAQueueFromTheHubShowsEachAskWithItsApproveLabel() async {
        let hub = MockHub()
        hub.reply(Path.decisions, fixture: "decisions") { reply in
            reply["items"] = [
                queueItem(id: "ny-pricing", title: "Pricing page launch", label: "Wait a day"),
                queueItem(id: "ny-colour", title: "Which colour should the sample cover use?", label: "Use blue")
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
        XCTAssertEqual(hub.reads, [Path.decisions])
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

    @MainActor
    func testQueueGroupsKeepHubOrderAndCounts() async {
        let hub = MockHub()
        hub.reply(Path.decisions, fixture: "decisions") { reply in
            var task = queueItem(id: "sample-call", title: "Call the sample shop")
            task["need"] = "task"
            var waiting = queueItem(id: "sample-cover", title: "Pick the sample cover")
            waiting["need"] = "decision"
            waiting["laterUntil"] = "2026-10-02T07:00:00Z"
            reply["items"] = [queueItem(id: "sample-print", title: "Print the sample?"), task, waiting]
            reply["open"] = 2
            reply["total"] = 3
        }
        let queue = QueueModel(hub: hub)
        await queue.load()
        XCTAssertEqual(queue.groups.map(\.kind.rawValue), ["decisions", "tasks", "later"])
        XCTAssertEqual(queue.groups.map(\.count), [1, 1, 1])
        XCTAssertTrue(queue.showsGroupHeadings)
        XCTAssertEqual(queue.openCount, 2)
    }

    @MainActor
    func testOlderHubAndSingleDecisionKindKeepTheOriginalQueue() async {
        let hub = MockHub()
        hub.reply(Path.decisions, fixture: "decisions") { reply in
            reply["items"] = [queueItem(id: "sample-cover", title: "Pick the cover")]
            reply["open"] = 1
        }
        serveAsk(on: hub, id: "sample-cover", title: "Pick the cover", label: "Keep blue")
        let queue = QueueModel(hub: hub)
        await queue.load()
        XCTAssertEqual(queue.groups.map(\.kind.rawValue), ["decisions"])
        XCTAssertFalse(queue.showsGroupHeadings)
        let decision = DecisionModel(hub: hub, id: "sample-cover")
        await decision.load()
        XCTAssertFalse(decision.offersLater)
    }

    @MainActor
    func testMenuUsesOnlyOfferedChoicesAndTaskSendsItsOwnWords() async throws {
        let hub = MockHub()
        hub.reply("/decisions/sample-call", fixture: "decision-d1") { reply in
            reply["id"] = "sample-call"
            reply["state"] = "open"
            reply["canDecide"] = true
            reply["need"] = "task"
            reply["doneLabel"] = "I called"
            reply["laterChoices"] = []
            reply["laterDates"] = NSNull()
        }
        let decision = DecisionModel(hub: hub, id: "sample-call")
        await decision.load()
        XCTAssertFalse(decision.offersLater)
        XCTAssertEqual(Set(decision.actions), [.approve, .change])
        hub.reply("/decisions/sample-call", fixture: "decision-d1") { reply in
            reply["id"] = "sample-call"
            reply["state"] = "open"
            reply["canDecide"] = true
            reply["need"] = "task"
            reply["doneLabel"] = "I called"
            reply["laterChoices"] = [["choice": ["kind": "evening"], "label": "This evening", "until": "2026-10-01T16:00:00Z"]]
            reply["laterDates"] = ["first": "2026-10-02", "last": "2026-11-02"]
        }
        await decision.load()
        XCTAssertTrue(decision.offersLater)
        XCTAssertEqual(decision.view?.laterChoices?.map(\.label), ["This evening"])
        await decision.completeTask()
        let sent = try XCTUnwrap(hub.sent.last)
        XCTAssertEqual(sent["type"] as? String, "decision.change")
        XCTAssertEqual(sent["text"] as? String, "I called")
    }

    @MainActor
    func testTaskOptionsReplaceTheDoneActionAndKeepWords() async throws {
        let hub = MockHub()
        hub.reply("/decisions/sample-print", fixture: "decision-dev-d1") { reply in
            reply["id"] = "sample-print"
            reply["state"] = "open"
            reply["canDecide"] = true
            reply["need"] = "task"
            reply["doneLabel"] = "I called"
            reply["approveLabel"] = "Small"
            reply["context"] = "Choose a print size."
            reply["options"] = [
                ["key": "small", "label": "Small", "recommended": true],
                ["key": "large", "label": "Large", "recommended": false]
            ]
        }
        let decision = DecisionModel(hub: hub, id: "sample-print")
        await decision.load()
        XCTAssertEqual(decision.actions, [.change])
        XCTAssertEqual(decision.options.map(\.key), ["small", "large"])
        var detail = try XCTUnwrap(decision.view)
        XCTAssertEqual(DecisionModel.inlineLabel(for: detail), "Small")
        detail.blocks = [.example(.init(text: "Sample cover"))]
        XCTAssertEqual(DecisionModel.inlineLabel(for: detail), "")
        detail.blocks = []
        detail.context = "The print run costs $42."
        detail.approveLabel = ""
        XCTAssertEqual(DecisionModel.inlineLabel(for: detail), "")
        XCTAssertEqual(detail.options?.count, 2)
        await decision.completeTask()
        XCTAssertTrue(hub.sent.isEmpty)
        await decision.choose(try XCTUnwrap(decision.options.last))
        XCTAssertEqual(hub.sent.last?["type"] as? String, "decision.choose")
        XCTAssertEqual(hub.sent.last?["option"] as? String, "large")
    }

    @MainActor
    func testFiledTaskPlacesExamplesBetweenStepsAndConsequence() async throws {
        let hub = MockHub()
        hub.reply("/decisions/sample-call", fixture: "decision-d1") { reply in
            reply["id"] = "sample-call"
            reply["need"] = "task"
            reply["doneLabel"] = "I called"
            reply["context"] = NSNull()
            reply["numbers"] = []
            reply["opportunity"] = NSNull()
            reply["risk"] = NSNull()
            reply["suggestion"] = NSNull()
            reply["nextSteps"] = []
            reply["sections"] = [
                ["title": "Why only you", "text": "You placed the order."],
                ["title": "Steps", "text": "1. Call the shop."],
                ["title": "If you do nothing", "text": "The shop gives the slot away."]
            ]
            reply["blocks"] = [["kind": "copy", "text": "Hold the sample cover."]]
        }
        let decision = DecisionModel(hub: hub, id: "sample-call")
        await decision.load()
        XCTAssertEqual(decision.sections, [.filed(0), .filed(1), .examples, .filed(2)])
        XCTAssertEqual(DecisionModel.inlineLabel(for: try XCTUnwrap(decision.view)), "I called")
    }

    func testLaterReadsAgainAtTheFirstOfferOrWorkspaceMidnight() throws {
        let zone = try XCTUnwrap(TimeZone(identifier: "Europe/Berlin"))
        let now = try XCTUnwrap(Cockpit.Timestamp("2026-03-29T21:30:00Z").date)
        let beforeMidnight = Cockpit.Timestamp("2026-03-29T21:50:00Z")
        let afterMidnight = Cockpit.Timestamp("2026-03-29T22:10:00Z")
        let midnight = Cockpit.Timestamp("2026-03-29T22:00:00Z")
        let expired = Cockpit.Timestamp("2026-03-29T21:29:00Z")
        XCTAssertEqual(Clock.laterRefreshAt([afterMidnight, expired, beforeMidnight], now: now, zone: zone), beforeMidnight.date)
        XCTAssertEqual(Clock.laterRefreshAt([afterMidnight], now: now, zone: zone), midnight.date)
        XCTAssertEqual(Clock.laterRefreshAt([], now: now, zone: zone), midnight.date)
    }

    func testLaterMenuNamesTheDayWhenTheChoiceDoesNot() throws {
        let zone = try XCTUnwrap(TimeZone(identifier: "Europe/Berlin"))
        let now = try XCTUnwrap(Cockpit.Timestamp("2026-10-01T21:45:00Z").date)
        let examples: [(Cockpit.LaterChoice, String, String, Bool, String)] = [
            (.hour(.init()), "Before it is due", "2026-10-01T22:15:00Z", true, "Before it is due, tomorrow 00:15"),
            (.morning(.init()), "Before it is due", "2026-10-02T06:15:00Z", true, "Before it is due, tomorrow 08:15"),
            (.morning(.init()), "Tomorrow morning", "2026-10-02T06:00:00Z", false, "Tomorrow morning, 08:00"),
            (.morning(.init()), "Tomorrow morning", "2026-10-02T07:00:00Z", true, "Tomorrow morning, 09:00"),
            (.date(.init(date: "2026-10-05")), "Monday", "2026-10-05T06:00:00Z", false, "Monday, 08:00"),
            (.hour(.init()), "Before it is due", "2026-10-05T06:15:00Z", true, "Before it is due, Monday 08:15")
        ]
        for (choice, label, until, atCutoff, word) in examples {
            let time = Cockpit.Timestamp(until)
            let offer = Cockpit.LaterOffer(choice: choice, label: label, until: time)
            XCTAssertEqual(Clock.laterOffer(offer, now: now, zone: zone, cutoff: atCutoff ? time.date : nil), word)
        }
    }

    @MainActor
    func testARefusedLaterChoiceReadsTheOffersAgain() async throws {
        let hub = MockHub()
        let path = "/decisions/d1"
        hub.reply(path, fixture: "decision-d1") { reply in
            reply["laterChoices"] = [["choice": ["kind": "hour"], "label": "In an hour", "until": "2026-10-01T16:00:00Z"]]
        }
        let decision = DecisionModel(hub: hub, id: "d1")
        await decision.load()
        XCTAssertTrue(decision.offersLater)
        hub.reply(path, fixture: "decision-d1") { reply in reply["laterChoices"] = [] }
        hub.failCommands(HubFailure.http(status: 409, problem: nil))
        let accepted = await decision.putLater(.hour(.init()))
        XCTAssertFalse(accepted)
        XCTAssertEqual(hub.reads.filter { $0 == path }.count, 2)
        XCTAssertFalse(decision.offersLater)
    }

    func testReturnWordsUseTheWorkspaceClockAcrossDays() throws {
        let zone = try XCTUnwrap(TimeZone(identifier: "Europe/Berlin"))
        let now = try XCTUnwrap(Cockpit.Timestamp("2026-10-01T21:30:00Z").date)
        for (until, expected) in [
            ("2026-10-01T21:55:00Z", "Back today at 23:55"),
            ("2026-10-02T07:00:00Z", "Back tomorrow at 09:00"),
            ("2026-10-05T07:00:00Z", "Back Monday at 09:00"),
            ("2026-11-02T08:00:00Z", "Back 2 Nov at 09:00")
        ] {
            XCTAssertEqual(Clock.back(Cockpit.Timestamp(until), now: now, zone: zone), expected)
        }
    }

    private func queueItem(id: String, title: String, label: String = "") -> [String: Any] {
        [
            "id": id, "title": title, "approveLabel": label, "state": "open", "topicName": "Sample storefront",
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
