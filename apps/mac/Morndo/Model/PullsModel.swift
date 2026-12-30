import Foundation

// Compile-time stubs for the tests-first commit.
@MainActor final class PullsModel {
    var view: Cockpit.PullsView? { nil }
    var failure: String? { nil }

    init(hub: any Hub) {}
    func load() async {}
}

enum PullWords {
    static func gate(_ gate: Cockpit.Gate) -> String { "" }
    static func voice(_ gate: Cockpit.Gate) -> String { "" }
    static func opened(_ pull: Cockpit.PullRequest, now: Date) -> String { "" }
}
