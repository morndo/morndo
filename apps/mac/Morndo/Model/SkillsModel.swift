import Foundation
import Observation

// Skills and setup (look round 09): the hub's `/skills` view and its commands.

/// Skills and setup: the skills, the connections and the guardrails' switches.
@MainActor @Observable
final class SkillsModel {
    private let hub: any Hub
    private(set) var view: Cockpit.SkillsView?
    private(set) var failure: String?
    private(set) var actionFailure: String?

    init(hub: any Hub) { self.hub = hub }

    func load() async {
        do {
            view = try await hub.read(Cockpit.SkillsView.self, "/skills")
            failure = nil
        } catch {
            failure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
    }

    /// A guardrail's switch: it turns at once, and the hub's answer settles it.
    func setGuardrail(_ guardrail: Cockpit.GuardrailSwitch, on: Bool) async {
        if var next = view, let index = next.guardrails.firstIndex(of: guardrail) {
            next.guardrails[index].on = on
            view = next
        }
        await run(.guardrailSet(.init(id: guardrail.id, name: guardrail.name, on: on)))
    }

    /// "Add key", "Sign in": the hub starts the connection.
    func connect(_ connection: Cockpit.Connection) async {
        await run(.connectionConnect(.init(connectionId: connection.id)))
    }

    func dismissFailure() { actionFailure = nil }

    private func run(_ command: Cockpit.Command) async {
        actionFailure = nil
        do {
            try await hub.send(command)
        } catch {
            actionFailure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
        }
        await load()
    }
}

/// Skills' words.
enum SkillWords {
    /// "9 built in · type / in any chat to use one".
    static func skillsNote(_ view: Cockpit.SkillsView) -> String { "\(view.builtIn) built in \u{B7} type / in any chat to use one" }

    /// "5 of 6 connected".
    static func connectionsNote(_ view: Cockpit.SkillsView) -> String { "\(view.connected) of \(view.connections.count) connected" }

    /// A connection's line under its name: its purpose, and how busy it is when the hub counts that ("Lanes run here · 3 of
    /// 8 busy").
    static func purpose(_ connection: Cockpit.Connection) -> String {
        [connection.purpose, connection.capacity.map(MeasuredWords.text)].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " \u{B7} ")
    }

    /// What stands at a connection's end: a checked state, or the button that connects it.
    enum State: Equatable, Sendable { case done(String), button(String) }

    static func state(_ connection: Cockpit.Connection) -> State {
        switch connection.state {
        case .connected: .done("Connected")
        case .signedIn: .done("Signed in")
        case .addKey: .button("Add key")
        case .signIn: .button("Sign in")
        case .unknown(let word): .done(word)
        }
    }

    /// The letter in a connection's tile.
    static func letter(_ name: String) -> String { name.first.map { String($0).uppercased() } ?? "?" }

    /// What a skill needs before it can run: "Needs a Seedance key".
    static func needs(_ skill: Cockpit.Skill) -> String? {
        guard let key = skill.needsKey, !key.isEmpty else { return nil }
        return "Needs a\("AEIOU".contains(key.prefix(1).uppercased()) ? "n" : "") \(key) key"
    }

    /// The line under Guardrails in every frame of the mock-up.
    static let guardrailsLine = "On from the start. Agents cannot change them. You can."

    /// The hub's note about where the rules are set, in its own box with the way there, when it says more than the line
    /// under the heading (gtm-cockpit-v2's review fix).
    static func rulesNote(_ view: Cockpit.SkillsView) -> String? {
        guard let note = view.rulesNote?.trimmingCharacters(in: .whitespaces), !note.isEmpty, note != guardrailsLine else { return nil }
        return note
    }
}
