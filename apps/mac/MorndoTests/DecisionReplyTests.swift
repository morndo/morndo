import Foundation
import Testing
@testable import Morndo

/// Replying to a decision (look round 04, rulings 1 to 4): the decide bar's room beside the floating chat, the numbers
/// row's minimum width, and Change something writing the decision's change request (`decision.change`).
@MainActor struct DecisionBarRoomTests {
    /// The page at the 1360-point window with the sidebar (1360 - 236 - 12).
    private let page: CGFloat = 1112

    @Test func withTheChatFloatingTheBarEndsTwelvePointsLeftOfIt() {
        let placement = DecisionLayout.bar(page: page, chatFloating: true)
        #expect(placement.column == 760)
        #expect(placement.trailing == 290, "the mock-up's 846 - 1112 / 2")
        #expect(placement.width == 470)
        #expect(placement.layout == .twoRows, "470 is under the mock-up's 620")
        #expect(!placement.chatAbove)
        let barRight = (page + placement.column) / 2 - placement.trailing
        let chatLeft = page - DecisionLayout.chatInset - DecisionLayout.chatWidth
        #expect(chatLeft - barRight == 12)
    }

    @Test func itIsTheMockupsMarginWhereverTheColumnIsWhole() {
        for width in stride(from: 832, through: 1600, by: 8) {
            let page = CGFloat(width)
            let placement = DecisionLayout.bar(page: page, chatFloating: true)
            #expect(placement.trailing == max(0, min(430, 846 - page / 2)), "page \(width)")
        }
    }

    @Test func withTheChatClosedOrKeptAsASidebarTheBarIsTheWholeColumn() {
        let placement = DecisionLayout.bar(page: page, chatFloating: false)
        #expect(placement == .init(column: 760, trailing: 0, layout: .oneRow, chatAbove: false))
        // Kept as a sidebar the chat is beside the page, which is that much narrower (380), and takes nothing from it.
        let docked = DecisionLayout.bar(page: page - 380, chatFloating: false)
        #expect(docked.column == 660)
        #expect(docked.trailing == 0)
    }

    @Test func onAPageTooNarrowForBothTheChatStandsAboveTheBar() {
        // The 860-point window's least: 860 - 248.
        let placement = DecisionLayout.bar(page: 612, chatFloating: true)
        #expect(placement.chatAbove, "the bar would be 110 points beside the chat")
        #expect(placement.trailing == 0)
        #expect(placement.width == 540)
        #expect(placement.layout == .twoRows)
    }

    @Test func theBarsLayoutFollowsTheMockupsContainerRules() {
        #expect(DecisionLayout.BarLayout.at(width: 760) == .oneRow)
        #expect(DecisionLayout.BarLayout.at(width: 621) == .oneRow)
        #expect(DecisionLayout.BarLayout.at(width: 620) == .twoRows)
        #expect(DecisionLayout.BarLayout.at(width: 421) == .twoRows)
        #expect(DecisionLayout.BarLayout.at(width: 420) == .threeRows)
        // Between 300 and 420 beside the chat: Approve on its own row.
        let narrow = DecisionLayout.bar(page: 900, chatFloating: true)
        #expect(!narrow.chatAbove)
        #expect(narrow.layout == .threeRows)
        #expect(narrow.width >= DecisionLayout.narrowestBar)
    }

    @Test func beforeThePageIsMeasuredTheBarIsTheColumn() {
        #expect(DecisionLayout.bar(page: 0, chatFloating: true) == .init(column: 760, trailing: 0, layout: .oneRow, chatAbove: false))
    }
}

@MainActor struct DecisionNumbersTests {
    private let d1 = Fixture.decode(Cockpit.DecisionView.self, "decision-d1")

    @Test func everyLabelAndValueFitsOnOneLineAtTheMinimumWidth() {
        let minimum = DecisionLayout.statMinimumWidth(labels: d1.numbers.map(\.label), values: ["€200", "€80", "25% · 35%", "10", "€1,200"])
        #expect(minimum >= DecisionLayout.statMinimum)
        let label = Fonts.nsFont(Fonts.sansRegular, size: Tokens.FontSize.fsXs, weight: 400, optical: false)
        let widest = d1.numbers.map { NSAttributedString(string: $0.label, attributes: [.font: label]).size().width }.max() ?? 0
        #expect(minimum - DecisionLayout.statInset >= widest, "the widest label, \u{201C}Cost per lead, LinkedIn\u{201D}, fits")
    }

    @Test func atTheColumnFourBoxesShareARowAndTheFifthGoesToTheNext() {
        let minimum = DecisionLayout.statMinimumWidth(labels: d1.numbers.map(\.label), values: [])
        #expect(d1.numbers.count == 5)
        #expect(DecisionLayout.statColumns(width: 760, minimum: minimum, count: 5) == 4)
        #expect(DecisionLayout.statColumns(width: 660, minimum: minimum, count: 5) == 3, "beside a chat kept as a sidebar")
    }

    @Test func fewBoxesShareTheWholeRowAndALongLabelWidensTheBoxes() {
        #expect(DecisionLayout.statColumns(width: 760, minimum: 150, count: 2) == 2)
        #expect(DecisionLayout.statColumns(width: 100, minimum: 150, count: 3) == 1, "never fewer than one")
        let long = DecisionLayout.statMinimumWidth(labels: ["Leads that take a sales call within a week"], values: [])
        #expect(long > 200)
        #expect(DecisionLayout.statColumns(width: 760, minimum: long, count: 4) < 4)
    }
}

@MainActor struct DecisionChangeTests {
    @Test func changeSomethingWritesTheDecisionsChangeRequest() async {
        let hub = MockHub.gtm()
        let chat = ChatModel(hub: hub)
        chat.open(.decision("d1"))
        #expect(chat.placeholder == "Ask about this decision" || chat.placeholder == "Tell Morndo what to do")
        let before = chat.focusRequest
        chat.startChange("d1")
        #expect(chat.changing == "d1")
        #expect(chat.placeholder == "What should change?")
        #expect(chat.focusRequest == before + 1, "the composer takes the keyboard")
        chat.draft = "Keep €400 a week on LinkedIn for people who already know us"
        await chat.send()
        let sent = hub.sent.last
        #expect(sent?["type"] as? String == "decision.change", "the contract's change request")
        #expect(sent?["decisionId"] as? String == "d1")
        #expect(sent?["text"] as? String == "Keep €400 a week on LinkedIn for people who already know us")
        #expect(hub.sent.filter { $0["type"] as? String == "message.send" }.isEmpty, "not a chat message")
        #expect(chat.changing == nil, "sent: the composer asks again")
        chat.startChange("d1")
        #expect(chat.draft.isEmpty)
    }

    @Test func aRefusedChangeKeepsTheWordsAndSaysWhy() async {
        let hub = MockHub.gtm()
        hub.failCommands(HubFailure.http(status: 409, problem: .init(type: "about:blank", code: .conflict, detail: "The decision is already settled.",
                                                                     errors: [], status: 409, title: "Conflict")))
        let chat = ChatModel(hub: hub)
        chat.open(.decision("d1"))
        chat.startChange("d1")
        chat.draft = "Make it a two-week test"
        await chat.send()
        #expect(chat.failure == "The decision is already settled.")
        #expect(chat.changing == "d1")
        #expect(chat.draft == "Make it a two-week test")
    }

    @Test func askingAndChangingKeepTheirOwnWordsAndAnotherPageEndsTheChange() {
        let chat = ChatModel(hub: MockHub.gtm())
        chat.open(.decision("d1"))
        chat.draft = "What if Search costs more?"
        chat.startChange("d1")
        #expect(chat.draft.isEmpty, "a question is not sent as a change")
        chat.draft = "Two weeks, not three"
        chat.stopChange()
        #expect(chat.changing == nil)
        #expect(chat.draft == "What if Search costs more?")
        chat.startChange("d1")
        #expect(chat.draft == "Two weeks, not three")
        chat.open(.brief)
        #expect(chat.changing == nil)
    }

    @Test func theChangeRequestTheHubHoldsShowsInTheDecisionsChat() async {
        let hub = MockHub.gtm()
        let chat = ChatModel(hub: hub)
        var d1 = Fixture.decode(Cockpit.DecisionView.self, "decision-d1")
        chat.open(.decision("d1"))
        await chat.load()
        #expect(chat.changeRequest(of: d1, me: "mara-lind") == nil, "none asked yet")
        d1.changeRequest = "Keep €400 a week on LinkedIn"
        #expect(chat.changeRequest(of: d1, me: "mara-lind") == "Keep €400 a week on LinkedIn")
        chat.open(.brief)
        #expect(chat.changeRequest(of: d1, me: "mara-lind") == nil, "only in that decision's chat")
        chat.open(.decision("d1"))
        await chat.load()
        let said = chat.messages.first { $0.author.id == "mara-lind" }
        if let said {
            d1.changeRequest = said.text
            #expect(chat.changeRequest(of: d1, me: "mara-lind") == nil, "the thread already carries those words")
        }
    }
}

@MainActor struct DecisionChangeWindowTests {
    private func started() async -> (AppModel, MockHub) {
        let hub = MockHub.gtm()
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await model.start()
        model.navigate(to: .decision("d1"))
        await model.loadCurrentPage()
        return (model, hub)
    }

    @Test func changeSomethingOpensTheDecisionsChatWritingItsChangeRequest() async throws {
        let (model, _) = await started()
        let decision = try #require(model.decision)
        #expect(!model.chatOpen)
        model.changeSomething(on: decision)
        #expect(model.chatOpen)
        #expect(model.chat.place?.threadId == "decision:d1")
        #expect(model.chat.changing == "d1")
        #expect(model.chat.placeholder == "What should change?")
        #expect(model.escape(), "Escape closes the floating chat")
        model.toggleChat()
        #expect(model.chat.changing == nil, "Chat in the toolbar asks")
    }
}
