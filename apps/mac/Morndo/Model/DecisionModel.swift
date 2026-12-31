import Foundation
import Observation

@MainActor @Observable
final class QueueModel {
    private let hub: any Hub
    private(set) var view: Cockpit.DecisionQueueView?
    private(set) var failure: String?
    private var details: [Cockpit.DecisionId: Cockpit.DecisionView] = [:]
    private(set) var offersReadAt: Date?
    var nextFocus: Cockpit.DecisionId?

    struct Group: Identifiable {
        enum Kind: String, CaseIterable {
            case decisions, tasks, later

            var title: String {
                switch self {
                case .decisions: "Decisions"
                case .tasks: "Only you can do"
                case .later: "Later"
                }
            }

            func contains(_ item: Cockpit.QueueItem) -> Bool {
                if item.laterUntil != nil { return self == .later }
                return self == (item.need == .task ? .tasks : .decisions)
            }
        }

        let kind: Kind
        let items: [Cockpit.QueueItem]
        var id: Kind { kind }
        var count: Int { items.count }
    }

    init(hub: any Hub) {
        self.hub = hub
    }

    func load() async {
        let requestedAt = Date.now
        do {
            let loaded = try await hub.read(Cockpit.DecisionQueueView.self, "/decisions")
            details = await DecisionModel.readDetails(
                for: loaded.items.filter { $0.state == .open && $0.laterUntil == nil && $0.canDecide }.map(\.id), hub: hub
            )
            view = loaded
            offersReadAt = hub.now(at: requestedAt) ?? requestedAt
            failure = nil
        } catch {
            failure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
    }

    func laterRefreshAt(in zone: TimeZone) -> Date? {
        guard let offersReadAt else { return nil }
        let instants = details.values.filter { $0.need == .task && DecisionModel.offersLater($0) }
            .flatMap { ($0.laterChoices ?? []).map(\.until) }
        return Clock.laterRefreshAt(instants, now: offersReadAt, zone: zone)
    }

    var items: [Cockpit.QueueItem] { view?.items ?? [] }
    var openCount: Int { Int(view?.open ?? 0) }
    var showsGroupHeadings: Bool { groups.count > 1 }

    var groups: [Group] {
        Group.Kind.allCases.compactMap { kind in
            let rows = items.filter(kind.contains)
            return rows.isEmpty ? nil : Group(kind: kind, items: rows)
        }
    }

    func detail(for id: Cockpit.DecisionId) -> Cockpit.DecisionView? { details[id] }

    func approveLabel(for id: Cockpit.DecisionId) -> String {
        guard let detail = details[id] else { return "" }
        return DecisionModel.inlineLabel(for: detail)
    }

    func focusAfterLater(_ id: Cockpit.DecisionId, formerPosition: Int) {
        let active = items.filter { $0.state == .open && $0.laterUntil == nil && $0.id != id }
        nextFocus = active.dropFirst(max(0, formerPosition - 1)).first?.id ?? active.first?.id
    }

}

@MainActor @Observable
final class DecisionModel {
    enum Section: Hashable, Sendable { case context, examples, filed(Int), proof, numbers, scenarios, suggestion, nextSteps }
    enum Action: Hashable, Sendable { case approve, decline, change, undo }

    let id: Cockpit.DecisionId
    let questions: DecisionQuestionsModel
    private(set) var offersReadAt: Date?
    private let hub: any Hub
    private(set) var view: Cockpit.DecisionView?
    private var readFailure: String?
    private var readError: HubFailure?
    private var actionError: HubFailure?
    var actionFailure: String? { actionError?.words(record: "decision") }
    var actionRefusal: String? {
        if case .http(let status, let problem) = actionError,
           status == 404 || status == 409, let detail = problem?.detail, !detail.isEmpty {
            return detail
        }
        return actionFailure
    }
    private(set) var acting = false
    var failure: String? { actionFailure ?? readFailure }

    enum FailureKind: Equatable {
        case refused(status: Int)
        case uncertain
        case retryable
    }

    var readFailureKind: FailureKind? { Self.failureKind(readError, sending: false) }
    var commandFailureKind: FailureKind? { Self.failureKind(actionError, sending: true) }

    private static func failureKind(_ error: HubFailure?, sending: Bool) -> FailureKind? {
        switch error {
        case nil: return nil
        case .http(let status, _) where status == 404 || status == 409: return .refused(status: status)
        case .http(let status, _) where sending && (500...599).contains(status): return .uncertain
        case .unreachable where sending: return .uncertain
        default: return .retryable
        }
    }

    init(hub: any Hub, id: Cockpit.DecisionId) {
        self.hub = hub
        self.id = id
        questions = DecisionQuestionsModel(hub: hub, id: id, title: "")
    }

    var page: Page { .decision(id) }

    func load() async {
        let requestedAt = Date.now
        do {
            let loaded = try await hub.read(Cockpit.DecisionView.self, "/decisions/\(id)")
            view = loaded
            offersReadAt = hubNow(at: requestedAt)
            questions.title = loaded.title
            readFailure = nil
            readError = nil
        } catch {
            readError = (error as? HubFailure) ?? .unreachable("decision read failed")
            if readError?.isNotFound == true { view = nil }
            readFailure = (error as? HubFailure)?.words(record: "decision") ?? "The hub cannot be reached."
        }
    }

    func dismissFailure() { actionError = nil }

    /// A next step's "By when", judged by the hub's now: "Done 09:10", "Today, 17:00", "Tomorrow", "Wednesday", "20 Nov",
    /// "Overdue", or "After your answer" when it has no time yet.
    func dueWords(_ step: Cockpit.NextStep, now: Date, zone: TimeZone? = nil) -> String {
        if let done = step.doneAt { return "Done \(Clock.hourMinute(done, zone: zone) ?? "")" }
        guard let due = step.dueAt else { return "After your answer" }
        return Clock.dueWords(due, now: now, here: zone)
    }

    /// The hub's now as this device's clock reads `device`.
    func hubNow(at device: Date) -> Date { hub.now(at: device) ?? device }

    var title: String { view?.title ?? "" }
    var approveLabel: String {
        view.flatMap(Self.completionWord) ?? view?.approveLabel ?? "Approve"
    }

    var questionSubject: String { view?.need == .task ? "task" : "decision" }
    var changeLabel: String { view?.need == .task || !options.isEmpty ? "Answer in my own words" : "Change something" }

    static func taskConsequence(_ text: String?) -> String? {
        guard let text, !text.isEmpty else { return nil }
        return "If you do nothing: \(text)"
    }

    var offersLater: Bool { view.map(Self.offersLater) ?? false }

    func laterRefreshAt(in zone: TimeZone) -> Date? {
        guard offersLater, let offersReadAt else { return nil }
        return Clock.laterRefreshAt((view?.laterChoices ?? []).map(\.until), now: offersReadAt, zone: zone)
    }

    static func offersLater(_ view: Cockpit.DecisionView) -> Bool {
        guard view.state == .open, view.laterUntil == nil, let choices = view.laterChoices else { return false }
        return !choices.isEmpty || view.laterDates != nil
    }
    var canDecide: Bool { view?.canDecide ?? false }
    var openLaneTarget: Page? {
        guard let view, view.state == .open else { return nil }
        return Self.laneTarget(canDecide: view.canDecide, laneId: view.laneId)
    }

    static func laneTarget(canDecide: Bool, laneId: Cockpit.LaneId?) -> Page? {
        guard !canDecide else { return nil }
        return laneId.map(Page.lane)
    }

    static func approvalLabels(for ids: [Cockpit.DecisionId], hub: any Hub) async -> [Cockpit.DecisionId: String] {
        let details = await readDetails(for: ids, hub: hub)
        return Dictionary(uniqueKeysWithValues: ids.map { id in
            (id, details[id].map(inlineLabel) ?? "")
        })
    }

    static func completionWord(for detail: Cockpit.DecisionView) -> String? {
        guard detail.need == .task, (detail.options ?? []).isEmpty else { return nil }
        return detail.doneLabel ?? "Done"
    }

    static func inlineLabel(for detail: Cockpit.DecisionView) -> String {
        if let word = completionWord(for: detail) { return word }
        return (detail.blocks ?? []).isEmpty ? detail.approveLabel : ""
    }

    static func readDetails(for ids: [Cockpit.DecisionId], hub: any Hub) async -> [Cockpit.DecisionId: Cockpit.DecisionView] {
        await withTaskGroup(of: (Cockpit.DecisionId, Cockpit.DecisionView?).self) { group in
            for id in ids {
                group.addTask { (id, try? await hub.read(Cockpit.DecisionView.self, "/decisions/\(id)")) }
            }
            var details: [Cockpit.DecisionId: Cockpit.DecisionView] = [:]
            for await (id, detail) in group { details[id] = detail }
            return details
        }
    }
    /// Where a reader who may not decide is told who does: the hub's own sentence.
    var whoDecides: String { view?.whyYours ?? "Someone else decides this." }
    var breadcrumb: [String] { ["Decide", view?.shortTitle ?? "Decision"] }

    var stateWord: String {
        guard let view else { return "" }
        return switch view.state {
        case .open: "Open"
        case .answered: view.doneNote.isEmpty ? "Answered" : view.doneNote
        case .approved: "Approved"
        case .declined: "Declined"
        case .expired: "Expired"
        case .unknown(let value): value.capitalized
        }
    }

    /// The sections this decision has, in the order the page shows them.
    var sections: [Section] { view.map(Self.sections(of:)) ?? [] }

    var examples: [Cockpit.DecisionBlock] { view?.blocks ?? [] }

    nonisolated static func sections(of view: Cockpit.DecisionView) -> [Section] {
        var found: [Section] = []
        if view.context != nil { found.append(.context) }
        let filed = view.sections ?? []
        let hasNumbers = !view.numbers.isEmpty
        if hasNumbers && !filed.isEmpty { found.append(.numbers) }
        let hasExamples = view.blocks?.isEmpty == false
        let consequence = view.need == .task ? filed.lastIndex(where: { $0.title == "If you do nothing" }) : nil
        if hasExamples && consequence == nil { found.append(.examples) }
        for index in filed.indices {
            if hasExamples && index == consequence { found.append(.examples) }
            found.append(.filed(index))
        }
        // A development decision's proof (tests, a fresh review, the staging run, checks), from the decision's own data.
        if let proof = view.proof, !proof.items.isEmpty || !proof.meta.isEmpty || proof.unchecked != nil { found.append(.proof) }
        if hasNumbers && filed.isEmpty { found.append(.numbers) }
        if view.opportunity != nil || view.risk != nil { found.append(.scenarios) }
        if view.suggestion != nil { found.append(.suggestion) }
        if !view.nextSteps.isEmpty { found.append(.nextSteps) }
        return found
    }

    /// A part of a proof's line that the page sets in the monospaced face, as the mock-up does: a reference ("#412") or a
    /// change's size ("9 files, +312 −87").
    nonisolated static func proofPartIsCode(_ part: String) -> Bool {
        part.trimmingCharacters(in: .whitespaces).wholeMatch(of: /#\d+/) != nil || part.firstMatch(of: /\+\d+\s*[\x{2212}-]\d+/) != nil
    }

    var options: [Cockpit.DecisionOption] {
        guard let view, view.state == .open, view.canDecide else { return [] }
        return view.options ?? []
    }

    var showsBar: Bool {
        switch view?.state {
        case .open, .approved, .declined: return true
        case .answered: return actions.contains(.undo)
        default: return false
        }
    }

    var showsQuestions: Bool { view?.state == .open || view?.state == .answered }

    var actions: [Action] {
        guard let view else { return [] }
        if view.state == .answered { return view.canUndo == true ? [.undo] : [] }
        guard view.canDecide else { return [] }
        switch view.state {
        case .open:
            if view.need == .task { return options.isEmpty ? [.approve, .change] : [.change] }
            if !options.isEmpty || approveLabel.isEmpty { return [.change] }
            return view.topicId == "owner-asks" ? [.approve, .change] : [.approve, .decline, .change]
        case .approved, .declined: return [.undo]
        default: return []
        }
    }

    func choose(_ option: Cockpit.DecisionOption) async {
        guard options.contains(where: { $0.key == option.key }) else { return }
        await run(.decisionChoose(.init(decisionId: id, option: option.key)))
    }

    func approve() async {
        if view?.need == .task { await completeTask() }
        else { await run(.decisionApprove(.init(decisionId: id))) }
    }

    func completeTask() async {
        guard let view, view.canDecide, view.state == .open, let word = Self.completionWord(for: view) else { return }
        await run(.decisionChange(.init(decisionId: id, text: word)))
    }

    func putLater(_ choice: Cockpit.LaterChoice) async -> Bool {
        await run(.decisionLater(.init(choice: choice, decisionId: id)))
    }

    func bringBack() async { await run(.decisionBringBack(.init(decisionId: id))) }
    func decline() async { await run(.decisionDecline(.init(decisionId: id))) }
    func undo() async { await run(.decisionUndo(.init(decisionId: id))) }

    @discardableResult private func run(_ command: Cockpit.Command) async -> Bool {
        guard !acting else { return false }
        acting = true
        defer { acting = false }
        actionError = nil
        do {
            try await hub.send(command)
        } catch {
            actionError = (error as? HubFailure) ?? .unreachable("decision command failed")
        }
        await load()
        return actionError == nil
    }
}

extension Cockpit.DecisionSide {
    var figure: Cockpit.DecisionFigure? {
        switch self {
        case .text(let item): item.figure
        case .picture(let item): item.figure
        case .unknown: nil
        }
    }
}

extension Cockpit.DecisionFigure {
    func label(for side: String) -> String {
        [side, value, note].compactMap { $0 }.joined(separator: ", ")
    }
}

enum DecisionLinks {
    static func allows(_ url: URL) -> Bool {
        #if os(macOS)
        if LinkPlace.parse(url: url) != nil { return true }
        #endif
        return url.scheme?.lowercased() == "https" && url.host?.isEmpty == false
    }

    static func attributed(_ words: String) -> AttributedString {
        var text = LaneMarkdownParser.inline(words)
        let blocked = text.runs.compactMap { run in
            run.link.map { allows($0) } == false ? run.range : nil
        }
        for range in blocked { text[range].link = nil }
        return text
    }
}
