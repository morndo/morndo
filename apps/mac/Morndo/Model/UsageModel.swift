import Foundation
import Observation

// Usage (accounts-usage, D2 and D6): the hub's `/usage` view. Subscriptions and API keys stay in the two groups the
// hub already separated. This model only reads; it does not decide which login is next.

/// The Usage page: what the workspace has added, and how full each window is.
@MainActor @Observable
final class UsageModel {
    private let hub: any Hub
    private(set) var view: Cockpit.UsageView?
    private(set) var failure: String?

    init(hub: any Hub) { self.hub = hub }

    func load() async {
        do {
            view = try await hub.read(Cockpit.UsageView.self, "/usage")
            failure = nil
        } catch {
            failure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
    }
}

/// Words and figures for one usage account. A value this reader does not know is shown as the hub wrote it.
enum UsageWords {
    /// How full a meter is, judged from its own `used` (the account's state is separate: one window can be close
    /// while another still has room).
    enum Pressure: Equatable, Sendable { case calm, close, full }

    static func intro(_ view: Cockpit.UsageView) -> String {
        intro(view, zone: nil)
    }

    static func intro(_ view: Cockpit.UsageView, zone: TimeZone?) -> String {
        guard let time = Clock.hourMinute(view.at, zone: zone) else { return "Only accounts you added" }
        return "Only accounts you added \u{B7} \(time)"
    }

    /// An account without lanes is standing by, unless it is at its limit: it cannot take one then. A count is "1 lane" or "6 lanes".
    static func lanes(_ account: Cockpit.UsageAccount, count: (Int64) -> String = AccountWords.lanes) -> String {
        account.lanes == 0 && account.state != .limit ? "Standing by" : count(account.lanes)
    }

    /// Near or at its limit, when none of its meters says so: the hub can know that a plan is out of usage without a window that
    /// shows it. Standing by is already the lane line when nothing is running, so it is not repeated. A state this reader does
    /// not know is the hub's own word.
    static func state(_ account: Cockpit.UsageAccount) -> String? {
        switch account.state {
        case .near: return account.meters.contains { pressure($0.used) != .calm } ? nil : word(.close)
        case .limit: return account.meters.contains { pressure($0.used) == .full } ? nil : word(.full)
        case .standingBy: return account.lanes == 0 ? nil : "Standing by"
        case .ok: return nil
        case .unknown(let value):
            let word = value.trimmingCharacters(in: .whitespacesAndNewlines)
            return word.isEmpty ? nil : word
        }
    }

    static func pressure(_ state: Cockpit.UsageState) -> Pressure {
        switch state {
        case .limit: .full
        case .near: .close
        default: .calm
        }
    }

    static func pressure(_ used: Double) -> Pressure {
        if used >= 1 { return .full }
        if used >= 0.8 { return .close }
        return .calm
    }

    /// The meter's value: a request count, spend against its budget, or how much of the window is used.
    static func value(_ meter: Cockpit.Meter) -> String {
        if let count = meter.count { return "\(count.used) of \(count.of)" }
        if let spend = meter.spend, let cap = meter.cap { return "\(Money.text(spend)) of \(Money.text(cap))" }
        if let spend = meter.spend { return Money.text(spend) }
        return percent(meter.used)
    }

    /// "resets 14:20", "resets Fri 08:40" or "resets 1 Dec". Nil when the meter does not reset. A week's limit resets days from
    /// now, and its hour alone reads as today's.
    static func reset(_ meter: Cockpit.Meter, now: Date, zone: TimeZone? = nil) -> String? {
        guard let at = meter.resetsAt else { return nil }
        return "resets \(Clock.ahead(at, now: now, zone: zone) ?? at.rawValue)"
    }

    /// What stands under a meter: "Limit reached · resets Fri 08:40", "Close · resets 14:20", or only when it resets.
    static func meterState(_ meter: Cockpit.Meter, now: Date, zone: TimeZone? = nil) -> String? {
        let words = [word(pressure(meter.used)), reset(meter, now: now, zone: zone)].compactMap { $0 }
        return words.isEmpty ? nil : words.joined(separator: " \u{B7} ")
    }

    /// The hub's note, or which account takes over when this one is full.
    static func note(_ account: Cockpit.UsageAccount) -> String? {
        if let note = account.note?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty { return note }
        if let next = account.failsOverTo?.trimmingCharacters(in: .whitespacesAndNewlines), !next.isEmpty {
            return "Fails over to \(next)."
        }
        return nil
    }

    static func meterNote(_ meter: Cockpit.Meter) -> String? {
        guard let note = meter.note?.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty else { return nil }
        return note
    }

    /// Kinds the workspace has not added, each named once, in the order the hub listed them.
    static func missing(_ kinds: [String]) -> String? {
        var names: [String] = []
        for kind in kinds {
            let name = missingName(kind)
            if !name.isEmpty, !names.contains(name) { names.append(name) }
        }
        guard !names.isEmpty else { return nil }
        return "Not added, so not shown: \(names.joined(separator: ", "))."
    }

    /// The kind as a person reads it. One this reader does not know stays the hub's word.
    static func missingName(_ kind: String) -> String {
        switch kind {
        case "claude": "Claude"
        case "codex": "ChatGPT Codex"
        case "cursor": "Cursor"
        case "mistral": "Mistral"
        case "apiKey": "API keys"
        default: kind.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    private static func word(_ pressure: Pressure) -> String? {
        switch pressure {
        case .calm: nil
        case .close: "Close"
        case .full: "Limit reached"
        }
    }

    private static func percent(_ used: Double) -> String {
        guard used.isFinite else { return "0%" }
        let scaled = (used * 100).rounded()
        guard scaled <= Double(Int.max), scaled >= Double(Int.min) else { return "0%" }
        return "\(Int(scaled))%"
    }
}
