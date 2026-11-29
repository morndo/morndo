import Foundation
import Observation

/// New lane, as the mock-up draws it (docs/design/cockpit/src/shell.html, `.pal`): one field, then the engines, the
/// topics (projects in development) with their agents, and the skills. Return files what was typed as its own lane with
/// the chosen engine and topic, and the palette stays open for the next one; Escape closes it.
enum PaletteSection: Int, Sendable, CaseIterable {
    case engines, topics, skills

    var order: Int { rawValue }
}

enum PaletteAction: Equatable, Sendable {
    /// An engine for the lanes that follow; nil is Auto, which lets the hub choose.
    case chooseEngine(Cockpit.ModelId?)
    /// Talk to one topic only: the lanes that follow are filed under it.
    case chooseTopic(Cockpit.TopicId)
    case runSkill(Cockpit.SkillId)
}

/// What an engine row says about its account, in the hub's own words (`Model.state`).
enum PaletteSignIn: Equatable, Sendable {
    /// Ready to use: "Signed in" or "Connected", drawn with a check.
    case ready(String)
    /// Waits for the person: "Sign in" or "Add key".
    case needed(String)
    /// Auto's "Default", or a word this reader does not know.
    case word(String)
}

struct PaletteRow: Identifiable, Equatable, Sendable {
    var id: String
    var section: PaletteSection
    var title: String
    /// The secondary words on the same line: an engine's maker, a topic's agents, a skill's one line.
    var detail: String?
    /// An engine's two-letter badge; nil for Auto, which carries the star.
    var badge: String?
    /// A topic's icon.
    var icon: String?
    var signIn: PaletteSignIn?
    var action: PaletteAction
}

/// The words that differ between the modules, as each mock-up has them: go-to-market picks models and talks to topics
/// through their agents, development picks engines (agent CLIs) and talks to projects.
struct PaletteWords: Equatable, Sendable {
    var engines: String
    var topics: String
    var auto: String
    var nextEngine: String
    var engine: String

    static func of(_ module: AppModel.Module) -> PaletteWords {
        switch module {
        case .gtm:
            PaletteWords(engines: "Models", topics: "Agents \u{B7} talk to one topic only",
                         auto: "Morndo picks the model for each task", nextEngine: "Next model", engine: "Model")
        case .dev:
            PaletteWords(engines: "Engines", topics: "Projects \u{B7} talk to one project only",
                         auto: "Morndo picks the agent for each task", nextEngine: "Next engine", engine: "Engine")
        }
    }

    func title(of section: PaletteSection) -> String {
        switch section {
        case .engines: engines
        case .topics: topics
        case .skills: "Skills"
        }
    }
}

enum PaletteOutcome: Equatable, Sendable {
    case filed, ranSkill, choseEngine, choseTopic, needsWords, failed
    /// A second Return while the first is still with the hub.
    case busy
}

@MainActor @Observable
final class PaletteModel {
    private let hub: any Hub
    let words: PaletteWords
    private(set) var rows: [PaletteRow] = []
    private(set) var failure: String?
    /// The hub's receipt for the last lane filed or skill run, for the window to show.
    private(set) var receipt: Cockpit.Receipt?
    /// The lane the last Return filed.
    private(set) var filedLane: Cockpit.LaneId?
    /// The engine for the next lane; nil is Auto.
    private(set) var engine: Cockpit.ModelId?
    /// The topic the next lane is filed under; nil lets the hub file it under the right group.
    private(set) var topic: Cockpit.TopicId?

    var query = "" {
        didSet { if query != oldValue { selection = 0 } }
    }
    var selection = 0

    private var models: [Cockpit.Model] = []
    private var skills: [Cockpit.Skill] = []
    private var groups: [Cockpit.SidebarGroup] = []
    /// Each topic's agents, as its page lists them (`TopicView.crew`); a topic the hub did not answer for has none.
    private var agents: [Cockpit.TopicId: [String]] = [:]
    private var running = false

    init(hub: any Hub, module: AppModel.Module = .gtm) {
        self.hub = hub
        words = .of(module)
        rebuild()
    }

    /// The palette opens with an empty field (or a skill's command, from its pin), the topic of the page it was opened
    /// on, and the engine chosen last.
    func open(query text: String = "", topic page: Cockpit.TopicId? = nil, groups: [Cockpit.SidebarGroup]) {
        self.groups = groups
        failure = nil
        topic = page.flatMap { id in groups.contains { $0.id == id } ? id : nil }
        query = text
        selection = 0
        rebuild()
    }

    /// Reads what the rows show: the engines with their sign-in state and the skills first, then each topic's agents.
    func load() async {
        async let readModels = try? hub.read(Cockpit.ModelsView.self, "/models")
        async let readSkills = try? hub.read(Cockpit.SkillsView.self, "/skills")
        async let crews = Self.agents(hub: hub, of: groups.map(\.id))
        if let view = await readModels { models = view.items }
        if let view = await readSkills { skills = view.skills.filter(\.enabled) }
        settle()
        for (id, names) in await crews { agents[id] = names }
        settle()
    }

    private func settle() {
        rebuild()
        selection = min(selection, max(0, visibleRows.count - 1))
    }

    /// The agents each topic's page lists (`TopicView.crew`, agents only); a page the hub does not give is left out.
    private nonisolated static func agents(hub: any Hub, of ids: [Cockpit.TopicId]) async -> [Cockpit.TopicId: [String]] {
        await withTaskGroup(of: (Cockpit.TopicId, [String]?).self) { group in
            for id in ids {
                group.addTask {
                    let view = try? await hub.read(Cockpit.TopicView.self, "/topics/\(id.rawValue)")
                    return (id, view.map { $0.crew.filter { $0.kind == .agent }.map(\.name) })
                }
            }
            var found: [Cockpit.TopicId: [String]] = [:]
            for await (id, names) in group { if let names { found[id] = names } }
            return found
        }
    }

    private func rebuild() {
        var built = [PaletteRow(id: "engine-auto", section: .engines, title: "Auto", detail: words.auto, signIn: .word("Default"),
                                action: .chooseEngine(nil))]
        for model in models where !Self.isAuto(model) {
            built.append(PaletteRow(id: "engine-\(model.id)", section: .engines, title: model.name, detail: model.vendor,
                                    badge: String(model.name.prefix(2)), signIn: Self.signIn(model.state),
                                    action: .chooseEngine(model.id)))
        }
        for group in groups {
            let names = agents[group.id] ?? []
            built.append(PaletteRow(id: "topic-\(group.id)", section: .topics, title: group.name,
                                    detail: names.isEmpty ? nil : names.joined(separator: ", "), icon: group.icon,
                                    action: .chooseTopic(group.id)))
        }
        for skill in skills {
            let command = skill.name.hasPrefix("/") ? skill.name : "/" + skill.name
            built.append(PaletteRow(id: "skill-\(skill.id)", section: .skills, title: command, detail: Self.oneLine(skill.summary),
                                    action: .runSkill(skill.id)))
        }
        rows = built
    }

    /// The hub's own Auto entry is Auto's row, drawn once and first.
    private static func isAuto(_ model: Cockpit.Model) -> Bool {
        model.id.rawValue.lowercased() == "auto"
    }

    static func signIn(_ state: Cockpit.ModelState?) -> PaletteSignIn? {
        switch state {
        case .signedIn: .ready("Signed in")
        case .connected: .ready("Connected")
        case .signIn: .needed("Sign in")
        case .addKey: .needed("Add key")
        case .default: .word("Default")
        case .unknown(let value): .word(value)
        case nil: nil
        }
    }

    /// A skill's summary as one line, without the closing full stop the mock-up's rows do not carry.
    static func oneLine(_ summary: String) -> String? {
        var line = summary.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
        line = line.trimmingCharacters(in: .whitespaces)
        if line.hasSuffix("."), !line.hasSuffix("..") { line.removeLast() }
        return line.isEmpty ? nil : line
    }

    // MARK: What the palette shows

    /// The rows for what is typed: everything at rest; "/" lists the skills by their command; other words keep the rows
    /// that carry them, in each section the rows whose name carries them first.
    var visibleRows: [PaletteRow] {
        let text = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !text.isEmpty else { return rows }
        if text.hasPrefix("/") {
            let command = String(text.split(separator: " ").first ?? "")
            return rows.filter { $0.section == .skills && $0.title.lowercased().contains(command) }
        }
        return PaletteSection.allCases.flatMap { section in
            let inSection = rows.filter { $0.section == section }
            let byName = inSection.filter { $0.title.lowercased().contains(text) }
            let byWords = inSection.filter { row in
                !byName.contains(row) && [row.detail ?? "", words.title(of: section)].contains { $0.lowercased().contains(text) }
            }
            return byName + byWords
        }
    }

    /// The pill at the field's end: the chosen engine's name.
    var engineName: String {
        guard let engine else { return "Auto" }
        return rows.first { $0.action == .chooseEngine(engine) }?.title ?? engine.rawValue
    }

    var topicName: String? {
        topic.flatMap { id in groups.first { $0.id == id }?.name }
    }

    var placeholder: String {
        topic == nil ? "Say what you want done, or type / for a skill" : "Say what you want done"
    }

    var hint: String {
        let place = topicName ?? "the right group"
        return "Each message becomes its own lane, filed under \(place). Send several in a row; they do not mix."
    }

    func move(by delta: Int) {
        let count = visibleRows.count
        guard count > 0 else { selection = 0; return }
        selection = min(count - 1, max(0, selection + delta))
    }

    /// Tab: the next engine (Shift-Tab the one before), round to Auto again. The selection follows it when its row shows.
    func nextEngine(by step: Int = 1) {
        let ids: [Cockpit.ModelId?] = rows.compactMap { row -> Cockpit.ModelId?? in
            if case .chooseEngine(let id) = row.action { return .some(id) } else { return nil }
        }
        guard !ids.isEmpty else { return }
        let at = ids.firstIndex(of: engine) ?? 0
        engine = ids[((at + step) % ids.count + ids.count) % ids.count]
        if let index = visibleRows.firstIndex(where: { $0.action == .chooseEngine(engine) }) { selection = index }
    }

    func clearTopic() { topic = nil }

    func dismissFailure() { failure = nil }

    // MARK: Return

    /// Return. On a row the words only found it, so the row's choice is made (an engine, a topic) or its skill runs;
    /// with no row for the words, they are filed as a lane with the chosen engine and topic.
    func run() async -> PaletteOutcome {
        guard !running else { return .busy }
        running = true
        defer { running = false }
        let visible = visibleRows
        if visible.indices.contains(selection) {
            switch visible[selection].action {
            case .chooseEngine(let id):
                engine = id
                failure = nil
                query = ""
                return .choseEngine
            case .chooseTopic(let id):
                topic = id
                failure = nil
                query = ""
                return .choseTopic
            case .runSkill(let id):
                return await runSkill(id)
            }
        }
        return await fileLane()
    }

    /// The typed words as their own lane. A lane always runs in the session runtime's agent engine (Claude Code, as the
    /// sheet before this filed it); the chosen engine goes as the model, and Auto sends none, so the hub chooses.
    private func fileLane() async -> PaletteOutcome {
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return .needsWords }
        return await send(.laneFile(.init(engine: .claude, model: engine, text: text, topicId: topic)), typed: text, outcome: .filed)
    }

    private func runSkill(_ id: Cockpit.SkillId) async -> PaletteOutcome {
        let typed = query.trimmingCharacters(in: .whitespaces)
        let rest = typed.hasPrefix("/") ? typed.drop { $0 != " " }.trimmingCharacters(in: .whitespaces) : ""
        return await send(.skillRun(.init(model: engine, skill: id, text: rest.isEmpty ? nil : rest, topicId: topic)), typed: typed, outcome: .ranSkill)
    }

    private func send(_ command: Cockpit.Command, typed: String, outcome: PaletteOutcome) async -> PaletteOutcome {
        failure = nil
        do {
            let result = try await hub.send(command)
            receipt = result?.receipt
            filedLane = result?.laneId ?? result?.receipt?.laneId
            // The field is ready for the next one, unless the next one is already being typed.
            if query.trimmingCharacters(in: .whitespacesAndNewlines) == typed { query = "" }
            return outcome
        } catch {
            failure = (error as? HubFailure)?.words(record: "lane") ?? "The hub cannot be reached."
            return .failed
        }
    }
}
