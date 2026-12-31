import Foundation
import Observation

@MainActor @Observable
final class PhoneAgent {
    enum Kind: String { case loading, window, session, gone }

    let id: Cockpit.LaneId
    let conversation: PhoneChat
    private let hub: any Hub
    private var visible = false
    private var needsLane = true
    private var readingLane = false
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

    func selectManager(_ selected: Bool) async {
        showsManager = selected
        updateConversationVisibility()
        if !selected { await conversation.refresh(.thread) }
    }

    private func updateConversationVisibility() {
        conversation.updateVisibility(visible && !showsManager && kind == .window)
    }

    func updateVisibility(_ value: Bool) {
        if value && !visible { needsLane = true }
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
        needsLane = true
        await readLane()
    }

    func receive(_ event: Cockpit.FeedEventBody) async {
        guard visible else { return }
        let thread = Page.lane(id).chatPlace.threadId
        switch event {
        case .messagePosted(let body) where body.threadId == thread: await conversation.refresh(.thread)
        case .threadChanged(let body) where body.threadId == thread: await conversation.refresh(.thread)
        case .laneChanged(let body) where body.laneId == id: await refresh()
        case .laneRemoved(let body) where body.laneId == id: await refresh()
        case .laneFiled(let body) where body.laneId == id: await refresh()
        default: break
        }
    }

    private func readLane() async {
        guard !readingLane else { return }
        readingLane = true
        defer { readingLane = false }
        while visible && needsLane {
            needsLane = false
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
            if !needsLane { await conversation.refresh(.thread) }
        }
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
