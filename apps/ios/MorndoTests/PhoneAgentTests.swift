import Foundation
import Testing
@testable import Morndo

private actor AgentHub: Hub {
    nonisolated let actionKeys = ActionKeys()
    nonisolated var clockOffset: TimeInterval? { nil }
    nonisolated func clearToken() {}
    nonisolated func close() {}
    nonisolated func subscribe(_ receive: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription {
        NoSubscription()
    }

    static let moved = "This agent has started a new conversation. Read it before you send."
    let kind: String
    let stopOffered: Bool
    var offline: Bool
    var reject = false
    var reads: [String] = []
    var sends: [Cockpit.CommandMessageSend] = []
    private var outgoing: [Cockpit.ThreadId: Cockpit.Message] = [:]
    var stopped: [Cockpit.LaneId] = []
    var hold: CheckedContinuation<Void, Never>?
    var onSend: CheckedContinuation<Void, Never>?
    var holdNextSend = false

    init(kind: String = "window", stopOffered: Bool = false, offline: Bool = false) {
        self.kind = kind
        self.stopOffered = stopOffered
        self.offline = offline
    }

    private var roster = PhoneHubFixtures.sidebar

    func removeFromRoster() throws {
        var sidebar = try JSONDecoder().decode(Cockpit.SidebarView.self, from: roster)
        sidebar.managerLanes = []
        roster = try JSONEncoder().encode(sidebar)
    }

    func offline(_ value: Bool) { offline = value }
    func changeConversation() { reject = true }
    func waitForSend() async {
        if hold == nil { await withCheckedContinuation { onSend = $0 } }
    }
    func holdSend() { holdNextSend = true }
    func resume() {
        hold?.resume()
        hold = nil
    }

    func get(_ path: String) async throws -> Data {
        reads.append(path)
        if path == "/sidebar" { return roster }
        if path == "/brief" { return PhoneHubFixtures.brief(0) }
        if !path.hasPrefix("/lanes/") && !path.hasPrefix("/threads/") {
            throw HubFailure.http(status: 404, problem: nil)
        }
        if path.hasPrefix("/lanes/") {
            if kind == "gone" { throw HubFailure.http(status: 404, problem: nil) }
            let session = kind == "session"
                ? #"{"engine":"claude","host":"birch","sessionId":"fold-session","state":"running"}"# : "null"
            let acts = stopOffered ? #"[{"id":"stop","label":"Stop","personId":null,"target":null,"tone":"warn"}]"# : "[]"
            let state = offline ? "parked" : "ok"
            let word = offline ? "offline" : "working"
            return Data("""
            {"id":"fold","acts":\(acts),"asked":"","askedMeta":{"source":"","note":null},"chain":false,
             "checks":[],"crew":[],"doneNote":"","fresh":false,"made":[],"openedAt":"2026-03-02T09:00:00Z",
             "lead":\(actor),"session":\(session),"standing":{"headline":"","detail":""},"state":"\(state)",
             "stateWord":"\(word)","status":"","steps":[],"thumbs":[],"title":"Fold the leaflets"}
            """.utf8)
        }
        let thread = String(path.dropFirst("/threads/".count))
        let rows = try [message(person: false)] + [outgoing[.init(thread)]].compactMap { $0 }
        return try JSONEncoder().encode(Cockpit.ThreadView(id: .init(thread), messages: rows, placeholder: "",
                                                            suggestions: [], title: "Fold"))
    }

    func act(_ data: Data, key: String) async throws -> Data {
        switch try JSONDecoder().decode(Cockpit.Command.self, from: data) {
        case .messageSend(let send):
            sends.append(send)
            if holdNextSend {
                holdNextSend = false
                await withCheckedContinuation {
                    hold = $0
                    onSend?.resume()
                    onSend = nil
                }
            }
            if reject {
                reject = false
                throw HubFailure.http(status: 400, problem: .init(type: "about:blank", code: .badRequest,
                    detail: Self.moved, errors: [], status: 400, title: "Bad request"))
            }
            let sent = try message(person: true, text: send.text, failed: offline)
            outgoing[send.threadId] = sent
            let row = try JSONEncoder().encode(sent)
            return Data("""
                {"ok":\(!offline),"message":\(String(decoding: row, as: UTF8.self)),"events":[]}
                """.utf8)
        case .laneAct(let act):
            stopped.append(act.laneId)
            throw HubFailure.http(status: 409, problem: .init(type: "about:blank", code: .conflict,
                detail: "Stopping is switched off here for now.", errors: [], status: 409, title: "Conflict"))
        default: throw HubFailure.unreachable("fixture")
        }
    }

    private var actor: String { #"{"id":"fold","name":"Folder","shortName":"Folder","kind":"agent"}"# }

    private func message(person: Bool, text: String = "The leaflets are ready.", failed: Bool = false) throws -> Cockpit.Message {
        let author = person ? #"{"kind":"person","id":"owner","name":"You","shortName":"You"}"# : actor
        var item = try JSONDecoder().decode(Cockpit.Message.self, from: Data("""
            {"id":"\(person ? "outgoing" : "history")","author":\(author),"text":"","at":"2026-03-02T09:04:00Z",
             "actions":[],"audience":{"kind":"owner"}}
            """.utf8))
        item.text = text
        if person {
            item.delivery = .init(at: nil, echoId: nil, reason: failed ? "The node is offline." : nil,
                                  state: failed ? "failed" : "arrived")
        }
        return item
    }
}

@MainActor struct PhoneAgentTests {
    @Test(arguments: [false, true])
    func tappingAnyRowOpensItsAgent(hasDecision: Bool) throws {
        let sidebar = try JSONDecoder().decode(Cockpit.SidebarView.self, from: PhoneHubFixtures.sidebar)
        let lane = try #require(sidebar.managerLanes.first)
        var ask = try #require(JSONDecoder().decode(Cockpit.BriefView.self, from: PhoneHubFixtures.brief()).decisions.first)
        ask.laneId = lane.id
        ask.state = .open
        let rows = PhoneAgents.sections(sidebar, decisions: hasDecision ? [ask] : []).flatMap(\.rows)
        let row = try #require(rows.first { $0.lane.id == lane.id })
        var tabs = PhoneTabs()
        tabs.select(.agents)
        tabs.open(row)
        #expect(tabs.path.last == .agent(lane.id))
        #expect(tabs.barVisible == false)
        #expect(row.decision == (hasDecision ? ask.id : nil))
        tabs.path.removeLast()
        #expect(tabs.selected == .agents)
    }

    @Test(arguments: ["window", "session", "gone"])
    func onlyAWindowHasAgentChat(kind: String) async {
        let hub = AgentHub(kind: kind)
        let agent = PhoneAgent(hub: hub, id: "fold")
        await agent.setVisible(true)
        #expect(agent.kind.rawValue == kind)
        #expect(agent.conversation.canWrite == (kind == "window"))
        let reads = await hub.reads
        #expect(reads.contains("/threads/lane:fold") == (kind == "window"))
    }

    @Test func draftsAreIsolatedAndSurviveRestarts() async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = PhoneDraftFile(origin: "https://fold.example", root: root)
        let hub = AgentHub()
        let agent = PhoneAgent(hub: hub, id: "fold", draftFile: file)
        await agent.setVisible(true)
        agent.conversation.draft = "Check the fold."
        await agent.setVisible(false)
        for (id, store) in [(Cockpit.LaneId("crease"), file),
                            ("fold", PhoneDraftFile(origin: "https://crease.example", root: root))] {
            let other = PhoneAgent(hub: hub, id: id, draftFile: store)
            await other.setVisible(true)
            #expect(other.conversation.draft.isEmpty)
        }
        let reopened = PhoneAgent(hub: hub, id: "fold", draftFile: file)
        await reopened.setVisible(true)
        let matches = reopened.conversation.draft == agent.conversation.draft
        #expect(matches)
        #expect(await reopened.conversation.send())
        let afterSend = PhoneAgent(hub: hub, id: "fold", draftFile: file)
        await afterSend.setVisible(true)
        #expect(afterSend.conversation.draft.isEmpty)
    }

    @Test func aDraftExpiresOnlyAfterThirtyDaysOfObservedAbsence() throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = PhoneDraftFile(origin: "https://fold.example", root: root)
        let file = store.agent("fold")
        try file.save("Check the fold.")
        let start = Date(timeIntervalSince1970: 1_800_000_000)
        let day: TimeInterval = 86_400
        try store.reconcileAgents(["fold"], now: start)
        try store.reconcileAgents([], now: start.addingTimeInterval(31 * day))
        let retained = try file.read().isEmpty == false
        #expect(retained)
        try store.reconcileAgents(["fold"], now: start.addingTimeInterval(32 * day))
        try store.reconcileAgents([], now: start.addingTimeInterval(33 * day))
        try store.reconcileAgents([], now: start.addingTimeInterval(62 * day))
        let beforeExpiry = try file.read().isEmpty == false
        #expect(beforeExpiry)
        try store.reconcileAgents([], now: start.addingTimeInterval(63 * day))
        let expired = try file.read().isEmpty
        #expect(expired)
    }

    @Test(.timeLimit(.minutes(1))) func twoPressesShareOneSend() async {
        let hub = AgentHub()
        let agent = PhoneAgent(hub: hub, id: "fold")
        await agent.setVisible(true)
        await hub.holdSend()
        agent.conversation.draft = "Check the fold."
        let sending = Task { await agent.conversation.send() }
        await hub.waitForSend()
        #expect(await agent.conversation.send() == false)
        await hub.resume()
        #expect(await sending.value)
        #expect(await hub.sends.count == 1)
    }

    @Test func aChangedConversationKeepsTheDraftAndReadsBeforeTheNextSend() async {
        let hub = AgentHub()
        let agent = PhoneAgent(hub: hub, id: "fold")
        await agent.setVisible(true)
        await hub.changeConversation()
        agent.conversation.draft = "Check the fold."
        let before = agent.conversation.draft
        #expect(await agent.conversation.send() == false)
        let kept = agent.conversation.draft == before
        #expect(kept)
        #expect(agent.conversation.chat.actionFailure == AgentHub.moved)
        #expect(await hub.reads.filter { $0 == "/threads/lane:fold" }.count == 2)
        #expect(await agent.conversation.send())
        #expect(agent.conversation.draft.isEmpty)
    }

    @Test func offlineHistoryAndFailedRowStayAvailableForRetry() async throws {
        let hub = AgentHub(offline: true)
        let agent = PhoneAgent(hub: hub, id: "fold")
        await agent.setVisible(true)
        #expect(agent.conversation.canWrite)
        #expect(agent.conversation.chat.messages.first?.id == "history")
        agent.conversation.draft = "Check the fold."
        #expect(await agent.conversation.send() == false)
        let failed = try #require(agent.conversation.chat.messages.last)
        #expect(failed.delivery?.state == "failed")
        #expect(PhoneManager.retryTitle(for: failed) == "Try again")
        #expect(agent.conversation.draft.isEmpty == false)
        await hub.offline(false)
        #expect(await agent.conversation.retry(failed))
        #expect(await hub.sends.last?.retryMessageId == failed.id)
        #expect(agent.conversation.draft.isEmpty)
    }

    @Test(arguments: [false, true])
    func stopNeedsAnOfferAndConfirmation(offersStop: Bool) async {
        let hub = AgentHub(stopOffered: offersStop)
        let agent = PhoneAgent(hub: hub, id: "fold")
        await agent.setVisible(true)
        #expect(agent.stopQuestion == (offersStop ? "Fold the leaflets is still working. Stop it?" : nil))
        #expect(await hub.stopped.isEmpty)
        await agent.confirmStop()
        #expect(await hub.stopped == (offersStop ? ["fold"] : []))
        #expect(agent.stopFailure == (offersStop ? "Stopping is switched off here for now." : nil))
    }

    @Test func managerSendCarriesTheLaneAndKeepsItsOwnDraft() async {
        let hub = AgentHub()
        let agent = PhoneAgent(hub: hub, id: "fold")
        let manager = PhoneManager(hub: hub)
        manager.adopt(.init(kind: .window, laneId: "paper"))
        await agent.setVisible(true)
        agent.conversation.draft = "Fold the corner."
        manager.draft = "Check the fold."
        let before = agent.conversation.draft
        #expect(await manager.send(from: .lane(agent.id)))
        #expect(await hub.sends.last?.threadId == "manager")
        #expect(await hub.sends.last?.page == Page.lane("fold").chatPlace.page)
        let kept = agent.conversation.draft == before
        #expect(kept)
        manager.draft = "Check the index."
        #expect(await manager.send())
        #expect(await hub.sends.last?.page == Page.manager.chatPlace.page)
    }

    @Test(.timeLimit(.minutes(1)))
    func returningDuringASendKeepsOneComposerAndItsNewDraft() async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = PhoneDraftFile(origin: "https://fold.example", root: root)
        let hub = AgentHub()
        let workspace = PhoneWorkspace(hub: hub, draftFile: file)
        await workspace.sceneChanged(.active)
        defer { workspace.pause() }
        let row = try workspaceRow(workspace)
        let agent = try await open(row, in: workspace)
        agent.conversation.draft = "Check the fold."
        await hub.holdSend()
        let sending = Task { await agent.conversation.send() }
        await hub.waitForSend()
        // Record the result so the held request is released even on a failed assertion.
        workspace.showChats(agent: nil, manager: false)
        workspace.openAgent(row)
        workspace.showChats(agent: row.lane.id, manager: false)
        let reopened = workspace.currentAgent ?? agent
        let ready = await waitUntil { reopened.conversation.canWrite }
        #expect(ready)
        #expect(reopened === agent)
        #expect(reopened.conversation.posting)
        #expect(await reopened.conversation.send() == false)
        reopened.conversation.draft = "Check the cover."
        await hub.resume()
        #expect(await sending.value)
        let wordsStayed = reopened.conversation.draft == "Check the cover."
        let fileStayed = try file.agent(row.lane.id).read() == reopened.conversation.draft
        #expect(wordsStayed)
        #expect(fileStayed)
        #expect(await hub.sends.count == 1)
    }

    @Test func reopeningTenTimesRefreshesOnceAndStartsOnTheAgent() async throws {
        let hub = AgentHub()
        let workspace = PhoneWorkspace(hub: hub)
        await workspace.sceneChanged(.active)
        defer { workspace.pause() }
        let row = try workspaceRow(workspace)
        let first = try await open(row, in: workspace)
        try #require(await waitUntil {
            await hub.reads.contains("/threads/lane:\(row.lane.id)")
        })
        for visit in 1...10 {
            await first.selectManager(true)
            workspace.showChats(agent: row.lane.id, manager: false)
            workspace.showChats(agent: nil, manager: false)
            let reopened = try await open(row, in: workspace)
            #expect(reopened === first)
            #expect(reopened.showsManager == false)
            let expected = visit + 1
            let refreshed = await waitUntil {
                await hub.reads.filter { $0 == "/threads/lane:\(row.lane.id)" }.count == expected
            }
            try #require(refreshed)
            #expect(await hub.reads.filter { $0 == "/lanes/\(row.lane.id)" }.count == expected)
        }
        let before = await hub.reads.count
        workspace.showChats(agent: nil, manager: false)
        await first.receive(.laneChanged(.init(laneId: row.lane.id)))
        #expect(await hub.reads.count == before)
    }

    @Test func anExpiredDraftAlsoLeavesTheCachedConversation() async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = PhoneDraftFile(origin: "https://fold.example", root: root)
        let hub = AgentHub()
        let workspace = PhoneWorkspace(hub: hub, draftFile: file)
        await workspace.sceneChanged(.active)
        defer { workspace.pause() }
        let row = try workspaceRow(workspace)
        let agent = try await open(row, in: workspace)
        agent.conversation.draft = "Check the fold."
        workspace.showChats(agent: nil, manager: false)
        try file.reconcileAgents([], now: Date().addingTimeInterval(-31 * 86_400))
        try await hub.removeFromRoster()
        await workspace.refresh()
        #expect(agent.conversation.draft.isEmpty)
        let expired = try file.agent(row.lane.id).read().isEmpty
        #expect(expired)
    }

    private func workspaceRow(_ workspace: PhoneWorkspace) throws -> PhoneAgents.Row {
        let lane = try #require(workspace.sidebar.view?.managerLanes.first)
        return .init(lane: lane, project: nil, ask: nil)
    }

    private func open(_ row: PhoneAgents.Row, in workspace: PhoneWorkspace) async throws -> PhoneAgent {
        workspace.openAgent(row)
        workspace.showChats(agent: row.lane.id, manager: false)
        let agent = try #require(workspace.currentAgent)
        try #require(await waitUntil { agent.conversation.canWrite })
        return agent
    }

    private func waitUntil(_ condition: () async -> Bool) async -> Bool {
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(2)
        repeat {
            if await condition() { return true }
            try? await Task.sleep(for: .milliseconds(10))
        } while clock.now < deadline
        return false
    }

    @Test func hiddenOrUnrelatedEventsDoNotReadTheThread() async {
        let hub = AgentHub()
        let agent = PhoneAgent(hub: hub, id: "fold")
        await agent.setVisible(true)
        await agent.receive(.threadChanged(.init(threadId: "lane:crease")))
        #expect(await hub.reads.filter { $0 == "/threads/lane:fold" }.count == 1)
        await agent.receive(.threadChanged(.init(threadId: "lane:fold")))
        #expect(await hub.reads.filter { $0 == "/threads/lane:fold" }.count == 2)
        await agent.setVisible(false)
        await agent.receive(.laneChanged(.init(laneId: "fold")))
        #expect(await hub.reads.filter { $0 == "/threads/lane:fold" }.count == 2)
        await agent.setVisible(true)
        #expect(await hub.reads.filter { $0 == "/threads/lane:fold" }.count == 3)
    }
}
