import Foundation
import Observation

// Drafts (look round 09): the hub's `/drafts` view.

/// Drafts: what Morndo wrote into the person's mail.
@MainActor @Observable
final class DraftsModel {
    private let hub: any Hub
    private(set) var view: Cockpit.DraftsView?
    private(set) var failure: String?

    init(hub: any Hub) { self.hub = hub }

    func load() async {
        do {
            view = try await hub.read(Cockpit.DraftsView.self, "/drafts")
            failure = nil
        } catch {
            failure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
    }
}

/// Drafts' words.
enum DraftWords {
    /// "4 waiting in your mail", for the breadcrumb.
    static func crumb(_ count: Int64) -> String { count == 0 ? "None waiting" : "\(count) waiting in your mail" }

    /// "written 07:15 with /weekly-summary".
    static func written(_ draft: Cockpit.Draft) -> String {
        var words = Clock.hourMinute(draft.writtenAt).map { "written \($0)" } ?? "written"
        if let skill = draft.skill, !skill.isEmpty { words += " with " + (skill.hasPrefix("/") ? skill : "/" + skill) }
        return words
    }
}
