import Foundation

/// Where the window is. A target kind this app does not draw yet is `elsewhere`, so a link to it is not lost.
enum Page: Hashable, Sendable {
    case brief
    case earlierBriefs
    case earlierBrief(String)
    case ownPages
    case ownPage(Cockpit.PageSlug)
    case decide
    case decision(Cockpit.DecisionId)
    case drafts
    case pulls
    case skills
    case manager
    case settings
    /// Subscriptions and API keys (`/usage`).
    case usage
    /// The logins on each node (`/accounts`).
    case accounts
    case topic(Cockpit.TopicId)
    case lane(Cockpit.LaneId)
    /// A target kind this app does not open yet: its kind and id, for the "open in the web app" note.
    case elsewhere(kind: String, id: String?)

    /// The page a link of the contract opens. A decision without an id is the queue.
    init(target: Cockpit.Target) {
        let id = target.id
        switch target.kind {
        case .brief: self = .brief
        case .decision: self = id.map { .decision(Cockpit.DecisionId($0)) } ?? .decide
        case .topic where id != nil: self = .topic(Cockpit.TopicId(id!))
        case .lane where id != nil: self = .lane(Cockpit.LaneId(id!))
        case .drafts: self = .drafts
        case .pull where id == nil: self = .pulls
        case .skills: self = .skills
        case .manager: self = .manager
        case .settings: self = .settings
        // The contract's target list does not name these pages yet, so a link arrives as a kind this reader does not know.
        case .unknown("usage"): self = .usage
        case .unknown("accounts"): self = .accounts
        default: self = .elsewhere(kind: target.kind.name, id: id)
        }
    }

    /// The thread the chat shows on this page, and the page it tells the hub it is reading.
    var chatPlace: ChatPlace {
        func place(_ thread: String, _ kind: Cockpit.KnownTargetKind, _ id: String? = nil) -> ChatPlace {
            ChatPlace(threadId: Cockpit.ThreadId(thread), page: Cockpit.TargetInput(kind: kind, id: id))
        }
        switch self {
        case .brief, .earlierBriefs, .earlierBrief, .ownPages, .ownPage: return place("general", .brief)
        case .decide: return place("general", .decision)
        case .decision(let id): return place("decision:\(id)", .decision, id.rawValue)
        case .drafts: return place("general", .drafts)
        case .pulls: return place("general", .pull)
        case .skills: return place("general", .skills)
        case .manager: return place("manager", .manager)
        case .settings: return place("general", .settings)
        case .topic(let id): return place("topic:\(id)", .topic, id.rawValue)
        case .lane(let id): return place("lane:\(id)", .lane, id.rawValue)
        // No target kind for these pages yet, so the chat stays on the general thread.
        case .usage, .accounts, .elsewhere: return place("general", .brief)
        }
    }

    /// The page's own name.
    var title: String {
        switch self {
        case .brief: "Brief"
        case .earlierBriefs, .earlierBrief: "Earlier briefs"
        case .ownPages: "Pages"
        case .ownPage: "Page"
        case .decide: "Decide"
        case .decision: "Decision"
        case .drafts: "Drafts"
        case .pulls: "Pull requests"
        case .skills: "Skills"
        case .manager: "Manager"
        case .settings: "Settings"
        case .usage: "Usage"
        case .accounts: "Accounts"
        case .topic(let id): id.rawValue
        case .lane(let id): id.rawValue
        case .elsewhere(let kind, _): kind.capitalized
        }
    }
}

/// A chat's place: its thread, and the page it reads.
struct ChatPlace: Hashable, Sendable {
    var threadId: Cockpit.ThreadId
    var page: Cockpit.TargetInput
}

extension Cockpit.TargetKind {
    /// The kind as the hub writes it ("brief", "lane", or what a newer hub added).
    var name: String {
        guard let data = try? JSONEncoder().encode(self), let text = try? JSONDecoder().decode(String.self, from: data) else { return "page" }
        return text
    }
}
