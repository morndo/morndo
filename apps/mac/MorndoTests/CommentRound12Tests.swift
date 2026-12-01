// The comment mode, round 12 (the combined review's findings): an answer changes only what it was for, the panel belongs
// to its page, what failed is said where the person looks, a press again after an unreachable hub keeps its key, and the
// smaller things. Made-up data only.

import AppKit
import Foundation
import SwiftUI
import Testing
@testable import Morndo

private func json(_ text: String) -> SessionAPI.JSONValue {
    try! JSONDecoder().decode(SessionAPI.JSONValue.self, from: Data(text.utf8))
}

@MainActor
struct CommentRound12Tests {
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

    // MARK: 1. An answer changes only what it was for

    @Test func aSendsAnswerLeavesABoxOpenedSinceAlone() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-empty")
        hub.replyToCommands("result-comment-create")
        hub.actDelay = .milliseconds(250)
        let comments = model(hub)
        comments.open(spot(deal))
        comments.draft = "Find out who owns partners there before the call."
        let sending = Task { await comments.send() }
        try await Task.sleep(for: .milliseconds(80))
        comments.open(spot("section.funnel"))
        comments.draft = "Why is booking below plan?"
        let requests = comments.fieldRequest
        await sending.value
        #expect(comments.box == .draft(spot("section.funnel"), words: nil), "the box opened since stays: \(String(describing: comments.box))")
        #expect(comments.draft == "Why is booking below plan?", "its words are not erased")
        #expect(comments.keyed == "section.funnel", "the keyboard stays where the person put it")
        #expect(comments.fieldRequest == requests, "the field is not asked to take the keyboard again")
        #expect(comments.openCount == 1, "the sent comment is on the page's list all the same")
    }

    @Test func aRepliesAnswerLeavesABoxOpenedSinceAlone() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        hub.replyToCommands("result-comment-reply")
        hub.actDelay = .milliseconds(250)
        let comments = model(hub)
        await comments.load()
        let thread = try #require(comments.threads.first { CommentAnchors.key(of: $0.target) == deal })
        comments.openThread(thread.id)
        comments.draft = "And when is their budget set?"
        let replying = Task { await comments.reply() }
        try await Task.sleep(for: .milliseconds(80))
        comments.open(spot("section.funnel"))
        comments.draft = "Why is booking below plan?"
        await replying.value
        #expect(comments.draft == "Why is booking below plan?")
        #expect(comments.box == .draft(spot("section.funnel"), words: nil))
    }

    @Test func aResolveAnswerLeavesABoxOpenedSinceOpenAndOffersUndo() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        hub.replyToCommands("result-comment-resolve")
        hub.actDelay = .milliseconds(250)
        let comments = model(hub)
        await comments.load()
        let thread = try #require(comments.threads.first { CommentAnchors.key(of: $0.target) == deal })
        comments.openThread(thread.id)
        let resolving = Task { await comments.resolve() }
        try await Task.sleep(for: .milliseconds(80))
        comments.open(spot("section.funnel"))
        comments.draft = "Why is booking below plan?"
        await resolving.value
        #expect(comments.box == .draft(spot("section.funnel"), words: nil), "the box is not closed by another thread's resolve")
        #expect(comments.draft == "Why is booking below plan?")
        #expect(comments.undo == thread.id, "the note still offers Undo")
    }

    // MARK: 2. The panel belongs to its page

    @Test func thePanelClosesWhenThePageChanges() {
        let comments = model(MockHub())
        comments.togglePanel()
        #expect(comments.panelOpen)
        comments.source = CommentSource(page: .topic(.init(id: "seo")), name: "SEO", spots: [], recipients: [CommentAnchors.manager])
        #expect(!comments.panelOpen, "another topic's page has its own comments")
        comments.togglePanel()
        comments.source = nil
        #expect(!comments.panelOpen, "a page with no comment mode shows no panel")
    }

    @Test func thePanelStaysWhileThePagesOwnWordsChange() {
        let comments = model(MockHub())
        comments.togglePanel()
        var next = comments.source!
        next.name = "Partnerships (renamed)"
        comments.source = next
        #expect(comments.panelOpen, "the same page read again keeps its panel")
    }

    private func appModel(_ hub: MockHub) -> AppModel {
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        return AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
    }

    @Test func thePanelDoesNotFollowThePersonToAnotherPageAndChatShowsTheChat() async {
        let hub = MockHub.gtm()
        hub.reply("/topics/paid", "topic-paid")
        hub.reply("/comments?kind=topic&id=paid", "comments-empty")
        let model = appModel(hub)
        await model.start()
        model.navigate(to: .topic("paid"))
        await model.loadCurrentPage()
        #expect(model.comments.source != nil)
        model.toggleCommentsPanel()
        #expect(model.comments.panelOpen)
        model.navigate(to: .brief)
        #expect(!model.comments.panelOpen, "the brief shows no Comments panel")
        model.navigate(to: .topic("paid"))
        await model.loadCurrentPage()
        model.toggleCommentsPanel()
        #expect(model.comments.panelOpen)
        model.toggleChat()
        #expect(model.chatOpen)
        #expect(!model.comments.panelOpen, "Chat shows the chat, not the Comments panel")
    }

    // MARK: 3. What failed is said where the person looks

    @Test func aRefusedUndoIsSaidOnThePageAndThePageIsReadAgain() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        hub.replyToCommands("result-comment-resolve")
        let comments = model(hub)
        await comments.load()
        let thread = try #require(comments.threads.first { CommentAnchors.key(of: $0.target) == deal })
        comments.openThread(thread.id)
        await comments.resolve()
        #expect(comments.box == nil && comments.undo == thread.id)
        hub.failCommands(HubFailure.http(status: 409, problem: nil))
        let before = hub.reads.filter { $0 == list }.count
        await comments.undoResolve()
        #expect(comments.note != nil, "the box is closed: the page says it")
        #expect(comments.failure == nil)
        #expect(hub.reads.filter { $0 == list }.count == before + 1, "the page's comments are read again, so it shows the hub's state")
        comments.dismissNote()
        #expect(comments.note == nil)
    }

    @Test func aRefusedCommandInAnOpenBoxIsStillSaidInTheBoxAndTheCommentsAreReadAgain() async {
        let hub = MockHub()
        hub.reply(list, "comments-empty")
        hub.failCommands(HubFailure.http(status: 409, problem: nil))
        let comments = model(hub)
        comments.open(spot(deal))
        comments.draft = "Find out who owns partners there before the call."
        await comments.send()
        #expect(comments.failure != nil)
        #expect(comments.note == nil, "said once, where the person is looking")
        #expect(hub.reads.filter { $0 == list }.count == 1, "read again after the refusal")
    }

    @Test func anUndoPressedWhileAReplyIsInFlightIsDoneAfterIt() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        hub.replyToCommands("result-comment-resolve", "result-comment-reply", "result-comment-reopen")
        let comments = model(hub)
        await comments.load()
        let thread = try #require(comments.threads.first { CommentAnchors.key(of: $0.target) == deal })
        comments.openThread(thread.id)
        await comments.resolve()
        #expect(comments.undo == thread.id)
        let words = try #require(comments.threads.first { if case .words = $0.target { true } else { false } })
        comments.openThread(words.id)
        comments.draft = "Which two? Put names on it."
        hub.actDelay = .milliseconds(250)
        let replying = Task { await comments.reply() }
        try await Task.sleep(for: .milliseconds(80))
        let undoing = Task { await comments.undoResolve() }
        await replying.value
        await undoing.value
        let types = hub.sent.compactMap { $0["type"] as? String }
        #expect(types == ["comment.resolve", "comment.reply", "comment.reopen"], "the Undo went out after the reply: \(types)")
        #expect(comments.undo == nil)
    }

    // MARK: 4. Pressing again after "cannot be reached" sends the same key

    @Test func aCommentSentAgainAfterAnUnreachableHubKeepsItsKey() async {
        let hub = MockHub()
        hub.reply(list, "comments-empty")
        hub.failCommands(HubFailure.unreachable("down"))
        let comments = model(hub)
        comments.open(spot(deal))
        comments.draft = "Find out who owns partners there before the call."
        await comments.send()
        await comments.send()
        #expect(hub.sentKeys.count == 2)
        #expect(hub.sentKeys[0] == hub.sentKeys[1], "the same press again is the same key: the hub files it once")
        comments.draft = "Find out who owns partners there, before the call on Friday."
        await comments.send()
        #expect(hub.sentKeys[2] != hub.sentKeys[1], "other words are another comment")
        hub.replyToCommands("result-comment-create")
        await comments.send()
        #expect(hub.sentKeys[3] == hub.sentKeys[2])
    }

    @Test func aReplySentAgainAfterAnUnreachableHubKeepsItsKey() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        hub.failCommands(HubFailure.unreachable("down"))
        let comments = model(hub)
        await comments.load()
        let thread = try #require(comments.threads.first { CommentAnchors.key(of: $0.target) == deal })
        comments.openThread(thread.id)
        comments.draft = "And when is their budget set?"
        await comments.reply()
        await comments.reply()
        #expect(hub.sentKeys.count == 2 && hub.sentKeys[0] == hub.sentKeys[1])
    }

    @Test func aRefusedCommentIsNotInDoubtSoTheNextPressTakesANewKey() async {
        let hub = MockHub()
        hub.reply(list, "comments-empty")
        hub.failCommands(HubFailure.http(status: 409, problem: nil))
        let comments = model(hub)
        comments.open(spot(deal))
        comments.draft = "Find out who owns partners there before the call."
        await comments.send()
        await comments.send()
        #expect(hub.sentKeys[0] != hub.sentKeys[1])
    }

    // MARK: 5. The smaller ones

    @Test func theWordsViewDrawsNewTextWhenTheTextChanged() {
        let view = WordsTextView.make()
        view.frame = NSRect(x: 0, y: 0, width: 600, height: 24)
        let accent = ThemeState.shared.colors.sun, base = ThemeState.shared.colors.bg
        func show(_ text: String) {
            view.show(text: text, font: NSFont.systemFont(ofSize: 14), color: .white, lineSpacing: 0, inset: 0, lights: [], current: nil,
                      mode: false, accent: accent, base: base)
        }
        show("Only Halden is likely.")
        show("Halden signed. Brightmoor follows.")
        #expect(view.string == "Halden signed. Brightmoor follows.")
    }

    @Test func aReadForAnotherPageIsNotDroppedByARunningRead() async throws {
        let hub = MockHub()
        let other = "/comments?kind=topic&id=seo"
        hub.reply(list, "comments-partnerships")
        hub.reply(other, "comments-empty")
        hub.readDelay = .milliseconds(200)
        let comments = model(hub)
        let first = Task { await comments.load() }
        try await Task.sleep(for: .milliseconds(60))
        comments.source = CommentSource(page: .topic(.init(id: "seo")), name: "SEO", spots: [], recipients: [CommentAnchors.manager])
        await comments.load()
        await first.value
        #expect(hub.reads.contains(other), "the page in front is read")
        #expect(comments.threads.isEmpty, "and shows its own comments, not the other page's")
    }

    private func answered(_ hub: MockHub, extraAnswers: Int) {
        hub.reply(list, fixture: "comments-partnerships") { object in
            var items = object["items"] as! [[String: Any]]
            for index in items.indices where (items[index]["messages"] as! [[String: Any]]).count == 4 {
                var messages = items[index]["messages"] as! [[String: Any]]
                for number in 0..<extraAnswers {
                    var more = messages.last!
                    more["id"] = "cm-new-\(number)"
                    messages.append(more)
                }
                items[index]["messages"] = messages
            }
            object["items"] = items
        }
    }

    @Test func anAnswerReadInTheOpenBoxShowsNoNewAnswerDotWhenTheBoxCloses() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        let comments = model(hub)
        await comments.load()
        let thread = try #require(comments.threads.first { CommentAnchors.key(of: $0.target) == deal })
        comments.openThread(thread.id)
        answered(hub, extraAnswers: 1)
        await comments.load()
        comments.closeBox()
        let now = try #require(comments.thread(thread.id))
        #expect(now.messages.count == thread.messages.count + 1)
        #expect(!comments.unread(now), "the person saw it in the box")
    }

    @Test func anAnswerThatCameWhileTheThreadWasClosedStillShowsTheDot() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        let comments = model(hub)
        await comments.load()
        let thread = try #require(comments.threads.first { CommentAnchors.key(of: $0.target) == deal })
        answered(hub, extraAnswers: 1)
        await comments.load()
        #expect(comments.unread(try #require(comments.thread(thread.id))))
    }

    @Test func aHalfWrittenCommentSurvivesAPageChange() {
        let comments = model(MockHub())
        comments.open(spot(deal))
        comments.draft = "Find out who owns partners"
        let seo = CommentSource(page: .topic(.init(id: "seo")), name: "SEO", spots: [spot(deal)], recipients: [CommentAnchors.manager])
        comments.source = seo
        #expect(comments.box == nil)
        comments.open(spot(deal))
        #expect(comments.draft.isEmpty, "another page's box does not start with this page's words")
        comments.source = CommentSource(page: page, name: "Partnerships", spots: CommentAnchors.spots(partnerships),
                                        recipients: CommentAnchors.recipients(partnerships))
        comments.open(spot(deal))
        #expect(comments.draft == "Find out who owns partners", "back on its page the words are where they were left")
    }

    @Test func aControlThatHasTheKeyboardKeepsTabSpaceAndReturn() {
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 200), styleMask: [.titled], backing: .buffered, defer: true)
        let content = NSView(frame: window.contentRect(forFrameRect: window.frame))
        window.contentView = content
        let button = NSButton(title: "Done", target: nil, action: nil)
        let popUp = NSPopUpButton(frame: .zero, pullsDown: true)
        let plain = NSView()
        content.addSubview(button); content.addSubview(popUp); content.addSubview(plain)
        #expect(CommentKeys.controlHasKeyboard(button, in: window), "Done")
        #expect(CommentKeys.controlHasKeyboard(popUp, in: window), "To")
        #expect(!CommentKeys.controlHasKeyboard(nil, in: window))
        #expect(!CommentKeys.controlHasKeyboard(window, in: window))
        #expect(!CommentKeys.controlHasKeyboard(content, in: window), "the page itself is not a control")
        #expect(!CommentKeys.controlHasKeyboard(plain, in: window))
        plain.setAccessibilityRole(.button)
        #expect(CommentKeys.controlHasKeyboard(plain, in: window), "a SwiftUI button is a view that says it is a button")
    }

    // MARK: 6. Words that changed

    private func changedWords(_ hub: MockHub) {
        hub.reply(list, fixture: "comments-partnerships") { object in
            var items = object["items"] as! [[String: Any]]
            items[0]["wordsChanged"] = true
            object["items"] = items
        }
    }

    @Test func aCommentOnWordsThatChangedSaysSoAndQuotesThemAndLightsNothing() async throws {
        let hub = MockHub()
        changedWords(hub)
        let comments = model(hub)
        await comments.load()
        let thread = try #require(comments.threads.first { if case .words = $0.target { true } else { false } })
        #expect(thread.wordsChanged)
        let said = try #require(CommentThreadWords.changedWords(thread))
        #expect(said.says == "The words this comment was made on have changed.")
        #expect(said.quote == "Two more deals need an offer by early January")
        // The same words happen to be in the text now: still not lit, they are not the ones the comment was made on.
        let insight = "Only Halden is likely. Two more deals need an offer by early January."
        #expect(comments.lit(field: "insight", item: "item.chart.forecast", text: insight).isEmpty)
        #expect(comments.threads.filter { CommentThreadWords.changedWords($0) != nil }.count == 1)
    }

    @Test func aCommentOnWordsThatDidNotChangeIsLitAsBefore() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        let comments = model(hub)
        await comments.load()
        let insight = "Only Halden is likely. Two more deals need an offer by early January."
        #expect(comments.lit(field: "insight", item: "item.chart.forecast", text: insight).count == 1)
        #expect(comments.threads.allSatisfy { CommentThreadWords.changedWords($0) == nil })
    }

    // MARK: 7. "Always allow" says everything it grants

    @Test func aSuggestionHoldingSeveralRulesIsNotNamedByItsFirst() {
        let several = json(#"{"type":"addRules","rules":[{"toolName":"Write","ruleContent":"notes/**"},{"toolName":"Bash","ruleContent":"npm test"}],"destination":"session"}"#)
        let said = LaneGrant.short([several])
        #expect(said == "these 2 rules", "got \(String(describing: said))")
        let one = json(#"{"type":"addRules","rules":[{"toolName":"Write","ruleContent":"notes/**"}],"destination":"session"}"#)
        #expect(LaneGrant.short([one]) == "Write notes/**", "a single rule is still named")
        let explained = LaneGrant.explain([several]) ?? ""
        #expect(explained.contains("notes/**") && explained.contains("npm test"), "the list beside the button has all of them")
    }
}
