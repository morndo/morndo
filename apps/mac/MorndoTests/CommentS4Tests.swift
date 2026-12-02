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
        // The comment it made now holds that spot, and opening the spot opens its thread. Once the thread has left the
        // page (resolved elsewhere), the spot takes a new comment again.
        hub.reply(list, "comments-empty")
        await comments.load()
        comments.open(spot(deal))
        comments.draft = "Find out who owns partners there before the call."
        hub.failCommands(HubFailure.unreachable("down"))
        await comments.send()
        guard hub.sentKeys.count == 3 else { Issue.record("three sends, got \(hub.sentKeys)"); return }
        #expect(hub.sentKeys[2] != hub.sentKeys[0], "the same words sent after the first went through are a new comment")
    }

    // MARK: 2. The To menu and the To chip

    @Test func theToMenuOffersTheManagerAndEachLaneAnAgentLeadsNamedByBoth() throws {
        let recipients = CommentAnchors.recipients(partnerships)
        #expect(recipients.map(\.id.rawValue) == ["manager", "outreach-wave-2", "brand-list", "contact-data", "outreach-wave-1"],
                "the Manager, then every lane an agent leads, in the page's order: \(recipients.map(\.id.rawValue))")
        let senders = recipients.filter { $0.name.hasPrefix("Sender") }
        #expect(senders.count == 2, "an agent who leads two lanes can be picked for either")
        #expect(Set(senders.map(\.name)).count == 2, "told apart by their lanes: \(senders.map(\.name))")
        #expect(senders.contains { $0.name.contains("wave 1") } && senders.contains { $0.name.contains("wave 2") })
        #expect(Set(recipients.map(\.id)).count == recipients.count)
    }

    /// The hub refuses an override on a terminal (pty) lane, whose lead is the person, and a conflicted lane, which the
    /// topic does not list; a lane a person leads is never offered, even when the plan shows an agent working on it.
    @Test func theToMenuLeavesOutALaneAPersonLeadsEvenWithAnAgentInItsPlan() throws {
        let recipients = CommentAnchors.recipients(partnerships)
        let ids = Set(recipients.map(\.id.rawValue))
        for lane in ["partner-calls", "halden-offer", "partner-stack", "partner-strategy"] {
            #expect(!ids.contains(lane), "\(lane) is led by a person: the hub may refuse it")
        }
        #expect(!recipients.contains { $0.name == "Call prep" })
    }

    @Test func choosingAnAgentSendsItsLaneAsTheRecipient() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-empty")
        hub.replyToCommands("result-comment-section")
        let comments = model(hub)
        comments.open(spot("section.funnel"))
        let sender = try #require(comments.recipients.first { $0.name.hasPrefix("Sender") }, "the menu names an agent with its lane")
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

    /// A resolve in doubt, the opposite command, then the first again: the key of the first is not the second's.
    @Test func aResolveInDoubtDoesNotKeepItsKeyAfterAReopenRan() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        hub.failCommands(HubFailure.unreachable("down"))
        let comments = model(hub)
        await comments.load()
        let deal = try #require(comments.threads.first { CommentAnchors.key(of: $0.target) == self.deal })
        comments.openThread(deal.id)
        await comments.resolve()
        guard hub.sentKeys.count == 1 else { Issue.record("one send, got \(hub.sentKeys)"); return }
        // The hub did it after all: the page shows the thread resolved.
        hub.reply(list, fixture: "comments-partnerships") { object in
            var items = object["items"] as! [[String: Any]]
            items[1]["state"] = "resolved"
            object["items"] = items
        }
        await comments.load()
        comments.openThread(deal.id)
        hub.replyToCommands("result-comment-reopen")
        await comments.reopen()
        #expect(comments.threads.first { $0.id == deal.id }?.state == .open)
        hub.failCommands(HubFailure.unreachable("down"))
        await comments.resolve()
        guard hub.sentKeys.count == 3 else { Issue.record("three sends, got \(hub.sentKeys)"); return }
        #expect(hub.sentKeys[2] != hub.sentKeys[0], "the person pressed Resolve again after a Reopen: a new command, not the first one's key: \(hub.sentKeys)")
    }

    @Test func aResolveInDoubtPressedAgainWithNothingBetweenKeepsItsKey() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        hub.failCommands(HubFailure.unreachable("down"))
        let comments = model(hub)
        await comments.load()
        let deal = try #require(comments.threads.first { CommentAnchors.key(of: $0.target) == self.deal })
        comments.openThread(deal.id)
        await comments.resolve()
        await comments.resolve()
        guard hub.sentKeys.count == 2 else { Issue.record("two sends, got \(hub.sentKeys)"); return }
        #expect(hub.sentKeys[1] == hub.sentKeys[0], "the same failed command again is the same key")
    }

    // MARK: The hub's notice

    private func thread(withLast message: [String: Any]) throws -> Cockpit.CommentView {
        var object = Fixture.json("comments-partnerships")
        var items = object["items"] as! [[String: Any]]
        var messages = items[1]["messages"] as! [[String: Any]]
        var next = messages.last!
        next["id"] = "cm-\(messages.count)"
        for (key, value) in message { next[key] = value }
        messages.append(next)
        items[1]["messages"] = messages
        object["items"] = items
        let data = try JSONSerialization.data(withJSONObject: (object["items"] as! [[String: Any]])[1])
        return try JSONDecoder().decode(Cockpit.CommentView.self, from: data)
    }

    private var hubNotice: [String: Any] {
        var author = (Fixture.json("comments-partnerships")["items"] as! [[String: Any]])[1]["recipient"] as! [String: Any]
        author["id"] = "hub"
        author["name"] = "Hub"
        author["shortName"] = "Hub"
        author["kind"] = "agent"
        return ["author": author, "system": true, "text": "This comment was not delivered to Call prep: the hub could not reach them within a day and has stopped trying. Send it again if it still matters."]
    }

    @Test func aSystemMessageIsANoticeNotAnAnswer() throws {
        let noticed = try thread(withLast: hubNotice)
        #expect(noticed.messages.last?.system == true)
        #expect(CommentThreadWords.state(noticed) == .notice, "not \"Answered by Hub\": \(CommentThreadWords.state(noticed))")
        #expect(CommentThreadWords.line(noticed) == "Notice \u{B7} 5 messages", "\(CommentThreadWords.line(noticed))")
        let answered = try thread(withLast: ["text": "Offer first."])
        #expect(CommentThreadWords.state(answered) == .answered(by: "Call prep"), "an agent's own message is still an answer")
    }

    @Test func aNoticeIsNotUnread() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        let comments = model(hub)
        await comments.load()
        let noticed = try thread(withLast: hubNotice)
        #expect(comments.unread(noticed) == false, "a notice is not a new answer")
        let answered = try thread(withLast: ["text": "Offer first."])
        #expect(comments.unread(answered), "control: a new answer from an agent is")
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

    /// The mode's keys read SwiftUI's focus as the focused view reports it (`CommentFocusReader` sets `keyboardIn`): a
    /// SwiftUI control that keyboard navigation gave the keyboard is not the window's first responder, and the
    /// accessibility focus does not name it (probe, round 04).
    @Test func aControlOfTheBoxTheBarOrThePanelThatSwiftUIFocusedKeepsTabSpaceAndReturn() async {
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
        for surface in [CommentSurface.box, .bar, .panel] {
            model.comments.keyboardIn = surface
            #expect(!CommentKeys.handle(key(48, "\t"), model), "Tab is the \(surface)'s control's")
            #expect(!CommentKeys.handle(key(49, " "), model), "Space is the \(surface)'s control's")
            #expect(!CommentKeys.handle(key(36, "\r"), model), "Return is the \(surface)'s control's")
        }
        #expect(model.comments.keyed == keyed)
        #expect(model.comments.box == nil)
        model.comments.keyboardIn = nil
        #expect(CommentKeys.handle(key(48, "\t"), model), "with the page's targets holding the keyboard, Tab is the mode's")
        #expect(model.comments.keyed != keyed)
    }

    /// The mode's own Tab walks every comment target on the page and comes round, through the keys' default path. While
    /// no control of the box, the bar or the panel holds SwiftUI's focus (`keyboardIn` nil, as it always is with keyboard
    /// navigation off: buttons take no focus then), the keys are the mode's, so the walk is the same with keyboard
    /// navigation on or off.
    @Test func theModesTabWalksEveryTargetOnThePageAndComesRound() async {
        let hub = MockHub.gtm()
        hub.reply("/topics/partnerships", "topic-partnerships")
        hub.reply(list, "comments-empty")
        let model = appModel(hub)
        await model.start()
        model.navigate(to: .topic("partnerships"))
        await model.loadCurrentPage()
        model.comments.toggle(byKey: true)
        #expect(model.comments.keyboardIn == nil)
        let spots = model.comments.source?.spots.map(\.key) ?? []
        #expect(spots.count > 8, "the page's targets: \(spots)")
        var walked: [String] = []
        for _ in 0..<spots.count {
            #expect(CommentKeys.handle(key(48, "\t"), model), "Tab is the mode's")
            walked.append(model.comments.keyed ?? "nil")
        }
        #expect(walked == Array(spots.dropFirst()) + spots.prefix(1), "Tab goes from target to target and comes round (got \(walked))")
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
