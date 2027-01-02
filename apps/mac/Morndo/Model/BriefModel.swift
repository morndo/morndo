import Foundation
import Observation

@MainActor @Observable
final class BriefModel {
    private let hub: any Hub
    private(set) var view: Cockpit.BriefView?
    enum ActionPlace: Equatable {
        case decision(Cockpit.DecisionId)
        case overnight(Cockpit.ActionId)
    }

    private(set) var readFailure: HubFailure?
    private(set) var actionFailure: (place: ActionPlace, words: String)?
    private(set) var acting = false
    var failure: String? { actionFailure?.words ?? readFailure?.words(record: "brief") }
    /// When this device's clock read when the brief was read, to carry the hub's `at` forward as time passes.
    private var readAt = Date()
    private var details: [Cockpit.DecisionId: Cockpit.DecisionView] = [:]
    @ObservationIgnored var onReadDecisions: ([Cockpit.BriefDecision]) -> Void = { _ in }
    @ObservationIgnored var onWrittenChange: () -> Void = {}

    init(hub: any Hub) {
        self.hub = hub
    }

    func load() async {
        do {
            let loaded = try await hub.read(Cockpit.BriefView.self, "/brief")
            let receivedAt = Date()
            onReadDecisions(loaded.decisions)
            #if !os(macOS)
            details = await DecisionModel.readDetails(
                for: loaded.decisions.filter { $0.state == .open && $0.canDecide && $0.rule == nil }.map(\.id), hub: hub
            )
            #endif
            let writtenChanged = view?.written != loaded.written
            view = loaded
            readAt = receivedAt
            readFailure = nil
            if writtenChanged { onWrittenChange() }
        } catch {
            readFailure = (error as? HubFailure) ?? .unreachable("brief read failed")
        }
    }

    func detail(for id: Cockpit.DecisionId) -> Cockpit.DecisionView? { details[id] }

    var lede: String { view?.lede ?? "" }
    func approveLabel(for id: Cockpit.DecisionId) -> String {
        #if os(macOS)
        guard let row = view?.decisions.first(where: { $0.id == id }), row.state == .open, row.canDecide else { return "" }
        return row.approveLabel ?? (row.rule == nil ? "" : "Approve")
        #else
        if let detail = details[id] { return DecisionModel.inlineLabel(for: detail) }
        if view?.decisions.contains(where: { $0.id == id && $0.rule == nil }) == true { return "" }
        return "Approve"
        #endif
    }

    /// Whether the hub sent a picture for the day.
    static func hasPicture(_ view: Cockpit.BriefView) -> Bool { !view.artwork.src.isEmpty }

    /// "Next brief at 06:32. Three a day.", or nil when the hub sent no next time (it has no brief clock in phase 1: its
    /// next time is this moment and it names no cadence).
    static func nextBriefLine(_ view: Cockpit.BriefView) -> String? {
        guard view.nextBriefAt != view.at || !view.cadence.isEmpty else { return nil }
        return "Next brief at \(Clock.hourMinute(view.nextBriefAt) ?? ""). \(view.cadence)".trimmingCharacters(in: .whitespaces)
    }

    /// The line under "Done while you slept". Agents decided only what a rule let them. A lane filed or closed, or a question the person
    /// answered, has no rule.
    static func overnightSubtitle(rows: [Cockpit.OvernightAction], since: String) -> String {
        guard !rows.isEmpty, rows.allSatisfy({ $0.rule != nil }) else { return "What happened since \(since)" }
        return "Decided by agents inside your rules, since \(since)"
    }

    /// A burn's button says what it opens: the hub sends the lane that is stuck, or its topic.
    static func burnActionTitle(_ burn: Cockpit.Burn) -> String {
        switch burn.target.kind {
        case .lane: "Open the lane"
        case .topic: "Go to \(burn.topicName)"
        default: "Open"
        }
    }

    /// "€38 this week". A hub that does not measure what a topic costs sends zero, which is not a fact to show.
    static func topicSpend(_ topic: Cockpit.BriefTopic) -> String? {
        topic.spend.amountMinor > 0 ? "\(Money.text(topic.spend)) this week" : nil
    }

    #if os(macOS)
    /// "Where each project stands", after the word the sidebar uses for its groups.
    static func topicsTitle(kindWord: String, module: AppModel.Module) -> String {
        "Where each \(SidebarModel.sectionTitle(kindWord: kindWord, module: module).dropLast().lowercased()) stands"
    }
    #endif

    /// What the row shows, in one sentence. A part the hub left empty is left out.
    static func topicAccessibilityLabel(_ topic: Cockpit.BriefTopic) -> String {
        [topic.name, topic.verdict, topic.progress, topicSpend(topic) ?? ""].filter { !$0.isEmpty }.joined(separator: ", ") + "."
    }

    var openCount: Int { Int(view?.openCount ?? 0) }

    /// "4 open · about 10 minutes", or the all-clear.
    var headline: String {
        guard let view else { return "" }
        return Self.headline(open: Int(view.openCount), minutes: Int(view.minutes))
    }

    static func headline(open: Int, minutes: Int) -> String {
        guard open > 0 else { return "All decided. Nothing waits for you." }
        guard minutes > 0 else { return "\(open) open" }
        return "\(open) open \u{B7} about \(minutes) minute\(minutes == 1 ? "" : "s")"
    }

    /// Approved or declined: the card shows the hub's done note and Undo.
    func isSettled(_ decision: Cockpit.BriefDecision) -> Bool {
        decision.state == .answered || decision.state == .approved || decision.state == .declined
    }

    /// Past its due time with no answer: the card says it expired and offers nothing.
    func isExpired(_ decision: Cockpit.BriefDecision) -> Bool { decision.state == .expired }

    func dismissFailure() { actionFailure = nil }

    func failure(at place: ActionPlace) -> String? {
        guard actionFailure?.place == place else { return nil }
        return actionFailure?.words
    }

    /// The note the card shows once it is settled: the hub's words for what happens now.
    func doneNote(_ decision: Cockpit.BriefDecision) -> String { decision.doneNote }

    func approve(_ id: Cockpit.DecisionId, detail: Cockpit.DecisionView? = nil) async {
        #if os(macOS)
        let row = view?.decisions.first { $0.id == id }
        guard row?.approveLabel != "", detail?.letter == nil, detail?.letterSummary == nil,
              detail?.letterDelivery == nil else { return }
        let word = detail.flatMap(DecisionModel.completionWord)
            ?? (row?.need == .task && row?.rule == nil ? row?.doneLabel : nil)
        #else
        let word = (detail ?? details[id]).flatMap(DecisionModel.completionWord)
        #endif
        if let word {
            await run(.decisionChange(.init(decisionId: id, text: word)), at: .decision(id))
        } else {
            await run(.decisionApprove(.init(decisionId: id)), at: .decision(id))
        }
    }

    func putLater(_ id: Cockpit.DecisionId, choice: Cockpit.LaterChoice) async {
        await run(.decisionLater(.init(choice: choice, decisionId: id)), at: .decision(id))
    }

    func bringBack(_ id: Cockpit.DecisionId) async {
        await run(.decisionBringBack(.init(decisionId: id)), at: .decision(id))
    }
    func undo(_ id: Cockpit.DecisionId) async { await run(.decisionUndo(.init(decisionId: id)), at: .decision(id)) }
    func undoOvernight(_ id: Cockpit.ActionId) async { await run(.agentActionUndo(.init(actionId: id)), at: .overnight(id)) }
    func redoOvernight(_ id: Cockpit.ActionId) async { await run(.agentActionRedo(.init(actionId: id)), at: .overnight(id)) }

    /// A row can be undone while the hub says so, it has not been undone, and its window is still open by the hub's
    /// clock (its Date header; until one came, the time the brief was written). One sent outside cannot.
    func canUndo(_ row: Cockpit.OvernightAction) -> Bool {
        canUndo(row, now: hubTime(at: Date()))
    }

    /// The same at a given hub time, so an offer can be withdrawn the moment its window closes.
    func canUndo(_ row: Cockpit.OvernightAction, now: Date?) -> Bool {
        guard row.undoable, !row.undone else { return false }
        guard let until = row.undoUntilAt?.date else { return true }
        guard let now else { return true }
        return until > now
    }

    /// The hub's time when this device's clock reads `device`: by the hub's Date header; before one came, the time the
    /// brief was written plus what has passed since it was read.
    func hubTime(at device: Date) -> Date? {
        if let now = hub.now(at: device) { return now }
        return view?.at.date.map { $0.addingTimeInterval(device.timeIntervalSince(readAt)) }
    }
    func canRedo(_ row: Cockpit.OvernightAction) -> Bool { row.undone }

    /// "€21 overnight · €117 of €220 this week", or nil when the hub sends no spend (a teammate's brief).
    var spendLine: String? {
        guard let spend = view?.spend else { return nil }
        return "\(Money.text(spend.overnight)) overnight \u{B7} \(Money.text(spend.week)) of \(Money.text(spend.cap)) this week"
    }

    private func run(_ command: Cockpit.Command, at place: ActionPlace) async {
        guard !acting else { return }
        acting = true
        defer { acting = false }
        actionFailure = nil
        do {
            try await hub.send(command)
        } catch {
            actionFailure = (place, (error as? HubFailure)?.words() ?? "The hub cannot be reached.")
        }
        await load()
    }
}

enum Money {
    /// An amount in the currency's minor units (ISO 4217: JPY has none, EUR two, BHD three), as the person reads it:
    /// whole when it is whole.
    static func text(_ money: Cockpit.Money) -> String {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "en_US")
        formatter.numberStyle = .currency
        formatter.currencyCode = money.currency
        let digits = formatter.maximumFractionDigits
        var unit: Int64 = 1
        for _ in 0..<digits { unit *= 10 }
        let amount = Decimal(money.amountMinor) / Decimal(unit)
        let whole = money.amountMinor % unit == 0
        let style = Decimal.FormatStyle.Currency(code: money.currency, locale: Locale(identifier: "en_US")).precision(.fractionLength(whole ? 0 : digits))
        return amount.formatted(style)
    }
}
