import Foundation

typealias PhoneOverviewSheet = Cockpit.OverviewSheet

extension Cockpit.OverviewSheet {
    static func decode(_ data: Data) throws -> Self? {
        try JSONDecoder().decode(Cockpit.OverviewView.self, from: data).sheet
    }

    func project(for id: String) -> Cockpit.OverviewProject? {
        projects.first { $0.id == id }
    }
}

extension Cockpit.OverviewWorkDay {
    func percent(_ hour: Int) -> Double? {
        guard let hours, hours.indices.contains(hour) else { return nil }
        return hours[hour]
    }

    func spoken(year: Int) -> String {
        let label = PhoneDates.day(date, year: year)
        guard hours?.contains(where: { $0 != nil }) == true else { return "\(label), not known" }
        let words = (0..<24).map { hour in
            let value = percent(hour).map { "\($0.formatted())%" } ?? "not known"
            return String(format: "%02d:00 ", hour) + value
        }
        return "\(label), " + words.joined(separator: ", ")
    }
}

enum PhoneDates {
    static func day(_ date: String, year: Int) -> String {
        guard let label = Clock.dayMonthYear(Cockpit.Timestamp(date + "T12:00:00Z"), zone: .gmt) else { return "" }
        return label.hasSuffix(" \(year)") ? String(label.dropLast(5)) : label
    }

    static func stamp(_ at: Cockpit.Timestamp, now: Date, zone: TimeZone) -> String {
        guard let date = at.date, let time = Clock.hourMinute(at, zone: zone) else { return "" }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        let today = calendar.startOfDay(for: now)
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: today).day
        if days == 0 { return "today \(time)" }
        if days == 1 { return "yesterday \(time)" }
        guard let label = Clock.dayMonthYear(at, zone: zone) else { return time }
        let year = calendar.component(.year, from: now)
        return (label.hasSuffix(" \(year)") ? String(label.dropLast(5)) : label) + " " + time
    }
}
