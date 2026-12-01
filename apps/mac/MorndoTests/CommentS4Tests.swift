// The comment mode, carried into hub-cockpit S4: a comment's retry key lives with its draft, the To menu offers what the
// hub takes and the chip names the lane the hub picks, Full Keyboard Access leaves the keys to the control that has the
// keyboard, and Chat shows the chat on the first press. Made-up data only.

import AppKit
import Foundation
import Testing
@testable import Morndo

@MainActor
struct CommentS4Tests {
    private let partnerships = Fixture.decode(Cockpit.TopicView.self, "topic-partnerships")
    private let page = Cockpit.CommentPage.topic(.init(id: "partnerships"))
    private let list = "/comments?kind=topic&id=partnerships"
    private let deal = "item.deal.Brightmoor Retail"

    private func model(_ hub: MockHub) -> CommentModel {
        let model = CommentModel(hub: hub)
        model.source = CommentSource(page: page, name: "Partnerships", spots: CommentAnchors.spots(partnerships),
                                     recipients: CommentAnchors.recipients(partnerships))
        return model
    }

    private func spot(_ key: String) -> CommentSpot { CommentAnchors.spots(partnerships).first { $0.key == key }! }

    private func appModel(_ hub: MockHub) -> AppModel {
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        return AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
    }

    private func key(_ code: UInt16, _ characters: String) -> NSEvent {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: 0, context: nil,
                         characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code)!
    }

    // MARK: 1. A comment's retry key lives with its draft

    @Test func aFailedCommentKeepsItsKeyWhenAnotherCommentIsSentAndFailsBetween() async {
        let hub = MockHub()
        hub.reply(list, "comments-empty")
        hub.failCommands(HubFailure.unreachable("down"))
        let comments = model(hub)
        comments.open(spot(deal))
        comments.draft = "Find out who owns partners there before the call."
        await comments.send()
        comments.open(spot("section.funnel"))
        comments.draft = "Why is booking below plan?"
        await comments.send()
        comments.open(spot(deal))
        #expect(comments.draft == "Find out who owns partners there before the call.", "the draft is where it was left")
        await comments.send()
        guard hub.sentKeys.count == 3 else { Issue.record("three sends, got \(hub.sentKeys)"); return }
        #expect(hub.sentKeys[2] == hub.sentKeys[0], "the same comment again is the same key, whatever was sent between: \(hub.sentKeys)")
        #expect(hub.sentKeys[1] != hub.sentKeys[0], "the other comment has its own")
    }

    @Test func aFailedCommentKeepsItsKeyThroughAResolveAndItsWordsChangingTakesANewOne() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        hub.failCommands(HubFailure.unreachable("down"))
        let comments = model(hub)
        await comments.load()
        comments.open(spot("section.deals"))
        comments.draft = "Which deal needs an offer first?"
        await comments.send()
        let thread = try #require(comments.threads.first { CommentAnchors.key(of: $0.target) == deal })
        comments.openThread(thread.id)
        await comments.resolve()
        comments.open(spot("section.deals"))
        #expect(comments.draft == "Which deal needs an offer first?")
        await comments.send()
        guard hub.sentKeys.count == 3 else { Issue.record("three sends, got \(hub.sentKeys)"); return }
        #expect(hub.sentKeys[2] == hub.sentKeys[0], "a resolve between does not take the comment's key: \(hub.sentKeys)")
        comments.draft = "Which deal needs an offer first this week?"
        await comments.send()
        guard hub.sentKeys.count == 4 else { Issue.record("four sends, got \(hub.sentKeys)"); return }
        #expect(hub.sentKeys[3] != hub.sentKeys[0], "other words are another comment")
    }

    @Test func aSentCommentIsDoneWithItsKey() async {
        let hub = MockHub()
        hub.reply(list, "comments-empty")
        hub.failCommands(HubFailure.unreachable("down"))
        let comments = model(hub)
        comments.open(spot(deal))
        comments.draft = "Find out who owns partners there before the call."
        await comments.send()
        hub.replyToCommands("result-comment-create")
        await comments.send()
        guard hub.sentKeys.count == 2 else { Issue.record("two sends, got \(hub.sentKeys)"); return }
        #expect(hub.sentKeys[1] == hub.sentKeys[0])
        comments.open(spot(deal))
        comments.draft = "Find out who owns partners there before the call."
        hub.failCommands(HubFailure.unreachable("down"))
        await comments.send()
        guard hub.sentKeys.count == 3 else { Issue.record("three sends, got \(hub.sentKeys)"); return }
        #expect(hub.sentKeys[2] != hub.sentKeys[0], "the same words sent after the first went through are a new comment")
    }

    // MARK: 2. The To menu and the To chip

    @Test func theToMenuOffersTheManagerAndLanesAndNeverAnAgentsOwnId() throws {
        let recipients = CommentAnchors.recipients(partnerships)
        let laneIds = Set(partnerships.lanes.map(\.id.rawValue))
        #expect(recipients.first?.id.rawValue == "manager")
        for recipient in recipients.dropFirst() {
            #expect(laneIds.contains(recipient.id.rawValue), "\(recipient.name) is offered as \(recipient.id.rawValue), not a lane the hub knows")
        }
        let callPrep = try #require(recipients.first { $0.name == "Call prep" })
        #expect(callPrep.id.rawValue == "partner-calls", "the agent working on that lane, named by the lane")
        #expect(recipients.contains { $0.name == "Sender" })
        #expect(Set(recipients.map(\.id)).count == recipients.count)
    }

    @Test func choosingAnAgentSendsItsLaneAsTheRecipient() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-empty")
        hub.replyToCommands("result-comment-section")
        let comments = model(hub)
        comments.open(spot("section.funnel"))
        let sender = try #require(comments.recipients.first { $0.name == "Sender" })
        comments.choose(sender)
        comments.draft = "Why is booking below plan?"
        await comments.send()
        let sent = try #require(hub.sent.last?["recipientId"] as? String)
        #expect(Set(partnerships.lanes.map(\.id.rawValue)).contains(sent), "the hub takes a lane id: \(sent)")
    }

    /// The stuck box's first action names no lane (an empty id); the hub's `commentItemSource` takes the first action that has one.
    @Test func theChipNamesTheLaneTheHubPicksForAStuckBox() throws {
        var object = Fixture.json("topic-web")
        var stuck = try #require(object["stuck"] as? [String: Any])
        var actions = try #require(stuck["actions"] as? [[String: Any]])
        actions[0]["laneId"] = ""
        actions[1]["laneId"] = "shipment-filters"
        stuck["actions"] = actions
        object["stuck"] = stuck
        let view = try JSONDecoder().decode(Cockpit.TopicView.self, from: JSONSerialization.data(withJSONObject: object))
        let spots = CommentAnchors.spots(view)
        #expect(spots.first { $0.key == "item.check.check-1" }?.owner?.name == "Reviewer", "the first action with a lane, not the first action")
        #expect(CommentAnchors.wordSpots(view).first?.owner?.name == "Reviewer")
    }

    // MARK: 3. Full Keyboard Access

    @Test func aControlThatHasTheKeyboardKeepsTabSpaceAndReturn() async {
        let hub = MockHub.gtm()
        hub.reply("/topics/partnerships", "topic-partnerships")
        hub.reply(list, "comments-empty")
        let model = appModel(hub)
        await model.start()
        model.navigate(to: .topic("partnerships"))
        await model.loadCurrentPage()
        model.comments.toggle(byKey: true, firstInView: "section.deals")
        #expect(model.comments.on)
        let keyed = model.comments.keyed
        #expect(!CommentKeys.handle(key(48, "\t"), model, controlHasKeyboard: { true }), "Tab is the control's")
        #expect(!CommentKeys.handle(key(49, " "), model, controlHasKeyboard: { true }), "Space is the control's")
        #expect(!CommentKeys.handle(key(36, "\r"), model, controlHasKeyboard: { true }), "Return is the control's")
        #expect(model.comments.keyed == keyed)
        #expect(model.comments.box == nil)
        #expect(CommentKeys.handle(key(48, "\t"), model, controlHasKeyboard: { false }), "with the page's targets holding the keyboard, Tab is the mode's")
        #expect(model.comments.keyed != keyed)
    }

    // MARK: 4. Chat behind the Comments panel

    @Test func theFirstPressOfChatWithTheChatOpenBehindThePanelShowsTheChat() async {
        let hub = MockHub.gtm()
        hub.reply("/topics/partnerships", "topic-partnerships")
        hub.reply(list, "comments-empty")
        let model = appModel(hub)
        await model.start()
        model.navigate(to: .topic("partnerships"))
        await model.loadCurrentPage()
        model.toggleChat()
        #expect(model.chatOpen)
        model.toggleCommentsPanel()
        #expect(model.comments.panelOpen)
        #expect(model.chatOpen, "the chat is open behind the panel")
        model.toggleChat()
        #expect(!model.comments.panelOpen, "the first press brings the chat forward")
        #expect(model.chatOpen, "and does not close it")
        model.toggleChat()
        #expect(!model.chatOpen, "the next press closes it")
    }
}
