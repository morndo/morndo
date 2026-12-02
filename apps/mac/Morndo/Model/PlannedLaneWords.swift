import Foundation

/// What a lane without a session says on its page, when the hub has little to say (the real hub's office lanes carry no
/// ask and no standing): never an empty box.
enum PlannedLaneWords {
    /// What the person asked; nil when the hub has none, and the section is left out.
    static func asked(_ view: Cockpit.LaneView) -> String? {
        view.asked.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : view.asked
    }

    /// One plain line for "Where it stands" when the hub sent no words for it; nil when it did. A needs-you state with no
    /// words does not claim to know what is needed.
    static func plainStanding(_ view: Cockpit.LaneView) -> String? {
        let said = view.standing.headline.trimmingCharacters(in: .whitespacesAndNewlines)
        let detail = view.standing.detail.trimmingCharacters(in: .whitespacesAndNewlines)
        guard said.isEmpty, detail.isEmpty else { return nil }
        if view.state == .warn { return "The hub marks this lane as needing you but has not said what for." }
        return "Nothing has been reported on this lane yet."
    }
}
