import SwiftUI
import Testing
@testable import Morndo

fileprivate actor HistoryHub: Hub {
    nonisolated let actionKeys = ActionKeys()
    nonisolated var clockOffset: TimeInterval? { nil }
    nonisolated func clearToken() {}
    nonisolated func close() {}
    nonisolated func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription {
        NoSubscription()
    }


    enum Mode { case pages, cycle, retry, send, reset, large }
    let mode: Mode
    private(set) var reads = 0
    private var gate: CheckedContinuation<Void, Never>?
    private var replacement = false

    init(_ mode: Mode) { self.mode = mode }

    func resume() {
        gate?.resume()
        gate = nil
    }

    func act(_ data: Data, key: String) async throws -> Data {
        throw HubFailure.unreachable("offline")
    }

    func get(_ path: String) async throws -> Data {
        let earlier = path.contains("?cursor=")
        if earlier {
            reads += 1
            if mode == .retry && reads == 1 { throw HubFailure.unreachable("offline") }
            if mode == .reset || mode == .send {
                await withCheckedContinuation { gate = $0 }
            }
        } else if mode == .reset && reads > 0 {
            replacement = true
        }
        let count = mode == .large ? 2000 : (replacement ? 2 : 1)
        let question = earlier && (mode == .retry || mode == .send) || replacement || mode == .large
        let next: String
        if mode == .large || replacement || question || reads > 14 {
            next = "null"
        } else {
            let cursor = mode == .cycle ? reads % 2 : reads
            next = "\"p\(cursor)\""
        }
        let messages = (0..<count).map { index in
            let mine = question && index == (replacement ? 0 : count / 2)
            let sender = mine ? "person" : "agent"
            // The replacement shares the old last ID, so membership alone
            // cannot prove that the original search still owns the history.
            let page = replacement ? 0 : reads
            let id = mine ? "target" : "sample-\(page)-\(replacement ? 0 : index)"
            return """
            {"id":"\(id)","at":"2026-03-04T\(earlier ? "09" : "10"):00:00Z",
             "actions":[],"addressee":null,"attachment":null,"decisionId":null,"model":null,"label":null,
             "threadCard":null,"readBack":null,"page":null,"text":"Sample","notes":null,
             "audience":{"kind":"owner"},"author":{"kind":"\(sender)","id":"paper","name":"Paper","shortName":"Paper",
             "avatar":null,"engine":null,"record":null,"role":null,"skill":null,"state":null,"text":null,"word":null}}
            """
        }.joined(separator: ",")
        return Data("""
            {"id":"manager","agents":null,"pinned":null,"placeholder":"","reading":null,"scope":null,
             "since":null,"sub":null,"suggestions":[],"title":"Manager","nextCursor":\(next),"messages":[\(messages)]}
            """.utf8)
    }
}

@MainActor @Suite(.serialized) struct PhoneHistoryTests {
    private func manager(_ hub: HistoryHub, file: PhoneDraftFile? = nil) async -> PhoneChat {
        let manager = PhoneManager(hub: hub, draftFile: file)
        manager.adopt(.init(kind: .window, laneId: "paper"))
        await manager.chat.load()
        return manager
    }

    private func mount(_ manager: PhoneChat) throws -> UIWindow {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        let view = PhoneChatView(conversation: manager, zone: .gmt, me: "paper", office: "press", refresh: {}) {
            EmptyView()
        } footer: {
            EmptyView()
        }.environment(\.scenePhase, .active)
        window.rootViewController = UIHostingController(rootView: view)
        window.makeKeyAndVisible()
        window.layoutIfNeeded()
        return window
    }

    private func settle() async throws {
        for _ in 0..<4 {
            await Task.yield()
            try await Task.sleep(for: .milliseconds(50))
        }
    }

    @Test func typingStopsFollowingAndHoldsTheReader() async throws {
        let manager = await manager(HistoryHub(.pages))
        manager.draft = "A work in progress."
        #expect(!manager.followNewest)
        manager.draft = ""
        #expect(manager.followNewest)
    }

    @Test func resetWhileAPageIsOutstanding() async throws {
        try await searchLifecycle(.reset)
    }

    @Test func openingAndOneJumpWithTwoThousandRows() async throws {
        let manager = await manager(HistoryHub(.large))
        #expect(manager.messages.count == 2000)
        let start = ContinuousClock.now
        let window = try mount(manager)
        defer { window.isHidden = true }
        try await settle()
        let opened = ContinuousClock.now
        manager.atBottom = false
        manager.bookmark = "target"
        try await settle()
        print("TRANSCRIPT open=\(start.duration(to: opened)) jump=\(opened.duration(to: .now))")
    }

    @Test(arguments: [HistoryHub.Mode.pages, .cycle, .retry, .send])
    fileprivate func searchLifecycle(_ mode: HistoryHub.Mode) async throws {
        let hub = HistoryHub(mode)
        let file = PhoneDraftFile(origin: UUID().uuidString, root: .temporaryDirectory)
        let manager = await manager(hub, file: file)
        let key = try #require(manager.readKey(for: "paper", office: "press"))
        UserDefaults.standard.set("waiting", forKey: key)
        defer { UserDefaults.standard.removeObject(forKey: key) }
        let window = try mount(manager)
        defer { window.isHidden = true }
        try await settle()
        let count = await hub.reads
        try #require(count > 0)
        switch mode {
        case .pages: #expect(count == 10)
        case .cycle: #expect(count == 2)
        case .retry:
            await manager.chat.load()
            try await settle()
            #expect(manager.bookmark == "target")
        case .send, .reset:
            if mode == .send {
                manager.draft = "Send the proof"
                _ = await manager.send()
            } else {
                await manager.chat.load()
            }
            await hub.resume()
            try await settle()
            #expect(manager.bookmark == nil)
        case .large: break
        }
    }

    @Test func readHistoryIsBoundedAndLeavesWithTheOffice() async throws {
        let origin = try #require(HubOrigin(URL(string: "http://127.0.0.1:33911")!))
        let session = PhoneSession(arguments: ["--hub-url", origin.value])
        await session.sceneChanged(.active)
        let opening = Task { await session.start() }
        defer { opening.cancel() }
        let deadline = ContinuousClock.now + .seconds(5)
        while session.workspace == nil, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        _ = try #require(session.workspace)
        let source = session.prepareDraft(for: origin, root: .temporaryDirectory)
        let hub = HistoryHub(.pages)
        let defaults = UserDefaults.standard
        var keys: [String] = []
        defer { for key in keys { defaults.removeObject(forKey: key) } }
        for index in 0...50 {
            let item = await manager(hub, file: source.agent(.init("fixture-\(index)")))
            let key = try #require(item.readKey(for: "paper", office: "press"))
            keys.append(key)
            let window = try mount(item)
            try await Task.sleep(for: .milliseconds(50))
            window.isHidden = true
        }
        #expect(keys.filter { defaults.string(forKey: $0) != nil }.count == 50)
        #expect(defaults.string(forKey: keys[0]) == nil)
        session.changeAddress()
        #expect(session.workspace == nil)
        #expect(keys.allSatisfy { defaults.string(forKey: $0) == nil })
    }
}
