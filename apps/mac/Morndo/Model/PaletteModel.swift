import Foundation
import Observation

enum PaletteSection: Int, Sendable {
    case newLane, skills, engines

    var order: Int { rawValue }

    var title: String {
        switch self {
        case .newLane: "New lane"
        case .skills: "Skills"
        case .engines: "Models"
        }
    }
}

enum PaletteAction: Equatable, Sendable {
    case newLane
    case runSkill(Cockpit.SkillId)
    case pickEngine(Cockpit.ModelId)
}

struct PaletteRow: Identifiable, Equatable, Sendable {
    var id: String
    var section: PaletteSection
    var title: String
    var detail: String?
    var action: PaletteAction
}

enum PaletteOutcome: Equatable, Sendable {
    case filed, ranSkill, pickedEngine, needsWords, failed
    /// A second Return while the first is still with the hub.
    case busy
}

@MainActor @Observable
final class PaletteModel {
    private let hub: any Hub
    private(set) var rows: [PaletteRow] = []
    private(set) var failure: String?
    /// What filing or running last said for itself (the hub's receipt), for the window to show.
    private(set) var receipt: String?
    /// The engine picked for the next lane; nil is Auto.
    private(set) var engine: Cockpit.ModelId?

    var query = "" {
        didSet { if query != oldValue { selection = 0 } }
    }
    var selection = 0

    init(hub: any Hub) {
        self.hub = hub
        rows = [Self.newLaneRow]
    }

    private static let newLaneRow = PaletteRow(id: "new-lane", section: .newLane, title: "New lane", detail: "Say what you want done", action: .newLane)

    func load() async {
        var built = [Self.newLaneRow]
        if let skills = try? await hub.read(Cockpit.SkillsView.self, "/skills") {
            for skill in skills.skills where skill.enabled {
                built.append(PaletteRow(id: "skill-\(skill.id)", section: .skills, title: skill.name, detail: skill.summary, action: .runSkill(skill.id)))
            }
        }
        if let models = try? await hub.read(Cockpit.ModelsView.self, "/models") {
            for model in models.items {
                built.append(PaletteRow(id: "engine-\(model.id)", section: .engines, title: model.name, detail: Self.detail(of: model), action: .pickEngine(model.id)))
            }
        }
        rows = built
        selection = min(selection, max(0, visibleRows.count - 1))
    }

    private static func detail(of model: Cockpit.Model) -> String? {
        let state: String? = switch model.state {
        case .default: "Default"
        case .connected: "Connected"
        case .addKey: "Add key"
        case .signIn: "Sign in"
        case .signedIn: "Signed in"
        case .unknown(let value): value
        case nil: nil
        }
        return [model.vendor, state].compactMap { $0 }.joined(separator: " \u{B7} ")
    }

    var visibleRows: [PaletteRow] {
        let text = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !text.isEmpty else { return rows }
        if text.hasPrefix("/") {
            let name = String(text.split(separator: " ").first ?? "")
            return rows.filter { $0.section == .skills && $0.title.lowercased().contains(name) }
        }
        return rows.filter { row in
            [row.title, row.detail ?? "", row.section.title].contains { $0.lowercased().contains(text) }
        }
    }

    func move(by delta: Int) {
        let count = visibleRows.count
        guard count > 0 else { selection = 0; return }
        selection = min(count - 1, max(0, selection + delta))
    }

    func dismissFailure() { failure = nil }

    /// Return: runs the selected row. Words that match no row are an ask for a new lane.
    private var running = false

    func run() async -> PaletteOutcome {
        guard !running else { return .busy }
        running = true
        defer { running = false }
        failure = nil
        let visible = visibleRows
        guard visible.indices.contains(selection) else { return await fileLane() }
        switch visible[selection].action {
        case .newLane:
            return await fileLane()
        case .runSkill(let id):
            return await runSkill(id)
        case .pickEngine(let id):
            engine = id
            query = ""
            return .pickedEngine
        }
    }

    private func fileLane() async -> PaletteOutcome {
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return .needsWords }
        return await send(.laneFile(.init(model: engine, text: text)), outcome: .filed)
    }

    private func runSkill(_ id: Cockpit.SkillId) async -> PaletteOutcome {
        let words = query.trimmingCharacters(in: .whitespaces)
        let rest = words.hasPrefix("/") ? words.drop { $0 != " " }.trimmingCharacters(in: .whitespaces) : ""
        return await send(.skillRun(.init(model: engine, skill: id, text: rest.isEmpty ? nil : rest)), outcome: .ranSkill)
    }

    private func send(_ command: Cockpit.Command, outcome: PaletteOutcome) async -> PaletteOutcome {
        do {
            let result = try await hub.send(command)
            receipt = result?.receipt?.text
            query = ""
            return outcome
        } catch {
            failure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
            return .failed
        }
    }
}
