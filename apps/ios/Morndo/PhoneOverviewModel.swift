import Foundation

/// The sheet is optional for clients that only supply the existing cockpit views.
protocol PhoneSheetSource: Hub {}
extension SignedInHub: PhoneSheetSource {}
extension CoreHub: PhoneSheetSource {}

struct PhoneSheetRead {
    var sheet: Cockpit.OverviewSheet? { didSet { saved = false } }
    private(set) var saved = false

    mutating func unchanged() { saved = false }

    mutating func failed() { saved = sheet != nil }

    func old(_ now: Date) -> Bool {
        guard let at = sheet?.at.date else { return false }
        return now.timeIntervalSince(at) > 86400
    }
}

struct PhoneQueue {
    let decisions: [Cockpit.BriefDecision]
    let tasks: [Cockpit.BriefDecision]
    var preview: [Cockpit.BriefDecision] { Array(decisions.prefix(3)) }
    var more: Int { max(0, decisions.count - 3) }
    var quiet: Bool { decisions.isEmpty && tasks.isEmpty }

    init(_ rows: [Cockpit.BriefDecision], now: Date) {
        let open = PhoneBriefRows.byDeadline(rows.filter {
            $0.state == .open && $0.canDecide && ($0.laterUntil?.date ?? .distantPast) <= now
        })
        decisions = open.filter { $0.need != .task }
        tasks = open.filter { $0.need == .task }
    }
}

struct PhoneFolds {
    let office: String
    var store: UserDefaults = .standard

    func key(_ name: String) -> String { "Brief.folds.\(office).\(name)" }

    func open(_ name: String, quiet: Bool) -> Bool {
        if let saved = store.object(forKey: key(name)) as? Bool { return saved }
        return quiet && name == "Projects"
    }

    func save(_ name: String, open: Bool) { store.set(open, forKey: key(name)) }
}

enum PhoneWeek {
    static func used(_ meters: [Cockpit.Meter]) -> Double? {
        meters.filter { $0.what.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "week" }
            .map(\.used).max()
    }

    static func summary(_ readings: [Double?]) -> String? {
        guard readings.contains(where: { $0 != nil }) else { return nil }
        let high = readings.compactMap { $0 }.filter { $0 >= 0.8 }.count
        let noun = readings.count == 1 ? "account" : "accounts"
        return "\(high) of \(readings.count) \(noun) \(high == 1 ? "is" : "are") nearly empty this week"
    }
}
