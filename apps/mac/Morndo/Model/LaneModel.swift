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
        /// The tool call the request was about, when this app saw the request.
        var about: String? = nil
    }

    let id: Cockpit.LaneId
    private let hub: any Hub
    private let onUnavailable: @MainActor (LaneModel) -> Void
    private let onCloseStateChanged: @MainActor (LaneModel, CloseState) -> Void
    private let onStopRequested: @MainActor (LaneModel) -> Void
    /// The workspace's people as the window knows them now, to name who answered or wrote.
    let people: @MainActor () -> PersonNames
    private var relay: (any LaneRelay)?
    private var generation = UUID()
    private var closed = false
    /// Nil when no read is in progress. A close request can join an existing read.
    private var loadWaiters: [CheckedContinuation<Void, Never>]?
    private var subscribing = false
    private var relayOpened = false
    private var sequence: UInt64 = 0
    private var turn = 0
    private var terminalSink: ((TerminalChange) -> Void)?
    private var terminalPending = Data()
    private var terminalInput = Data()
    /// Whether the person typed any of what waits in `terminalInput` (a key, a paste), not only the terminal's replies.
    private var terminalTyped = false
    private var sendingInput = false
    private var wantedSize: (cols: UInt16, rows: UInt16)?
    private var confirming = false

    private(set) var view: Cockpit.LaneView?
    private(set) var state: SessionAPI.SessionState? {
        didSet { if state != nil { onCloseStateChanged(self, closeState) } }
    }
    private(set) var relayState: HubConnection = .reconnecting
    private(set) var hubOffline = false
    private(set) var attached = false
    /// The hub wants a fresh passkey for something this lane did on its own (the terminal's size, an attach, earlier
    /// messages): the lane says so, and the check opens only when the person presses its button.
    private(set) var stepUpWaiting = false
    private(set) var transcript = LaneTranscript() { didSet { dropArrived() } }
    /// Messages the person sent that the conversation does not have yet (`noteSent`): they stand in the thread, marked as
    /// waiting, and go once the conversation has them.
    private(set) var sentNotes: [SentNote] = []
    private(set) var actions: [SessionAPI.PendingAction] = []
    private(set) var resolved: [Resolution] = []
    private(set) var wholeActions: [String: SessionAPI.PendingAction] = [:]
    private(set) var fetchingActions: Set<String> = []
    private(set) var actionFailures: Set<String> = []
    private(set) var answering: Set<String> = []
    private(set) var older = false
    private(set) var paging = false
    private(set) var screen: SessionAPI.ScreenSnapshot?
    /// The title the terminal's program set (a shell names its folder, an editor its file), cleaned for the lane's header;
    /// nil while it set none.
    private(set) var terminalTitle: String?
    /// The session as the runtime describes it: its folder (paths are shown relative to it), its title, when it began.
    private(set) var session: SessionAPI.SessionInfo?
    /// When this app first saw each item, from the event that brought it (snapshots carry no times).
    private(set) var times: [String: SessionAPI.Timestamp] = [:]
    private(set) var snapshotSeenAt: Date?
    private(set) var snapshotReceivedAt: ContinuousClock.Instant?
    @ObservationIgnored private(set) var seenRelayUserIds = Set<String>()
    @ObservationIgnored private(set) var seenRelayReceiptTags = Set<String>()
    /// How long each thinking block took, in seconds, when this app saw it start and end.
    private(set) var thinkingSeconds: [String: Int] = [:]
    /// When this app saw a thinking block start (only then can it say how long it took).
    private var thinkingStarted: [String: SessionAPI.Timestamp] = [:]
    /// The models Claude Code offered when the session started, when this app saw it start.
    private(set) var models: [SessionAPI.ServerModel] = []
    /// A message sent and not yet in the conversation. `baseline` is how many messages with these words the conversation
    /// had (and sends of them still waited) when it was sent: it has arrived once the conversation has more than that.
    struct SentNote: Identifiable, Equatable {
        let id: String
        let text: String
        let note: String
        let by: String?
        let baseline: Int
    }

    var queued: Bool { LaneQueue.showsNote(items: transcript.items, state: state) }
    private(set) var failure: String?
    private(set) var lifecyclePending = false
    /// Bumped after Start so the composer takes the keyboard once it is on screen.
    private(set) var composerFocusNonce = 0
    /// Bumped by the page's "Answer in the chat": the chat's conversation goes to its end and its requests to the first.
    private(set) var answerNonce = 0
    var draft = LaneDraft()
    /// The conversation's tool rows' words, kept across the builds that every streamed piece makes.
    let toolSummaries = ToolSummaryCache()
    /// The models the menu offers: the ones the agent reported when it started, or, for a lane opened after that (the agent
    /// says them once, and a session snapshot does not keep them), Claude Code's own names for its models.
    var modelChoices: [SessionAPI.ServerModel] {
        if !models.isEmpty { return models }
        return session?.engine == .claude ? Self.standardModels : []
    }

    /// Claude Code's names for its models, which `session.setModel` takes.
    static let standardModels: [SessionAPI.ServerModel] = ["default", "opus", "sonnet", "haiku"].map { SessionAPI.ServerModel(value: $0) }

    /// The name of the model in use, when it is one of the choices: the button's label. Nil keeps the engine's name.
    var modelName: String? {
        guard let current = session?.claude?.model, let model = modelChoices.first(where: { $0.value == current }) else { return nil }
        return model.displayName ?? model.value
    }

    /// The conversation built last and what it was built from (`conversation(me:people:)`).
    @ObservationIgnored var conversationKept: (inputs: ConversationInputs, conversation: LaneConversation)?

    init(hub: any Hub, id: Cockpit.LaneId, onUnavailable: @escaping @MainActor (LaneModel) -> Void = { _ in },
         onCloseStateChanged: @escaping @MainActor (LaneModel, CloseState) -> Void = { _, _ in },
         onStopRequested: @escaping @MainActor (LaneModel) -> Void = { _ in },
         people: @escaping @MainActor () -> PersonNames = { PersonNames() }) {
        self.hub = hub
        self.id = id
        self.people = people
        self.onUnavailable = onUnavailable
        self.onCloseStateChanged = onCloseStateChanged
        self.onStopRequested = onStopRequested
    }

    var isOffline: Bool { hubOffline || relayState == .offline || (relayOpened && relayState == .reconnecting) }
    /// The hub's time now, or this Mac's before the hub has said.
    var hubNow: Date { hub.hubNow ?? Date() }
    var terminal: Bool { view?.session?.engine == .pty }
    /// A lane run by a coding agent: its page is the overview and its conversation is the chat's (look round 06, LD2a).
    /// A terminal lane keeps its terminal on the page; a lane without a session keeps the hub's thread in the chat.
    var converses: Bool { view?.session != nil && !terminal }
    var canType: Bool { attached && !ending && state != .starting }
    var ending: Bool { state == .exited || state == .failed }
    var canInterrupt: Bool { attached && !terminal && (state == .running || state == .waiting) }

    enum CloseState {
        case working, ended, other

        init(_ view: Cockpit.LaneView) {
            self.init(session: view.session?.state, lane: view.state)
        }

        init(session: Cockpit.SessionState?, lane: Cockpit.LaneState?) {
            switch session {
            case .running, .waiting: self = .working
            case .exited, .failed: self = .ended
            case nil where lane == .ok || lane == .warn: self = .working
            default: self = .other
            }
        }
    }

    var closeState: CloseState {
        switch state {
        case .running, .waiting: return .working
        case .exited, .failed: return .ended
        case nil: return view.map(CloseState.init) ?? .other
        default: return .other
        }
    }

    var closeNeedsConfirmation: Bool { closeState != .ended }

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

    func load(waitForCurrent: Bool = false) async {
        guard !closed else { return }
        if loadWaiters != nil {
            if waitForCurrent { await withCheckedContinuation { loadWaiters?.append($0) } }
            return
        }
        loadWaiters = []
        defer {
            let waiters = loadWaiters
            loadWaiters = nil
            waiters?.forEach { $0.resume() }
        }
        do {
            let data = try await hub.getLane(id)
            guard !closed, !Task.isCancelled else { return }
            let incoming = try JSONDecoder().decode(Cockpit.LaneView.self, from: data)
            hubOffline = false
            if incoming.session?.sessionId != view?.session?.sessionId {
                disconnect()
            }
            view = incoming
            onCloseStateChanged(self, CloseState(incoming))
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
        stepUpWaiting = false
        wantedSize = nil
        state = nil
        resolved = []
        clearSession()
        session = nil
        models = []
    }

    private func clearSession() {
        attached = false
        sequence = 0
        transcript = LaneTranscript()
        snapshotSeenAt = nil
        snapshotReceivedAt = nil
        seenRelayUserIds.removeAll()
        seenRelayReceiptTags.removeAll()
        actions = []
        wholeActions = [:]
        fetchingActions = []
        actionFailures = []
        answering = []
        older = false
        screen = nil
        terminalTitle = nil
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
            if self.generation == generation { noteStepUp(error) }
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
            session = snapshot.session
            snapshotSeenAt = Date()
            snapshotReceivedAt = .now
            for item in snapshot.items { rememberRelayUser(item) }
            transcript.replace(with: snapshot.items)
            #if DEBUG
            if let turns = DebugConversation.turns { transcript.prepend(DebugConversation.items(turns: turns)) }
            #endif
            if !resolved.isEmpty {
                transcript.restoreOutcomes(resolved.map { (words: $0.words, about: $0.about) }, marker: LaneTranscript.outcomeMarker)
            }
            actions = snapshot.pendingActions.sorted { $0.requestedAt.rawValue < $1.requestedAt.rawValue }
            wholeActions = wholeActions.filter { actionID, request in
                actions.contains { $0.actionId == actionID && LaneApproval.fullRequest($0, whole: request) == request }
            }
            older = snapshot.olderItems == true
            screen = snapshot.screen
            noteTerminalTitle(snapshot.screen?.title)
            terminalPending.removeAll()
            terminalSink?(.reset(screen))
        case .event(let frame) where attached && frame.sessionId == view?.session?.sessionId && frame.seq > sequence:
            sequence = frame.seq
            apply(frame.event, at: frame.at, sessionId: frame.sessionId)
        case .removed(let id, let reason) where view?.session?.sessionId == id:
            if reason == "forbidden" {
                invalidateAccess()
            } else {
                onCloseStateChanged(self, .ended)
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

    func apply(_ event: SessionAPI.Event, at: SessionAPI.Timestamp = "2026-01-01T00:00:00.000Z", sessionId: String = "") {
        noteTime(of: event, at: at)
        if case .itemCompleted(let completed) = event { rememberRelayUser(completed.item) }
        // A program's output never touches the conversation. Left alone, the transcript does not tell the views that read
        // it (the lane's header, by its title) to draw again for every piece of a terminal's output.
        if case .output = event {} else { transcript.apply(event, at: at) }
        switch event {
        case .state(let update):
            state = update.state
        case .exited(let exit):
            if !ending { state = .exited }
            // How it ended, for the page's "It stopped." (the snapshot carries it; the live event too).
            if var info = session {
                info.exit = SessionAPI.ExitInfo(at: at, code: exit.code, signal: exit.signal)
                session = info
            }
        case .turnCompleted:
            turn += 1
        case .actionRequested(let request):
            if let index = actions.firstIndex(where: { $0.actionId == request.action.actionId }) {
                actions[index] = request.action
            } else {
                actions.append(request.action)
            }
        case .actionResolved(let result):
            let about = actions.first { $0.actionId == result.actionId }?.toolUseId
            actions.removeAll { $0.actionId == result.actionId }
            wholeActions[result.actionId] = nil
            actionFailures.remove(result.actionId)
            noteResolved(id: result.actionId, words: Self.outcome(result, people: people()), about: about)
        case .claudeReady(let ready):
            models = ready.models
        case .claudeSettings(let settings):
            if let model = settings.model, var info = session {
                info.claude = SessionAPI.ClaudeInfo(model: model, permissionMode: settings.permissionMode ?? info.claude?.permissionMode)
                session = info
            }
        case .output(let output):
            if let bytes = Data(base64Encoded: output.data) {
                if let terminalSink { terminalSink(.output(bytes)) }
                else if terminalPending.count + bytes.count <= 1024 * 1024 { terminalPending.append(bytes) }
                else {
                    attached = false
                    Task { await subscribe(sessionId) }
                }
            }
        default: break
        }
    }

    /// Who answered a request and how, in words for the line drawn on the call it was about: "Answered by you.",
    /// "Allowed by Lea Brandt.", named as the workspace names them.
    static func outcome(_ result: SessionAPI.EventActionResolved, people: PersonNames = PersonNames()) -> String {
        let who = result.by.map { " by \(people.inSentence($0))" } ?? ""
        switch result.resolution {
        case .cancelled: return "Request cancelled."
        case .withdrawn: return "Request withdrawn."
        case .allowed: return "Allowed\(who)."
        case .denied: return "Denied\(who)."
        case .approved: return "Plan approved\(who)."
        case .rejected: return "Plan sent back\(who)."
        case .answered, .unknown: return result.by.map { "Answered by \(people.inSentence($0))." } ?? "Request answered."
        }
    }

    private func noteResolved(id: String, words: String, about: String?) {
        resolved.append(Resolution(id: id, words: words, about: about))
        transcript.recordOutcome(words, marker: LaneTranscript.outcomeMarker, about: about)
    }

    /// The time an item first came, and how long a thinking block took. Kept by item id across snapshots.
    private func noteTime(of event: SessionAPI.Event, at: SessionAPI.Timestamp) {
        let id: String?
        switch event {
        case .itemStarted(let start):
            id = start.itemId
            if start.kind == .thinking, thinkingStarted[start.itemId] == nil { thinkingStarted[start.itemId] = at }
        case .itemDelta(let delta): id = delta.itemId
        case .itemCompleted(let completed):
            id = Self.itemID(completed.item)
            if case .thinking(let thinking) = completed.item, thinkingSeconds[thinking.itemId] == nil,
               let began = thinkingStarted[thinking.itemId].flatMap(Self.date), let ended = Self.date(at) {
                thinkingSeconds[thinking.itemId] = max(1, Int(ended.timeIntervalSince(began).rounded()))
            }
        default: id = nil
        }
        if let id, times[id] == nil { times[id] = at }
    }

    private static func itemID(_ item: SessionAPI.Item) -> String? {
        switch item {
        case .user(let value): value.itemId
        case .assistant(let value): value.itemId
        case .thinking(let value): value.itemId
        case .toolUse(let value): value.itemId
        case .toolResult(let value): value.itemId
        case .notice(let value): value.itemId
        case .compaction(let value): value.itemId
        case .unknown: nil
        }
    }

    private static let fractional: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter
    }()
    private static let whole = ISO8601DateFormatter()

    static func date(_ timestamp: SessionAPI.Timestamp) -> Date? {
        fractional.date(from: timestamp.rawValue) ?? whole.date(from: timestamp.rawValue)
    }

    /// When an entry came: from the event that brought it, or for the conversation's first message the session's
    /// own start.
    func time(of entry: LaneTranscript.Entry) -> Date? {
        if let at = times[entry.id] { return Self.date(at) }
        if !older, let session, entry.kind == .user, entry.parent == nil,
           transcript.items.first(where: { $0.kind == .user && $0.parent == nil })?.id == entry.id {
            return Self.date(session.createdAt)
        }
        return nil
    }

    /// The lane's title (look slice, LD2): the session's own summary title when it has one, else the first line of the
    /// first message, cut at a word.
    var title: String {
        let first = older ? nil : transcript.items.first { $0.kind == .user && $0.parent == nil }?.text
        return LaneTitle.pick(sessionTitle: session?.title, firstMessage: first ?? view?.title, laneTitle: view?.title ?? "Lane")
    }

    /// The lane's folder on its host.
    var folder: String? { session?.cwd }

    /// Takes the title the terminal's program set (an escape sequence it prints, or the pane's snapshot).
    func noteTerminalTitle(_ title: String?) {
        let next = title.flatMap(Self.cleanTitle)
        if terminalTitle != next { terminalTitle = next }
    }

    /// A program's title as the header shows it: the program chooses it, so only its words are kept. Control and invisible
    /// characters go (a bidi override would turn what follows around), a run of spaces is one, and it is cut at 80
    /// characters. Nothing left is no title.
    static func cleanTitle(_ raw: String) -> String? {
        var words = ""
        var space = false
        for scalar in raw.unicodeScalars {
            switch scalar.properties.generalCategory {
            case .control, .format, .lineSeparator, .paragraphSeparator, .privateUse, .surrogate, .unassigned:
                continue
            case .spaceSeparator:
                space = true
            default:
                if space, !words.isEmpty { words.append(" ") }
                space = false
                words.unicodeScalars.append(scalar)
            }
        }
        guard !words.isEmpty else { return nil }
        return words.count > 80 ? String(words.prefix(79)) + "\u{2026}" : words
    }

    func setModel(_ model: String) async {
        guard attached, !isOffline, let relay, let session = view?.session?.sessionId else { return }
        do { _ = try await relay.call("session.setModel", SessionAPI.SetModelParams(model: model, sessionId: session)) }
        catch { failure = Self.words(error, "The model could not be changed. Try again.") }
    }

    func armComposer() { composerFocusNonce += 1 }

    /// "Answer in the chat": the chat shows the newest of the conversation and the first open ask.
    func requestAnswer() { answerNonce += 1 }

    private func rememberRelayUser(_ item: SessionAPI.Item) {
        guard case .user(let user) = item, user.parentToolUseId == nil else { return }
        seenRelayUserIds.insert(user.itemId)
        if let tag = user.managerReceiptTag { seenRelayReceiptTags.insert(tag) }
    }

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
            for item in page.items { rememberRelayUser(item) }
            transcript.prepend(page.items)
            older = page.more
        } catch {
            if self.generation == generation, !noteStepUp(error) { failure = "Earlier messages could not be loaded. Try again." }
        }
    }

    func expand(_ item: LaneTranscript.Entry) async {
        guard item.truncated, let relay, let session = view?.session?.sessionId else { return }
        let generation = self.generation
        do {
            let data = try await relay.call("session.item", SessionAPI.ItemParams(itemId: item.id, sessionId: session))
            let full = try JSONDecoder().decode(SessionAPI.ItemResult.self, from: data)
            guard self.generation == generation, attached else { return }
            transcript.update(full.item)
        } catch {
            if self.generation == generation, !noteStepUp(error) { failure = "The full entry could not be loaded. Try again." }
        }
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
            if self.generation == generation { failure = Self.words(error, "The answer could not be sent. Try again.") }
        }
    }

    func send(again: Bool = false) async {
        guard canType, let session = view?.session?.sessionId, let relay else { return }
        if again && (!draft.failed || draft.failedWithEdits) { return }
        let retry = again ? draft.retryKey.flatMap { $0.sessionID == session ? $0 : nil } : nil
        if again && draft.outcome == .maybe && retry == nil {
            draft.blockRetry()
            return
        }
        guard let text = draft.begin() else { return }
        if isOffline {
            draft.finish(text, succeeded: false, outcome: retry == nil ? .refused : .maybe, retryKey: retry)
            return
        }
        let key = retry?.value ?? UUID().uuidString
        let before = arrivedCount(of: text)
        let params = SessionAPI.SendParams(sessionId: session, text: text)
        do {
            if let retry {
                _ = try await relay.call("session.send", params, key: retry.value)
            } else {
                _ = try await relay.sendNewMessage(params, key: key)
            }
            draft.finish(text, succeeded: true)
            noteSent(text, waiting: "Sending", by: nil, before: before)
        } catch {
            // A refusal of this retry leaves the original attempt in doubt.
            let outcome = retry == nil ? Self.sendOutcome(for: error) : .maybe
            let keptKey: LaneDraft.RetryKey?
            if case SessionRelayError.UnkeyedSendUncertain = error {
                keptKey = nil
            } else {
                keptKey = outcome == .maybe ? LaneDraft.RetryKey(sessionID: session, value: key) : nil
            }
            let retryBlocked: Bool
            if case SessionRelayError.KeyedCallsUnsupported = error { retryBlocked = true }
            else { retryBlocked = false }
            draft.finish(text, succeeded: false, outcome: outcome, retryKey: keptKey, retryBlocked: retryBlocked)
            if case HubFailure.stepUp = error { failure = Self.words(error, "") }
        }
    }

    /// The conversation's count of the person's messages with these words.
    func arrivedCount(of text: String) -> Int {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty else { return 0 }
        return transcript.items.filter { $0.kind == .user && $0.parent == nil && $0.text.contains(words) }.count
    }

    /// A message the person sent went out: it stands in the thread at once, marked with what it waits for, until the
    /// conversation has it (the Manager's queue may hold it a while). Then it sits where the conversation puts it, once.
    /// `before` is the conversation's count of these words from before the send began (`arrivedCount`), so a message that
    /// arrived while the send was still going is not waited for.
    func noteSent(_ text: String, waiting note: String, by: String?, before: Int? = nil) {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty else { return }
        let ahead = sentNotes.filter { $0.text == words }.count
        sentNotes.append(SentNote(id: "waiting-\(UUID().uuidString)", text: words, note: note, by: by, baseline: (before ?? arrivedCount(of: words)) + ahead))
        conversationKept = nil
    }

    /// The sent messages the conversation does not have yet, oldest first.
    var waitingNotes: [SentNote] {
        sentNotes.filter { arrivedCount(of: $0.text) <= $0.baseline }
    }

    private func dropArrived() {
        guard !sentNotes.isEmpty else { return }
        let waiting = waitingNotes
        if waiting.count != sentNotes.count { sentNotes = waiting }
    }

    /// Whether a send that failed may have reached the session. The relay dropped after the frame went out, or sent back
    /// what cannot be read, or the hub says the host may have done it: the message may be there. A refusal, a busy relay or
    /// a bad request never reached it.
    nonisolated static func sendOutcome(for error: any Error) -> SendOutcome {
        switch error {
        case SessionRelayError.Disconnected, SessionRelayError.InvalidResponse, SessionRelayError.UnkeyedSendUncertain:
            return .maybe
        case SessionRelayError.Rpc(let code, let message) where code == -32000 && message.contains("may have done this"):
            return .maybe
        default:
            return .refused
        }
    }

    func interrupt() async {
        guard canInterrupt, !isOffline, let relay, let session = view?.session?.sessionId else { return }
        do { _ = try await relay.call("session.interrupt", SessionAPI.SessionParams(sessionId: session)) }
        catch { failure = Self.words(error, "The turn could not be stopped. Try again.") }
    }

    func changeLife(_ act: String) async {
        guard !closed, attached, !isOffline, !lifecyclePending else { return }
        switch act {
        case "stop" where closeNeedsConfirmation: onStopRequested(self)
        case "restart": await sendLifeChange(act)
        default: break
        }
    }

    func stopAfterConfirmation() async {
        guard !closed, closeNeedsConfirmation else { return }
        guard attached, !isOffline, !lifecyclePending else {
            failure = "Not stopped: this lane is not connected right now. Try again."
            return
        }
        await sendLifeChange("stop")
    }

    private func sendLifeChange(_ act: String) async {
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

    /// `typed` is false for what the terminal sent by itself (its answers to queries, focus reports): a refusal for a
    /// passkey then waits behind the lane's line, and never opens the sheet.
    func typeTerminal(_ data: Data, typed: Bool = true) {
        guard canType, !isOffline else { return }
        guard terminalInput.count + data.count <= 1024 * 1024 else {
            if typed { failure = "That paste is too large for the terminal (over 1 MiB) and was not sent." }
            return
        }
        terminalInput.append(data)
        if typed { terminalTyped = true }
        guard !sendingInput else { return }
        sendingInput = true
        Task {
            defer { sendingInput = false }
            while !terminalInput.isEmpty, let relay, let session = view?.session?.sessionId, !closed {
                let bytes = terminalInput, byPerson = terminalTyped
                terminalInput.removeAll()
                terminalTyped = false
                do {
                    _ = try await relay.call("session.input", SessionAPI.InputParams(data: bytes.base64EncodedString(), sessionId: session),
                                             byPerson: byPerson)
                } catch {
                    // A reply nobody typed waits behind the passkey line, and is not sent again.
                    if !byPerson, noteStepUp(error) { break }
                    failure = Self.words(error, "Terminal input could not be sent.")
                    break
                }
            }
        }
    }

    func resizeTerminal(cols: Int, rows: Int) async {
        guard let cols = UInt16(exactly: cols), let rows = UInt16(exactly: rows), cols > 0, rows > 0,
              canType, !isOffline, let session = view?.session?.sessionId, let relay else { return }
        wantedSize = (cols, rows)
        do { _ = try await relay.call("session.resize", SessionAPI.ResizeParams(cols: cols, rows: rows, sessionId: session)) }
        catch { noteStepUp(error) }
    }

    /// The step-up the lane waits for, asked for by the person's press: the sheet, then what waited goes again.
    func confirmStepUp() async {
        guard stepUpWaiting, !confirming, let relay else { return }
        confirming = true
        defer { confirming = false }
        let generation = self.generation
        do { try await relay.confirmStepUp() } catch { return }
        guard self.generation == generation else { return }
        stepUpWaiting = false
        if let size = wantedSize { await resizeTerminal(cols: Int(size.cols), rows: Int(size.rows)) }
        if !attached, let session = view?.session?.sessionId { await subscribe(session) }
    }

    /// A refusal for a step-up of a call nobody pressed: the lane waits, and says so.
    @discardableResult
    private func noteStepUp(_ error: any Error) -> Bool {
        guard case SessionRelayError.StepUpRequired = error else { return false }
        stepUpWaiting = true
        return true
    }

    /// What a failed call says: the step-up's own words when the passkey check did not happen, else the lane's line.
    private static func words(_ error: any Error, _ fallback: String) -> String {
        if case HubFailure.stepUp = error { return (error as? HubFailure)?.words() ?? fallback }
        return fallback
    }
}
