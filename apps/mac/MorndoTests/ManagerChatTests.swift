import Foundation
import Testing
@testable import Morndo

/// The Mac's chat with the Manager follows the Manager onto its session (plan item M6). The hub's roster says which the
/// Manager is: the sidebar's `manager` (contract 1.5.0) names its lane and whether it is a `session` or a `window`.
private final class RecordingRelay: LaneRelay, @unchecked Sendable {
    private let lock = NSLock()
    private var methods: [String] = []
    var calls: [String] { lock.withLock { methods } }

    func call(_ method: String, params: Data, key: String?, byPerson: Bool) async throws -> Data {
        lock.withLock { methods.append(method) }
        return Data("{}".utf8)
    }

    func close() {}
}

@MainActor struct ManagerChatTests {
    private let gtmURL = URL(string: "http://127.0.0.1:5001")!

    private static let managerRef: [String: Any] = ["laneId": "lane-manager", "kind": "session"]

    /// A hub whose Manager is a session lane (`session`) or a window.
    private func hub(session: Bool) -> MockHub {
        let hub = MockHub.gtm()
        hub.reply(Path.thread("manager"), "thread-general")
        hub.reply("/lanes/lane-manager", fixture: "lane-session") { lane in
            lane["id"] = "lane-manager"
            lane["title"] = "manager"
        }
        setRoster(hub, session: session)
        return hub
    }

    private func setRoster(_ hub: MockHub, session: Bool) {
        hub.reply(Path.sidebar, fixture: "sidebar") { tree in
            if session { tree["manager"] = Self.managerRef } else { tree["manager"] = ["laneId": "lane-manager", "kind": "window"] }
        }
    }

    private func app(_ hub: MockHub) -> AppModel {
        let options = LaunchOptions(hubURL: gtmURL, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        return AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
    }

    /// True once `ok` holds (the Manager's lane reads its view in the background).
    private func eventually(_ ok: @MainActor () -> Bool) async -> Bool {
        for _ in 0..<250 {
            if ok() { return true }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return ok()
    }

    /// The Manager's page with its chat open.
    private func openManagerChat(_ model: AppModel) async {
        await model.start()
        model.navigate(to: .manager)
        await model.loadCurrentPage()
        model.toggleChat()
        await model.loadCurrentPage()
    }

    @Test func theChatShowsTheManagersSessionWhenTheRosterSaysSession() async {
        let model = app(hub(session: true))
        await openManagerChat(model)
        #expect(model.chat.place?.threadId == "manager")
        #expect(await eventually { model.conversationLane?.id == "lane-manager" }, "the chat holds the session lane's conversation")
        #expect(model.page == .manager, "the Manager page stays")
    }

    @Test func theChatKeepsTheManagersThreadWhenTheManagerIsAWindow() async {
        let model = app(hub(session: false))
        await openManagerChat(model)
        #expect(model.conversationLane == nil)
        #expect(model.chat.place?.threadId == "manager")
        #expect(model.chat.thread != nil, "the hub's Manager history is read as today")
    }

    @Test func theRosterNamesTheManagersLaneOnlyForASession() async {
        let session = app(hub(session: true))
        await session.start()
        #expect(session.sidebar.managerLaneId == "lane-manager")
        let window = app(hub(session: false))
        await window.start()
        #expect(window.sidebar.managerLaneId == nil, "a window Manager has no session to follow")
        // A lane that happens to be called "manager" is just a lane: only the hub's `manager` says which one it is.
        let titled = hub(session: false)
        titled.reply(Path.sidebar, fixture: "sidebar") { tree in
            tree["managerLanes"] = [["id": "lane-x", "title": "manager", "state": "ok", "stateWord": "Working", "leadName": "Claude", "fresh": false]]
        }
        let other = app(titled)
        await other.start()
        #expect(other.sidebar.managerLaneId == nil)
        #expect(other.sidebar.visibleManagerLanes.count == 1)
    }

    @Test func aSendGoesThroughTheManagersQueueInBothCases() async {
        for session in [false, true] {
            let hub = hub(session: session)
            let relay = RecordingRelay()
            hub.laneRelay = relay
            hub.replyToCommands("result-send")
            let model = app(hub)
            await openManagerChat(model)
            if session { #expect(await eventually { model.conversationLane != nil }) }
            model.chat.draft = "Park the webinar lane"
            await model.chat.send()
            let sent = hub.sent.filter { $0["type"] as? String == "message.send" }
            #expect(sent.count == 1, "one message.send (session: \(session))")
            #expect(sent.first?["threadId"] as? String == "manager")
            #expect(sent.first?["text"] as? String == "Park the webinar lane")
            #expect((sent.first?["page"] as? [String: Any])?["kind"] as? String == "manager")
            #expect(!relay.calls.contains("session.send"), "the app never types into the session itself (session: \(session))")
            #expect(model.chat.draft == "")
        }
    }

    @Test func aSwitchWhileTheChatIsOpenKeepsTheDraftAndThePlace() async {
        let hub = hub(session: false)
        let model = app(hub)
        await openManagerChat(model)
        #expect(model.conversationLane == nil)
        model.chat.draft = "half a thought"
        let place = model.chat.place

        setRoster(hub, session: true)
        await model.retry()
        #expect(await eventually { model.conversationLane?.id == "lane-manager" }, "window to session")
        #expect(model.chat.draft == "half a thought")
        #expect(model.chat.place == place)
        #expect(model.chatOpen && model.page == .manager)

        setRoster(hub, session: false)
        await model.retry()
        #expect(model.conversationLane == nil, "session back to window")
        #expect(model.chat.draft == "half a thought")
        #expect(model.chat.place == place)
        #expect(model.chatOpen && model.page == .manager)
        #expect(model.chat.thread != nil, "the hub's history is read again for the window")
    }

    @Test func theManagersDecisionCardsStillShowWithASessionManager() async {
        let model = app(hub(session: true))
        await model.start()
        model.navigate(to: .decision("d1"))
        await model.loadCurrentPage()
        #expect(model.decision?.view != nil)
        #expect(model.conversationLane == nil, "a decision's chat is its own thread")
    }
}
