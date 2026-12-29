import Foundation

@MainActor enum ScheduledBriefWords {
    static func mastheadLabel(_ view: Cockpit.BriefView) -> String {
        let day = Clock.dayMonthYear(view.at) ?? ""
        let time = Clock.twelveHour(view.at) ?? ""
        let titleAndTime = "\(view.title), \(day) \(time)"
        guard let edition = view.edition, edition.used > 0 else { return titleAndTime }
        return titleAndTime + ", edition \(edition.used) of \(edition.of)"
    }

    struct Home {
        var lede: String
        var live: String?
        var line: String?
        var next: String?
        var blocks: [Cockpit.WrittenBriefBlock] = []
    }

    static func home(_ view: Cockpit.BriefView, zone: TimeZone, now: Date? = nil) -> Home {
        let now = now ?? view.at.date
        let next = nextLine(view, zone: zone, now: now)
        guard let edition = view.written, let now, let due = edition.dueAt.date else {
            return Home(lede: view.lede, next: next)
        }
        guard due <= now, view.nextBriefAt.date.map({ now < $0 }) ?? true else {
            return Home(lede: view.lede, next: next)
        }
        let prefix = dayPrefix(due: due, now: now, zone: zone)
        switch edition.state {
        case .here, .quiet:
            return Home(lede: edition.lede, live: view.lede, line: prefix + stamp(edition), next: next, blocks: edition.blocks)
        default:
            let label = prefix.isEmpty ? "The " : prefix
            return Home(lede: view.lede, line: "\(label)\(hour(edition)) brief is not here yet.", next: next)
        }
    }

    private static func dayPrefix(due: Date, now: Date, zone: TimeZone) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.locale = Locale(identifier: "en_US_POSIX")
        calendar.timeZone = zone
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: due), to: calendar.startOfDay(for: now)).day
        if days == 0 { return "" }
        if days == 1 { return "Yesterday, " }
        if let days, days > 6 {
            let day = calendar.component(.day, from: due)
            let month = calendar.monthSymbols[calendar.component(.month, from: due) - 1]
            return "\(day) \(month), "
        }
        return calendar.weekdaySymbols[calendar.component(.weekday, from: due) - 1] + ", "
    }

    struct ArchiveDay: Identifiable {
        let id: String
        let editions: [Cockpit.WrittenBrief]
    }

    static func archiveDays(_ editions: [Cockpit.WrittenBrief]) -> [ArchiveDay] {
        let days = Dictionary(grouping: editions) { String($0.slot.prefix(10)) }
        return days.keys.sorted(by: >).map { day in
            ArchiveDay(id: day, editions: (days[day] ?? []).sorted { $0.slot > $1.slot })
        }
    }

    static func hour(_ edition: Cockpit.WrittenBrief) -> String {
        Clock.hourMinute(edition.dueAt) ?? String(edition.slot.suffix(5))
    }

    static func stamp(_ edition: Cockpit.WrittenBrief) -> String {
        let title = "\(hour(edition)) brief"
        if let updated = edition.updatedAt, let time = Clock.hourMinute(updated) { return "\(title) · updated \(time)" }
        if let filedAt = edition.filedAt, let filed = filedAt.date, let due = edition.dueAt.date,
           filed > due, let time = Clock.hourMinute(filedAt) { return "\(title) · came at \(time)" }
        return title
    }

    static func missing(_ edition: Cockpit.WrittenBrief) -> String {
        "There was no \(hour(edition)) brief."
    }

    static func notice(_ edition: Cockpit.WrittenBrief, now: Date, front: Bool, last: String?) -> String? {
        guard !front, edition.state == .here || edition.state == .quiet,
              let due = edition.dueAt.date, now >= due, now.timeIntervalSince(due) <= 30 * 60,
              last.map({ $0 < edition.slot }) ?? true else { return nil }
        return "Your \(hour(edition)) brief is here"
    }

    private static func nextLine(_ view: Cockpit.BriefView, zone: TimeZone, now: Date?) -> String? {
        guard view.cadence.isEmpty, view.nextBriefAt != view.at, let now,
              let next = view.nextBriefAt.date, let time = Clock.hourMinute(view.nextBriefAt) else {
            return BriefModel.nextBriefLine(view)
        }
        guard next > now else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        let day = calendar.isDate(now, inSameDayAs: next) ? "" : " tomorrow"
        return "Next brief\(day) at \(time)"
    }
}
