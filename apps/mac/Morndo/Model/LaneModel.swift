import Foundation
import MorndoCore
import Observation

@MainActor @Observable
final class LaneModel {
    enum TerminalChange {
        case reset(SessionAPI.ScreenSnapshot?)
        case output(Data)
    }

    struct Resolution: Identifiable {
        let id: String
        let words: String
    }

    let id: Cockpit.LaneId
    private let hub: any Hub
    private let onUnavailable: @MainActor (LaneModel) -> Void
    private var relay: (any LaneRelay)?
    private var generation = UUID()
    private var closed = false
    private var probing = false
    private var subscribing = false
    private var relayOpened = false
    private var sequence: UInt64 = 0
    private var turn = 0
    private var terminalSink: ((TerminalChange) -> Void)?
    private var terminalPending = Data()
    private var terminalInput = Data()
    private var sendingInput = false

    private(set) var view: Cockpit.LaneView?
    private(set) var state: SessionAPI.SessionState?
    private(set) var relayState: HubConnection = .reconnecting
    private(set) var hubOffline = false
    private(set) var attached = false
    private(set) var transcript = LaneTranscript()
    private(set) var actions: [SessionAPI.PendingAction] = []
    private(set) var resolved: [Resolution] = []
    private(set) var wholeActions: [String: SessionAPI.PendingAction] = [:]
    private(set) var fetchingActions: Set<String> = []
    private(set) var actionFailures: Set<String> = []
    private(set) var answering: Set<String> = []
    private(set) var older = false
    private(set) var paging = false
    private(set) var screen: SessionAPI.ScreenSnapshot?
    private(set) var queued = false
    private(set) var failure: String?
    private(set) var lifecyclePending = false
    /// Bumped after Start so the composer takes the keyboard once it is on screen.
    private(set) var composerFocusNonce = 0
    var draft = LaneDraft()

    init(hub: any Hub, id: Cockpit.LaneId, onUnavailable: @escaping @MainActor (LaneModel) -> Void = { _ in }) {
        self.hub = hub
        self.id = id
        self.onUnavailable = onUnavailable
    }

    var isOffline: Bool { hubOffline || relayState == .offline || (relayOpened && relayState == .reconnecting) }
    var terminal: Bool { view?.session?.engine == .pty }
    var canType: Bool { attached && !ending && state != .starting }
    var ending: Bool { state == .exited || state == .failed }
    var canInterrupt: Bool { attached && !terminal && (state == .running || state == .waiting) }

    var stateWord: String {
        guard let state, let view else { return view?.stateWord ?? "Connecting" }
        if state == .waiting && actions.isEmpty { return "Working" }
        switch state {
        case .starting where view.session?.state != .starting: return "Starting"
        case .idle where view.session?.state != .idle: return "Idle"
        case .running where view.session?.state != .running: return "Working"
        case .waiting where view.session?.state != .waiting:
            if let responder = view.waitsFor { return "Waits for \(responder.shortName.lowercased() == "you" ? "you" : responder.shortName)" }
            return "Waits for you"
        case .failed where view.session?.state != .failed, .exited where view.session?.state != .exited: return "Stopped"
        default: return view.stateWord
        }
    }

    /// Check HTTP as well as the relay. A stalled hub can keep a TCP connection open.
    func monitor() async {
        while !Task.isCancelled && !closed {
            await load()
            do { try await Task.sleep(for: .seconds(4)) }
            catch { return }
        }
    }

    func load() async {
        guard !closed, !probing else { return }
        probing = true
        defer { probing = false }
        do {
            let data = try await hub.getLane(id)
            guard !closed, !Task.isCancelled else { return }
            let incoming = try JSONDecoder().decode(Cockpit.LaneView.self, from: data)
            hubOffline = false
            if incoming.session?.sessionId != view?.session?.sessionId {
                disconnect()
            }
            view = incoming
            if let session = incoming.session?.sessionId {
                if relay == nil { connect() }
                if relayState == .connected { await subscribe(session) }
            }
        } catch HubFailure.unreachable {
            if !closed && !Task.isCancelled { hubOffline = true }
        } catch {
            guard !closed, !Task.isCancelled else { return }
            hubOffline = false
            if case HubFailure.http(let code, _) = error, code == 403 || code == 404 {
                invalidateAccess()
                return
            }
            if view == nil { failure = (error as? HubFailure)?.words(record: "lane") ?? "The lane could not be read." }
        }
    }

    func close() {
        guard !closed else { return }
        closed = true
        disconnect()
    }

    private func invalidateAccess() {
        view = nil
        draft = LaneDraft()
        close()
        onUnavailable(self)
    }

    private func disconnect() {
        generation = UUID()
        relay?.close()
        relay = nil
        relayState = .reconnecting
        relayOpened = false
        subscribing = false
        state = nil
        resolved = []
        clearSession()
    }

    private func clearSession() {
        attached = false
        sequence = 0
        transcript = LaneTranscript()
        actions = []
        wholeActions = [:]
        fetchingActions = []
        actionFailures = []
        answering = []
        older = false
        queued = false
        screen = nil
        terminalPending.removeAll()
        terminalInput.removeAll()
        terminalSink?(.reset(nil))
    }

    private func connect() {
        let generation = self.generation
        relay = hub.openLaneRelay { [weak self] signal in
            guard let self, self.generation == generation, !self.closed else { return }
            self.receive(signal)
        }
    }

    private func subscribe(_ session: String) async {
        guard !attached, !subscribing, let relay, session == view?.session?.sessionId else { return }
        subscribing = true
        let generation = self.generation
        do {
            _ = try await relay.call("session.subscribe", SessionAPI.SubscribeParams(sessionId: session))
        } catch SessionRelayError.Rpc(let code, _) where code == -32050 {
            if self.generation == generation { invalidateAccess() }
        } catch {
            // The next healthy lane read or relay connection retries the subscription.
        }
        if self.generation == generation { subscribing = false }
    }

    private func receive(_ signal: LaneSignal) {
        switch signal {
        case .state(let state):
            relayState = state
            if state == .connected {
                relayOpened = true
                if let session = view?.session?.sessionId {
                    Task { await subscribe(session) }
                }
            }
        case .snapshot(let id, let snapshot) where view?.session?.sessionId == id && snapshot.session.sessionId == id:
            attached = true
            sequence = snapshot.session.lastSeq
            state = snapshot.session.state
            transcript.replace(with: snapshot.items)
            if !resolved.isEmpty {
                transcript.restoreOutcomes(resolved.map(\.words), marker: LaneTranscript.outcomeMarker)
            }
            actions = snapshot.pendingActions.sorted { $0.requestedAt.rawValue < $1.requestedAt.rawValue }
            wholeActions = wholeActions.filter { actionID, request in
                actions.contains { $0.actionId == actionID && LaneApproval.fullRequest($0, whole: request) == request }
            }
            older = snapshot.olderItems == true
            if state != .running { queued = false }
            screen = snapshot.screen
            terminalPending.removeAll()
            terminalSink?(.reset(screen))
        case .event(let frame) where attached && frame.sessionId == view?.session?.sessionId && frame.seq > sequence:
            sequence = frame.seq
            apply(frame)
        case .removed(let id, let reason) where view?.session?.sessionId == id:
            if reason == "forbidden" {
                invalidateAccess()
            } else {
                clearSession()
                resolved = []
                failure = "The session could not be restored."
            }
        case .unreadable:
            failure = "The session sent an update this app could not read."
            guard let session = view?.session?.sessionId else { return }
            attached = false
            Task { await subscribe(session) }
        default: break
        }
    }

    private func apply(_ frame: SessionAPI.EventEnvelope) {
        transcript.apply(frame.event, at: frame.at)
        switch frame.event {
        case .state(let update):
            state = update.state
            if update.state == .idle || ending { queued = false }
        case .exited:
            if !ending { state = .exited }
            queued = false
        case .turnCompleted:
            turn += 1
            queued = false
            // A turn that ends with a request still open has cancelled it. The process does not always send a cancel frame.
            if !actions.isEmpty {
                for action in actions {
                    noteResolved(id: action.actionId, words: "Request cancelled.")
                    wholeActions[action.actionId] = nil
                    actionFailures.remove(action.actionId)
                    answering.remove(action.actionId)
                }
                actions = []
            }
        case .actionRequested(let request):
            if let index = actions.firstIndex(where: { $0.actionId == request.action.actionId }) {
                actions[index] = request.action
            } else {
                actions.append(request.action)
            }
        case .actionResolved(let result):
            actions.removeAll { $0.actionId == result.actionId }
            wholeActions[result.actionId] = nil
            actionFailures.remove(result.actionId)
            let words: String
            switch result.resolution {
            case .cancelled: words = "Request cancelled."
            case .withdrawn: words = "Request withdrawn."
            default:
                words = result.by.map { "Answered by \(Self.person($0))." } ?? "Request answered."
            }
            noteResolved(id: result.actionId, words: words)
        case .output(let output):
            if let bytes = Data(base64Encoded: output.data) {
                if let terminalSink { terminalSink(.output(bytes)) }
                else if terminalPending.count + bytes.count <= 1024 * 1024 { terminalPending.append(bytes) }
                else {
                    attached = false
                    let session = frame.sessionId
                    Task { await subscribe(session) }
                }
            }
        default: break
        }
    }

    private static func person(_ id: String) -> String {
        LaneApproval.label(id.split(separator: "-").map { $0.capitalized }.joined(separator: " "))
    }

    private func noteResolved(id: String, words: String) {
        resolved.append(Resolution(id: id, words: words))
        transcript.recordOutcome(words, marker: LaneTranscript.outcomeMarker)
    }

    func armComposer() { composerFocusNonce += 1 }

    func history() async {
        guard older, !paging, let relay, let session = view?.session?.sessionId,
              let before = transcript.items.first?.id else { return }
        paging = true
        let generation = self.generation
        defer { paging = false }
        do {
            let data = try await relay.call("session.history", SessionAPI.HistoryParams(before: before, sessionId: session))
            let page = try JSONDecoder().decode(SessionAPI.HistoryResult.self, from: data)
            guard self.generation == generation, attached, transcript.items.first?.id == before else { return }
            transcript.prepend(page.items)
            older = page.more
        } catch { if self.generation == generation { failure = "Earlier messages could not be loaded. Try again." } }
    }

    func expand(_ item: LaneTranscript.Entry) async {
        guard item.truncated, let relay, let session = view?.session?.sessionId else { return }
        let generation = self.generation
        do {
            let data = try await relay.call("session.item", SessionAPI.ItemParams(itemId: item.id, sessionId: session))
            let full = try JSONDecoder().decode(SessionAPI.ItemResult.self, from: data)
            guard self.generation == generation, attached else { return }
            transcript.update(full.item)
        } catch { if self.generation == generation { failure = "The full entry could not be loaded. Try again." } }
    }

    func fullRequest(_ action: SessionAPI.PendingAction) -> SessionAPI.PendingAction? {
        LaneApproval.fullRequest(action, whole: wholeActions[action.actionId])
    }

    func fetch(_ action: SessionAPI.PendingAction) async {
        guard action.truncated == true, fullRequest(action) == nil, let relay, let session = view?.session?.sessionId,
              fetchingActions.insert(action.actionId).inserted else { return }
        actionFailures.remove(action.actionId)
        let generation = self.generation
        defer { if self.generation == generation { fetchingActions.remove(action.actionId) } }
        do {
            let data = try await relay.call("session.action", SessionAPI.ActionParams(actionId: action.actionId, sessionId: session))
            let result = try JSONDecoder().decode(SessionAPI.ActionResult.self, from: data)
            guard self.generation == generation, actions.contains(action) else { return }
            if LaneApproval.fullRequest(action, whole: result.action) != nil { wholeActions[action.actionId] = result.action }
            else { actionFailures.insert(action.actionId) }
        } catch {
            if self.generation == generation, actions.contains(action) { actionFailures.insert(action.actionId) }
        }
    }

    func approve(_ action: SessionAPI.PendingAction, remember: Bool = false) async {
        guard let whole = fullRequest(action) else { return }
        let answer: SessionAPI.Answer
        switch action.kind {
        case .permission: answer = .allow(.init(inputSha256: whole.inputSha256, remember: remember ? true : nil))
        case .plan: answer = .approvePlan(.init(inputSha256: whole.inputSha256))
        default: return
        }
        await answerAction(action, answer)
    }

    func answerAction(_ action: SessionAPI.PendingAction, _ answer: SessionAPI.Answer) async {
        guard attached, !isOffline, actions.contains(action), let relay, let session = view?.session?.sessionId,
              answering.insert(action.actionId).inserted else { return }
        let generation = self.generation
        defer { if self.generation == generation { answering.remove(action.actionId) } }
        do {
            _ = try await relay.call("session.answer", SessionAPI.AnswerParams(actionId: action.actionId, answer: answer, sessionId: session))
        } catch SessionRelayError.Rpc(let code, _) where code == -32010 {
            // The winning resolution is also delivered on the timeline.
            if self.generation == generation, actions.contains(action) {
                actions.removeAll { $0.actionId == action.actionId }
            }
        } catch {
            if self.generation == generation { failure = "The answer could not be sent. Try again." }
        }
    }

    func send() async {
        guard canType, let session = view?.session?.sessionId, let relay, let text = draft.begin() else { return }
        if isOffline { draft.finish(text, succeeded: false); return }
        let sentDuringTurn = state == .running
        let turn = self.turn
        do {
            _ = try await relay.call("session.send", SessionAPI.SendParams(sessionId: session, text: text))
            draft.finish(text, succeeded: true)
            if sentDuringTurn, self.turn == turn, state == .running { queued = true }
        } catch { draft.finish(text, succeeded: false) }
    }

    func interrupt() async {
        guard canInterrupt, !isOffline, let relay, let session = view?.session?.sessionId else { return }
        do { _ = try await relay.call("session.interrupt", SessionAPI.SessionParams(sessionId: session)) }
        catch { failure = "The turn could not be stopped. Try again." }
    }

    func changeLife(_ act: String) async {
        guard attached, !isOffline, !lifecyclePending else { return }
        lifecyclePending = true
        defer { lifecyclePending = false }
        do {
            try await hub.send(.laneAct(.init(act: act, laneId: id)))
            await load()
        } catch { failure = (error as? HubFailure)?.words(record: "lane") ?? "The lane could not be changed." }
    }

    func dismissFailure() { failure = nil }

    func watchTerminal(_ sink: ((TerminalChange) -> Void)?) {
        terminalSink = sink
        guard let sink else { return }
        sink(.reset(screen))
        if !terminalPending.isEmpty {
            sink(.output(terminalPending))
            terminalPending.removeAll()
        }
    }

    func typeTerminal(_ data: Data) {
        guard canType, !isOffline, terminalInput.count + data.count <= 1024 * 1024 else { return }
        terminalInput.append(data)
        guard !sendingInput else { return }
        sendingInput = true
        Task {
            defer { sendingInput = false }
            while !terminalInput.isEmpty, let relay, let session = view?.session?.sessionId, !closed {
                let bytes = terminalInput
                terminalInput.removeAll()
                do { _ = try await relay.call("session.input", SessionAPI.InputParams(data: bytes.base64EncodedString(), sessionId: session)) }
                catch { failure = "Terminal input could not be sent."; break }
            }
        }
    }

    func resizeTerminal(cols: Int, rows: Int) async {
        guard let cols = UInt16(exactly: cols), let rows = UInt16(exactly: rows), cols > 0, rows > 0,
              canType, !isOffline, let session = view?.session?.sessionId, let relay else { return }
        _ = try? await relay.call("session.resize", SessionAPI.ResizeParams(cols: cols, rows: rows, sessionId: session))
    }
}
