import Foundation
import Testing
@testable import Morndo

@MainActor struct DecisionModelTests {
    @Test func theQueueListsWhatWaitsAndHowManyOpen() async {
        let hub = MockHub.gtm()
        let model = QueueModel(hub: hub)
        await model.load()
        #expect(model.items.map(\.id.rawValue) == ["d1", "d2", "d3", "d4"])
        #expect(model.openCount == 4)
        #expect(model.items[0].canDecide)
    }

    @Test func aDecisionPageHasItsFiveSectionsAndItsOwnApproveLabel() async {
        let hub = MockHub.gtm()
        hub.reply(Path.decision("d1"), fixture: "decision-d1") { $0["options"] = nil }
        let model = DecisionModel(hub: hub, id: "d1")
        await model.load()
        #expect(model.title == "Move \u{20AC}1,200 a week from LinkedIn to Google Search")
        #expect(model.approveLabel == "Approve the shift")
        #expect(model.stateWord == "Open")
        #expect(model.sections == [.context, .numbers, .scenarios, .suggestion, .nextSteps])
        #expect(model.canDecide)
        #expect(model.actions == [.approve, .decline, .change])
    }

    @Test func approveThenUndoThenDeclineThenUndo() async {
        let hub = MockHub.gtm()
        let model = DecisionModel(hub: hub, id: "d1")
        await model.load()
        hub.reply(Path.decision("d1"), "decision-d2-approved")  // any settled view stands in for the hub's reply
        await model.approve()
        #expect(hub.sent.last as NSDictionary? == ["type": "decision.approve", "decisionId": "d1"] as NSDictionary)
        #expect(model.stateWord == "Approved")
        #expect(model.actions == [.undo])
        hub.reply(Path.decision("d1"), "decision-d1")
        await model.undo()
        #expect(hub.sent.last?["type"] as? String == "decision.undo")
        #expect(model.stateWord == "Open")
        await model.decline()
        #expect(hub.sent.last?["type"] as? String == "decision.decline")
    }

    @Test func aReaderWhoMayNotDecideSeesWhoDoesAndNoButtons() async {
        let hub = MockHub()
        hub.reply(Path.decision("d1"), "decision-d1-reader")
        let model = DecisionModel(hub: hub, id: "d1")
        await model.load()
        #expect(!model.canDecide)
        #expect(model.actions.isEmpty)
        #expect(model.whoDecides == "Mara decides: over \u{20AC}500")
    }

    @Test func changeOpensTheChatOnTheDecisionsThread() async {
        let model = DecisionModel(hub: MockHub.gtm(), id: "d1")
        #expect(model.page.chatPlace.threadId == "decision:d1")
        #expect(model.page.chatPlace.page.kind == .decision)
        #expect(model.page.chatPlace.page.id == "d1")
    }

    @Test func aMissingDecisionSaysSo() async {
        let hub = MockHub()
        let model = DecisionModel(hub: hub, id: "zz")
        await model.load()
        #expect(model.view == nil)
        #expect(model.failure == "That decision is not there any more.")
    }

    @Test func theHubsBreadcrumbForADecisionNamesDecideFirst() async {
        let model = DecisionModel(hub: MockHub.gtm(), id: "d1")
        await model.load()
        #expect(model.breadcrumb == ["Decide", "Move \u{20AC}1,200 a week to Google Search"])
    }
}
