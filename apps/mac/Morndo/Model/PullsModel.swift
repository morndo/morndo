import Foundation
import Observation

@MainActor @Observable
final class PullsModel {
    private let hub: any Hub
    private(set) var view: Cockpit.PullsView?
    private(set) var failure: String?

    init(hub: any Hub) { self.hub = hub }

    func load() async {
        do {
            view = try await hub.read(Cockpit.PullsView.self, "/pulls")
            failure = nil
        } catch HubFailure.http(let status, _) where status == 404 || status == 501 {
            view = nil
            failure = "Pull requests aren't available on this hub."
        } catch {
            failure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
    }
}

enum PullWords {
    static func internalLink(_ pull: Cockpit.PullRequest) -> (title: String, page: Page)? {
        if let target = pull.target, target.id != nil {
            switch target.kind {
            case .decision: return ("Open brief", Page(target: target))
            case .topic: return ("Go to \(pull.projectName)", Page(target: target))
            case .lane: return ("Open lane", Page(target: target))
            default: break
            }
        }
        return pull.laneId.map { ("Open lane", .lane($0)) }
    }

    static func githubLink(_ address: String) -> (title: String, url: URL)? {
        guard let url = URL(string: address), url.scheme?.lowercased() == "https",
              let host = url.host(), !host.isEmpty else { return nil }
        return ("Open on GitHub", url)
    }

    static func crumb(_ view: Cockpit.PullsView) -> String {
        "\(view.items.count { $0.state != .released }) open"
    }

    static func opened(_ pull: Cockpit.PullRequest, now: Date) -> String {
        let author = "opened by \(pull.author)"
        return Clock.shortOpenedWords(pull.openedAt, now: now).map { "\(author), \($0)" } ?? author
    }

    static func gate(_ gate: Cockpit.Gate) -> String {
        if gate.state == .running, let round = gate.round, round > 1 {
            return "\(gate.name), round \(round)"
        }
        return gate.name
    }

    static func voice(_ gate: Cockpit.Gate) -> String {
        let state = switch gate.state {
        case .pass: "passed"
        case .running: "running"
        case .todo: "to do"
        case .fail: "failed"
        case .skipped: "skipped"
        case .unknown: "unknown state"
        }
        return "\(Self.gate(gate)), \(state)"
    }
}
