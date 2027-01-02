import SwiftUI

@MainActor @Observable
final class PhoneWorkspace {
    @ObservationIgnored var announce: (String) -> Void = { AccessibilityNotification.Announcement($0).post() }
    let hub: any Hub
    let foldScope: String
    let brief: BriefModel
    let sidebar: SidebarModel
    let manager: PhoneManager
    let usage: UsageModel
    private(set) var sheetRead = PhoneSheetRead()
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
    private var overviewPending = false
    private var overviewFailed = false
    private var overviewMissing = false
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
    /// Where the person is on the question path, for as long as this brief is open.
    var questions = PhonePath()
    private(set) var saved: PhoneSaved?
    private(set) var draftWarning: String?
    private var knownRows: [Cockpit.DecisionId: Cockpit.BriefDecision] = [:]
    private var briefVisit = 0
    private var answerOrder: [Cockpit.DecisionId] = []
    private var sendingAnswers: Set<Cockpit.DecisionId> = []
    private var writtenDrafts: [Cockpit.DecisionId: String] = [:]

    // Decision ids include the hub version. Keep only the last unresolved
    // command for each version, including when a lost reply reads back open.
    private struct Attempt: Equatable {
        let command: Cockpit.Command
        // A successful POST retires its key even if detail is offline.
        let key: String?
    }

    private struct QuickAnswerFailure {
        let words: String
        let label: String
        let state: Cockpit.DecisionState
        var clearOnSuccessfulRead = false
    }

    /// The hub's answerNote names what was sent after a delivery status.
    /// It never reveals the contents of a written answer.
    private enum Receipt: Equatable {
        case option(String)
        case written

        init?(_ detail: Cockpit.DecisionView) {
            let delivery = ["Sent: ", "Queued: ", "Delivery uncertain: "]
            guard detail.state == .answered,
                  let prefix = delivery.first(where: { detail.doneNote.hasPrefix($0) }) else { return nil }
            let name = String(detail.doneNote.dropFirst(prefix.count))
            guard !name.isEmpty else { return nil }
            self = name == "Written answer" ? .written : .option(name)
        }

        func matches(_ detail: Cockpit.DecisionView, acknowledged: Bool) -> Bool {
            // After a lost reply, another person's words look identical.
            guard self != .written || acknowledged else { return false }
            return Receipt(detail) == self
        }
    }

    private struct QuickAnswer {
        enum Outcome: Equatable {
            case pending(Attempt)
            case confirmed(Cockpit.DecisionState)
            case refused(Cockpit.DecisionState?)
            case missing
            case takenBack
        }

        let row: Cockpit.BriefDecision
        let index: Int
        let label: String
        var model: DecisionModel
        var note: String
        var outcome: Outcome
        var recent = true
        let receipt: Receipt?

        var pending: Attempt? {
            if case .pending(let attempt) = outcome { return attempt }
            return nil
        }

        var confirmed: Bool {
            if case .confirmed = outcome { return true }
            return false
        }

        func owns(_ detail: Cockpit.DecisionView) -> Bool {
            guard let receipt else { return false }
            switch outcome {
            case .pending(let attempt): return receipt.matches(detail, acknowledged: attempt.key == nil)
            case .confirmed: return receipt.matches(detail, acknowledged: true)
            default: return false
            }
        }

        var display: Cockpit.BriefDecision {
            var display = row
            switch outcome {
            case .takenBack, .pending: return row
            case .confirmed(let state):
                display.state = state
                display.doneNote = note
            case .missing:
                display.state = .expired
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

    /// What was just answered, by the agent that asked, until the brief is read again.
    var agentReceipts: [Cockpit.LaneId: String] {
        var receipts: [Cockpit.LaneId: String] = [:]
        for answer in quickAnswers.values {
            guard answer.recent, let lane = answer.row.laneId else { continue }
            guard answer.confirmed else { continue }
            receipts[lane] = "Answered: \(answer.label)"
        }
        return receipts
    }

    var agentsRoster: Cockpit.SidebarView? {
        // The first Brief read supplies the open decisions that can change a roster row's state.
        agentQuestionsPending ? nil : sidebar.view
    }

    var agentQuestionsFailure: String? {
        guard brief.view == nil, let failure = brief.readFailure else { return nil }
        return "\(failure.words(record: "brief")) Questions from the brief may be missing."
    }

    /// Detail reads follow the brief. Hide a closed answer from the
    /// preview while the question path still owns its original position.
    var previewRows: [Cockpit.BriefDecision] {
        decisionRows.filter { row in
            guard let detail = brief.detail(for: row.id) else { return true }
            return detail.state == .open && detail.canDecide
        }
    }

    var decisionRows: [Cockpit.BriefDecision] {
        var rows = brief.view?.decisions ?? []
        for answer in quickAnswers.values.sorted(by: { ($0.index, $0.row.id.rawValue) < ($1.index, $1.row.id.rawValue) }) {
            if let index = rows.firstIndex(where: { $0.id == answer.row.id }) {
                if answer.pending == nil { rows[index] = answer.display }
            } else {
                rows.insert(answer.display, at: min(answer.index, rows.count))
            }
        }
        return rows
    }

    init(hub: any Hub, origin: String = "", draftFile: PhoneDraftFile? = nil) {
        self.hub = hub
        foldScope = origin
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
            if !needsForegroundRead, hasConnected, connection == .connected, !failedReads.isEmpty || overviewFailed {
                await refresh(failedReads, overview: overviewFailed)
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
            if case .event(let event) = frame, case .overviewChanged = event.body {
                await refresh([], overview: true)
                return
            }
            var views = FeedRouter.affected(by: frame)
            if case .event(let event) = frame {
                if !PhoneManager.readsChat(event.body) { views.remove(.thread) }
                currentAgent?.requestRead(for: event.body)
            } else {
                currentAgent?.requestRefresh()
            }
            await refresh(views, overview: views == .all)
        case .unreadable:
            await refreshCurrentViews()
        case .state(let state):
            // The core reports reconnecting even before its first handshake.
            let regained = state == .connected && hasConnected && connection != .connected
            let firstConnection = state == .connected && !hasConnected
            connection = state
            if state == .connected { hasConnected = true }
            if regained {
                await refreshCurrentViews()
            } else if firstConnection {
                await refresh(failedReads, overview: overviewFailed)
            }
        case .signedOut, .identityChanged:
            break
        }
    }

    /// A manual pull or a fresh foreground session retries older servers.
    func refresh() async {
        overviewMissing = false
        await refreshCurrentViews()
    }

    func refreshCurrentViews() async {
        currentAgent?.requestRefresh()
        await refresh(.all, overview: true)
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

    private func refresh(_ views: FeedRouter.Views, overview: Bool = false) async {
        let affected = views.intersection([.brief, .decision, .sidebar, .usage, .workspace, .manager, .thread])
        // The sheet has its own feed event and can be absent on older hubs.
        if overview && !overviewMissing { overviewPending = true }
        guard !affected.isEmpty || overviewPending else { return }
        pending.formUnion(affected)
        guard !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        repeat {
            let includeSheet = overviewPending
            overviewPending = false
            let batch = pending
            pending = []
            await withTaskGroup(of: Void.self) { group in
                if !batch.intersection([.sidebar, .manager, .thread]).isEmpty {
                    group.addTask { await self.refreshManager(batch) }
                }
                if includeSheet { group.addTask { await self.readSheet() } }
                if batch.contains(.usage) { group.addTask { await self.usage.load() } }
                if batch.contains(.workspace) { group.addTask { await self.readOffice() } }
                if !batch.intersection([.brief, .decision]).isEmpty {
                    await refreshBrief()
                }
            }
        } while (!pending.isEmpty || overviewPending) && !needsForegroundRead
    }

    private func readSheet() async {
        guard let source = hub as? any PhoneSheetSource else { return }
        overviewFailed = false
        do {
            let data = try await source.get("/overview")
            guard !data.isEmpty else {
                sheetRead.unchanged()
                return
            }
            sheetRead.sheet = try Cockpit.OverviewSheet.decode(data)
        } catch HubFailure.http(status: 404, problem: _) {
            overviewMissing = true
            overviewPending = false
            sheetRead.failed()
        } catch HubFailure.http(status: 304, problem: _) {
            sheetRead.unchanged()
        } catch {
            overviewFailed = true
            sheetRead.failed()
        }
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
        if brief.readFailure == nil {
            for id in quickAnswers.keys { quickAnswers[id]?.recent = false }
        }
        let rows = brief.readFailure == nil ? brief.view?.decisions : nil
        let listed = rows.map { Set($0.map(\.id)) }
        let open = rows.map { Set($0.filter { $0.state == .open }.map(\.id)) }
        if let currentDecision, !currentDecision.acting { await currentDecision.load() }
        for (id, answer) in Array(quickAnswers) {
            guard !answer.model.acting, !sendingAnswers.contains(id) else { continue }
            if answer.model !== currentDecision { await answer.model.load() }
            guard quickAnswers[id]?.model === answer.model, quickAnswers[id]?.outcome == answer.outcome else { continue }
            // An older brief may still omit a newly reopened question.
            if answer.model.readFailureKind == nil, answer.model.view?.state == .open,
               open?.contains(id) != true, answer.confirmed || answer.outcome == .takenBack { continue }
            if case .refused = answer.outcome, open?.contains(id) != true,
               answer.model.readFailureKind == .refused(status: 404) { continue }
            settle(answer, from: answer.model, missing: listed?.contains(id) == false)
        }
        followBrief()
        if let rows {
            quickAnswerFailures = quickAnswerFailures.filter { id, failure in
                if let answer = quickAnswers[id] {
                    if answer.pending != nil {
                        return answer.model.readFailureKind != nil || !failure.clearOnSuccessfulRead
                    }
                    return answer.display.state == failure.state
                }
                guard rows.contains(where: { $0.id == id && $0.state == failure.state }) else { return false }
                guard let detail = brief.detail(for: id) else { return true }
                return detail.state == failure.state && !failure.clearOnSuccessfulRead
            }
        }
    }

    private func followBrief() {
        guard brief.view != nil else { return }
        let rows = decisionRows
        for row in rows { knownRows[row.id] = row }
        questions.update(rows)
    }

    /// The question's row, also after the brief has dropped it.
    func row(_ id: Cockpit.DecisionId) -> Cockpit.BriefDecision? {
        decisionRows.first { $0.id == id } ?? knownRows[id]
    }

    func recipient(for detail: Cockpit.DecisionView) -> String {
        if let lane = detail.laneId ?? row(detail.id)?.laneId, let roster = sidebar.view {
            let lanes = roster.groups.flatMap(\.lanes) + roster.managerLanes
            if let name = lanes.first(where: { $0.id == lane })?.title, !name.isEmpty { return "To \(name)" }
            if lane == roster.manager?.laneId { return "To the Manager" }
        }
        if let name = (detail.proposer ?? row(detail.id)?.proposer)?.name, !name.isEmpty {
            return name == "Manager" ? "To the Manager" : "To \(name)"
        }
        return "To the agent that asked"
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
        await send(id, shownLabel: shownLabel, words: nil, offeredChoice: nil) { model in
            guard let detail = model.view, Self.quickAnswerLabel(for: detail) == shownLabel else { return nil }
            let matching = model.options.filter { $0.label == shownLabel }
            if let option = matching.first(where: \.recommended) ?? matching.first { return .option(option.key) }
            return .approve
        }
    }

    /// The question path's send. The hub's question is read again first, so
    /// that only an answer it still offers, under the words shown, goes out.
    func answer(_ id: Cockpit.DecisionId, _ choice: PhoneAnswer, shownLabel: String) async -> String? {
        let typed = words(for: id)
        let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        if choice == .words && text.isEmpty { return "Write an answer first." }
        guard sendingAnswers.insert(id).inserted else { return "Still sending." }
        defer { sendingAnswers.remove(id) }
        let label = choice == .words ? text : shownLabel
        let topic = row(id)?.topicName
        let problem = await send(id, shownLabel: label, words: choice == .words ? text : nil, offeredChoice: choice) { model in
            let offered = PhoneChoices(model: model).rows
            return offered.contains { $0.choice == choice && (choice == .words || $0.label == shownLabel) }
                ? choice : nil
        }
        if let problem {
            announce(problem)
            return problem
        }
        if choice == .words && words(for: id) == typed { write("", for: id) }
        questions.show(id)
        questions.answered(id)
        saved = PhoneSaved(id: id, topic: topic ?? "", words: label)
        announce("Answer saved")
        return nil
    }

    private func send(_ id: Cockpit.DecisionId, shownLabel: String, words: String?,
                      offeredChoice: PhoneAnswer?, offered: (DecisionModel) -> PhoneAnswer?) async -> String? {
        let position = decisionRows.enumerated().first { $0.element.id == id }
        let visit = briefVisit
        let model = DecisionModel(hub: hub, id: id)
        var receipt: Receipt?
        func keep(_ outcome: QuickAnswer.Outcome, note: String) {
            if let position, visit == briefVisit {
                quickAnswers[id] = QuickAnswer(row: position.element, index: position.offset, label: shownLabel,
                                               model: model, note: note, outcome: outcome, receipt: receipt)
                if !answerOrder.contains(id) { answerOrder.append(id) }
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
            if model.readFailureKind == .refused(status: 404) { forgetAnswer(id) }
            if quickAnswers[id]?.pending == nil, case .refused(let status) = model.readFailureKind {
                return refuse(status: status, words: failure)
            }
            showFailure(failure, clearOnSuccessfulRead: true)
            return failure
        }
        let retry = quickAnswers[id]?.pending
        if let prior = quickAnswers[id], let detail = model.view {
            settle(prior, from: model)
            if detail.state != .open {
                if let retry, quickAnswers[id]?.confirmed == true, prior.label == shownLabel,
                   case .decisionChoose(let sent) = retry.command, offeredChoice == .option(sent.option) {
                    return nil
                }
                return Self.closedMessage(detail)
            }
        }
        guard let choice = offered(model) else {
            let note = model.view?.state != .open ? model.view?.doneNote : nil
            return refuse(status: nil, words: note.flatMap { $0.isEmpty ? nil : $0 }
                          ?? "This answer changed. Open the brief to review it.")
        }
        let command: Cockpit.Command
        switch choice {
        case .option(let key):
            command = .decisionChoose(.init(decisionId: id, option: key))
            if shownLabel != "Written answer", model.options.count(where: { $0.label == shownLabel }) == 1 {
                receipt = .option(shownLabel)
            }
        case .approve:
            if let detail = model.view, let word = DecisionModel.completionWord(for: detail) {
                command = .decisionChange(.init(decisionId: id, text: word))
                receipt = .written
            } else {
                command = .decisionApprove(.init(decisionId: id))
                if let label = model.options.first?.label, label == shownLabel, label != "Written answer" {
                    receipt = .option(label)
                }
            }
        case .decline: command = .decisionDecline(.init(decisionId: id))
        case .words:
            command = .decisionChange(.init(decisionId: id, text: words ?? ""))
            receipt = .written
        }
        let key = retry.flatMap { $0.command == command ? $0.key : nil } ?? hub.actionKeys.fresh()
        var problem: (String, DecisionModel.FailureKind)?
        do {
            try await hub.send(command, key: key)
        } catch {
            problem = Self.commandFailure(error)
        }
        await model.load()
        if let (failure, kind) = problem, kind != .uncertain {
            if case .refused(let status) = kind { return refuse(status: status, words: failure) }
            showOpenFailure(failure)
            return failure
        }
        // A replayed success may refer to a decision since taken back.
        // Only a lost reply can still need that key after an open read.
        let failure = problem?.0 ?? "The answer did not take. Please send it again."
        let attempt = Attempt(command: command, key: problem == nil ? nil : key)
        keep(.pending(attempt), note: failure)
        guard visit == briefVisit, let answer = quickAnswers[id] else {
            // Inline actions may be opened before the brief has supplied a row.
            if let detail = model.view, model.readFailureKind == nil {
                if detail.state == .open { return failure }
                if detail.state == .expired { return Self.closedMessage(detail) }
                if receipt?.matches(detail, acknowledged: problem == nil) == true { return nil }
                return Self.closedMessage(detail)
            }
            return model.failure ?? failure
        }
        settle(answer, from: model)
        if quickAnswers[id]?.confirmed == true { return nil }
        if let detail = model.view, model.readFailureKind == nil, detail.state != .open {
            return Self.closedMessage(detail)
        }
        let message = problem?.0 ?? model.failure ?? failure
        showFailure(message, clearOnSuccessfulRead: model.readFailureKind != nil)
        return message
    }

    /// The same reading of a failed command as `DecisionModel`'s.
    private static func commandFailure(_ error: any Error) -> (String, DecisionModel.FailureKind) {
        let failure = (error as? HubFailure) ?? .unreachable("decision command failed")
        let words = failure.words(record: "decision")
        switch failure {
        case .http(let status, let problem) where status == 404 || status == 409:
            return (problem?.detail.isEmpty == false ? problem?.detail ?? words : words, .refused(status: status))
        case .http(let status, _) where (500...599).contains(status): return (words, .uncertain)
        case .unreachable: return (words, .uncertain)
        default: return (words, .retryable)
        }
    }

    func finishSaved() {
        guard let id = saved?.id else { return }
        saved = nil
        if questions.isOpen(id) { questions.show(id) }
        else { questions.advance() }
    }

    /// What this sitting answered and the hub has not taken back.
    var answers: [PhoneSittingAnswer] {
        answerOrder.compactMap { id in
            guard let answer = quickAnswers[id] else { return nil }
            switch answer.outcome {
            case .confirmed:
                return PhoneSittingAnswer(id: id, topic: answer.row.topicName, words: answer.label,
                                          canUndo: canUndoQuickAnswer(id))
            default: return nil
            }
        }
    }

    func canTakeBack(_ id: Cockpit.DecisionId) -> Bool {
        if quickAnswers[id] != nil { return canUndoQuickAnswer(id) }
        return currentDecision?.id == id && currentDecision?.actions.contains(.undo) == true
    }

    /// Reopens the question once the hub has taken the answer back.
    func takeBack(_ id: Cockpit.DecisionId) async -> String? {
        if quickAnswers[id] != nil {
            if let failure = await undoQuickAnswer(id) { return failure }
        } else {
            guard let shown = currentDecision?.view, shown.id == id else { return "Review this question first." }
            let model = DecisionModel(hub: hub, id: id)
            await model.load()
            if let failure = model.failure { return failure }
            guard let view = model.view, let receipt = Receipt(shown),
                  receipt.matches(view, acknowledged: true), model.actions.contains(.undo) else {
                await refreshCurrentViews()
                return "This answer changed."
            }
            await model.undo()
            if let failure = model.failure { return failure }
            await refreshCurrentViews()
        }
        retireReceipt(id)
        if questions.contains(id) { questions.reopen(id) }
        return nil
    }

    func words(for id: Cockpit.DecisionId) -> String {
        writtenDrafts[id] ?? (try? draftFile?.decision(id).read()) ?? ""
    }

    func write(_ words: String, for id: Cockpit.DecisionId) {
        writtenDrafts[id] = words
        do {
            try draftFile?.decision(id).save(words)
            draftWarning = nil
        } catch {
            draftWarning = "This draft is only kept while Morndo is open."
        }
    }

    static func closedMessage(_ detail: Cockpit.DecisionView) -> String {
        if detail.state == .expired { return "This question expired." }
        return detail.doneNote.isEmpty ? "This question already has an answer." : "This question already has an answer. \(detail.doneNote)"
    }

    private func forgetAnswer(_ id: Cockpit.DecisionId) {
        quickAnswers[id] = nil
        quickAnswerFailures[id] = nil
        retireReceipt(id)
    }

    private func retireReceipt(_ id: Cockpit.DecisionId) {
        if saved?.id == id { saved = nil }
        questions.retireReceipt(id)
    }

    /// The only transition from an attempt to a receipt. Once a decision
    /// closes, even a later reopen at the same version starts a new attempt.
    private func settle(_ answer: QuickAnswer, from model: DecisionModel,
                        missing: Bool = false) {
        let id = answer.row.id
        if model.readFailureKind == .refused(status: 404) {
            // Keep the failure visible while the brief cannot corroborate
            // the removal, but retire the key even when the roster is stale.
            forgetAnswer(id)
            if !missing {
                var gone = answer
                gone.outcome = .missing
                gone.note = "This question is no longer available."
                if answer.pending != nil {
                    quickAnswerFailures[id] = QuickAnswerFailure(words: gone.note, label: answer.label, state: .expired)
                }
                gone.model = model
                quickAnswers[id] = gone
            }
            return
        }
        guard model.readFailureKind == nil, let detail = model.view else { return }
        var settled = answer
        settled.model = model
        if case .refused = answer.outcome, detail.doneNote.isEmpty {
            settled.note = answer.note
        } else {
            settled.note = detail.doneNote
        }
        switch detail.state {
        case .open:
            if answer.pending?.key != nil { return }
            forgetAnswer(id)
            return
        case .answered, .approved, .declined:
            settled.outcome = answer.owns(detail) ? .confirmed(detail.state) : .refused(detail.state)
        case .expired: settled.outcome = .refused(.expired)
        default: return
        }
        quickAnswers[id] = settled
        if !settled.confirmed { retireReceipt(id) }
        if answer.outcome != settled.outcome { quickAnswerFailures[id] = nil }
    }

    func quickAnswerFailure(_ id: Cockpit.DecisionId) -> String? { quickAnswerFailures[id]?.words }
    func failedQuickAnswerLabel(_ id: Cockpit.DecisionId) -> String? { quickAnswerFailures[id]?.label }
    func hasKeptQuickAnswer(_ id: Cockpit.DecisionId) -> Bool {
        guard let answer = quickAnswers[id] else { return false }
        return answer.pending == nil || answer.model.readFailureKind != nil
    }
    func needsQuickAnswerRefresh(_ id: Cockpit.DecisionId) -> Bool {
        hasKeptQuickAnswer(id) || quickAnswerFailures[id]?.clearOnSuccessfulRead == false
    }

    func quickAnswerRefusalTitle(_ id: Cockpit.DecisionId) -> String? {
        guard let answer = quickAnswers[id], case .refused(let state) = answer.outcome else { return nil }
        switch state {
        case .answered, .approved, .declined: return "Already answered"
        case .expired: return "Expired"
        default: return "Answer refused"
        }
    }

    func canUndoQuickAnswer(_ id: Cockpit.DecisionId) -> Bool {
        guard let answer = quickAnswers[id], answer.confirmed else { return false }
        return answer.model.actions.contains(.undo)
    }

    func undoQuickAnswer(_ id: Cockpit.DecisionId) async -> String? {
        let changed = "This answer changed. Review it before taking it back."
        guard let answer = quickAnswers[id], canUndoQuickAnswer(id), !answer.model.acting else { return changed }
        let fresh = DecisionModel(hub: hub, id: id)
        await fresh.load()
        guard quickAnswers[id]?.model === answer.model, quickAnswers[id]?.outcome == answer.outcome else {
            return changed
        }
        settle(answer, from: fresh)
        guard fresh.readFailureKind == nil, quickAnswers[id]?.confirmed == true,
              fresh.actions.contains(.undo) else {
            await refreshCurrentViews()
            return fresh.failure ?? changed
        }
        quickAnswerFailures[id] = nil
        await fresh.undo()
        let isCurrent = quickAnswers[id]?.model === fresh && quickAnswers[id]?.outcome == answer.outcome
        let reopened = fresh.commandFailureKind == .uncertain && fresh.readFailureKind == nil
            && fresh.view?.state == .open
        if let failure = fresh.actionFailure, !reopened {
            if isCurrent {
                quickAnswerFailures[id] = QuickAnswerFailure(words: failure, label: answer.label, state: answer.display.state)
            }
            return failure
        }
        if isCurrent {
            quickAnswers[id]?.outcome = .takenBack
            retireReceipt(id)
        }
        await refreshCurrentViews()
        return nil
    }

    func leaveBrief() {
        briefVisit += 1
        quickAnswers = quickAnswers.filter { _, answer in
            switch answer.outcome {
            case .confirmed, .pending: true
            case .refused, .missing, .takenBack: false
            }
        }
        quickAnswerFailures.removeAll()
    }

    func closeDecision() { currentDecision = nil }
}
