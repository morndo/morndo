import Foundation
import Observation

// Accounts (accounts-usage, D1 and D6): the hub's `/accounts` view. One row is one login on one node. This model only
// reads; signing in uses the app's existing CLI sheet.

/// The Accounts page: every login the workspace's nodes have reported.
@MainActor @Observable
final class AccountsModel {
    private let hub: any Hub
    private(set) var view: Cockpit.AccountsView?
    private(set) var failure: String?

    init(hub: any Hub) { self.hub = hub }

    func load() async {
        do {
            view = try await hub.read(Cockpit.AccountsView.self, "/accounts")
            failure = nil
        } catch {
            failure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
    }
}

/// Words for one login. A value this reader does not know is shown as the hub wrote it.
enum AccountWords {
    struct Group: Identifiable, Equatable, Sendable {
        /// The kind as the hub writes it (`claude`, `apiKey`, or a newer kind).
        var id: String
        var title: String
        var accounts: [Cockpit.AccountItem]
    }

    /// The kinds this app names, in the order the page shows them. A newer kind follows, in the order it first appears.
    private static let order = ["claude", "codex", "cursor", "mistral", "apiKey"]

    static func intro(_ view: Cockpit.AccountsView) -> String {
        let base = "Each login on a node, with its email, plan and the lanes on it."
        guard let time = Clock.hourMinute(view.at) else { return base }
        return "\(base) As of \(time)."
    }

    /// Logins grouped by kind. Empty kinds are left out; the Usage page names those.
    static func groups(_ accounts: [Cockpit.AccountItem]) -> [Group] {
        var buckets: [String: [Cockpit.AccountItem]] = [:]
        var extra: [String] = []
        for account in accounts {
            let key = wire(account.kind)
            if buckets[key] == nil {
                buckets[key] = []
                if !order.contains(key) { extra.append(key) }
            }
            buckets[key, default: []].append(account)
        }
        return (order.filter { buckets[$0] != nil } + extra).compactMap { key in
            guard let rows = buckets[key], !rows.isEmpty else { return nil }
            return Group(id: key, title: title(key), accounts: rows)
        }
    }

    static func title(_ kind: String) -> String {
        switch kind {
        case "claude": "Claude plans"
        case "codex": "ChatGPT Codex plans"
        case "cursor": "Cursor"
        case "mistral": "Mistral"
        case "apiKey": "API keys"
        default: kind
        }
    }

    /// Node, and the email, plan and organization when the hub knows them. An API key names its provider and last four.
    static func detail(_ account: Cockpit.AccountItem) -> String {
        var parts = [account.node]
        if account.kind == .apiKey {
            let provider = account.provider.trimmingCharacters(in: .whitespacesAndNewlines)
            if !provider.isEmpty { parts.append(provider) }
            if let hint = trimmed(account.hint) { parts.append("\u{2026}\(hint)") }
        }
        if let email = trimmed(account.email) { parts.append(email) }
        // The CLIs write a plan in lower case ("max", "plus").
        if let plan = trimmed(account.plan) { parts.append(plan.prefix(1).uppercased() + plan.dropFirst()) }
        if let org = trimmed(account.org) { parts.append(org) }
        return parts.joined(separator: " \u{B7} ")
    }

    /// What the name in the add sheet is for and what it may contain. The rule is the sheet's own check.
    static func nameHint(node: String) -> String {
        let lanes = node.isEmpty ? "its lanes" : "lanes on \(node)"
        return "Names this login for \(lanes). Use 1\u{2013}31 lowercase letters, digits or dashes, starting with a letter or digit."
    }

    /// A working API key is ready; it is not a login. Every other account and state keeps the hub's usual word.
    static func state(_ account: Cockpit.AccountItem) -> String {
        if account.kind == .apiKey && account.state == .signedIn { return "Ready" }
        return state(account.state)
    }

    /// Signed in, Signed out, Retired, At its limit, Unknown. A state this reader does not know is the hub's word
    /// (`unrecognized`), not Unknown: Unknown is the state the node itself could not decide.
    static func state(_ state: Cockpit.AccountState) -> String {
        switch state {
        case .signedIn: "Signed in"
        case .signedOut: "Signed out"
        case .retired: "Retired"
        case .limit: "At its limit"
        case .unknown: "Unknown"
        case .unrecognized(let value): value
        }
    }

    /// The lane count, including none. The Usage page says "Standing by" for an idle account; here the count is the fact.
    static func lanes(_ count: Int64) -> String {
        count == 1 ? "1 lane" : "\(count) lanes"
    }

    /// The other login of the same subscription, named with its node. Nil when this login stands alone.
    static func sameAs(_ account: Cockpit.AccountItem, in accounts: [Cockpit.AccountItem]) -> String? {
        let others = account.sameAs.compactMap { named($0, in: accounts) }
        guard !others.isEmpty else { return nil }
        let list = others.map { "\($0.name) on \($0.node)" }
        if list.count == 1 { return "Same subscription as \(list[0])." }
        let head = list.dropLast().joined(separator: ", ")
        return "Same subscription as \(head) and \(list[list.count - 1])."
    }

    /// Claude and Cursor already sign in through the CLI sheet. Other kinds do not, until their own sign-in exists.
    static func signInTarget(_ account: Cockpit.AccountItem) -> Cockpit.SignInTarget? {
        guard account.state == .signedOut else { return nil }
        let runtime: String
        switch account.kind {
        case .claude: runtime = "claude"
        case .cursor: runtime = "cursor"
        default: return nil
        }
        return Cockpit.SignInTarget(account: account.name, node: account.node, runtime: runtime)
    }

    private static func wire(_ kind: Cockpit.AccountKind) -> String {
        switch kind {
        case .claude: "claude"
        case .codex: "codex"
        case .cursor: "cursor"
        case .mistral: "mistral"
        case .apiKey: "apiKey"
        case .unknown(let value): value
        }
    }

    private static func trimmed(_ value: String?) -> String? {
        guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
        return value
    }

    /// The login the id names, from the list when it is there, otherwise from `node/kind/name`.
    private static func named(_ id: String, in accounts: [Cockpit.AccountItem]) -> (name: String, node: String)? {
        if let account = accounts.first(where: { $0.id == id }) { return (account.name, account.node) }
        let parts = id.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard parts.count >= 3, !parts[0].isEmpty, !parts[2].isEmpty else { return nil }
        return (parts[2], parts[0])
    }
}
