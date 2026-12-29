import Foundation

@MainActor enum ScheduledBriefWords {
    struct Home {
        var lede: String
        var live: String?
        var line: String?
        var next: String?
        var blocks: [Cockpit.WrittenBriefBlock] = []
    }

    static func home(_ view: Cockpit.BriefView, zone: TimeZone) -> Home {
        let next = nextLine(view, zone: zone)
        guard let edition = view.written, let now = view.at.date, let due = edition.dueAt.date else {
            return Home(lede: view.lede, next: next)
        }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        guard due <= now, calendar.isDate(now, inSameDayAs: due),
              view.nextBriefAt.date.map({ now < $0 }) ?? true else {
            return Home(lede: view.lede, next: next)
        }
        switch edition.state {
        case .here, .quiet:
            return Home(lede: edition.lede, live: view.lede, line: stamp(edition), next: next, blocks: edition.blocks)
        default:
            return Home(lede: view.lede, line: "The \(hour(edition)) brief is not here yet.", next: next)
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

    private static func nextLine(_ view: Cockpit.BriefView, zone: TimeZone) -> String? {
        guard view.cadence.isEmpty, let now = view.at.date, let next = view.nextBriefAt.date, next > now,
              let time = Clock.hourMinute(view.nextBriefAt) else { return BriefModel.nextBriefLine(view) }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        let day = calendar.isDate(now, inSameDayAs: next) ? "" : " tomorrow"
        return "Next brief\(day) at \(time)"
    }
}
