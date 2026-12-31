import SwiftUI

@MainActor @Observable
final class PhoneWorkspace {
    let hub: any Hub
    let brief: BriefModel
    let sidebar: SidebarModel
    let manager: PhoneManager
    let usage: UsageModel
    private var draftFile: PhoneDraftFile?
    @ObservationIgnored private var agents: [Cockpit.LaneId: PhoneAgent] = [:]
    private(set) var currentAgent: PhoneAgent?
    private(set) var currentAgentRow: PhoneAgents.Row?
    private var agentAtFront = false
    private var managerAtFront = false
    private(set) var office: Cockpit.WorkspaceView?
    var officeZone: TimeZone {
        TimeZone(identifier: office?.timezone ?? "") ?? .current
    }
    private(set) var currentDecision: DecisionModel?
    private(set) var connection: HubConnection = .connected
    private var hasConnected = false
    private var needsForegroundRead = true
    private var feed: (any FeedSubscription)?
    private var feedTask: Task<Void, Never>?
    private var refreshing = false
    private var pending: FeedRouter.Views = []
    private var failedReads: FeedRouter.Views {
        var views: FeedRouter.Views = []
        if brief.readFailure != nil { views.insert(.brief) }
        if sidebar.readFailure != nil { views.insert(.sidebar) }
        if usage.failure != nil { views.insert(.usage) }
        if manager.failure != nil { views.insert(.manager) }
        if manager.chat.readFailure != nil { views.insert(.thread) }
        if office == nil { views.insert(.workspace) }
        return views
    }
    private var quickAnswers: [Cockpit.DecisionId: QuickAnswer] = [:]
    private var quickAnswerFailures: [Cockpit.DecisionId: QuickAnswerFailure] = [:]
    private var briefVisit = 0

    private struct QuickAnswerFailure {
        let words: String
        let label: String
        let state: Cockpit.DecisionState
        var clearOnSuccessfulRead = false
    }

    private struct QuickAnswer {
        enum Outcome: Equatable {
            case answered
            case confirmed(Cockpit.DecisionState)
            case uncertain
            case refused(Cockpit.DecisionState?)
            case takenBack
        }

        let row: Cockpit.BriefDecision
        let index: Int
        let label: String
        var model: DecisionModel
        var note: String
        var outcome: Outcome

        var display: Cockpit.BriefDecision {
            var display = row
            switch outcome {
            case .takenBack, .uncertain: return row
            case .answered:
                display.state = .answered
                display.doneNote = note.isEmpty ? "You chose \(label)." : note
            case .confirmed(let state):
                display.state = state
                display.doneNote = note
            case .refused(let state):
                display.state = state ?? .open
                display.doneNote = note
            }
            display.canDecide = false
            return display
        }
    }

    var agentQuestionsPending: Bool { brief.view == nil && brief.readFailure == nil }

    var agentsRoster: Cockpit.SidebarView? {
        // The first Brief read supplies the open decisions that can change a roster row's state.
        agentQuestionsPending ? nil : sidebar.view
    }

    var agentQuestionsFailure: String? {
        guard brief.view == nil, let failure = brief.readFailure else { return nil }
        return "\(failure.words(record: "brief")) Questions from the brief may be missing."
    }

    var decisionRows: [Cockpit.BriefDecision] {
        var rows = brief.view?.decisions ?? []
        for answer in quickAnswers.values.sorted(by: { ($0.index, $0.row.id.rawValue) < ($1.index, $1.row.id.rawValue) }) {
            if let index = rows.firstIndex(where: { $0.id == answer.row.id }) {
                if answer.outcome != .uncertain { rows[index] = answer.display }
            } else {
                rows.insert(answer.display, at: min(answer.index, rows.count))
            }
        }
        return rows
    }

    init(hub: any Hub, draftFile: PhoneDraftFile? = nil) {
        self.hub = hub
        self.draftFile = draftFile
        brief = BriefModel(hub: hub)
        sidebar = SidebarModel(hub: hub)
        manager = PhoneManager(hub: hub, draftFile: draftFile)
        usage = UsageModel(hub: hub)
    }

    func sceneChanged(_ phase: ScenePhase) async {
        switch phase {
        case .inactive:
            manager.flushDraft()
            currentAgent?.conversation.flushDraft()
        case .background:
            pause()
        case .active where needsForegroundRead:
            needsForegroundRead = false
            updateChatVisibility()
            let (signals, continuation) = AsyncStream<FeedSignal>.makeStream()
            feed = hub.subscribe { signal in continuation.yield(signal) }
            feedTask = Task { [weak self] in
                for await signal in signals {
                    guard let self, !Task.isCancelled else { break }
                    await self.handle(signal)
                }
            }
            await refresh()
            // The first handshake may finish while the initial read is still failing.
            if !needsForegroundRead, hasConnected, connection == .connected, !failedReads.isEmpty {
                await refresh(failedReads)
            }
        case .active:
            currentAgent?.requestRefresh()
        default:
            break
        }
    }

    func pause() {
        needsForegroundRead = true
        updateChatVisibility()
        feedTask?.cancel()
        feedTask = nil
        feed?.cancel()
        feed = nil
        connection = .connected
        hasConnected = false
    }

    // A replacement workspace may open the same files while this one's
    // pending commands finish. The pending attempts stay on disk for replay.
    func retire() {
        pause()
        manager.releaseDraftFile()
        for agent in agents.values { agent.conversation.releaseDraftFile() }
        draftFile = nil
    }

    private func handle(_ signal: FeedSignal) async {
        switch signal {
        case .frame(let frame):
            var views = FeedRouter.affected(by: frame)
            if case .event(let event) = frame {
                if !PhoneManager.readsChat(event.body) { views.remove(.thread) }
                currentAgent?.requestRead(for: event.body)
            } else {
                currentAgent?.requestRefresh()
            }
            await refresh(views)
        case .unreadable:
            await refresh()
        case .state(let state):
            // The core reports reconnecting even before its first handshake.
            let regained = state == .connected && hasConnected && connection != .connected
            let firstConnection = state == .connected && !hasConnected
            connection = state
            if state == .connected { hasConnected = true }
            if regained {
                await refresh()
            } else if firstConnection {
                await refresh(failedReads)
            }
        case .signedOut, .identityChanged:
            break
        }
    }

    func refresh() async {
        currentAgent?.requestRefresh()
        await refresh(.all)
    }

    func openAgent(_ row: PhoneAgents.Row) {
        currentAgent?.updateVisibility(false)
        agentAtFront = false
        let id = row.lane.id
        let agent = agents[id] ?? PhoneAgent(hub: hub, id: id, draftFile: draftFile)
        agents[id] = agent
        agent.prepareToOpen()
        currentAgentRow = row
        currentAgent = agent
    }

    func showChats(agent: Cockpit.LaneId?, manager: Bool) {
        let showsAgent = agent != nil && agent == currentAgent?.id
        let showsManager = manager || (showsAgent && currentAgent?.showsManager == true)
        let openedAgent = showsAgent && !agentAtFront
        let openedManager = showsManager && !managerAtFront
        agentAtFront = showsAgent
        managerAtFront = showsManager
        updateChatVisibility()
        guard !needsForegroundRead else { return }
        if openedAgent { currentAgent?.requestRefresh() }
        if openedManager { Task { await self.manager.refresh([]) } }
    }

    private func updateChatVisibility() {
        manager.updateVisibility(managerAtFront && !needsForegroundRead)
        currentAgent?.updateVisibility(agentAtFront && !needsForegroundRead)
    }

    private func refresh(_ views: FeedRouter.Views) async {
        let affected = views.intersection([.brief, .decision, .sidebar, .usage, .workspace, .manager, .thread])
        guard !affected.isEmpty else { return }
        pending.formUnion(affected)
        guard !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        repeat {
            let batch = pending
            pending = []
            await withTaskGroup(of: Void.self) { group in
                if !batch.intersection([.sidebar, .manager, .thread]).isEmpty {
                    group.addTask { await self.refreshManager(batch) }
                }
                if batch.contains(.usage) { group.addTask { await self.usage.load() } }
                if batch.contains(.workspace) { group.addTask { await self.readOffice() } }
                if !batch.intersection([.brief, .decision]).isEmpty {
                    await refreshBrief()
                }
            }
        } while !pending.isEmpty && !needsForegroundRead
    }

    private func refreshManager(_ batch: FeedRouter.Views) async {
        var reads = batch
        if batch.contains(.sidebar) {
            await sidebar.load()
            if let sidebar = sidebar.view {
                if self.sidebar.readFailure == nil, let draftFile {
                    let ids = sidebar.groups.flatMap(\.lanes).map(\.id) + sidebar.managerLanes.map(\.id)
                    try? draftFile.reconcileAgents(Set(ids + [sidebar.manager?.laneId].compactMap { $0 }), now: .now) { name in
                        if let agent = agents.values.first(where: { draftFile.agent($0.id).url.lastPathComponent == name }) {
                            agent.conversation.chat.restoreDraft("", attempt: nil)
                        }
                    }
                }
                let wasWindow = manager.canWrite
                manager.adopt(sidebar.manager)
                if !wasWindow && manager.canWrite { reads.formUnion([.manager, .thread]) }
            }
        }
        await manager.refresh(reads)
    }

    private func readOffice() async {
        if let next = try? await hub.read(Cockpit.WorkspaceView.self, "/workspace") {
            office = next
        }
    }

    private func refreshBrief() async {
        await brief.load()
        let rows = brief.readFailure == nil ? brief.view?.decisions : nil
        let listed = rows.map { Set($0.map(\.id)) }
        let open = rows.map { Set($0.filter { $0.state == .open }.map(\.id)) }
        if let currentDecision, !currentDecision.acting { await currentDecision.load() }
        for (id, answer) in Array(quickAnswers) {
            if answer.outcome == .takenBack {
                if open?.contains(id) == true, quickAnswers[id]?.model === answer.model,
                   quickAnswers[id]?.outcome == .takenBack {
                    quickAnswers[id] = nil
                }
                continue
            }
            if case .refused = answer.outcome, open?.contains(id) != true { continue }
            guard !answer.model.acting else { continue }
            if answer.model !== currentDecision { await answer.model.load() }
            guard quickAnswers[id]?.model === answer.model, quickAnswers[id]?.outcome == answer.outcome else { continue }
            if answer.outcome == .uncertain, answer.model.readFailureKind == .refused(status: 404),
               listed?.contains(id) == false {
                quickAnswers[id] = nil
                quickAnswerFailures[id] = nil
                continue
            }
            guard answer.model.readFailureKind == nil, let detail = answer.model.view else { continue }
            switch answer.outcome {
            case .uncertain: settleQuickAnswer(answer, from: answer.model, detail: detail)
            case .refused where detail.state == .open:
                quickAnswers[id] = nil
                quickAnswerFailures[id] = nil
            case .answered, .confirmed:
                if detail.state == .open, open?.contains(id) == true {
                    quickAnswers[id] = nil
                    quickAnswerFailures[id] = nil
                } else if answer.outcome != .answered || !detail.doneNote.isEmpty {
                    quickAnswers[id]?.note = detail.doneNote
                }
            default:
                break
            }
        }
        if let rows {
            quickAnswerFailures = quickAnswerFailures.filter { id, failure in
                if let answer = quickAnswers[id] {
                    return answer.outcome == .uncertain || answer.display.state == failure.state
                }
                guard rows.contains(where: { $0.id == id && $0.state == failure.state }) else { return false }
                guard let detail = brief.detail(for: id) else { return true }
                return detail.state == failure.state && !failure.clearOnSuccessfulRead
            }
        }
    }

    func decision(_ id: Cockpit.DecisionId) -> DecisionModel {
        if let currentDecision, currentDecision.id == id { return currentDecision }
        let model = DecisionModel(hub: hub, id: id)
        currentDecision = model
        return model
    }

    static func quickAnswerLabel(for detail: Cockpit.DecisionView) -> String? {
        guard detail.state == .open, detail.canDecide, detail.rule == nil else { return nil }
        let label = DecisionModel.inlineLabel(for: detail)
        return label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : label
    }

    func answerQuickly(_ id: Cockpit.DecisionId, shownLabel: String) async -> String? {
        let position = decisionRows.enumerated().first { $0.element.id == id }
        let visit = briefVisit
        let model = DecisionModel(hub: hub, id: id)
        func keep(_ outcome: QuickAnswer.Outcome, note: String) {
            if let position, visit == briefVisit {
                quickAnswers[id] = QuickAnswer(row: position.element, index: position.offset, label: shownLabel,
                                               model: model, note: note, outcome: outcome)
            }
        }
        func showFailure(_ words: String, clearOnSuccessfulRead: Bool = false) {
            if let position, visit == briefVisit {
                quickAnswerFailures[id] = QuickAnswerFailure(words: words, label: shownLabel, state: position.element.state,
                                                             clearOnSuccessfulRead: clearOnSuccessfulRead)
            }
        }
        func showOpenFailure(_ words: String) {
            if visit == briefVisit { quickAnswers[id] = nil }
            showFailure(words)
        }
        func refuse(status: Int?, words: String) -> String {
            var state = model.view?.state
            if state == nil, status == 404, let due = position?.element.dueAt.date,
               due.timeIntervalSince1970 != 0, let now = brief.hubTime(at: .now), due <= now {
                state = .expired
            }
            if state == .open {
                showOpenFailure(words)
            } else {
                keep(.refused(state), note: words)
            }
            return words
        }
        quickAnswerFailures[id] = nil
        await model.load()
        if let failure = model.failure {
            if quickAnswers[id]?.outcome != .uncertain, case .refused(let status) = model.readFailureKind {
                return refuse(status: status, words: failure)
            }
            showFailure(failure, clearOnSuccessfulRead: true)
            return failure
        }
        if visit == briefVisit, let prior = quickAnswers[id], prior.outcome == .uncertain, let detail = model.view {
            settleQuickAnswer(prior, from: model, detail: detail)
            if detail.state != .open { return nil }
        }
        guard let detail = model.view, Self.quickAnswerLabel(for: detail) == shownLabel else {
            let note = model.view?.state != .open ? model.view?.doneNote : nil
            return refuse(status: nil, words: note.flatMap { $0.isEmpty ? nil : $0 }
                          ?? "This answer changed. Open the brief to review it.")
        }
        let matchingOptions = model.options.filter { $0.label == shownLabel }
        if let option = matchingOptions.first(where: \.recommended) ?? matchingOptions.first {
            await model.choose(option)
        } else {
            await model.approve()
        }
        if let failure = model.actionRefusal {
            switch model.commandFailureKind {
            case .refused(let status): return refuse(status: status, words: failure)
            case .uncertain:
                let detail = model.readFailureKind == nil ? model.view : nil
                if detail?.state == .open {
                    showOpenFailure(failure)
                    return failure
                }
                keep(.uncertain, note: failure)
                if let detail, visit == briefVisit, let answer = quickAnswers[id] {
                    settleQuickAnswer(answer, from: model, detail: detail)
                    if quickAnswers[id]?.outcome != .uncertain { return nil }
                }
            default: break
            }
            showFailure(failure)
            return failure
        }
        keep(.answered, note: model.view?.doneNote ?? "")
        return nil
    }

    private func settleQuickAnswer(_ answer: QuickAnswer, from model: DecisionModel, detail: Cockpit.DecisionView) {
        let id = answer.row.id
        var settled = answer
        settled.model = model
        switch detail.state {
        case .open: quickAnswers[id] = nil
        case .answered, .approved, .declined:
            settled.outcome = .confirmed(detail.state)
            settled.note = detail.doneNote
            quickAnswers[id] = settled
        case .expired:
            settled.outcome = .refused(.expired)
            quickAnswers[id] = settled
        default: return
        }
        quickAnswerFailures[id] = nil
    }

    func quickAnswerFailure(_ id: Cockpit.DecisionId) -> String? { quickAnswerFailures[id]?.words }
    func failedQuickAnswerLabel(_ id: Cockpit.DecisionId) -> String? { quickAnswerFailures[id]?.label }
    func hasKeptQuickAnswer(_ id: Cockpit.DecisionId) -> Bool { quickAnswers[id] != nil }
    func needsQuickAnswerRefresh(_ id: Cockpit.DecisionId) -> Bool {
        hasKeptQuickAnswer(id) || quickAnswerFailures[id]?.clearOnSuccessfulRead == false
    }

    func quickAnswerRefusalTitle(_ id: Cockpit.DecisionId) -> String? {
        guard let answer = quickAnswers[id], case .refused(let state) = answer.outcome else { return nil }
        switch state {
        case .answered, .approved, .declined: return "Answered elsewhere"
        case .expired: return "Expired"
        default: return "Answer refused"
        }
    }

    func canUndoQuickAnswer(_ id: Cockpit.DecisionId) -> Bool {
        guard let answer = quickAnswers[id] else { return false }
        switch answer.outcome {
        case .answered, .confirmed: return answer.model.view?.canUndo ?? answer.model.actions.contains(.undo)
        default: return false
        }
    }

    func undoQuickAnswer(_ id: Cockpit.DecisionId) async -> String? {
        guard let answer = quickAnswers[id], canUndoQuickAnswer(id), !answer.model.acting else { return nil }
        quickAnswerFailures[id] = nil
        await answer.model.undo()
        let isCurrent = quickAnswers[id]?.model === answer.model && quickAnswers[id]?.outcome == answer.outcome
        let reopened = answer.model.commandFailureKind == .uncertain && answer.model.readFailureKind == nil
            && answer.model.view?.state == .open
        if let failure = answer.model.actionFailure, !reopened {
            if isCurrent {
                quickAnswerFailures[id] = QuickAnswerFailure(words: failure, label: answer.label, state: answer.display.state)
            }
            return failure
        }
        if isCurrent {
            quickAnswers[id]?.outcome = .takenBack
        }
        await refresh()
        return nil
    }

    func leaveBrief() {
        briefVisit += 1
        quickAnswers.removeAll()
        quickAnswerFailures.removeAll()
    }

    func closeDecision() { currentDecision = nil }
}
