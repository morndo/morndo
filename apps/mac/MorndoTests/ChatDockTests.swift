import Foundation
import Testing
@testable import Morndo

/// Keep as a sidebar, and Float again: the panel shows the choice from the click until the hub's workspace says the
/// same, and never the old mode in between. It used to fall back to the old mode while the workspace was read again
/// after the hub's answer, and then move a second time.
@MainActor struct ChatDockTests {
    private func started() async -> (AppModel, MockHub) {
        let hub = MockHub.gtm()
        hub.replyToCommands("result-file")
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await model.start()
        return (model, hub)
    }

    /// Whether the panel is docked, every 5 ms until `end`.
    private func docked(_ model: AppModel, until end: ContinuousClock.Instant) async -> [Bool] {
        var seen: [Bool] = []
        while ContinuousClock.now < end {
            seen.append(model.chatDocked)
            try? await Task.sleep(for: .milliseconds(5))
        }
        return seen
    }

    @Test func aDockTheHubKeepsNeverShowsTheFloatingPanelWhileTheWorkspaceIsRead() async {
        let (model, hub) = await started()
        // The hub keeps the choice: its workspace says sidebar from now on, and each read takes 400 ms.
        hub.reply(Path.workspace, fixture: "workspace") { $0["chatMode"] = "sidebar" }
        hub.readDelay = .milliseconds(400)
        let start = ContinuousClock.now
        model.setChatDocked(true)
        let seen = await docked(model, until: start + .milliseconds(300))
        #expect(!seen.isEmpty)
        #expect(!seen.contains(false), "docked from the click on, also while the hub answers and the workspace is read")
        for _ in 0..<200 where model.workspace?.chatMode != .sidebar { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(model.workspace?.chatMode == .sidebar)
        #expect(model.chatDocked, "and docked as the hub keeps it")
    }

    @Test func aLaterChoiceStaysWhileAnEarlierChangeIsAnswered() async {
        let (model, hub) = await started()
        // Each change takes 800 ms to be answered; the hub's workspace stays floating, as the fixture has it.
        hub.actDelay = .milliseconds(800)
        model.setChatDocked(true)
        try? await Task.sleep(for: .milliseconds(400))
        let later = ContinuousClock.now
        model.setChatDocked(false)
        model.setChatDocked(true)
        // The first change is answered about 400 ms from here, the other two 800 ms from here at the earliest: until
        // then only the last choice, docked, may show.
        let seen = await docked(model, until: later + .milliseconds(700))
        #expect(!seen.isEmpty)
        #expect(!seen.contains(false), "the last choice stays while the first change is answered")
        for _ in 0..<300 where model.chatDocked { try? await Task.sleep(for: .milliseconds(10)) }
        #expect(!model.chatDocked, "once every change is answered, the panel follows what the hub has: floating")
    }
}
