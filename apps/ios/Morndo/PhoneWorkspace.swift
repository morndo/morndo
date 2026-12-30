import SwiftUI

@MainActor @Observable
final class PhoneWorkspace {
    let hub: any Hub
    let brief: BriefModel
    let sidebar: SidebarModel
    let manager: PhoneManager
    let usage: UsageModel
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
    private var briefVisit = 0

    private struct QuickAnswer {
        enum Outcome: Equatable {
            case answered
            case refused(Cockpit.DecisionState?)
            case takenBack
        }

        let row: Cockpit.BriefDecision
        let index: Int
        let label: String
        let model: DecisionModel
        var note: String
        var outcome: Outcome

        var display: Cockpit.BriefDecision {
            var display = row
            switch outcome {
            case .takenBack: return row
            case .answered:
                display.state = .answered
                display.doneNote = note.isEmpty ? "You chose \(label)." : note
            case .refused(let state):
                display.state = state ?? .open
                display.doneNote = note
            }
            display.canDecide = false
            return display
        }
    }

    var decisionRows: [Cockpit.BriefDecision] {
        var rows = brief.view?.decisions ?? []
        for answer in quickAnswers.values.sorted(by: { ($0.index, $0.row.id.rawValue) < ($1.index, $1.row.id.rawValue) }) {
            if let index = rows.firstIndex(where: { $0.id == answer.row.id }) {
                rows[index] = answer.display
            } else {
                rows.insert(answer.display, at: min(answer.index, rows.count))
            }
        }
        return rows
    }

    init(hub: any Hub, draftFile: PhoneDraftFile? = nil) {
        self.hub = hub
        brief = BriefModel(hub: hub)
        sidebar = SidebarModel(hub: hub)
        manager = PhoneManager(hub: hub, draftFile: draftFile)
        usage = UsageModel(hub: hub)
    }

    func sceneChanged(_ phase: ScenePhase) async {
        switch phase {
        case .inactive:
            manager.flushDraft()
        case .background:
            pause()
        case .active where needsForegroundRead:
            needsForegroundRead = false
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
        default:
            break
        }
    }

    func pause() {
        manager.flushDraft()
        needsForegroundRead = true
        feedTask?.cancel()
        feedTask = nil
        feed?.cancel()
        feed = nil
        connection = .connected
        hasConnected = false
    }

    private func handle(_ signal: FeedSignal) async {
        switch signal {
        case .frame(let frame):
            var views = FeedRouter.affected(by: frame)
            if case .event(let event) = frame, !PhoneManager.readsChat(event.body) {
                views.remove(.thread)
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

    func refresh() async { await refresh(.all) }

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
        if let currentDecision, !currentDecision.acting { await currentDecision.load() }
        for answer in Array(quickAnswers.values) where answer.outcome != .takenBack && !answer.model.acting {
            if case .refused(let state) = answer.outcome, state != nil && state != .open { continue }
            if answer.model !== currentDecision { await answer.model.load() }
            if quickAnswers[answer.row.id]?.model === answer.model {
                if case .refused = answer.outcome {
                    quickAnswers[answer.row.id]?.outcome = .refused(refusalState(of: answer.model, row: answer.row))
                } else if let note = answer.model.view?.doneNote, !note.isEmpty {
                    quickAnswers[answer.row.id]?.note = note
                }
            }
        }
        if brief.readFailure == nil {
            let open = Set(brief.view?.decisions.filter { $0.state == .open }.map(\.id) ?? [])
            quickAnswers = quickAnswers.filter { id, answer in
                guard open.contains(id) else { return true }
                switch answer.outcome {
                case .answered, .refused(.some(.answered)), .refused(.some(.expired)): return true
                case .takenBack, .refused: return false
                }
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
        func finish(_ failure: String?) -> String? {
            if let position, visit == briefVisit {
                let outcome: QuickAnswer.Outcome = failure == nil ? .answered : .refused(refusalState(of: model, row: position.element))
                quickAnswers[id] = QuickAnswer(row: position.element, index: position.offset, label: shownLabel,
                                               model: model, note: failure ?? model.view?.doneNote ?? "", outcome: outcome)
            }
            return failure
        }
        await model.load()
        if let failure = model.failure { return finish(failure) }
        guard let detail = model.view, Self.quickAnswerLabel(for: detail) == shownLabel else {
            return finish("This answer changed. Open the brief to review it.")
        }
        let matchingOptions = model.options.filter { $0.label == shownLabel }
        if let option = matchingOptions.first(where: \.recommended) ?? matchingOptions.first {
            await model.choose(option)
        } else {
            await model.approve()
        }
        return finish(model.actionRefusal)
    }

    private func refusalState(of model: DecisionModel, row: Cockpit.BriefDecision) -> Cockpit.DecisionState? {
        if let state = model.view?.state { return state }
        // The hub stops serving the exact decision version when it expires.
        if let due = row.dueAt.date, due.timeIntervalSince1970 != 0, let now = brief.hubTime(at: .now), due <= now {
            return .expired
        }
        return nil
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
        guard let answer = quickAnswers[id], answer.outcome == .answered else { return false }
        return answer.model.actions.contains(.undo)
    }

    func undoQuickAnswer(_ id: Cockpit.DecisionId) async -> String? {
        guard let answer = quickAnswers[id], canUndoQuickAnswer(id), !answer.model.acting else { return nil }
        await answer.model.undo()
        if let failure = answer.model.actionFailure { return failure }
        if quickAnswers[id]?.model === answer.model {
            quickAnswers[id]?.outcome = .takenBack
        }
        await refresh()
        return nil
    }

    func leaveBrief() {
        briefVisit += 1
        quickAnswers.removeAll()
    }

    func closeDecision() { currentDecision = nil }
}
