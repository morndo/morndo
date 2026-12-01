import Foundation
import Observation

/// The Manager's page (look round 07): the hub's `/manager` view, which holds what the mock-up's page shows: its intro,
/// every lane in motion with its topic, lead, state and next report, what lanes share, and what the reader told it last.
@MainActor @Observable
final class ManagerModel {
    private let hub: any Hub
    private(set) var view: Cockpit.ManagerView?
    private(set) var failure: String?

    init(hub: any Hub) {
        self.hub = hub
    }

    func load() async {
        do {
            view = try await hub.read(Cockpit.ManagerView.self, "/manager")
            failure = nil
        } catch {
            failure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
    }

    /// The hub's now, for the words of times.
    var hubNow: Date { hub.hubNow ?? Date() }
}

/// The Manager page's words, from the hub's records and its clock.
enum ManagerWords {
    /// The mark beside a lane's state in the table (the mock-up's `sign`): a flame when it is stuck, a check when it is
    /// done, a turning ring while it is new, a hollow dot while it is idle or next, the pause mark while it is parked (the
    /// development mock-up's table), else a dot in the state's colour.
    enum Mark: Equatable, Sendable { case flame, check, dot(LaneOverview.Tone), hollow, pause, ring }

    static func mark(_ state: Cockpit.LaneState) -> Mark {
        switch state {
        case .bad: .flame
        case .done: .check
        case .new: .ring
        case .idle, .next: .hollow
        case .parked: .pause
        case .warn: .dot(.warn)
        case .ok: .dot(.ok)
        default: .dot(.muted)
        }
    }

    /// The small line under a lane's title (`td small`): the hub's reason; a parked lane's says so first, as the mock-up
    /// words it ("Parked: the session library supports Node 24 from Thursday's release.").
    static func reason(_ lane: Cockpit.ManagerLane) -> String? {
        guard let reason = lane.reason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty else { return nil }
        guard lane.state == .parked, !reason.lowercased().hasPrefix("parked") else { return reason }
        // A sentence that starts with a common word goes on in lower case after the colon; a name keeps its capital.
        let first = reason.prefix { $0.isLetter }
        let common: Set<Substring> = ["The", "A", "An", "It", "Its", "This", "That", "These", "Those", "There", "We", "Our",
                                      "You", "Your", "They", "Their", "No", "Nothing", "Waiting", "Until"]
        return "Parked: " + (common.contains(first) ? reason.prefix(1).lowercased() + reason.dropFirst() : reason)
    }

    /// When a lane reports next: the hub's words, with the day of its time in front when it has both ("Today, once Jonas
    /// answers"); a time alone today or tomorrow with its hour ("Today, 18:00", "Tomorrow, 08:00"), later as a date
    /// ("Thu 19 Nov").
    static func next(_ lane: Cockpit.ManagerLane, now: Date) -> String {
        next(lane.next, at: lane.nextAt, now: now)
    }

    /// The same for any row that reports: the hub's words and the time it gave (a topic's lanes, a project's tasks).
    static func next(_ next: String, at nextAt: Cockpit.Timestamp?, now: Date) -> String {
        let words = next.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let at = nextAt, let days = Clock.daysAhead(at, now: now) else { return words }
        if !words.isEmpty {
            // The hub's words already say when ("Now, needs your call", "After your OK"): they stand alone.
            guard words.first?.isLowercase == true else { return words }
            return "\(Clock.dayWord(at, days: days)), \(words)"
        }
        switch days {
        case 0: return "Today, \(Clock.hourMinute(at) ?? "")"
        case 1: return "Tomorrow, \(Clock.hourMinute(at) ?? "")"
        default: return Clock.shortDate(at) ?? ""
        }
    }

    /// Under an ask the reader gave: when, where it was asked and where it went ("Today 06:55 · Web app · lane Red main
    /// · Builder leads"); an ask older than a week by its date ("Monday 19 October").
    static func asked(_ ask: Cockpit.Ask, now: Date) -> String {
        let when = Clock.askedDay(ask.at, now: now)
        return [when, ask.chat, ask.went].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " \u{B7} ")
    }

    /// "1 lane", "2 lanes": how many lanes share a resource.
    static func lanes(_ count: Int64) -> String { count == 1 ? "1 lane" : "\(count) lanes" }
}
