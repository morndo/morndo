import Foundation
import Observation

/// New lane, as the mock-up draws it (docs/design/cockpit/src/shell.html, `.pal`): one field, then the engines, the
/// topics (projects in development) with their agents, and the skills. Return files what was typed as its own lane with
/// the chosen engine and topic, and the palette stays open for the next one; Escape closes it.
enum PaletteSection: Int, Sendable, CaseIterable {
    case engines, topics, skills, places, lane

    var order: Int { rawValue }
}

/// What runs the lanes that follow.
enum PaletteEngine: Hashable, Sendable {
    /// Morndo picks: the lane goes without a model and the hub chooses.
    case auto
    /// One of the hub's models that the session runtime runs.
    case model(Cockpit.ModelId)
    /// The session runtime's terminal lanes (`engine: pty`): a shell, named by the words.
    case terminal
}

enum PaletteAction: Equatable, Sendable {
    /// An engine for the lanes that follow.
    case chooseEngine(PaletteEngine)
    /// Talk to one topic only: the lanes that follow are filed under it.
    case chooseTopic(Cockpit.TopicId)
    case runSkill(Cockpit.SkillId)
    case openPages
    case closeLane
}

/// What an engine row says about its account, in the hub's own words (`Model.state`).
enum PaletteSignIn: Equatable, Sendable {
    /// Ready to use: "Signed in" or "Connected", drawn with a check.
    case ready(String)
    /// Waits for the person: "Sign in" or "Add key".
    case needed(String)
    /// Auto's "Default", or a word this reader does not know.
    case word(String)
    /// An engine the session runtime cannot run: it says so in place of its sign-in state.
    case notInLanes

    static let notInLanesWords = "Not in lanes yet"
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
    /// False for an engine the session runtime cannot run: the row shows, and no click, Tab, arrow or Return chooses it.
    var enabled = true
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
        case .places: "Go to"
        case .lane: "Current lane"
        }
    }
}

enum PaletteOutcome: Equatable, Sendable {
    case filed, ranSkill, choseEngine, choseTopic, openPages, closeLane, needsWords, failed
    /// A second Return while the first is still with the hub.
    case busy
    /// A row that cannot be chosen (an engine the lanes cannot run): nothing happened.
    case unavailable
    /// "/" with no skill that matches: nothing was sent.
    case noSkill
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
    /// What runs the next lane.
    private(set) var engine: PaletteEngine = .auto
    /// The topic the next lane is filed under; nil lets the hub file it under the right group.
    private(set) var topic: Cockpit.TopicId?

    var query = "" {
        didSet {
            guard query != oldValue else { return }
            picked = false
            selection = firstChoosable(in: visibleRows) ?? 0
        }
    }
    /// The row Return acts on while the rows show a selection (`showsSelection`).
    private(set) var selection = 0
    /// Whether the arrow keys picked a row since the words last changed. Until they do, Return files the words.
    private(set) var picked = false

    private var models: [Cockpit.Model] = []
    private var skills: [Cockpit.Skill] = []
    private var groups: [Cockpit.SidebarGroup] = []
    private var canCloseLane = false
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
    func open(query text: String = "", topic page: Cockpit.TopicId? = nil, groups: [Cockpit.SidebarGroup], canCloseLane: Bool = false) {
        self.groups = groups
        self.canCloseLane = canCloseLane
        failure = nil
        topic = page.flatMap { id in groups.contains { $0.id == id } ? id : nil }
        rebuild()
        query = text
        picked = false
        selection = firstChoosable(in: visibleRows) ?? 0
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

    /// The rows changed under the selection (the hub's engines and agents came): it stays on its row if that row can
    /// still be chosen, else it goes to the first row that can.
    private func settle() {
        let before = visibleRows
        let selected = before.indices.contains(selection) ? before[selection].id : nil
        rebuild()
        let visible = visibleRows
        if let selected, let index = visible.firstIndex(where: { $0.id == selected }), visible[index].enabled {
            selection = index
            return
        }
        let first = firstChoosable(in: visible)
        selection = first ?? 0
        if first == nil { picked = false }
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
                                action: .chooseEngine(.auto))]
        for model in models where !Self.isAuto(model) {
            let runs = Self.runsInLanes(model.id)
            built.append(PaletteRow(id: "engine-\(model.id)", section: .engines, title: model.name, detail: model.vendor,
                                    badge: String(model.name.prefix(2)), signIn: runs ? Self.signIn(model.state) : .notInLanes,
                                    enabled: runs, action: .chooseEngine(.model(model.id))))
        }
        built.append(PaletteRow(id: "engine-terminal", section: .engines, title: "Terminal", detail: "A shell you type in",
                                badge: ">_", action: .chooseEngine(.terminal)))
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
        built.append(PaletteRow(id: "open-pages", section: .places, title: "Pages", action: .openPages))
        if canCloseLane {
            built.append(PaletteRow(id: "close-lane", section: .lane, title: Self.closeLaneWords, action: .closeLane))
        }
        rows = built
    }

    private static let closeLaneWords = "Close this lane"

    /// The hub's own Auto entry is Auto's row, drawn once and first.
    private static func isAuto(_ model: Cockpit.Model) -> Bool {
        model.id.rawValue.lowercased() == "auto"
    }

    /// Whether a lane filed with this model runs in it. The session runtime has two engines (ADR-0046): `claude`, the
    /// Claude Code CLI, and `pty`, a terminal. A lane goes with `engine: claude` whatever model it names, so only the
    /// hub's Claude Code (development) and Claude (go-to-market) say what will run; any other model would run in Claude
    /// Code under its name.
    static func runsInLanes(_ id: Cockpit.ModelId) -> Bool {
        ["claude-code", "claude"].contains(id.rawValue.lowercased())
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

    private var typedWords: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// "/" and what follows: the rows are the skills, and Return runs the selected one.
    var isCommand: Bool { typedWords.hasPrefix("/") }

    /// Whether Return files the words: there are words, they are not a "/" command, and no arrow key picked a row since
    /// they changed.
    var returnFiles: Bool {
        !typedWords.isEmpty && !isCommand && !picked && !typedClose
    }

    private var typedClose: Bool {
        canCloseLane && typedWords.caseInsensitiveCompare(Self.closeLaneWords) == .orderedSame
    }

    /// Whether a row carries the selection and the return key: not while Return files the words.
    var showsSelection: Bool { !returnFiles }

    /// The rows for what is typed: everything at rest; "/" lists the skills by their command; other words keep the rows
    /// that carry them, in each section the rows whose name carries them first.
    var visibleRows: [PaletteRow] {
        let text = query.trimmingCharacters(in: .whitespaces).lowercased()
        guard !text.isEmpty else { return rows }
        if typedClose { return rows.filter { $0.action == .closeLane } }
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

    private func firstChoosable(in rows: [PaletteRow]) -> Int? {
        rows.firstIndex(where: \.enabled)
    }

    /// The pill at the field's end: the chosen engine's name.
    var engineName: String {
        switch engine {
        case .auto: "Auto"
        case .terminal: "Terminal"
        case .model(let id): rows.first { $0.action == .chooseEngine(engine) }?.title ?? id.rawValue
        }
    }

    var topicName: String? {
        topic.flatMap { id in groups.first { $0.id == id }?.name }
    }

    var placeholder: String {
        switch (engine, topic) {
        case (.terminal, nil): "Name the terminal lane, or type / for a skill"
        case (.terminal, _): "Name the terminal lane"
        case (_, nil): "Say what you want done, or type / for a skill"
        default: "Say what you want done"
        }
    }

    var hint: String {
        let place = topicName ?? "the right group"
        return "Each message becomes its own lane, filed under \(place). Send several in a row; they do not mix."
    }

    /// Up and Down. While Return files the words, the first press picks the first row that can be chosen; then the
    /// selection moves over the rows that can be chosen and stops at the ends, and Up from the first goes back to the
    /// words.
    func move(by delta: Int) {
        let visible = visibleRows
        let choosable = visible.indices.filter { visible[$0].enabled }
        guard let first = choosable.first else { return }
        if returnFiles {
            picked = true
            selection = first
            return
        }
        if picked, delta < 0, selection == first {
            picked = false
            return
        }
        let at = choosable.firstIndex(of: selection) ?? 0
        selection = choosable[min(choosable.count - 1, max(0, at + delta))]
    }

    /// Tab: the next engine the lanes run (Shift-Tab the one before), round to Auto again; an engine they cannot run is
    /// passed over. The selection follows it when its row shows and the rows carry the selection.
    func nextEngine(by step: Int = 1) {
        let engines: [PaletteEngine] = rows.compactMap { row in
            guard row.enabled, case .chooseEngine(let engine) = row.action else { return nil }
            return engine
        }
        guard !engines.isEmpty else { return }
        let at = engines.firstIndex(of: engine) ?? 0
        engine = engines[((at + step) % engines.count + engines.count) % engines.count]
        if showsSelection, let index = visibleRows.firstIndex(where: { $0.action == .chooseEngine(engine) }) { selection = index }
    }

    func clearTopic() { topic = nil }

    func dismissFailure() { failure = nil }

    // MARK: Return and clicks

    /// Return. Words that are not a "/" command are filed as their own lane with the chosen engine and topic, unless an
    /// arrow key picked a row since they changed. With "/" the selected skill runs. Otherwise (nothing typed, or a row
    /// picked) the selected row's choice is made.
    func run() async -> PaletteOutcome {
        guard !running else { return .busy }
        running = true
        defer { running = false }
        if returnFiles { return await fileLane() }
        let visible = visibleRows
        if isCommand {
            guard visible.indices.contains(selection), case .runSkill = visible[selection].action else {
                failure = "No skill matches \(typedWords.split(separator: " ").first.map(String.init) ?? typedWords)."
                return .noSkill
            }
            return await act(visible[selection])
        }
        if visible.indices.contains(selection) { return await act(visible[selection]) }
        return await fileLane()
    }

    /// A click on a row: its choice is made, or its skill runs, whatever is typed. A row that cannot be chosen does
    /// nothing.
    func run(row id: String) async -> PaletteOutcome {
        guard !running else { return .busy }
        let visible = visibleRows
        guard let index = visible.firstIndex(where: { $0.id == id }) else { return .needsWords }
        guard visible[index].enabled else { return .unavailable }
        running = true
        defer { running = false }
        selection = index
        return await act(visible[index])
    }

    /// A row's choice: an engine or a topic for the lanes that follow (the words only found it, and are cleared; the
    /// selection stays on the row), or its skill run.
    private func act(_ row: PaletteRow) async -> PaletteOutcome {
        guard row.enabled else { return .unavailable }
        switch row.action {
        case .chooseEngine(let chosen):
            engine = chosen
            failure = nil
            query = ""
            selection = visibleRows.firstIndex { $0.id == row.id } ?? selection
            return .choseEngine
        case .chooseTopic(let id):
            topic = id
            failure = nil
            query = ""
            selection = visibleRows.firstIndex { $0.id == row.id } ?? selection
            return .choseTopic
        case .runSkill(let id):
            return await runSkill(id)
        case .openPages:
            return .openPages
        case .closeLane:
            return .closeLane
        }
    }

    /// The typed words as their own lane. Auto and a model run in the session runtime's agent engine (Claude Code); the
    /// model goes along, and Auto sends none, so the hub chooses. Terminal opens a terminal lane named by the words. A
    /// model the lanes cannot run is never sent.
    private func fileLane() async -> PaletteOutcome {
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return .needsWords }
        guard let command = Self.laneCommand(engine: engine, text: text, topic: topic) else {
            failure = "\(engineName) does not run in lanes yet. Tab chooses another."
            return .failed
        }
        return await send(.laneFile(command), typed: text, outcome: .filed)
    }

    /// What files a lane: Auto and a model run in the session runtime's agent engine (Claude Code), the model going
    /// along and Auto sending none so the hub chooses; Terminal opens a terminal lane named by the words. nil for a
    /// model the lanes cannot run: it is never sent. The brief's composer files its lanes the same way.
    static func laneCommand(engine: PaletteEngine, text: String, topic: Cockpit.TopicId?) -> Cockpit.CommandLaneFile? {
        switch engine {
        case .auto: .init(engine: .claude, text: text, topicId: topic)
        case .model(let id): runsInLanes(id) ? .init(engine: .claude, model: id, text: text, topicId: topic) : nil
        case .terminal: .init(engine: .pty, text: text, topicId: topic)
        }
    }

    /// What a model menu offers for the lanes the hub's models can start: Auto first, then each of the hub's models in
    /// its order, the ones the lanes cannot run shown but not choosable. Terminal is a palette row only.
    struct EngineChoice: Equatable, Sendable {
        var engine: PaletteEngine
        var name: String
        var enabled: Bool

        /// The menu's line for it: a model the lanes cannot run says so.
        var title: String { enabled ? name : "\(name) \u{2014} \(PaletteSignIn.notInLanesWords)" }
    }

    static func engineChoices(of models: [Cockpit.Model]) -> [EngineChoice] {
        [EngineChoice(engine: .auto, name: "Auto", enabled: true)] + models.filter { !isAuto($0) }.map {
            EngineChoice(engine: .model($0.id), name: $0.name, enabled: runsInLanes($0.id))
        }
    }

    private func runSkill(_ id: Cockpit.SkillId) async -> PaletteOutcome {
        let typed = query.trimmingCharacters(in: .whitespaces)
        let rest = typed.hasPrefix("/") ? typed.drop { $0 != " " }.trimmingCharacters(in: .whitespaces) : ""
        let model: Cockpit.ModelId? = if case .model(let id) = engine, Self.runsInLanes(id) { id } else { nil }
        return await send(.skillRun(.init(model: model, skill: id, text: rest.isEmpty ? nil : rest, topicId: topic)), typed: typed, outcome: .ranSkill)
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
