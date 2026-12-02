import Foundation
import Observation

// Settings (look round 09): the hub's `/settings` view and its commands.

/// Settings: briefs, who decides and the chat's place. The workspace colour, Strength and Glass are the app's (`AppModel.setTheme`).
@MainActor @Observable
final class SettingsModel {
    private let hub: any Hub
    private(set) var view: Cockpit.SettingsView?
    private(set) var failure: String?
    /// Where a refused change was made: the control it is said beside (A28).
    enum Place: Hashable, Sendable {
        case briefs
        case interrupt
        /// The decision right at this place in the list.
        case right(Int)
    }

    private(set) var actionFailure: (place: Place, words: String)?

    /// How long a change may take before it says it waits for the hub (a hub that holds writes, as for an update, answers
    /// late; a quick change never shows the line).
    private let waitAfter: Duration
    private var waitingPlaces: Set<Place> = []

    init(hub: any Hub, waitAfter: Duration = .seconds(1.5)) {
        self.hub = hub
        self.waitAfter = waitAfter
    }

    /// What a change the hub has not taken yet says at its control; nil when nothing waits there. Once the hub takes the
    /// change the line goes and the control reads as saved.
    func waiting(at place: Place) -> String? {
        waitingPlaces.contains(place) ? "Waiting for the hub. This change is kept until the hub takes it." : nil
    }

    func load() async {
        do {
            view = try await hub.read(Cockpit.SettingsView.self, "/settings")
            failure = nil
        } catch {
            failure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
    }

    /// How often: once, twice or three times a day.
    func setBriefs(_ count: Int64) async {
        guard view?.briefsPerDay != count else { return }
        view?.briefsPerDay = count
        await run(.prefsSet(.init(briefsPerDay: count)), at: .briefs)
    }

    /// Between briefs: interrupt only for what cannot wait.
    func setInterrupt(_ on: Bool) async {
        view?.interruptOnlyUrgent = on
        await run(.prefsSet(.init(interruptOnlyUrgent: on)), at: .interrupt)
    }

    /// Who decides a kind of decision: the person, or the agent (a risky one with a daily limit).
    func setRight(_ right: Cockpit.DecisionRight, who: Cockpit.KnownDecider, limit: Cockpit.DailyLimit?) async {
        guard let rule = SettingsWords.knownRule(right.rule), SettingsWords.decider(right.who) != who else { return }
        let position = view?.decisionRights.firstIndex(of: right) ?? 0
        if var next = view, let index = next.decisionRights.firstIndex(of: right) {
            next.decisionRights[index].who = who == .you ? .you : .agent
            next.decisionRights[index].dailyLimit = who == .agent ? limit : nil
            view = next
        }
        await run(.decisionRightSet(.init(dailyLimit: who == .agent ? limit : nil, rule: rule, who: who)), at: .right(position))
    }

    func dismissFailure() { actionFailure = nil }

    /// The words of a refused change, when it was made at `place`.
    func failure(at place: Place) -> String? {
        actionFailure?.place == place ? actionFailure?.words : nil
    }

    private func run(_ command: Cockpit.Command, at place: Place) async {
        actionFailure = nil
        let pause = waitAfter
        let marker = Task { [weak self] in
            try? await Task.sleep(for: pause)
            guard !Task.isCancelled else { return }
            self?.waitingPlaces.insert(place)
        }
        defer {
            marker.cancel()
            waitingPlaces.remove(place)
        }
        do {
            try await hub.send(command)
        } catch {
            actionFailure = (place, (error as? HubFailure)?.words() ?? "The hub cannot be reached.")
        }
        await load()
    }
}

/// Settings' words.
enum SettingsWords {
    /// "2 on · each brings its own topics or projects, decisions and skills".
    static func modulesNote(_ view: Cockpit.SettingsView) -> String {
        "\(view.modules.count) on \u{B7} each brings its own topics or projects, decisions and skills"
    }

    static let briefs: [(Int64, String)] = [(1, "Once"), (2, "Twice"), (3, "3 times")]

    static func knownRule(_ rule: Cockpit.DecisionRule) -> Cockpit.KnownDecisionRule? {
        guard let data = try? JSONEncoder().encode(rule) else { return nil }
        guard let known = try? JSONDecoder().decode(Cockpit.KnownDecisionRule.self, from: data) else { return nil }
        if case .unknown = known { return nil }
        return known
    }

    static func decider(_ who: Cockpit.Decider) -> Cockpit.KnownDecider? {
        switch who {
        case .you: .you
        case .agent: .agent
        case .unknown: nil
        }
    }

    /// The glass a theme starts with: a quarter in Ink, half in a colour (shell.html, "Glass").
    static func defaultGlass(_ theme: Cockpit.Theme) -> Int {
        if case .ink = theme.id { return 25 }
        return 50
    }

    /// A right's line: what it covers, and the agent's daily limit when it has one (" · agents, up to 20 a day").
    static func detail(_ right: Cockpit.DecisionRight) -> String {
        guard decider(right.who) == .agent, let limit = right.dailyLimit else { return right.detail }
        return right.detail + " \u{B7} agents, up to \(limit.rawValue) a day"
    }

    /// What handing a risky decision to the agent lets it do, before its limit (gtm-cockpit-v2).
    static func handOver(_ right: Cockpit.DecisionRight) -> String {
        switch knownRule(right.rule) {
        case .inYourName?: "Agents may then send in your name, up to"
        case .hardToUndo?: "Agents may then take steps that are hard to undo, up to"
        case .onlyYouKnow?: "Agents may then decide on what only you know, up to"
        case .overWeeklyCap?: "Agents may then spend over the cap, up to"
        default: "Agents may then decide this alone, up to"
        }
    }

    /// The module card's icon.
    static func icon(_ module: Cockpit.ModuleCard) -> String { module.id == "dev" ? "pr" : "horn" }
}
