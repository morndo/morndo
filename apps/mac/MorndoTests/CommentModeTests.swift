// The comment mode (comments, slice 2): what a page lets the person comment on, named as the hub names it; words found
// again after their text changed; the one target badge and where it may stand; a thread from the box to Resolve and
// Undo. The comments are the stand-in's own (made-up demo records), captured from it.

import AppKit
import CoreGraphics
import Foundation
import SwiftUI
import Testing
@testable import Morndo

private func json(_ value: some Encodable) -> String {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    return String(decoding: try! encoder.encode(value), as: UTF8.self)
}

// MARK: - The anchors

/// A topic's page and a project's page offer what the hub can find again: each item by its kind and the id the hub names
/// it by, each section by its id and heading, in the order the page shows them.
struct CommentAnchorTests {
    let partnerships = Fixture.decode(Cockpit.TopicView.self, "topic-partnerships")
    let web = Fixture.decode(Cockpit.TopicView.self, "topic-web")

    @Test func aGoalTopicOffersItsChartItsDealsAndItsSectionsInPageOrder() {
        let spots = CommentAnchors.spots(partnerships)
        #expect(spots.map(\.key) == [
            "section.chart", "item.chart.forecast",
            "section.deals", "item.deal.Halden Freight Network", "item.deal.Brightmoor Retail", "item.deal.Northvale or Corvane",
            "section.needs", "section.funnel", "section.guardrails",
        ])
        #expect(spots.map(\.type) == ["Section", "Chart", "Section", "Deal", "Deal", "Deal", "Section", "Section", "Section"])
        #expect(spots.first { $0.key == "section.chart" }?.name == "Forecast vs goal")
        #expect(spots.first { $0.key == "section.needs" }?.name == "Needs you")
    }

    @Test func aDealIsNamedByItsNameSoTwoDealsOfOneLaneStayApart() throws {
        let spots = CommentAnchors.spots(partnerships)
        let brightmoor = try #require(spots.first { $0.key == "item.deal.Brightmoor Retail" })
        #expect(json(brightmoor.target) == #"{"item":{"id":"Brightmoor Retail","kind":"deal","label":"Brightmoor Retail"},"kind":"item"}"#)
        let northvale = try #require(spots.first { $0.key == "item.deal.Northvale or Corvane" })
        #expect(brightmoor.target != northvale.target, "both deals run in partner-calls")
        let section = try #require(spots.first { $0.key == "section.funnel" })
        #expect(json(section.target) == #"{"kind":"section","label":"Funnel","sectionId":"funnel"}"#)
        let chart = try #require(spots.first { $0.key == "item.chart.forecast" })
        #expect(json(chart.target) == #"{"item":{"id":"forecast","kind":"chart","label":"Forecast vs goal"},"kind":"item"}"#)
    }

    @Test func aProjectOffersItsStuckBoxItsChecksAndItsTasks() {
        let spots = CommentAnchors.spots(web)
        #expect(spots.map(\.key) == [
            "section.stuck", "item.check.check-1", "item.check.check-2", "item.check.check-3", "item.check.check-4", "item.check.check-5",
            "section.crew",
            "item.lane.red-main", "item.lane.new-sign-in", "item.lane.shipment-filters", "item.lane.upgrade-node-24", "item.lane.dependency-updates",
            "section.tasks",
            "item.task.red-main", "item.task.new-sign-in", "item.task.shipment-filters", "item.task.upgrade-node-24", "item.task.dependency-updates",
        ])
        #expect(spots.first { $0.key == "section.stuck" }?.name == "Main is red and needs your call")
        #expect(spots.first { $0.key == "item.check.check-5" }?.name == "Sign-in, end to end")
        #expect(spots.first { $0.key == "item.task.shipment-filters" }?.name == "Shipment filters")
        #expect(spots.first { $0.key == "section.crew" }?.name == "Lanes")
    }

    /// The item's owner answers unless the person picks another: the agent that works on the item's lane (its lead, or,
    /// where a person leads, the agent the page shows working on it), else the Manager.
    @Test func whoAnAnswerComesFromByDefault() {
        let gtm = CommentAnchors.spots(partnerships)
        #expect(gtm.first { $0.key == "item.deal.Brightmoor Retail" }?.owner?.name == "Call prep", "a person leads partner-calls; Call prep works on it")
        #expect(gtm.first { $0.key == "item.deal.Brightmoor Retail" }?.owner?.id.rawValue == "call-prep")
        #expect(gtm.first { $0.key == "item.deal.Halden Freight Network" }?.owner == nil, "no agent works on halden-offer: the Manager")
        #expect(gtm.first { $0.key == "item.chart.forecast" }?.owner == nil, "the chart is the Manager's")
        #expect(gtm.first { $0.key == "section.funnel" }?.owner == nil)
        let dev = CommentAnchors.spots(web)
        #expect(dev.first { $0.key == "item.check.check-5" }?.owner?.name == "Builder", "the stuck lane's agent")
        #expect(dev.first { $0.key == "item.task.shipment-filters" }?.owner?.name == "Reviewer")
        #expect(dev.first { $0.key == "item.task.shipment-filters" }?.owner?.id.rawValue == "reviewer")
        #expect(CommentAnchors.recipients(partnerships).map(\.name).first == "Manager", "the Manager first in the To menu")
        #expect(CommentAnchors.recipients(partnerships).allSatisfy { $0.kind == .agent }, "only agents answer")
        #expect(CommentAnchors.recipients(partnerships).map(\.name).contains { $0.hasPrefix("Sender \u{B7} ") }, "an agent named with its lane")
    }

    @Test func aCommentFindsItsSpotAgain() throws {
        let comments = Fixture.decode(Cockpit.CommentsView.self, "comments-partnerships")
        #expect(comments.items.map { CommentAnchors.key(of: $0.target) } == ["item.chart.forecast", "item.deal.Brightmoor Retail", "section.funnel"])
        #expect(CommentAnchors.page(.topic("partnerships")) == .topic(.init(id: "partnerships")))
        #expect(CommentAnchors.page(.brief) == nil, "the pages without the mode yet")
        #expect(CommentAnchors.query(.topic(.init(id: "partnerships"))) == "/comments?kind=topic&id=partnerships")
    }
}

// MARK: - Words

/// Words are kept by where they sit in the field (UTF-16, as the contract counts) and what they say; after an edit they
/// are found again by what they say, nearest to where they were, or not at all.
struct CommentWordsTests {
    let insight = "Only Halden is likely. Two more deals need an offer by early January."
    let item = Cockpit.CommentItem(kind: .chart, id: "forecast", label: "Forecast vs goal")

    @Test func aSelectionBecomesTheWordsAndWhereTheySit() throws {
        let words = try #require(CommentAnchors.words(item: item, field: "insight", text: insight,
                                                       selection: NSRange(location: 23, length: 45)))
        #expect(words == Cockpit.CommentWords(end: 68, field: "insight", quote: "Two more deals need an offer by early January", start: 23))
    }

    @Test func spacesAtTheEdgesOfASelectionAreLeftOut() throws {
        let words = try #require(CommentAnchors.words(item: item, field: "insight", text: insight,
                                                       selection: NSRange(location: 22, length: 46)))
        #expect(words.quote == "Two more deals need an offer by early January")
        #expect((words.start, words.end) == (23, 68))
        #expect(CommentAnchors.words(item: item, field: "insight", text: insight, selection: NSRange(location: 22, length: 1)) == nil, "only a space")
        #expect(CommentAnchors.words(item: item, field: "insight", text: insight, selection: NSRange(location: 90, length: 4)) == nil, "outside the text")
    }

    @Test func offsetsCountUTF16AsTheContractDoes() throws {
        let text = "Caf\u{E9} \u{2615}\u{FE0F} then the r\u{E9}sum\u{E9} line"
        let range = (text as NSString).range(of: "the r\u{E9}sum\u{E9}")
        let words = try #require(CommentAnchors.words(item: item, field: "insight", text: text, selection: range))
        #expect(words.start == UInt32(range.location))
        #expect(words.end == UInt32(range.location + range.length))
        #expect(CommentAnchors.locate(words, in: text) == range)
    }

    @Test func unchangedWordsAreWhereTheyWere() {
        let words = Cockpit.CommentWords(end: 68, field: "insight", quote: "Two more deals need an offer by early January", start: 23)
        #expect(CommentAnchors.locate(words, in: insight) == NSRange(location: 23, length: 45))
    }

    @Test func wordsAreFoundAgainAfterTheTextAroundThemChanged() {
        let words = Cockpit.CommentWords(end: 68, field: "insight", quote: "Two more deals need an offer by early January", start: 23)
        let edited = "Halden is likely now. Brightmoor is close. Two more deals need an offer by early January."
        let found = CommentAnchors.locate(words, in: edited)
        #expect(found == (edited as NSString).range(of: "Two more deals need an offer by early January"))
    }

    @Test func ofTwoPlacesWithTheSameWordsTheNearestIsTaken() {
        let words = Cockpit.CommentWords(end: 58, field: "insight", quote: "an offer", start: 50)
        let edited = "An offer for Halden; then an offer for Brightmoor and an offer for Northvale."
        let near = CommentAnchors.locate(words, in: edited)
        #expect(near == NSRange(location: 54, length: 8), "the one nearest the old start, not the first")
    }

    @Test func wordsThatAreGoneAreNotLitAnywhere() {
        let words = Cockpit.CommentWords(end: 68, field: "insight", quote: "Two more deals need an offer by early January", start: 23)
        #expect(CommentAnchors.locate(words, in: "Halden signed. Brightmoor follows in February.") == nil)
        #expect(CommentAnchors.locate(words, in: "") == nil)
    }
}

// MARK: - The badge

/// One badge at a time, for what the pointer or the keyboard is on, whichever moved last; inside what shows of the page
/// and clear of every section's pill, at the smallest window too.
struct CommentBadgeTests {
    @Test func onlyOneTargetIsNamedAtATime() {
        #expect(CommentBadge.named(pointed: "item.deal.a", keyed: "item.deal.b", last: .pointer) == "item.deal.a")
        #expect(CommentBadge.named(pointed: "item.deal.a", keyed: "item.deal.b", last: .keyboard) == "item.deal.b")
        #expect(CommentBadge.named(pointed: nil, keyed: "item.deal.b", last: .pointer) == nil, "the pointer is over nothing: no target is named, the one a click left the keyboard on is not the pointer's")
        #expect(CommentBadge.named(pointed: nil, keyed: "item.deal.b", last: .keyboard) == "item.deal.b", "the keyboard's target while the keyboard moved last")
        #expect(CommentBadge.named(pointed: "item.deal.a", keyed: nil, last: .keyboard) == "item.deal.a")
        #expect(CommentBadge.named(pointed: nil, keyed: nil, last: .pointer) == nil)
    }

    @Test func theTargetUnderThePointerIsTheInnermostWhateverOrderThePageReportedItIn() {
        let spots = CommentAnchors.spots(Fixture.decode(Cockpit.TopicView.self, "topic-partnerships"))
        let frames = [
            "spot.section.chart": CGRect(x: 0, y: 0, width: 908, height: 265),
            "spot.item.chart.forecast": CGRect(x: 0, y: 70, width: 908, height: 195),
            "spot.section.deals": CGRect(x: 0, y: 300, width: 495, height: 213),
            "spot.item.deal.Brightmoor Retail": CGRect(x: 0, y: 416, width: 495, height: 48),
        ]
        #expect(CommentBadge.target(at: CGPoint(x: 200, y: 440), spots: spots, frames: frames) == "item.deal.Brightmoor Retail",
                "a deal, not the section around it")
        #expect(CommentBadge.target(at: CGPoint(x: 200, y: 440), spots: spots.reversed(), frames: frames) == "item.deal.Brightmoor Retail")
        #expect(CommentBadge.target(at: CGPoint(x: 200, y: 330), spots: spots, frames: frames) == "section.deals", "the section's heading")
        #expect(CommentBadge.target(at: CGPoint(x: 200, y: 100), spots: spots, frames: frames) == "item.chart.forecast")
        #expect(CommentBadge.target(at: CGPoint(x: 700, y: 440), spots: spots, frames: frames) == nil, "beside the deals: no target")
    }

    private let size = CGSize(width: 44, height: 19)

    @Test func theBadgeStandsOnTheRingsTopEdgeAtTheLeft() {
        let ring = CGRect(x: 100, y: 300, width: 500, height: 60)
        let visible = CGRect(x: 0, y: 0, width: 900, height: 700)
        let badge = CommentBadge.place(ring: ring, size: size, visible: visible, avoiding: [])
        #expect(badge.minX == ring.minX + CommentBadge.inset)
        #expect(badge.midY == ring.minY, "straddling the ring's top edge")
    }

    @Test func atTheTopOfWhatShowsItGoesUnderTheRingsEdgeInsteadOfOutOfTheWindow() {
        let visible = CGRect(x: 0, y: 400, width: 900, height: 500)
        let ring = CGRect(x: 100, y: 402, width: 500, height: 60)
        let badge = CommentBadge.place(ring: ring, size: size, visible: visible, avoiding: [])
        #expect(visible.insetBy(dx: 2, dy: 2).contains(badge))
        let higher = CommentBadge.place(ring: CGRect(x: 100, y: 300, width: 500, height: 300), size: size, visible: visible, avoiding: [])
        #expect(visible.contains(higher), "a ring that starts above what shows keeps its badge in view")
    }

    @Test func atTheRightEdgeAndOnANarrowWindowItStaysInside() {
        let visible = CGRect(x: 0, y: 0, width: 560, height: 480)
        let badge = CommentBadge.place(ring: CGRect(x: 540, y: 200, width: 40, height: 30), size: size, visible: visible, avoiding: [])
        #expect(visible.contains(badge))
        let wide = CommentBadge.place(ring: CGRect(x: -20, y: 200, width: 700, height: 30), size: CGSize(width: 120, height: 19), visible: visible, avoiding: [])
        #expect(visible.contains(wide))
    }

    @Test func itNeverStandsUnderASectionsPill() {
        let visible = CGRect(x: 0, y: 0, width: 900, height: 700)
        let ring = CGRect(x: 100, y: 300, width: 500, height: 60)
        let pill = CGRect(x: 90, y: 270, width: 190, height: 26)
        let badge = CommentBadge.place(ring: ring, size: size, visible: visible, avoiding: [pill])
        #expect(!badge.intersects(pill))
        #expect(visible.contains(badge))
        // Pills above and below and a small window: still clear, still inside.
        let small = CGRect(x: 0, y: 0, width: 560, height: 480)
        let tight = CommentBadge.place(ring: CGRect(x: 10, y: 100, width: 300, height: 40), size: size, visible: small,
                                       avoiding: [CGRect(x: 0, y: 80, width: 200, height: 26), CGRect(x: 0, y: 134, width: 200, height: 26)])
        #expect(small.contains(tight))
        #expect(![CGRect(x: 0, y: 80, width: 200, height: 26), CGRect(x: 0, y: 134, width: 200, height: 26)].contains { $0.intersects(tight) })
    }

    @Test func theBoxOpensUnderItsItemOrAboveWhenThereIsNoRoom() {
        let visible = CGRect(x: 0, y: 0, width: 900, height: 700)
        let below = CommentBoxPlacement.place(anchor: CGRect(x: 100, y: 100, width: 500, height: 40), size: CGSize(width: 344, height: 300), visible: visible)
        #expect(below.minY > 140 && below.minX == 100)
        let above = CommentBoxPlacement.place(anchor: CGRect(x: 100, y: 600, width: 500, height: 40), size: CGSize(width: 344, height: 300), visible: visible)
        #expect(above.maxY < 600)
        let narrow = CommentBoxPlacement.place(anchor: CGRect(x: 400, y: 100, width: 150, height: 40), size: CGSize(width: 344, height: 300),
                                              visible: CGRect(x: 0, y: 0, width: 560, height: 700))
        #expect(narrow.maxX <= 560 - CommentBoxPlacement.margin)
        #expect(narrow.minX >= CommentBoxPlacement.margin)
    }
}

// MARK: - Keyboard scroll

/// Where the page scrolls to when Tab lands on a target that is not in view.
struct CommentScrollTests {
    private let shown = CGRect(x: 0, y: 100, width: 600, height: 400)

    @Test func aTargetInViewDoesNotScrollThePage() {
        #expect(CommentScroll.offset(toShow: CGRect(x: 0, y: 200, width: 500, height: 100), in: shown) == nil)
        #expect(CommentScroll.offset(toShow: CGRect(x: 0, y: 120, width: 500, height: 100), in: shown) == nil, "its badge has room above it")
    }

    @Test func aTargetBelowComesUpToTheFootOfWhatShows() {
        let y = CommentScroll.offset(toShow: CGRect(x: 0, y: 520, width: 500, height: 150), in: shown)
        #expect(y == 520 + 150 + CommentScroll.margin - 400)
    }

    @Test func aTargetAboveComesDownToTheTopOfWhatShows() {
        #expect(CommentScroll.offset(toShow: CGRect(x: 0, y: 40, width: 500, height: 100), in: shown) == 40 - CommentScroll.margin)
        #expect(CommentScroll.offset(toShow: CGRect(x: 0, y: 5, width: 500, height: 100), in: shown) == 0, "never above the page's top")
    }

    @Test func aTargetTallerThanWhatShowsIsShownFromItsTopWhereItsBadgeStands() {
        #expect(CommentScroll.offset(toShow: CGRect(x: 0, y: 700, width: 500, height: 900), in: shown) == 700 - CommentScroll.margin)
    }

    @Test func beforeThePageHasReportedWhatShowsNothingScrolls() {
        #expect(CommentScroll.offset(toShow: CGRect(x: 0, y: 700, width: 500, height: 90), in: .zero) == nil)
    }
}

// MARK: - The mode and a thread

@MainActor
struct CommentModelTests {
    private let partnerships = Fixture.decode(Cockpit.TopicView.self, "topic-partnerships")
    private let page = Cockpit.CommentPage.topic(.init(id: "partnerships"))
    private let list = "/comments?kind=topic&id=partnerships"

    private func model(_ hub: MockHub) -> CommentModel {
        let model = CommentModel(hub: hub)
        model.source = CommentSource(page: page, name: "Partnerships", spots: CommentAnchors.spots(partnerships),
                                     recipients: CommentAnchors.recipients(partnerships))
        return model
    }

    private func spot(_ key: String) -> CommentSpot { CommentAnchors.spots(partnerships).first { $0.key == key }! }

    @Test func theModeGoesOnAndOffAndEscapeClosesTheBoxBeforeItLeaves() {
        let comments = model(MockHub())
        #expect(!comments.on)
        comments.toggle()
        #expect(comments.on)
        comments.open(spot("item.deal.Brightmoor Retail"))
        #expect(comments.box == .draft(spot("item.deal.Brightmoor Retail"), words: nil))
        #expect(comments.escape(), "Escape closes the box first")
        #expect(comments.box == nil && comments.on)
        #expect(comments.keyed == "item.deal.Brightmoor Retail", "the keyboard is back on its item")
        #expect(comments.escape(), "then leaves the mode")
        #expect(!comments.on)
        #expect(!comments.escape(), "nothing left to close")
    }

    @Test func cOnAPageWithNothingToCommentOnDoesNothing() {
        let comments = CommentModel(hub: MockHub())
        comments.source = CommentSource(page: page, name: "Empty", spots: [], recipients: [CommentAnchors.manager])
        comments.toggle(byKey: true, firstInView: nil)
        #expect(!comments.on, "no mode on a page with no targets")
        #expect(comments.keyed == nil)
        let other = model(MockHub())
        other.toggle(byKey: true, firstInView: "section.deals")
        #expect(other.on, "everywhere else C works")
        other.toggle(byKey: true, firstInView: nil)
        #expect(!other.on, "and turns the mode off again")
    }

    @Test func theKeyboardLandsOnTheFirstThingInViewAndTabGoesFromItemToItem() {
        let comments = model(MockHub())
        comments.toggle(byKey: true, firstInView: "section.deals")
        #expect(comments.keyed == "section.deals")
        #expect(comments.lastInput == .keyboard)
        comments.moveKey(1)
        #expect(comments.keyed == "item.deal.Halden Freight Network")
        comments.moveKey(-1)
        comments.moveKey(-1)
        #expect(comments.keyed == "item.chart.forecast")
        comments.point(at: "section.funnel")
        #expect(comments.lastInput == .pointer)
        #expect(CommentBadge.named(pointed: comments.pointed, keyed: comments.keyed, last: comments.lastInput) == "section.funnel")
        comments.openKeyed()
        #expect(comments.box == .draft(spot("item.chart.forecast"), words: nil))
    }

    /// The owner's rule for rings: only the pointed or the focused target is ringed; a target with a comment keeps its
    /// mark (its count or its margin marker), not a ring. The box's own target is ringed while the box is open, but words
    /// are lit in their text, not ringed as their item.
    @Test func onlyTheTargetUnderThePointerOrTheKeyboardIsRinged() {
        let comments = model(MockHub())
        comments.toggle()
        comments.open(spot("item.deal.Brightmoor Retail"))
        #expect(comments.boxRing == "item.deal.Brightmoor Retail", "its box is open: its ring stays")
        #expect(comments.ringedKeys.isEmpty)
        comments.closeBox()
        #expect(comments.ringedKeys.isEmpty, "the box is closed and the pointer is elsewhere: no ring, though a click left the keyboard on the deal (got \(comments.ringedKeys))")
        comments.point(at: "item.deal.Halden Freight Network")
        #expect(comments.ringedKeys == ["item.deal.Halden Freight Network"])
        comments.pointerLeft("item.deal.Halden Freight Network")
        #expect(comments.ringedKeys.isEmpty)
        comments.moveKey(1)
        #expect(comments.ringedKeys == [comments.keyed!], "the keyboard's target is ringed while the keyboard moved last")
        comments.point(at: "section.funnel")
        #expect(comments.ringedKeys == ["section.funnel"], "one ring, the pointer's, once it moved last (got \(comments.ringedKeys))")
    }

    @Test func wordsInAnItemAreNotRingedAsTheItem() throws {
        let comments = model(MockHub())
        comments.toggle()
        let goal = try #require(partnerships.goal)
        let text = goal.insight
        let range = (text as NSString).range(of: "Two more deals need an offer by early January")
        comments.select(item: CommentAnchors.chartItem(goal), field: CommentAnchors.chartWords, text: text, range: range)
        comments.commentOnSelection()
        #expect(comments.boxWords != nil)
        #expect(comments.boxRing == nil, "the words are lit, the chart is not ringed (got \(String(describing: comments.boxRing)))")
        comments.open(spot("section.chart"))
        #expect(comments.boxRing == "section.chart", "a section's box rings the section")
    }

    @Test func theTargetUnderThePointerStaysNamedWhateverOrderTheHoversArriveIn() {
        let comments = model(MockHub())
        comments.toggle()
        // From the deals' pill onto a deal: the page says the deal before the pill says the pointer left it.
        comments.point(at: "section.deals")
        comments.point(at: "item.deal.Brightmoor Retail")
        comments.pointerLeft("section.deals")
        #expect(comments.pointed == "item.deal.Brightmoor Retail")
        // From the deal onto the pill: the pill says so before the page says the pointer left the deal.
        comments.point(at: "section.deals")
        comments.pointerLeft("item.deal.Brightmoor Retail")
        #expect(comments.pointed == "section.deals")
        #expect(CommentBadge.named(pointed: comments.pointed, keyed: comments.keyed, last: comments.lastInput) == "section.deals")
        // Off the pill, onto no target.
        comments.pointerLeft("section.deals")
        #expect(comments.pointed == nil)
    }

    @Test func aNewCommentShowsWhoItGoesToAndBecomesItsThread() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-empty", "comments-created")
        hub.replyToCommands("result-comment-create")
        let comments = model(hub)
        await comments.load()
        comments.toggle()
        comments.open(spot("item.deal.Brightmoor Retail"))
        #expect(comments.recipientName == "Call prep", "the agent working on the deal's lane answers, though a person leads it")
        comments.draft = "Find out who owns partners there before the call."
        await comments.send()
        let sent = try #require(hub.sent.last)
        #expect(sent["type"] as? String == "comment.create")
        #expect((sent["page"] as? [String: String]) == ["kind": "topic", "id": "partnerships"])
        #expect(sent["recipientId"] == nil, "the default goes as the hub's own choice")
        let target = try #require(sent["target"] as? [String: Any])
        #expect(target["kind"] as? String == "item")
        #expect((target["item"] as? [String: String])?["id"] == "Brightmoor Retail")
        guard case .thread(let id) = comments.box else { Issue.record("the box is the thread now"); return }
        #expect(comments.thread(id)?.messages.count == 1)
        #expect(comments.draft.isEmpty)
        #expect(CommentThreadWords.state(comments.thread(id)!) == .waiting(for: "Call prep"))
        #expect(comments.openCount == 1)
        #expect(comments.messageCount(for: "item.deal.Brightmoor Retail") == 1)
    }

    @Test func choosingAnotherAgentSendsItAndTheChipSaysSoBeforeSending() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-empty")
        hub.replyToCommands("result-comment-section")
        let comments = model(hub)
        comments.open(spot("section.funnel"))
        let sender = try #require(comments.recipients.first { $0.name.hasPrefix("Sender") })
        comments.choose(sender)
        #expect(comments.recipientName == sender.name, "the chip names the agent and the lane")
        comments.draft = "Why is booking below plan?"
        await comments.send()
        #expect(hub.sent.last?["recipientId"] as? String == sender.id.rawValue, "the hub takes the lane's id")
        #expect(sender.id.rawValue != "sender", "never the agent's own id")
        #expect(comments.recipient == nil, "the next comment starts from its own owner again")
    }

    @Test func aWordsCommentQuotesTheWordsAndKeepsThemLit() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-empty")
        hub.replyToCommands("result-comment-words")
        let comments = model(hub)
        let item = Cockpit.CommentItem(kind: .chart, id: "forecast", label: "Forecast vs goal")
        let insight = try #require(partnerships.goal?.insight)
        comments.select(item: item, field: "insight", text: insight, range: NSRange(location: 23, length: 45))
        #expect(comments.selection == nil, "outside the mode a selection is only a selection")
        comments.toggle()
        comments.select(item: item, field: "insight", text: insight, range: NSRange(location: 23, length: 45))
        #expect(comments.selection != nil, "the bubble offers Comment")
        comments.commentOnSelection()
        guard case .draft(let spot, let words?) = comments.box else { Issue.record("the box quotes the words"); return }
        #expect(spot.key == "item.chart.forecast")
        #expect(words.quote == "Two more deals need an offer by early January")
        comments.draft = "Which two? Put names on it."
        await comments.send()
        let target = try #require(hub.sent.last?["target"] as? [String: Any])
        #expect(target["kind"] as? String == "words")
        #expect((target["words"] as? [String: Any])?["start"] as? Int == 23)
        #expect(comments.lit(field: "insight", item: "item.chart.forecast", text: insight).map(\.range) == [NSRange(location: 23, length: 45)])
    }

    @Test func theAgentsAnswerArrivesFromTheFeedAndAReplyGoesToTheSameThread() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        hub.replyToCommands("result-comment-reply")
        let comments = model(hub)
        await comments.load()
        let deal = try #require(comments.threads.first { CommentAnchors.key(of: $0.target) == "item.deal.Brightmoor Retail" })
        #expect(CommentThreadWords.state(deal) == .answered(by: "Call prep"))
        comments.openThread(deal.id)
        comments.draft = "And when is their budget set?"
        await comments.reply()
        #expect(hub.sent.last?["type"] as? String == "comment.reply")
        #expect(hub.sent.last?["commentId"] as? String == deal.id.rawValue)
        // The feed says the thread changed: the page's comments are read again.
        let before = hub.reads.filter { $0 == list }.count
        await comments.changed(page: page)
        #expect(hub.reads.filter { $0 == list }.count == before + 1)
        await comments.changed(page: .topic(.init(id: "seo")))
        #expect(hub.reads.filter { $0 == list }.count == before + 1, "another page's comment changes nothing here")
    }

    @Test func resolveClosesTheThreadAndOffersUndoWhichReopensIt() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        hub.replyToCommands("result-comment-resolve", "result-comment-reopen")
        let comments = model(hub)
        await comments.load()
        let deal = try #require(comments.threads.first { CommentAnchors.key(of: $0.target) == "item.deal.Brightmoor Retail" })
        comments.openThread(deal.id)
        #expect(comments.canReply)
        comments.draft = "Ask for the sample figures"
        comments.closeBox()
        comments.openThread(deal.id)
        try #require(comments.draft == "Ask for the sample figures")
        await comments.resolve()
        #expect(hub.sent.last?["type"] as? String == "comment.resolve")
        #expect(comments.box == nil, "the thread closes")
        #expect(comments.undo == deal.id, "a note offers Undo")
        await comments.undoResolve()
        #expect(hub.sent.last?["type"] as? String == "comment.reopen")
        #expect(hub.sent.last?["commentId"] as? String == deal.id.rawValue)
        #expect(comments.undo == nil)
        comments.openThread(deal.id)
        #expect(comments.draft == "Ask for the sample figures")
    }

    @Test func aResolvedThreadTakesNoReplyUntilItIsReopened() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        let comments = model(hub)
        await comments.load()
        let funnel = try #require(comments.threads.first { $0.state == .resolved })
        comments.openThread(funnel.id)
        #expect(!comments.canReply)
        #expect(CommentThreadWords.state(funnel) == .resolved)
        #expect(comments.openCount == 2)
        #expect(comments.messageCount(for: "section.funnel") == 0, "a resolved thread's count goes")
        #expect(comments.messageCount(for: "item.deal.Brightmoor Retail") == 4)
    }

    @Test func thePanelListsOpenCommentsFirstAndChoosingOneOpensItWhereItSits() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        let comments = model(hub)
        await comments.load()
        comments.togglePanel()
        #expect(comments.panelOpen)
        #expect(comments.threads.map(\.state) == [.open, .open, .resolved])
        #expect(comments.threads.map { CommentThreadWords.what($0) } == ["Words in Forecast vs goal", "Deal \u{B7} Brightmoor Retail", "Section \u{B7} Funnel"])
        let words = comments.threads[0]
        comments.choose(words.id)
        #expect(comments.box == .thread(words.id))
        #expect(comments.reveal == "item.chart.forecast", "the page scrolls to it")
        #expect(comments.panelOpen, "the panel stays")
    }

    @Test func aRefusedCommentKeepsTheWordsAndSaysWhy() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-empty")
        hub.failCommands(HubFailure.http(status: 409, problem: nil))
        let comments = model(hub)
        comments.open(spot("item.deal.Brightmoor Retail"))
        comments.draft = "Find out who owns partners there before the call."
        await comments.send()
        #expect(comments.draft == "Find out who owns partners there before the call.")
        #expect(comments.failure != nil)
        #expect(comments.box == .draft(spot("item.deal.Brightmoor Retail"), words: nil))
    }
}

// MARK: - What the page reports to the layer

/// What a page reports reaches the comment layer however deep it sits: a section's frame keeps the frames of its items,
/// of its heading, of its pill's room and of its words, and the words' frame keeps the frames of their lit words. (A frame
/// reported with `anchorPreference` replaces what the views inside it reported. On GitHub's runner, 2026-12-01, each
/// section's frame hid everything in it: the layer drew no pill, no item's count and no item's badge, and a double-click
/// on words opened the section's box instead of offering the Comment bubble.)
@MainActor
struct CommentFramesTests {
    private let partnerships = Fixture.decode(Cockpit.TopicView.self, "topic-partnerships")
    private let list = "/comments?kind=topic&id=partnerships"

    /// The page's comments, in the mode.
    private func comments(_ hub: MockHub = MockHub()) -> CommentModel {
        let comments = CommentModel(hub: hub)
        comments.source = CommentSource(page: .topic(.init(id: "partnerships")), name: "Partnerships",
                                        spots: CommentAnchors.spots(partnerships), recipients: CommentAnchors.recipients(partnerships))
        comments.toggle()
        return comments
    }

    /// The chart's section as the topic page builds it: its heading with the line of words, then the chart.
    private func chartSection(_ comments: CommentModel, width: CGFloat = 908) -> some View {
        let goal = partnerships.goal!
        return VStack(alignment: .leading, spacing: 8) {
            PageSectionHead(title: goal.trajectory.title, note: goal.insight, noteSize: Tokens.FontSize.fsMd, noteColor: Palette.text2,
                            comments: comments, section: CommentAnchors.sectionKey("chart"),
                            noteWords: (CommentAnchors.chartItem(goal), CommentAnchors.chartWords))
            Color.clear.frame(height: 200)
                .commentSpot(CommentAnchors.itemKey(.chart, CommentAnchors.chartItem(goal).id), comments)
        }
        .frame(width: width)
        .commentSpot(CommentAnchors.sectionKey("chart"), comments)
    }

    @Test func aSectionKeepsTheFramesOfItsItemsItsHeadingItsPillAndItsWords() {
        let comments = comments()
        let probe = FramesProbe(chartSection(comments))
        #expect(probe.keys.isSuperset(of: ["spot.section.chart", "spot.item.chart.forecast", "head.section.chart", "pill.section.chart",
                                           "words.item.chart.forecast.insight"]),
                "the layer got \(probe.keys.sorted())")
    }

    /// With the Comments panel (or the chat) docked the page keeps its own width rules: the words over the chart wrap in
    /// their column, never narrower than readable, and nothing is drawn over the chart under them. (Round 09: at 656
    /// points the line collapsed into a one-word-wide column over the chart.)
    @Test(arguments: [656.0, 420.0, 300.0]) func theWordsOverTheChartKeepAReadableColumnAndStayAboveTheChart(width: Double) throws {
        let comments = comments()
        let probe = FramesProbe(chartSection(comments, width: width), width: 1000)
        probe.layOut()
        let words = try #require(probe.rects["words.item.chart.forecast.insight"])
        let chart = try #require(probe.rects["spot.item.chart.forecast"])
        #expect(words.width >= 240, "the words are a readable column (got \(words))")
        #expect(words.maxY <= chart.minY + 0.5, "the words end above the chart (words \(words), chart \(chart))")
        let head = try #require(probe.rects["head.section.chart"])
        #expect(head.maxY <= chart.minY + 0.5, "the heading ends above the chart (head \(head), chart \(chart))")
        #expect(words.height <= 130, "a few lines, not one word per line (got \(words))")
    }

    @Test func theWordsKeepTheFramesOfTheirLitWords() async throws {
        let hub = MockHub()
        hub.reply(list, "comments-partnerships")
        let comments = comments(hub)
        await comments.load()
        let words = try #require(comments.threads.first { if case .words = $0.target { true } else { false } })
        let probe = FramesProbe(chartSection(comments))
        // The text view says where the lit words stand after its layout, on the main queue.
        for _ in 0..<40 where !probe.keys.contains("light.\(words.id.rawValue)") {
            try await Task.sleep(for: .milliseconds(25))
            probe.layOut()
        }
        #expect(probe.keys.isSuperset(of: ["words.item.chart.forecast.insight", "light.\(words.id.rawValue)"]), "the layer got \(probe.keys.sorted())")
    }
}

/// A view laid out in a hosting view without a window, read as the comment layer reads what the page reports.
@MainActor
private final class FramesProbe {
    private final class Seen: @unchecked Sendable {
        private let lock = NSLock()
        private var frames: [String: CGRect] = [:]

        var rects: [String: CGRect] { lock.withLock { frames } }
        func record(_ frames: [String: CGRect]) { lock.withLock { self.frames = frames } }
    }

    private let seen = Seen()
    private let host: NSView

    init(_ view: some View, width: CGFloat = 1000) {
        let seen = self.seen
        let host = NSHostingView(rootView: view.overlayPreferenceValue(CommentFrames.self) { anchors in
            GeometryReader { proxy in
                let _ = seen.record(anchors.mapValues { proxy[$0] })
                Color.clear
            }
        })
        host.frame = NSRect(x: 0, y: 0, width: width, height: 700)
        self.host = host
        layOut()
    }

    /// The names of the frames the layer got at the last layout.
    var keys: Set<String> { Set(seen.rects.keys) }

    /// And where they stand.
    var rects: [String: CGRect] { seen.rects }

    func layOut() {
        host.needsLayout = true
        host.layoutSubtreeIfNeeded()
    }
}


// MARK: - The words' text view

/// The text view under a page's words: measuring it must not reflow what it draws, and the words a comment keeps are lit
/// in the workspace colour, not shown as a grey selection.
@MainActor
struct CommentWordsViewTests {
    private let text = "Only Halden is likely. Two more deals need an offer by early January."
    private var words: NSRange { (text as NSString).range(of: "Two more deals need an offer by early January") }
    private var accent: RGBA { ThemeState.shared.colors.sun }
    private var base: RGBA { ThemeState.shared.colors.bg }

    private func view(width: CGFloat = 700) -> WordsTextView {
        let view = WordsTextView.make()
        view.frame = NSRect(x: 0, y: 0, width: width, height: 24)
        view.textContainer?.containerSize = NSSize(width: width, height: .greatestFiniteMagnitude)
        return view
    }

    private func show(_ view: WordsTextView, lights: [CommentLight], current: Cockpit.CommentId? = nil, mode: Bool = true) {
        view.show(text: text, font: NSFont.systemFont(ofSize: 14), color: .white, lineSpacing: 0, inset: 0, lights: lights, current: current,
                  mode: mode, accent: accent, base: base)
    }

    private func lines(_ view: WordsTextView) -> Int {
        guard let layout = view.layoutManager, let container = view.textContainer else { return 0 }
        layout.ensureLayout(for: container)
        var count = 0
        layout.enumerateLineFragments(forGlyphRange: NSRange(location: 0, length: layout.numberOfGlyphs)) { _, _, _, _, _ in count += 1 }
        return count
    }

    private func fill(_ view: WordsTextView, at location: Int) -> NSColor? {
        view.textStorage?.attribute(.backgroundColor, at: location, effectiveRange: nil) as? NSColor
    }

    private func sameColour(_ a: NSColor?, _ b: RGBA) -> Bool {
        guard let a = a?.usingColorSpace(.sRGB), let b = NSColor(Color(b)).usingColorSpace(.sRGB) else { return false }
        return abs(a.redComponent - b.redComponent) < 0.02 && abs(a.greenComponent - b.greenComponent) < 0.02 && abs(a.blueComponent - b.blueComponent) < 0.02
    }

    /// SwiftUI measures a view at several widths (down to none) before it places it at one; those measurements went
    /// through the live text container, which stayed one word wide until the next layout. (Round 09, the panel docked.)
    @Test func measuringTheTextAtOtherWidthsLeavesWhatIsDrawnAsItWas() {
        let view = view()
        show(view, lights: [])
        #expect(lines(view) == 1)
        _ = view.fit(width: 46)
        _ = view.fit(width: 0)
        #expect(lines(view) == 1, "the text is drawn at the view's width, not at the width it was last measured at")
        #expect(view.textContainer?.containerSize.width == 700)
        #expect(view.fit(width: 46).height > view.fit(width: nil).height, "and measuring at a narrow width still says it needs more lines")
    }

    @Test func wordsKeptWithACommentAreLitInTheWorkspaceColourWhateverWasSelected() {
        let view = view()
        show(view, lights: [])
        view.setSelectedRange(words)
        // The Comment bubble pressed: the words are lit for the box being written.
        show(view, lights: [CommentLight(range: words, comment: nil)])
        #expect(view.selectedRange().length == 0, "the selection became the lit words; a grey selection must not sit over them (got \(view.selectedRange()))")
        #expect(sameColour(fill(view, at: words.location), RGBA.mix(base, accent, 0.30)), "lit in the workspace colour")
        // Sent: the thread's words stay lit, and a thread opened over a stray selection takes it too.
        let id = Cockpit.CommentId(rawValue: "c1")
        view.setSelectedRange(NSRange(location: words.location + 4, length: 5))
        show(view, lights: [CommentLight(range: words, comment: id)], current: id)
        #expect(view.selectedRange().length == 0, "a selection left inside the opened thread's words does not stay as a grey block")
        // The box closed: the words stay lit in the workspace colour (the lighter share of a kept comment's).
        show(view, lights: [CommentLight(range: words, comment: id)], current: nil)
        #expect(sameColour(fill(view, at: words.location), RGBA.mix(base, accent, 0.18)), "kept words in the mode are lit in the workspace colour")
    }

    @Test func outsideTheModeASelectionStaysForCopying() {
        let view = view()
        show(view, lights: [], mode: false)
        view.setSelectedRange(words)
        show(view, lights: [CommentLight(range: words, comment: Cockpit.CommentId(rawValue: "c1"))], mode: false)
        #expect(view.selectedRange() == words)
    }
}
