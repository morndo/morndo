import Foundation
import Observation

@MainActor @Observable
final class QueueModel {
    private let hub: any Hub
    private(set) var view: Cockpit.DecisionQueueView?
    private(set) var failure: String?
    private var approveLabels: [Cockpit.DecisionId: String] = [:]

    init(hub: any Hub) {
        self.hub = hub
    }

    func load() async {
        do {
            let loaded = try await hub.read(Cockpit.DecisionQueueView.self, "/decisions")
            approveLabels = await DecisionModel.approvalLabels(
                for: loaded.items.filter { $0.state == .open && $0.canDecide }.map(\.id), hub: hub
            )
            view = loaded
            failure = nil
        } catch {
            failure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
    }

    var items: [Cockpit.QueueItem] { view?.items ?? [] }
    var openCount: Int { Int(view?.open ?? 0) }
    func approveLabel(for id: Cockpit.DecisionId) -> String { approveLabels[id] ?? "Approve" }
}

@MainActor @Observable
final class DecisionModel {
    enum Section: Hashable, Sendable { case context, examples, filed(Int), proof, numbers, scenarios, suggestion, nextSteps }
    enum Action: Hashable, Sendable { case approve, decline, change, undo }

    let id: Cockpit.DecisionId
    let questions: DecisionQuestionsModel
    private let hub: any Hub
    private(set) var view: Cockpit.DecisionView?
    private var readFailure: String?
    private(set) var actionFailure: String?
    private(set) var acting = false
    var failure: String? { actionFailure ?? readFailure }

    init(hub: any Hub, id: Cockpit.DecisionId) {
        self.hub = hub
        self.id = id
        questions = DecisionQuestionsModel(hub: hub, id: id, title: "")
    }

    var page: Page { .decision(id) }

    func load() async {
        do {
            let loaded = try await hub.read(Cockpit.DecisionView.self, "/decisions/\(id)")
            view = loaded
            questions.title = loaded.title
            readFailure = nil
        } catch {
            if (error as? HubFailure)?.isNotFound == true { view = nil }
            readFailure = (error as? HubFailure)?.words(record: "decision") ?? "The hub cannot be reached."
        }
    }

    func dismissFailure() { actionFailure = nil }

    /// A next step's "By when", judged by the hub's now: "Done 09:10", "Today, 17:00", "Tomorrow", "Wednesday", "20 Nov",
    /// "Overdue", or "After your answer" when it has no time yet.
    func dueWords(_ step: Cockpit.NextStep, now: Date) -> String {
        if let done = step.doneAt { return "Done \(Clock.hourMinute(done) ?? "")" }
        guard let due = step.dueAt else { return "After your answer" }
        return Clock.dueWords(due, now: now)
    }

    /// The hub's now as this device's clock reads `device`.
    func hubNow(at device: Date) -> Date { hub.now(at: device) ?? device }

    var title: String { view?.title ?? "" }
    var approveLabel: String { view?.approveLabel ?? "Approve" }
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
        await withTaskGroup(of: (Cockpit.DecisionId, String?).self) { group in
            for id in ids {
                group.addTask {
                    let decision = try? await hub.read(Cockpit.DecisionView.self, "/decisions/\(id)")
                    // Both card lists use an empty label to offer only Open. The page keeps every option.
                    guard let decision else { return (id, "") }
                    return (id, (decision.blocks ?? []).isEmpty ? decision.approveLabel : "")
                }
            }
            var labels: [Cockpit.DecisionId: String] = [:]
            for await (id, label) in group { labels[id] = label }
            return labels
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

    var examples: [Cockpit.DecisionBlock] { view.map(Self.examples(of:)) ?? [] }

    nonisolated static func examples(of view: Cockpit.DecisionView) -> [Cockpit.DecisionBlock] {
        (view.blocks ?? []).filter { block in
            switch block {
            case .example, .copy: return true
            case .comparison(let pair):
                guard case .text = pair.today, case .text = pair.after else { return false }
                return true
            case .unknown: return false
            }
        }
    }

    nonisolated static func sections(of view: Cockpit.DecisionView) -> [Section] {
        var found: [Section] = []
        if view.context != nil { found.append(.context) }
        if !examples(of: view).isEmpty { found.append(.examples) }
        for index in (view.sections ?? []).indices { found.append(.filed(index)) }
        // A development decision's proof (tests, a fresh review, the staging run, checks), from the decision's own data.
        if let proof = view.proof, !proof.items.isEmpty || !proof.meta.isEmpty || proof.unchecked != nil { found.append(.proof) }
        if !view.numbers.isEmpty { found.append(.numbers) }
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

    func approve() async { await run(.decisionApprove(.init(decisionId: id))) }
    func decline() async { await run(.decisionDecline(.init(decisionId: id))) }
    func undo() async { await run(.decisionUndo(.init(decisionId: id))) }

    private func run(_ command: Cockpit.Command) async {
        guard !acting else { return }
        acting = true
        defer { acting = false }
        actionFailure = nil
        do {
            try await hub.send(command)
        } catch {
            actionFailure = (error as? HubFailure)?.words(record: "decision") ?? "The hub cannot be reached."
        }
        await load()
    }
}
