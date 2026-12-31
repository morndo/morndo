import Foundation
import Observation

@MainActor @Observable
final class PhoneAgent {
    enum Kind: String { case loading, window, session, gone }

    let id: Cockpit.LaneId
    let conversation: PhoneChat
    private let hub: any Hub
    private var visible = false
    private var needsLane = false
    private var needsThread = false
    @ObservationIgnored private var readTask: Task<Void, Never>?
    private(set) var kind: Kind = .loading
    private(set) var lane: Cockpit.LaneView?
    private(set) var readFailure: String?
    private(set) var stopFailure: String?
    private(set) var stopping = false
    private var stopKey: String?
    private(set) var showsManager = false

    init(hub: any Hub, id: Cockpit.LaneId, draftFile: PhoneDraftFile? = nil) {
        self.hub = hub
        self.id = id
        conversation = PhoneChat(hub: hub, draftFile: draftFile?.agent(id), page: .lane(id))
    }

    func prepareToOpen() {
        showsManager = false
        updateVisibility(false)
    }

    func selectManager(_ selected: Bool) async {
        showsManager = selected
        updateConversationVisibility()
        if !selected, visible {
            needsThread = true
            startRead()
            await readTask?.value
        }
    }

    private func updateConversationVisibility() {
        conversation.updateVisibility(visible && !showsManager && kind == .window)
    }

    func updateVisibility(_ value: Bool) {
        visible = value
        updateConversationVisibility()
    }

    func setVisible(_ value: Bool) async {
        let opening = value && !visible
        updateVisibility(value)
        if opening { await refresh() }
    }

    func refresh() async {
        guard visible else { return }
        requestRefresh()
        await readTask?.value
    }

    func requestRefresh() {
        guard visible else { return }
        needsLane = true
        needsThread = true
        startRead()
    }

    func requestRead(for event: Cockpit.FeedEventBody) {
        guard visible else { return }
        let thread = Page.lane(id).chatPlace.threadId
        switch event {
        case .messagePosted(let body) where body.threadId == thread: needsThread = true
        case .threadChanged(let body) where body.threadId == thread: needsThread = true
        case .laneChanged(let body) where body.laneId == id: return requestRefresh()
        case .laneRemoved(let body) where body.laneId == id: return requestRefresh()
        case .laneFiled(let body) where body.laneId == id: return requestRefresh()
        default: return
        }
        startRead()
    }

    func receive(_ event: Cockpit.FeedEventBody) async {
        guard visible else { return }
        requestRead(for: event)
        await readTask?.value
    }

    private func startRead() {
        guard readTask == nil else { return }
        readTask = Task { await drainReads() }
    }

    // Consume each dirty bit at the start of its read. The feed can mark it
    // again while the read is suspended, without starting a second reader.
    private func drainReads() async {
        defer { readTask = nil }
        while visible && (needsLane || needsThread) {
            if needsLane {
                needsLane = false
                await readLane()
            }
            if visible && !needsLane && needsThread {
                needsThread = false
                await conversation.refresh(.thread)
            }
        }
    }

    private func readLane() async {
        do {
            let data = try await hub.getLane(id)
            do { lane = try JSONDecoder().decode(Cockpit.LaneView.self, from: data) }
            catch { throw HubFailure.undecodable("lane") }
            kind = lane?.session == nil ? .window : .session
            readFailure = nil
        } catch let failure as HubFailure where failure.isNotFound {
            lane = nil
            kind = .gone
            readFailure = nil
        } catch {
            readFailure = (error as? HubFailure)?.words(record: "lane") ?? "The hub cannot be reached."
        }
        conversation.allowAgentWriting(kind == .window)
        updateConversationVisibility()
    }

    var stopQuestion: String? {
        guard let lane, lane.acts.contains(where: { $0.id == "stop" && $0.target == nil }) else { return nil }
        let working = switch lane.session?.state {
        case .running, .waiting: true
        case nil: lane.state == .ok || lane.state == .warn
        default: false
        }
        return working ? "\(lane.title) is still working. Stop it?" : "Stop \(lane.title)?"
    }

    func confirmStop() async {
        guard stopQuestion != nil, !stopping else { return }
        stopping = true
        stopFailure = nil
        defer { stopping = false }
        let key = stopKey ?? hub.actionKeys.fresh()
        stopKey = key
        do {
            try await hub.send(.laneAct(.init(act: "stop", laneId: id)), key: key)
            stopKey = nil
            await refresh()
        } catch let failure as HubFailure {
            if case .http(_, let problem) = failure { stopKey = nil; stopFailure = problem?.detail }
            if stopFailure?.isEmpty != false { stopFailure = failure.words(record: "lane") }
        } catch {
            stopFailure = "The hub cannot be reached."
        }
    }
}
