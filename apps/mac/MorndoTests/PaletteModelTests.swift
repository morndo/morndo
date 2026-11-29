import Foundation
import Testing
@testable import Morndo

/// New lane as the mock-up's palette (look round 03, LD3): the engines with their sign-in state, the topics with their
/// agents, the skills; typing filters, the arrows and Tab move, and Return files the words with the chosen engine and
/// topic while the palette stays open.
@MainActor struct PaletteModelTests {
    private static let groups = Fixture.decode(Cockpit.SidebarView.self, "sidebar").groups

    /// The go-to-market hub, with the pages of two topics (Content and Research) so their agents can be named.
    private func hub() -> MockHub {
        let hub = MockHub.gtm()
        hub.reply("/topics/content", "topic-content")
        hub.reply("/topics/research", "topic-research")
        hub.replyToCommands("result-file")
        return hub
    }

    private func loaded(_ hub: MockHub? = nil, module: AppModel.Module = .gtm, topic: Cockpit.TopicId? = nil) async -> (PaletteModel, MockHub) {
        let hub = hub ?? self.hub()
        let model = PaletteModel(hub: hub, module: module)
        model.open(topic: topic, groups: Self.groups)
        await model.load()
        return (model, hub)
    }

    private func titles(_ rows: [PaletteRow], _ section: PaletteSection) -> [String] {
        rows.filter { $0.section == section }.map(\.title)
    }

    // MARK: The rows

    @Test func theRowsAreTheMockupsEnginesTopicsAndSkillsInThatOrder() async {
        let (model, _) = await loaded()
        let sections = model.rows.map(\.section)
        #expect(sections == sections.sorted { $0.order < $1.order })
        #expect(titles(model.rows, .engines) == ["Auto", "Claude", "GPT", "Gemini", "Grok"], "Auto first, the hub's own Auto entry not twice")
        #expect(titles(model.rows, .topics) == ["Partnerships", "Content", "Outbound", "Paid", "SEO", "Research"])
        #expect(titles(model.rows, .skills).first == "/icp-refresh")
        #expect(!titles(model.rows, .skills).contains("/product-clip"), "a skill that is off is not offered")
        #expect(!model.rows.contains { $0.title == "New lane" }, "the palette is New lane; it has no row of that name")
    }

    @Test func autoIsTheDefaultAndSaysWhatItDoes() async {
        let (model, _) = await loaded()
        let auto = model.rows[0]
        #expect(auto.action == .chooseEngine(nil))
        #expect(auto.detail == "Morndo picks the model for each task")
        #expect(auto.signIn == .word("Default"))
        #expect(auto.badge == nil, "Auto carries the star")
        #expect(model.engine == nil)
        #expect(model.engineName == "Auto")
    }

    @Test func eachEngineHasItsBadgeItsMakerAndItsSignInStateInTheHubsWords() async {
        let (model, _) = await loaded()
        let claude = model.rows.first { $0.title == "Claude" }
        #expect(claude?.badge == "Cl")
        #expect(claude?.detail == "Anthropic")
        #expect(claude?.signIn == .ready("Connected"))
        #expect(model.rows.first { $0.title == "GPT" }?.badge == "GP")
        #expect(model.rows.first { $0.title == "Gemini" }?.signIn == .needed("Add key"))
        #expect(PaletteModel.signIn(.signedIn) == .ready("Signed in"))
        #expect(PaletteModel.signIn(.signIn) == .needed("Sign in"))
        #expect(PaletteModel.signIn(.unknown("Paused")) == .word("Paused"))
        #expect(PaletteModel.signIn(nil) == nil, "no state from the hub, none shown")
    }

    @Test func aTopicNamesTheAgentsItsPageListsAndInventsNone() async {
        let (model, hub) = await loaded()
        #expect(model.rows.first { $0.title == "Content" }?.detail == "Writer, Visuals, Publisher", "agents only, not the people")
        #expect(model.rows.first { $0.title == "Research" }?.detail == "Researcher")
        #expect(model.rows.first { $0.title == "Partnerships" }?.detail == nil, "a topic the hub did not answer for shows its name alone")
        #expect(model.rows.first { $0.title == "Content" }?.icon == "pen")
        #expect(hub.reads.contains("/topics/content"))
    }

    @Test func aSkillShowsItsCommandAndItsOneLine() async {
        let (model, _) = await loaded()
        let weekly = model.rows.first { $0.action == .runSkill("weekly-summary") }
        #expect(weekly?.title == "/weekly-summary")
        #expect(weekly?.detail == "Write the weekly update and put it in your drafts")
        #expect(PaletteModel.oneLine("Fix a bug: first a test that fails, then the fix.\nMore here.") == "Fix a bug: first a test that fails, then the fix")
        #expect(PaletteModel.oneLine("Wait for it...") == "Wait for it...")
    }

    @Test func eachModuleHasTheWordsOfItsMockup() async {
        let gtm = PaletteWords.of(.gtm), dev = PaletteWords.of(.dev)
        #expect([gtm.engines, gtm.topics, gtm.nextEngine] == ["Models", "Agents \u{B7} talk to one topic only", "Next model"])
        #expect([dev.engines, dev.topics, dev.nextEngine] == ["Engines", "Projects \u{B7} talk to one project only", "Next engine"])
        let (model, _) = await loaded(module: .dev)
        #expect(model.rows[0].detail == "Morndo picks the agent for each task")
        #expect(model.words.title(of: .skills) == "Skills")
    }

    // MARK: Typing filters

    @Test func typingFiltersTheRows() async {
        let (model, _) = await loaded()
        let all = model.visibleRows.count
        model.query = "skill"
        #expect(!model.visibleRows.isEmpty)
        #expect(model.visibleRows.allSatisfy { $0.section == .skills }, "the section's own name finds its rows")
        #expect(model.visibleRows.count < all)
        model.query = "grok"
        #expect(model.visibleRows.map(\.title) == ["Grok"])
        model.query = "writ"
        #expect(model.visibleRows.map(\.title) == ["Content", "/linkedin-post", "/ad-variants", "/weekly-summary"], "an agent's name finds its topic")
        model.query = "zzzz"
        #expect(model.visibleRows.isEmpty)
    }

    @Test func inEachSectionTheRowsNamedByTheWordsComeFirst() async {
        let hub = hub()
        hub.reply("/topics/partnerships", fixture: "topic-research") { topic in
            topic["crew"] = [["id": "paid-scout", "name": "Paid scout", "shortName": "Paid scout", "kind": "agent", "avatar": "P",
                              "role": NSNull(), "state": NSNull(), "word": NSNull(), "text": NSNull(), "skill": NSNull(),
                              "engine": NSNull(), "record": NSNull()]]
        }
        let (model, _) = await loaded(hub)
        #expect(model.rows.first { $0.title == "Partnerships" }?.detail == "Paid scout")
        model.query = "paid"
        #expect(model.visibleRows.map(\.title) == ["Paid", "Partnerships"], "Paid by its name before Partnerships by its agent")
        #expect(model.selection == 0)
    }

    @Test func aSlashListsTheSkillsByTheirCommand() async {
        let (model, _) = await loaded()
        model.query = "/"
        #expect(model.visibleRows.count == 8)
        #expect(model.visibleRows.allSatisfy { $0.section == .skills })
        model.query = "/wee"
        #expect(model.visibleRows.map(\.title) == ["/weekly-summary"])
        model.query = "/weekly-summary for the board"
        #expect(model.visibleRows.map(\.title) == ["/weekly-summary"], "the words after the command do not hide it")
    }

    // MARK: The selection

    @Test func theArrowKeysMoveTheSelectionAndStopAtTheEnds() async {
        let (model, _) = await loaded()
        #expect(model.selection == 0, "the selection starts on Auto")
        model.move(by: -1)
        #expect(model.selection == 0)
        model.move(by: 2)
        #expect(model.selection == 2)
        model.move(by: 1000)
        #expect(model.selection == model.visibleRows.count - 1)
    }

    @Test func narrowingPutsTheSelectionOnTheFirstRow() async {
        let (model, _) = await loaded()
        model.move(by: 5)
        model.query = "grok"
        #expect(model.selection == 0)
        model.query = ""
        #expect(model.selection == 0)
    }

    @Test func tabChoosesTheNextEngineAndTheSelectionFollowsIt() async {
        let (model, _) = await loaded()
        model.nextEngine()
        #expect(model.engine == "claude")
        #expect(model.engineName == "Claude")
        #expect(model.visibleRows[model.selection].title == "Claude")
        model.nextEngine(by: -1)
        #expect(model.engine == nil, "Shift-Tab goes back to Auto")
        #expect(model.selection == 0)
        model.nextEngine(by: -1)
        #expect(model.engine == "grok", "round from Auto to the last")
        model.nextEngine()
        #expect(model.engine == nil, "and round to Auto again")
    }

    // MARK: Return

    @Test func returnFilesTheWordsWithTheChosenEngineAndTopic() async {
        let (model, hub) = await loaded()
        model.nextEngine()
        model.query = "content"
        #expect(await model.run() == .choseTopic)
        #expect(model.topic == "content")
        #expect(model.query.isEmpty, "the words only found the row")
        model.query = "Draft the webinar recap"
        #expect(model.visibleRows.isEmpty)
        #expect(await model.run() == .filed)
        let sent = hub.sent.last
        #expect(sent?["type"] as? String == "lane.file")
        #expect(sent?["text"] as? String == "Draft the webinar recap")
        #expect(sent?["engine"] as? String == "claude", "a lane runs in the session runtime's agent engine")
        #expect(sent?["model"] as? String == "claude")
        #expect(sent?["topicId"] as? String == "content")
        #expect(model.filedLane == "new-1")
        #expect(model.receipt?.filedUnder?.id == "content")
    }

    @Test func filingLeavesTheFieldEmptyAndKeepsTheChoicesForTheNextOne() async {
        let (model, hub) = await loaded(topic: "research")
        model.nextEngine()
        model.query = "Find three reports on retail footfall"
        #expect(await model.run() == .filed)
        #expect(model.query.isEmpty)
        #expect(model.selection == 0)
        #expect(model.topic == "research", "several in a row go to the same place")
        #expect(model.engine == "claude")
        model.query = "And two on online footfall"
        #expect(await model.run() == .filed)
        #expect(hub.sent.filter { $0["type"] as? String == "lane.file" }.count == 2, "each message is its own lane")
        #expect(hub.sent.last?["topicId"] as? String == "research")
    }

    @Test func autoSendsNoModelSoTheHubChooses() async {
        let (model, hub) = await loaded()
        model.query = "Plan the autumn webinar series"
        #expect(await model.run() == .filed)
        #expect(hub.sent.last?["model"] == nil)
        #expect(hub.sent.last?["topicId"] == nil, "no topic chosen: the hub files it under the right group")
        #expect(hub.sent.last?["engine"] as? String == "claude")
    }

    @Test func returnOnAnEngineOrATopicChoosesItAndSendsNothing() async {
        let (model, hub) = await loaded()
        model.query = "grok"
        #expect(await model.run() == .choseEngine)
        #expect(model.engine == "grok")
        #expect(model.query.isEmpty)
        model.query = "research"
        #expect(await model.run() == .choseTopic)
        #expect(model.topic == "research")
        #expect(model.topicName == "Research")
        #expect(hub.sent.isEmpty)
    }

    @Test func returnOnASkillRunsItWithTheWordsAfterItsCommand() async {
        let (model, hub) = await loaded()
        model.query = "/weekly-summary for the board"
        #expect(await model.run() == .ranSkill)
        #expect(hub.sent.last?["type"] as? String == "skill.run")
        #expect(hub.sent.last?["skill"] as? String == "weekly-summary")
        #expect(hub.sent.last?["text"] as? String == "for the board")
        model.query = "/weekly"
        #expect(await model.run() == .ranSkill)
        #expect(hub.sent.last?["text"] == nil, "the command alone runs the skill's own ask")
    }

    @Test func returnWithNothingTypedSendsNothing() async {
        let (model, hub) = await loaded()
        _ = await model.run()
        model.query = "   "
        _ = await model.run()
        #expect(hub.sent.isEmpty)
    }

    @Test func theTopicOfThePageIsChosenWhenItOpensAndCanBeLetGo() async {
        let (model, _) = await loaded(topic: "content")
        #expect(model.topic == "content")
        #expect(model.topicName == "Content")
        #expect(model.hint == "Each message becomes its own lane, filed under Content. Send several in a row; they do not mix.")
        #expect(model.placeholder == "Say what you want done")
        model.clearTopic()
        #expect(model.topic == nil)
        #expect(model.hint == "Each message becomes its own lane, filed under the right group. Send several in a row; they do not mix.")
        #expect(model.placeholder == "Say what you want done, or type / for a skill")
        model.open(topic: "nowhere", groups: Self.groups)
        #expect(model.topic == nil, "a topic the sidebar does not have is not chosen")
    }

    @Test func aRefusedLaneKeepsTheWordsAndSaysWhy() async {
        let hub = hub()
        hub.failCommands(HubFailure.http(status: 422, problem: .init(type: "about:blank", code: .badRequest, detail: "That topic takes no new lanes.",
                                                                     errors: [], status: 422, title: "Not accepted")))
        let (model, _) = await loaded(hub)
        model.query = "Draft the webinar recap"
        #expect(await model.run() == .failed)
        #expect(model.failure == "That topic takes no new lanes.")
        #expect(model.query == "Draft the webinar recap")
    }

    @Test func theNextAskTypedWhileTheFirstIsFiledStaysInTheField() async {
        let hub = hub()
        hub.actDelay = .milliseconds(150)
        let (model, _) = await loaded(hub)
        model.query = "Draft the webinar recap"
        async let first = model.run()
        try? await Task.sleep(for: .milliseconds(40))
        model.query = "Book the room"
        #expect(await first == .filed)
        #expect(model.query == "Book the room")
    }

    // MARK: Sizes

    @Test func theRowsAreTheMockupsHeightsUpToItsLimit() {
        let row = { (section: PaletteSection) in PaletteRow(id: UUID().uuidString, section: section, title: "x", action: .chooseEngine(nil)) }
        let rows = (0..<5).map { _ in row(.engines) } + (0..<3).map { _ in row(.topics) } + (0..<2).map { _ in row(.skills) }
        #expect(abs(PaletteMetrics.rowsHeight(rows) - (10 * 36 + 3 * 31.4 + 6)) < 0.01, "36-point rows, 31.4-point heads, 6 at the foot")
        #expect(PaletteMetrics.maxRows(windowHeight: 860) == 516)
        #expect(PaletteMetrics.maxRows(windowHeight: 1000) == 520)
        #expect(PaletteMetrics.rowsHeight([]) == 6)
    }
}

/// New lane in the window: the sidebar's row and ⌘K open the palette, Return keeps it open and says where the lane went,
/// and the receipt opens it.
@MainActor struct NewLaneWindowTests {
    private func started() async -> (AppModel, MockHub) {
        let hub = MockHub.gtm()
        hub.replyToCommands("result-file")
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub })
        await model.start()
        return (model, hub)
    }

    @Test func filingKeepsThePaletteOpenAndSaysWhereTheLaneWent() async {
        let (model, hub) = await started()
        model.openPalette()
        #expect(model.paletteOpen)
        model.palette.query = "Draft the webinar recap"
        await model.runPalette()
        #expect(model.paletteOpen, "the palette stays open for the next one")
        #expect(model.palette.query.isEmpty)
        #expect(hub.sent.last?["type"] as? String == "lane.file")
        #expect(model.toast == "Filed under Content. Writer leads.", "the receipt in words, not the ask again")
        #expect(model.toastLane == "new-1")
        #expect(model.page == .brief, "the page stays where it was")
        #expect(model.escape())
        #expect(!model.paletteOpen, "Escape closes it")
    }

    @Test func onATopicsPageTheTopicIsChosen() async {
        let (model, _) = await started()
        model.navigate(to: .topic("content"))
        model.openPalette()
        #expect(model.palette.topic == "content")
        model.closePalette()
        model.navigate(to: .brief)
        model.openPalette()
        #expect(model.palette.topic == nil)
    }

    @Test func theReceiptOpensTheLaneItFiled() async {
        let (model, _) = await started()
        model.openPalette()
        model.palette.query = "Draft the webinar recap"
        await model.runPalette()
        model.openToastLane()
        #expect(model.page == .lane("new-1"))
        #expect(!model.paletteOpen)
        #expect(model.toast == nil)
    }

    @Test func aSkillsPinOpensThePaletteWithItsCommand() async {
        let (model, _) = await started()
        model.openPalette(query: "/weekly-summary ")
        #expect(model.paletteOpen)
        #expect(model.palette.query == "/weekly-summary ")
        await model.palette.load()
        #expect(model.palette.visibleRows.map(\.title) == ["/weekly-summary"])
    }
}
