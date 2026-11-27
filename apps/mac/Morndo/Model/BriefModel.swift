import Foundation
import Observation

@MainActor @Observable
final class BriefModel {
    private let hub: any Hub
    private(set) var view: Cockpit.BriefView?
    private(set) var failure: String?

    init(hub: any Hub) {
        self.hub = hub
    }

    func load() async {
        do {
            view = try await hub.read(Cockpit.BriefView.self, "/brief")
            failure = nil
        } catch {
            failure = (error as? HubFailure)?.words(record: "brief") ?? "The hub cannot be reached."
        }
    }

    var lede: String { view?.lede ?? "" }
    var openCount: Int { Int(view?.openCount ?? 0) }

    /// "4 open · about 10 minutes", or the all-clear.
    var headline: String {
        guard let view else { return "" }
        return Self.headline(open: Int(view.openCount), minutes: Int(view.minutes))
    }

    static func headline(open: Int, minutes: Int) -> String {
        guard open > 0 else { return "All decided. Nothing waits for you." }
        return "\(open) open \u{B7} about \(minutes) minute\(minutes == 1 ? "" : "s")"
    }

    func isSettled(_ decision: Cockpit.BriefDecision) -> Bool { decision.state != .open }

    /// The note the card shows once it is settled: the hub's words for what happens now.
    func doneNote(_ decision: Cockpit.BriefDecision) -> String { decision.doneNote }

    func approve(_ id: Cockpit.DecisionId) async { await run(.decisionApprove(.init(decisionId: id))) }
    func undo(_ id: Cockpit.DecisionId) async { await run(.decisionUndo(.init(decisionId: id))) }
    func undoOvernight(_ id: Cockpit.ActionId) async { await run(.agentActionUndo(.init(actionId: id))) }
    func redoOvernight(_ id: Cockpit.ActionId) async { await run(.agentActionRedo(.init(actionId: id))) }

    /// A row can be undone while the hub says so, it has not been undone, and its window is still open by the hub's
    /// clock (its Date header; until one came, the time the brief was written). One sent outside cannot.
    func canUndo(_ row: Cockpit.OvernightAction) -> Bool {
        guard row.undoable, !row.undone else { return false }
        guard let until = row.undoUntilAt?.date else { return true }
        guard let now = hub.hubNow ?? view?.at.date else { return true }
        return until > now
    }
    func canRedo(_ row: Cockpit.OvernightAction) -> Bool { row.undone }

    /// "€21 overnight · €117 of €220 this week", or nil when the hub sends no spend (a teammate's brief).
    var spendLine: String? {
        guard let spend = view?.spend else { return nil }
        return "\(Money.text(spend.overnight)) overnight \u{B7} \(Money.text(spend.week)) of \(Money.text(spend.cap)) this week"
    }

    private func run(_ command: Cockpit.Command) async {
        do {
            try await hub.send(command)
            failure = nil
        } catch {
            failure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
            return
        }
        await load()
    }
}

enum Money {
    /// An amount in minor units, as the person reads it: whole when it is whole.
    static func text(_ money: Cockpit.Money) -> String {
        let amount = Decimal(money.amountMinor) / 100
        let style = Decimal.FormatStyle.Currency(code: money.currency, locale: Locale(identifier: "en_US")).precision(.fractionLength(0...2))
        return amount.formatted(style)
    }
}
