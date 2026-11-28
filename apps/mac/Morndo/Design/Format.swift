import Foundation

/// Times as the hub wrote them: a time is shown on the clock of the offset it carries, which is the workspace's.
enum Clock {
    struct Wall: Equatable {
        var year: Int, month: Int, day: Int, hour: Int, minute: Int
    }

    private static let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    private static let weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

    static func wall(_ timestamp: Cockpit.Timestamp) -> Wall? {
        let text = timestamp.rawValue
        guard text.count >= 16 else { return nil }
        let parts = text.prefix(16).split(whereSeparator: { "-T:".contains($0) }).compactMap { Int($0) }
        guard parts.count == 5 else { return nil }
        return Wall(year: parts[0], month: parts[1], day: parts[2], hour: parts[3], minute: parts[4])
    }

    /// "07:15"
    static func hourMinute(_ timestamp: Cockpit.Timestamp) -> String? {
        wall(timestamp).map { String(format: "%02d:%02d", $0.hour, $0.minute) }
    }

    /// "07:15 AM"
    static func twelveHour(_ timestamp: Cockpit.Timestamp) -> String? {
        wall(timestamp).map { String(format: "%02d:%02d %@", $0.hour % 12 == 0 ? 12 : $0.hour % 12, $0.minute, $0.hour < 12 ? "AM" : "PM") }
    }

    /// "16 Nov 2026"
    static func dayMonthYear(_ timestamp: Cockpit.Timestamp) -> String? {
        wall(timestamp).map { "\($0.day) \(months[$0.month - 1]) \($0.year)" }
    }

    /// "Monday 16 November"
    static func longDay(_ timestamp: Cockpit.Timestamp) -> String? {
        guard let wall = wall(timestamp) else { return nil }
        let names = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
        return "\(weekday(wall)) \(wall.day) \(names[wall.month - 1])"
    }

    private static var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        return calendar
    }

    private static func date(_ wall: Wall) -> Date {
        calendar.date(from: DateComponents(year: wall.year, month: wall.month, day: wall.day)) ?? Date(timeIntervalSince1970: 0)
    }

    static func weekday(_ wall: Wall) -> String {
        weekdays[calendar.component(.weekday, from: date(wall)) - 1]
    }

    /// "Due today, 14:00", "Due tomorrow", "Due Wednesday", "Due 20 Nov": against the time the brief was written.
    static func due(_ due: Cockpit.Timestamp, now: Cockpit.Timestamp) -> String {
        guard let d = wall(due), let n = wall(now) else { return "" }
        let days = calendar.dateComponents([.day], from: date(n), to: date(d)).day ?? 0
        switch days {
        case ..<0: return "Overdue"
        case 0: return "Due today, \(hourMinute(due) ?? "")"
        case 1: return "Due tomorrow"
        case 2...6: return "Due \(weekday(d))"
        default: return "Due \(d.day) \(months[d.month - 1])"
        }
    }

    /// "Stuck since 09:12"
    static func since(_ timestamp: Cockpit.Timestamp) -> String { hourMinute(timestamp).map { "since \($0)" } ?? "" }

    /// A message's time on this Mac's clock.
    static func local(_ timestamp: Cockpit.Timestamp) -> String? {
        timestamp.date?.formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute(.twoDigits).locale(Locale(identifier: "en_GB")))
    }
}
