import Foundation
import Testing
@testable import Morndo

/// The brief's own composer files its lane the way the palette does (look round 05, ruling 4): its model menu offers the
/// palette's engines without Terminal, those the lanes cannot run shown but not choosable ("Not in lanes yet"), and the
/// lane goes with `engine: claude` and the chosen model, or with none for Auto, so the hub chooses.
@MainActor struct BriefComposerEngineTests {
    private func started(models: String? = nil) async -> (AppModel, MockHub) {
        let hub = MockHub.gtm()
        hub.replyToCommands("result-file")
        if let models { hub.reply(Path.models, models) }
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await model.start()
        await model.chat.loadEngines()
        return (model, hub)
    }

    private func laneFiles(_ hub: MockHub) -> [[String: Any]] { hub.sent.filter { $0["type"] as? String == "lane.file" } }

    @Test func theMenuOffersAutoAndTheHubsModelsAndTheOnesTheLanesCannotRunAreNotChoosable() async {
        let (model, _) = await started()
        let choices = model.directionChoices
        #expect(choices.map(\.name) == ["Auto", "Claude", "GPT", "Gemini", "Grok"], "Auto once and first, no Terminal")
        #expect(choices.map(\.enabled) == [true, true, false, false, false])
        #expect(choices.first { $0.name == "GPT" }?.title == "GPT \u{2014} Not in lanes yet")
        #expect(choices.first { $0.name == "Claude" }?.title == "Claude")
        #expect(!choices.contains { $0.engine == .terminal })
    }

    @Test func developmentsMenuOffersClaudeCodeAndShowsTheRestAsNotInLanesYet() async {
        let (model, _) = await started(models: "models-dev")
        let choices = model.directionChoices
        #expect(choices.first?.engine == .auto)
        #expect(choices.filter(\.enabled).map(\.name) == ["Auto", "Claude Code"])
        #expect(choices.filter { !$0.enabled }.allSatisfy { $0.title.hasSuffix("Not in lanes yet") })
    }

    @Test func autoFilesTheLaneWithTheAgentEngineAndNoModel() async {
        let (model, hub) = await started()
        #expect(model.directionEngine == .auto)
        #expect(model.directionEngineName == "Auto")
        model.directionDraft = "Draft the webinar recap"
        await model.fileDirection()
        let sent = laneFiles(hub).last
        #expect(sent?["engine"] as? String == "claude", "the session hub refuses a lane without an engine")
        #expect(sent?["model"] == nil, "Auto lets the hub choose")
        #expect(sent?["text"] as? String == "Draft the webinar recap")
        #expect(sent?["topicId"] == nil)
        #expect(model.directionDraft.isEmpty)
    }

    @Test func aChosenModelIsSentAsThePalettesReturnSendsIt() async throws {
        let (model, hub) = await started()
        let claude = try #require(model.directionChoices.first { $0.name == "Claude" })
        model.chooseDirectionEngine(claude)
        #expect(model.directionEngineName == "Claude")
        model.directionDraft = "Draft the webinar recap"
        await model.fileDirection()
        let sent = try #require(laneFiles(hub).last)
        #expect(sent["engine"] as? String == "claude")
        #expect(sent["model"] as? String == "claude")
        // The same command the palette's Return files with the same choice.
        let palette = PaletteModel(hub: hub, module: .gtm)
        palette.open(groups: [])
        await palette.load()
        palette.nextEngine()
        palette.query = "Draft the webinar recap"
        #expect(await palette.run() == .filed)
        let fromPalette = try #require(laneFiles(hub).last)
        #expect(fromPalette["engine"] as? String == sent["engine"] as? String)
        #expect(fromPalette["model"] as? String == sent["model"] as? String)
        #expect(fromPalette["text"] as? String == sent["text"] as? String)
    }

    @Test func aModelTheLanesCannotRunChoosesNothingAndSendsNothing() async throws {
        let (model, hub) = await started()
        let gpt = try #require(model.directionChoices.first { $0.name == "GPT" })
        model.chooseDirectionEngine(gpt)
        #expect(model.directionEngine == .auto, "a click on it chooses nothing")
        // Were one chosen some other way, the lane is not filed with it.
        model.directionEngine = .model("gpt")
        model.directionDraft = "Draft the webinar recap"
        await model.fileDirection()
        #expect(laneFiles(hub).isEmpty)
        #expect(model.directionFailure == "GPT does not run in lanes yet. Choose another.")
        #expect(model.directionDraft == "Draft the webinar recap", "the words stay")
    }

    @Test func theChatsOwnModelIsNotTheLanesAndTheOtherWayRound() async throws {
        let (model, hub) = await started()
        model.chat.engine = "gpt"
        model.directionDraft = "Draft the webinar recap"
        await model.fileDirection()
        #expect(laneFiles(hub).last?["model"] == nil, "the chat's model is for its messages")
        let claude = try #require(model.directionChoices.first { $0.name == "Claude" })
        model.chooseDirectionEngine(claude)
        #expect(model.chat.engine == "gpt")
    }

    // MARK: Look round 10: a new session starts the composer fresh, and a refused dock is said

    @Test func switchingModuleWhileFilingStartsTheNewSessionsComposerFresh() async throws {
        let gtm = MockHub.gtm()
        gtm.replyToCommands("result-file")
        gtm.actDelay = .milliseconds(400)
        let dev = MockHub.gtm()
        dev.replyToCommands("result-file")
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: URL(string: "http://127.0.0.1:5002")!, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { $0.url.port == 5002 ? dev : gtm }, display: .plain)
        await model.start()
        await model.chat.loadEngines()
        model.chooseDirectionEngine(try #require(model.directionChoices.first { $0.name == "Claude" }))
        model.directionDraft = "Draft the webinar recap"
        let filing = Task { await model.fileDirection() }
        while !model.filingDirection { await Task.yield() }

        await model.switchModule(to: .dev)
        #expect(model.module == .dev)
        #expect(!model.filingDirection, "the new session is not filing")
        #expect(model.directionDraft.isEmpty, "the old module's draft does not carry over")
        #expect(model.directionEngine == .auto, "the module's default engine")

        model.directionDraft = "Plan the release notes"
        await model.fileDirection()
        #expect(dev.sent.filter { $0["type"] as? String == "lane.file" }.count == 1, "filed in the new module")
        #expect(model.directionDraft.isEmpty)

        model.directionDraft = "Second thought"
        await filing.value
        #expect(model.directionDraft == "Second thought", "the old filing never touches the new session")
        #expect(!model.filingDirection)
    }

    @Test func aHubThatRefusesTheDockIsSaidAndThePanelFollowsTheHub() async {
        let (model, hub) = await started()
        hub.failCommands(HubFailure.http(status: 403, problem: nil))
        model.setChatDocked(true)
        #expect(model.chatDocked, "kept at once, until the hub says")
        for _ in 0..<200 where model.toast == nil { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(model.toast == "You are not allowed to do that.", "the usual words for a failed change")
        #expect(!model.chatDocked, "the panel follows what the hub has: floating")
    }

    @Test func anUnreachableHubIsSaidWhenTheDockCannotBeKept() async {
        let (model, hub) = await started()
        hub.failCommands(HubFailure.unreachable("offline"))
        model.setChatDocked(true)
        for _ in 0..<200 where model.toast == nil { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(model.toast == "The hub cannot be reached.")
        #expect(!model.chatDocked)
    }
}
