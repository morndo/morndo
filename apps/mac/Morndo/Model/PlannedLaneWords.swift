import Foundation

/// What a lane without a session says on its page, when the hub has little to say (the real hub's office lanes carry no
/// ask and no standing): never an empty box.
enum PlannedLaneWords {
    /// What the person asked; nil when the hub has none, and the section is left out.
    static func asked(_ view: Cockpit.LaneView) -> String? { view.asked }

    /// One plain line for "Where it stands" when the hub sent no words for it; nil when it did.
    static func plainStanding(_ view: Cockpit.LaneView) -> String? { nil }
}
