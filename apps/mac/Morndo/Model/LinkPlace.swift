import Foundation

/// A place a link names: `decision/<id>`, `lane/<id>`, `brief`, `decide`, in the current module, or in a named one with
/// a `dev/` (or `gtm/`) prefix. The same words follow `--open` and the `morndo://` scheme.
struct LinkPlace: Equatable, Sendable {
    var module: AppModel.Module?
    var page: Page

    private static func isId(_ text: String) -> Bool {
        text.wholeMatch(of: /[a-z0-9][a-z0-9-]{0,199}/) != nil
    }

    static func parse(_ text: String) -> LinkPlace? {
        var parts = text.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        var module: AppModel.Module?
        if let first = parts.first, let named = AppModel.Module(rawValue: first) {
            module = named
            parts.removeFirst()
        }
        switch parts.count {
        case 1 where parts[0] == "brief": return LinkPlace(module: module, page: .brief)
        case 1 where parts[0] == "decide": return LinkPlace(module: module, page: .decide)
        case 1 where parts[0] == "pulls": return LinkPlace(module: module, page: .pulls)
        case 1 where parts[0] == "pages": return LinkPlace(module: module, page: .ownPages)
        case 2 where parts[0] == "page" && parts[1].wholeMatch(of: /[a-z0-9][a-z0-9-]{0,63}/) != nil:
            return LinkPlace(module: module, page: .ownPage(Cockpit.PageSlug(parts[1])))
        case 2 where isId(parts[1]):
            switch parts[0] {
            case "decision": return LinkPlace(module: module, page: .decision(Cockpit.DecisionId(parts[1])))
            case "lane": return LinkPlace(module: module, page: .lane(Cockpit.LaneId(parts[1])))
            case "topic": return LinkPlace(module: module, page: .topic(Cockpit.TopicId(parts[1])))
            default: return nil
            }
        default: return nil
        }
    }

    /// `morndo://decision/d1`: the host and the path together are the place.
    static func parse(url: URL) -> LinkPlace? {
        guard url.scheme?.lowercased() == "morndo", let host = url.host() else { return nil }
        return parse(([host] + url.pathComponents.filter { $0 != "/" }).joined(separator: "/"))
    }

    /// What the hub is asked to prove the viewer may open, when it is a record.
    var checkPath: String? {
        switch page {
        case .decision(let id): "/decisions/\(id)"
        case .lane(let id): "/lanes/\(id)"
        case .topic(let id): "/topics/\(id)"
        default: nil
        }
    }
}
