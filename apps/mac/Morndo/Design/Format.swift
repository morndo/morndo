import Foundation

/// Times as the hub wrote them: a time is shown on the clock of the offset it carries, which is the workspace's.
enum Clock {
    struct Wall: Equatable {
        var year: Int, month: Int, day: Int, hour: Int, minute: Int
    }

    private static let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    private static let weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

    /// A time as a person reads it off a clock: the clock it names ("+01:00", the office's), or this Mac's when it names only
    /// the moment ("Z").
    static func wall(_ timestamp: Cockpit.Timestamp, here: TimeZone = .current) -> Wall? {
        let text = timestamp.rawValue
        if namesOnlyTheMoment(timestamp), let moment = timestamp.date { return wall(moment, in: here) }
        guard text.count >= 16 else { return nil }
        let parts = text.prefix(16).split(whereSeparator: { "-T:".contains($0) }).compactMap { Int($0) }
        guard parts.count == 5 else { return nil }
        return Wall(year: parts[0], month: parts[1], day: parts[2], hour: parts[3], minute: parts[4])
    }

    static func wall(_ moment: Date, in zone: TimeZone) -> Wall? {
        var local = calendar
        local.timeZone = zone
        let parts = local.dateComponents([.year, .month, .day, .hour, .minute], from: moment)
        guard let year = parts.year, let month = parts.month, let day = parts.day,
              let hour = parts.hour, let minute = parts.minute else { return nil }
        return Wall(year: year, month: month, day: day, hour: hour, minute: minute)
    }

    /// The phone supplies its office zone. Other readers keep the timestamp's own clock.
    private static func wall(_ stamp: Cockpit.Timestamp, zone: TimeZone?) -> Wall? {
        guard let zone else { return wall(stamp) }
        return stamp.date.flatMap { wall($0, in: zone) }
    }

    private static func hourMinute(_ wall: Wall) -> String {
        String(format: "%02d:%02d", wall.hour, wall.minute)
    }

    /// "07:15"
    static func hourMinute(_ stamp: Cockpit.Timestamp, zone: TimeZone? = nil) -> String? {
        wall(stamp, zone: zone).map(hourMinute)
    }

    /// Roster changes are instants. Use the same office calendar for both
    /// sides, even if the server stamped a different offset before a DST change.
    static func agentChange(_ stamp: Cockpit.Timestamp, now: Date, zone: TimeZone) -> String? {
        guard let instant = stamp.date, let then = wall(instant, in: zone), let today = wall(now, in: zone) else { return nil }
        switch calendar.dateComponents([.day], from: date(then), to: date(today)).day {
        case 0: return hourMinute(stamp, zone: zone)
        case 1: return "Yesterday"
        default: return "\(then.day) \(months[then.month - 1])"
        }
    }

    /// "07:15 AM"
    static func twelveHour(_ timestamp: Cockpit.Timestamp) -> String? {
        wall(timestamp).map { String(format: "%02d:%02d %@", $0.hour % 12 == 0 ? 12 : $0.hour % 12, $0.minute, $0.hour < 12 ? "AM" : "PM") }
    }

    /// "16 Nov 2026"
    static func dayMonthYear(_ timestamp: Cockpit.Timestamp, zone: TimeZone? = nil) -> String? {
        wall(timestamp, zone: zone).map { "\($0.day) \(months[$0.month - 1]) \($0.year)" }
    }

    /// "Monday 16 November"
    static func longDay(_ timestamp: Cockpit.Timestamp, zone: TimeZone? = nil) -> String? {
        guard let wall = wall(timestamp, zone: zone) else { return nil }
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

    /// The offset a timestamp is written in, in seconds ("+01:00" is 3600, "Z" is 0).
    static func offset(_ timestamp: Cockpit.Timestamp) -> Int {
        let text = timestamp.rawValue
        guard let sign = text.lastIndex(where: { $0 == "+" || $0 == "-" }), text.distance(from: text.startIndex, to: sign) > 10 else { return 0 }
        let parts = text[text.index(after: sign)...].split(separator: ":").compactMap { Int($0) }
        guard parts.count == 2 else { return 0 }
        return (text[sign] == "-" ? -1 : 1) * (parts[0] * 3600 + parts[1] * 60)
    }

    private static func namesOnlyTheMoment(_ timestamp: Cockpit.Timestamp) -> Bool { timestamp.rawValue.hasSuffix("Z") }

    /// The zone of the clock `wall` reads, for what day it is there.
    static func zone(of timestamp: Cockpit.Timestamp, here: TimeZone = .current) -> TimeZone {
        namesOnlyTheMoment(timestamp) ? here : TimeZone(secondsFromGMT: offset(timestamp)) ?? .gmt
    }

    static func laterRefreshAt(_ offers: [Cockpit.Timestamp], now: Date, zone: TimeZone) -> Date? {
        var local = calendar
        local.timeZone = zone
        let first = offers.compactMap(\.date).filter { $0 > now }.min()
        let midnight = local.dateInterval(of: .day, for: now)?.end
        return [first, midnight].compactMap { $0 }.min()
    }

    /// The queue and menu describe the same instant in the workspace.
    static func back(_ until: Cockpit.Timestamp, now: Date, zone: TimeZone) -> String {
        guard let instant = until.date else { return "" }
        let words = laterWords(instant, now: now, zone: zone)
        return "Back \(words.day) at \(words.time)"
    }

    static func laterOffer(_ offer: Cockpit.LaterOffer, now: Date, zone: TimeZone, cutoff: Date?) -> String {
        guard let instant = offer.until.date else { return "" }
        let words = laterWords(instant, now: now, zone: zone)
        // The hub names the day for date choices and for an uncut morning.
        // Equality at the regular morning time still counts as that preset.
        let namesDay: Bool
        switch offer.choice {
        case .date: namesDay = true
        case .morning:
            let atCutoff = cutoff.map { abs(instant.timeIntervalSince($0)) < 0.001 } ?? false
            namesDay = !atCutoff || words.isTomorrowMorning
        case .hour, .evening: namesDay = false
        }
        let detail = words.isToday || namesDay ? words.time : "\(words.day) \(words.time)"
        return "\(offer.label), \(detail)"
    }

    private static func laterWords(_ instant: Date, now: Date, zone: TimeZone) -> (day: String, time: String, isToday: Bool, isTomorrowMorning: Bool) {
        var local = calendar
        local.timeZone = zone
        let timeParts = local.dateComponents([.hour, .minute], from: instant)
        let time = String(format: "%02d:%02d", timeParts.hour ?? 0, timeParts.minute ?? 0)
        let days = local.dateComponents([.day], from: local.startOfDay(for: now), to: local.startOfDay(for: instant)).day ?? 0
        let day: String
        switch days {
        case ...0: day = "today"
        case 1: day = "tomorrow"
        case 2...6: day = weekdays[local.component(.weekday, from: instant) - 1]
        default: day = "\(local.component(.day, from: instant)) \(months[local.component(.month, from: instant) - 1])"
        }
        return (day, time, days == 0, days == 1 && timeParts.hour == 9 && timeParts.minute == 0)
    }

    /// When something comes next, short enough to sit under a meter: "14:20" today, "Fri 08:40" in the next six days, "1 Dec"
    /// later.
    static func ahead(_ moment: Cockpit.Timestamp, now: Date, zone: TimeZone? = nil) -> String? {
        let local = zone ?? self.zone(of: moment)
        guard let wall = wall(moment, zone: zone), let days = daysAhead(wall, now: now, zone: local) else { return nil }
        let time = hourMinute(wall)
        switch days {
        case ...0: return time
        case 1...6: return "\(weekday(wall).prefix(3)) \(time)"
        default: return "\(wall.day) \(months[wall.month - 1])"
        }
    }

    struct DueDisplay {
        let words: String
        let today: Bool

        var label: String {
            switch words {
            case "", "No deadline", "Overdue": words
            default: "Due " + Clock.inSentence(words)
            }
        }
    }

    /// The instant carries the same meaning whether the wire used Z or a numeric offset.
    static func dueDisplay(_ due: Cockpit.Timestamp, now: Date, zone: TimeZone) -> DueDisplay {
        guard let moment = due.date, moment.timeIntervalSince1970 != 0, let d = wall(moment, in: zone) else {
            return DueDisplay(words: "No deadline", today: false)
        }
        var local = calendar
        local.timeZone = zone
        let today = local.isDate(moment, inSameDayAs: now)
        if moment < now { return DueDisplay(words: "Overdue", today: today) }
        let days = local.dateComponents([.day], from: local.startOfDay(for: now), to: local.startOfDay(for: moment)).day ?? 0
        let words: String
        switch days {
        case 0: words = String(format: "Today, %02d:%02d", d.hour, d.minute)
        case 1: words = "Tomorrow"
        case 2...6: words = weekday(d)
        default: words = "\(d.day) \(months[d.month - 1])"
        }
        return DueDisplay(words: words, today: today)
    }

    static func dueWords(_ due: Cockpit.Timestamp, now: Date, here: TimeZone? = nil) -> String {
        dueDisplay(due, now: now, zone: here ?? zone(of: due)).words
    }

    static func due(_ due: Cockpit.Timestamp, nowDate: Date, here: TimeZone? = nil) -> String {
        dueDisplay(due, now: nowDate, zone: here ?? zone(of: due)).label
    }

    /// Words that go on a sentence: "today, 18:00", "after your OK". A weekday keeps its capital ("Thu 19 Nov", "Thursday, when it ends").
    static func inSentence(_ words: String) -> String {
        let first = words.prefix { $0.isLetter }
        guard !weekdays.contains(where: { first == $0 || first == $0.prefix(3) }) else { return words }
        return words.prefix(1).lowercased() + words.dropFirst()
    }

    /// "Stuck since 09:12"
    static func since(_ timestamp: Cockpit.Timestamp) -> String { hourMinute(timestamp).map { "since \($0)" } ?? "" }

    /// A message's time on this Mac's clock.
    static func local(_ timestamp: Cockpit.Timestamp) -> String? {
        timestamp.date.map(localTime)
    }

    /// "08:12": a moment on this Mac's clock.
    static func localTime(_ date: Date) -> String {
        localTime(date, zone: .current)
    }

    static func localTime(_ date: Date, zone: TimeZone) -> String {
        wall(date, in: zone).map(hourMinute) ?? ""
    }

    /// When a lane opened, on the clock it is written in, against the hub's now: "today, 02:10", "yesterday, 18:40",
    /// "Friday, 17:30", "20 Nov, 09:00".
    static func openedWords(_ opened: Cockpit.Timestamp, now: Date) -> String? {
        dayAndTime(opened, now: now).map { "\($0.day), \($0.time)" }
    }

    /// When a request was sent, as the mock-up writes it under the ask ("You to the Manager, Friday 17:30"): "today
    /// 09:12", "yesterday 18:40", "Friday 17:30", "20 Nov 09:00".
    static func askedWords(_ sent: Cockpit.Timestamp, now: Date) -> String? {
        dayAndTime(sent, now: now).map { "\($0.day) \($0.time)" }
    }

    /// Pull requests include the time for today and yesterday, and use the day alone for earlier dates.
    static func shortOpenedWords(_ opened: Cockpit.Timestamp, now: Date) -> String? {
        dayAndTime(opened, now: now).map { day, time in
            day == "today" || day == "yesterday" ? "\(day) \(time)" : day
        }
    }

    private static func dayAndTime(_ moment: Cockpit.Timestamp, now: Date) -> (day: String, time: String)? {
        guard let wall = wall(moment), let time = hourMinute(moment) else { return nil }
        var zoned = Calendar(identifier: .gregorian)
        zoned.timeZone = zone(of: moment)
        let today = zoned.dateComponents([.year, .month, .day], from: now)
        let n = Wall(year: today.year ?? 0, month: today.month ?? 0, day: today.day ?? 0, hour: 0, minute: 0)
        let days = calendar.dateComponents([.day], from: date(wall), to: date(n)).day ?? 0
        switch days {
        case 0: return ("today", time)
        case 1: return ("yesterday", time)
        case 2...6: return (weekday(wall), time)
        default: return ("\(wall.day) \(months[wall.month - 1])", time)
        }
    }

    /// How many days ahead of the hub's now a moment falls, on the clock it is written in (0 today, 1 tomorrow).
    static func daysAhead(_ moment: Cockpit.Timestamp, now: Date, here: TimeZone = .current) -> Int? {
        guard let wall = wall(moment, here: here) else { return nil }
        return daysAhead(wall, now: now, zone: zone(of: moment, here: here))
    }

    private static func daysAhead(_ target: Wall, now: Date, zone: TimeZone) -> Int? {
        guard let today = wall(now, in: zone) else { return nil }
        return calendar.dateComponents([.day], from: date(today), to: date(target)).day
    }

    /// A day in front of words that say when: "Today", "Tomorrow", "Thursday", "20 Nov".
    static func dayWord(_ moment: Cockpit.Timestamp, days: Int) -> String {
        guard let wall = wall(moment) else { return "" }
        switch days {
        case 0: return "Today"
        case 1: return "Tomorrow"
        case 2...6: return weekday(wall)
        default: return "\(wall.day) \(months[wall.month - 1])"
        }
    }

    /// "Thu 19 Nov"
    static func shortDate(_ moment: Cockpit.Timestamp) -> String? {
        wall(moment).map { "\(weekday($0).prefix(3)) \($0.day) \(months[$0.month - 1])" }
    }

    /// When the reader asked something, as the Manager's page lists it: "Today 06:55", "Yesterday 18:40", "Friday 09:30",
    /// and older than a week its day and date ("Monday 19 October").
    static func askedDay(_ moment: Cockpit.Timestamp, now: Date) -> String? {
        guard let wall = wall(moment), let time = hourMinute(moment), let ahead = daysAhead(moment, now: now) else { return nil }
        switch -ahead {
        case ...0: return "Today \(time)"
        case 1: return "Yesterday \(time)"
        case 2...6: return "\(weekday(wall)) \(time)"
        default: return longDay(moment)
        }
    }

    /// When a step changed, on this Mac's clock, as a lane's steps say it beside who did it: "09:14" today, else
    /// "yesterday", the weekday, or the date.
    static func stepWhen(_ moment: Date, now: Date, calendar: Calendar = .current) -> String {
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: moment), to: calendar.startOfDay(for: now)).day ?? 0
        switch days {
        case ...0:
            return localTime(moment, zone: calendar.timeZone)
        case 1: return "yesterday"
        case 2...6: return weekdays[calendar.component(.weekday, from: moment) - 1]
        default: return "\(calendar.component(.day, from: moment)) \(months[calendar.component(.month, from: moment) - 1])"
        }
    }
}
