import Foundation

/// The sheet is optional for clients that only supply the existing cockpit views.
protocol PhoneSheetSource: Hub {}
extension SignedInHub: PhoneSheetSource {}
extension CoreHub: PhoneSheetSource {}

extension PhoneOverviewSheet {
    func project(for id: String) -> Project? { projects.first { $0.id == id } }
}

extension PhoneOverviewSheet.Day {
    func minutes(_ hour: Int) -> Int? {
        guard let hours, hours.indices.contains(hour) else { return nil }
        return hours[hour]
    }

    var spoken: String {
        guard hours?.contains(where: { $0 != nil }) == true else { return "\(date), not known" }
        let words = (0..<24).map { hour in
            let value = minutes(hour).map { "\($0) minutes" } ?? "not known"
            return String(format: "%02d:00 ", hour) + value
        }
        return "\(date), " + words.joined(separator: ", ")
    }
}

struct PhoneSheetRead {
    var sheet: PhoneOverviewSheet? { didSet { saved = false } }
    private(set) var saved = false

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
        (quiet && name == "Projects") || store.bool(forKey: key(name))
    }

    func save(_ name: String, open: Bool) { store.set(open, forKey: key(name)) }
}

enum PhoneWeek {
    static func used(_ meters: [Cockpit.Meter]) -> Double? {
        meters.filter { $0.what.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "week" }
            .map(\.used).max()
    }

    static func summary(_ readings: [Double?]) -> String {
        let known = readings.compactMap { $0 }
        let missing = readings.count - known.count
        guard !known.isEmpty else { return "Weekly usage not known" }
        let high = known.filter { $0 >= 0.8 }.count
        let noun = known.count == 1 ? "account" : "accounts"
        let line = "\(high) of \(known.count) \(noun) at 80% or more this week"
        return missing == 0 ? line : "\(line) · \(missing) unknown"
    }
}
