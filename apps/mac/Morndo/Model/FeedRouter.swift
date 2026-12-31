import Foundation

/// Which views a change on the feed makes stale. The app reads them again; it does not patch them, so what it shows is
/// always what the hub computes for this reader.
enum FeedRouter {
    struct Views: OptionSet, Sendable {
        let rawValue: Int
        static let sidebar = Views(rawValue: 1 << 0)
        static let brief = Views(rawValue: 1 << 1)
        static let queue = Views(rawValue: 1 << 2)
        static let decision = Views(rawValue: 1 << 3)
        static let thread = Views(rawValue: 1 << 4)
        static let workspace = Views(rawValue: 1 << 5)
        static let manager = Views(rawValue: 1 << 6)
        /// The open topic's or project's page, Drafts, Skills, Settings (look round 09).
        static let topic = Views(rawValue: 1 << 7)
        static let drafts = Views(rawValue: 1 << 8)
        static let skills = Views(rawValue: 1 << 9)
        static let settings = Views(rawValue: 1 << 10)
        /// The page's comments (comments, slice 2).
        static let comments = Views(rawValue: 1 << 11)
        /// The Usage page.
        static let usage = Views(rawValue: 1 << 12)
        /// The Accounts page.
        static let accounts = Views(rawValue: 1 << 13)
        static let pulls = Views(rawValue: 1 << 14)
        static let ownPages = Views(rawValue: 1 << 15)
        static let ownPage = Views(rawValue: 1 << 16)
        static let all: Views = [.sidebar, .brief, .queue, .decision, .thread, .workspace, .manager, .topic, .drafts, .skills, .settings, .comments, .usage, .accounts, .pulls, .ownPages, .ownPage]
    }

    static func affected(by frame: Cockpit.FeedFrame) -> Views {
        switch frame {
        case .resetSignal: return .all
        case .event(let event): return affected(by: event.body)
        }
    }

    static func affected(by body: Cockpit.FeedEventBody) -> Views {
        switch body {
        // A topic's page holds its lanes, its decision and its history: what changes them changes it.
        case .decisionChanged, .decisionExpired: [.sidebar, .brief, .queue, .decision, .manager, .topic]
        case .briefChanged, .briefPublished: .brief
        case .agentActionChanged: [.brief, .topic]
        case .draftsChanged: [.brief, .drafts]
        case .pullChanged: .pulls
        case .pageChanged: [.ownPages, .ownPage]
        case .attentionRaised: [.sidebar, .brief, .topic]
        case .laneFiled, .laneChanged, .laneRemoved, .topicChanged: [.sidebar, .brief, .manager, .topic]
        // The workspace keeps the chat's place and the glass; Settings shows them.
        case .prefsChanged: [.sidebar, .workspace, .settings]
        case .pinsChanged, .membersChanged, .accessChanged, .handoverChanged: .sidebar
        case .skillsChanged: .skills
        case .guardrailBreached: [.topic, .skills]
        // A module change is the caller's own: the workspace names the module, and the sidebar, the brief and the pages follow it.
        case .moduleChanged: .all
        case .decisionRightChanged, .decisionRightLimitReached: .settings
        case .forecastScored, .reportChanged, .runChanged, .checkRecorded, .resourceChanged, .scheduleChanged: .topic
        case .messagePosted, .threadChanged: .thread
        // A comment's page reads its comments again (the app reads only the page in front's: `AppModel.handle`).
        case .commentChanged: .comments
        // Usage and Accounts show the same logins. The read runs only for the page in front (`AppModel.refresh`).
        case .usageChanged: [.usage, .accounts]
        case .feedReset: .all
        case .unknown: .all
        default: []
        }
    }
}
