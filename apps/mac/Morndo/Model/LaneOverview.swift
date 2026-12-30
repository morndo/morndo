import AppKit
import Foundation

/// A coding-agent lane's page as the mock-up draws every lane (look round 06, LD2a): 01 what you asked, 02 where it
/// stands, 03 who is on it. The conversation itself lives in the chat panel. Everything here is the session's own: its
/// first message, its state, its open asks, the agent's own to-do list (its latest TodoWrite), its engine and model.
/// Nothing is invented: a lane whose agent wrote no list says so in one quiet line.
struct LaneOverview: Equatable {
    /// 01 What you asked: the request the lane was filed with, and who sent it to whom and when.
    struct Request: Equatable {
        var text: String
        /// "You to Notetaker, today 09:12".
        var meta: String
    }

    /// Where the session is, as the page says it.
    enum Kind: Equatable, Sendable {
        /// The conversation is not read yet.
        case connecting
        case starting
        case working
        /// An ask (a permission, a question, a plan) waits for an answer in the chat.
        case waiting
        /// The last turn finished.
        case done
        /// Between turns without a finished one: nothing asked yet, or the last turn was stopped.
        case idle
        /// The session ended (stopped from the menu, or Claude Code quit).
        case stopped
        /// The session could not start.
        case failed
    }

    enum Tone: Equatable, Sendable { case ok, warn, bad, muted }

    /// The mark beside a state, as the mock-up's `sign` draws it: a dot in the state's colour, a check when done, a ring
    /// while it starts, a hollow dot while it rests, a flame when it failed.
    enum Mark: Equatable, Sendable {
        case dot(Tone), check, ring, hollow, flame
    }

    /// 02 Where it stands: one sentence from the session's own state.
    struct Status: Equatable {
        var kind: Kind
        /// The sentence's first, bold part: "It is working.", "It waits for you.", "Done.".
        var headline: String
        /// The rest: the latest step, the ask in one line, the last result line, how it ended.
        var detail: String?
        /// The header's word for it: "Working", "Waits for you", "Done".
        var word: String
        var mark: Mark
        /// "Answer in the chat": the session waits on an ask, and the ask is answered where it is shown, in the chat.
        var answers: Bool { kind == .waiting }
    }

    enum CheckMark: Equatable, Sendable { case done, now, open }

    /// A row of the agent's own to-do list: its words, its mark, and who changed it last and when ("Notetaker · 09:14").
    struct Check: Equatable {
        var text: String
        var mark: CheckMark
        var who: String
    }

    struct Checklist: Equatable {
        var rows: [Check]
        /// "Done means all 4. Notetaker keeps this list.", or the one quiet line of a lane whose agent wrote no list.
        var note: String
    }

    /// 03 Who is on it: one card.
    struct Card: Equatable {
        enum Kind: Equatable { case agent, person }
        var id: String
        var kind: Kind
        var name: String
        var initial: String
        /// Its state, top right, with its mark.
        var word: String?
        var mark: Mark?
        /// What it does now.
        var text: String?
        /// The agent's engine and model; a person's role.
        var footer: String?
        var showsWorkingStep = false
    }

    /// What the overview is made from: the lane's session as this app holds it, and the people reading.
    struct Inputs {
        var transcript = LaneTranscript()
        /// Whether earlier items than the transcript's first are left to load.
        var older = false
        /// Whether the session's snapshot has come (before it, the conversation is not known).
        var attached = false
        var state: SessionAPI.SessionState?
        var actions: [SessionAPI.PendingAction] = []
        var session: SessionAPI.SessionInfo?
        var models: [SessionAPI.ServerModel] = []
        var view: Cockpit.LaneView?
        var me: Cockpit.Actor?
        var people = PersonNames()
        var folder: String?
        /// The hub's now: the lane opened on the hub's clock.
        var hubNow = Date()
        /// This Mac's now: the session's items came on this Mac's clock.
        var now = Date()
        /// When an item came, when this app saw it come.
        var time: (LaneTranscript.Entry) -> Date? = { _ in nil }
    }

    /// The words for a session's engine: Claude Code for the session runtime's `claude`, Terminal for `pty`, and an engine
    /// this app does not know by its id as the hub sends it, never another engine's name. Nil without a session.
    static func engineName(_ engine: Cockpit.SessionEngine?) -> String? {
        switch engine {
        case .claude?: "Claude Code"
        case .pty?: "Terminal"
        case .unknown(let id)?: id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : id
        case nil: nil
        }
    }

    let agent: String
    /// The session's engine in words ("Claude Code"), when the lane has a session.
    let engine: String?
    let request: Request
    let status: Status
    /// Nil while the conversation is not read yet.
    let checklist: Checklist?
    let cards: [Card]

    init(_ inputs: Inputs) {
        let agent = Self.agentName(inputs.view)
        let status = Self.status(inputs, agent: agent)
        self.agent = agent
        engine = Self.engineName(inputs.view?.session?.engine)
        request = Self.request(inputs, agent: agent)
        self.status = status
        checklist = Self.checklist(inputs, agent: agent)
        cards = Self.cards(inputs, agent: agent, status: status)
    }

    /// Who does the work: the lane's lead when the hub names an agent. When it names none (the real hub names the owner
    /// as a coding-agent lane's lead), the agent the session's engine runs: Claude for Claude Code (`claude`); an engine
    /// this app does not know, by its id as the hub sends it, never another engine's name.
    static func agentName(_ view: Cockpit.LaneView?) -> String {
        if let lead = view?.lead, lead.kind == .agent, !lead.name.trimmingCharacters(in: .whitespaces).isEmpty { return lead.name }
        switch view?.session?.engine {
        case .claude?: return "Claude"
        case .pty?: return "Terminal"
        case .unknown(let id)?:
            let named = id.trimmingCharacters(in: .whitespacesAndNewlines)
            return named.isEmpty ? "The agent" : named
        case nil: return "The agent"
        }
    }

    /// The chat's line under a coding-agent lane's title: who is in it, and the engine when it is not the agent's own name.
    static func chatSubtitle(_ view: Cockpit.LaneView?) -> String {
        let agent = agentName(view)
        guard let engine = engineName(view?.session?.engine), engine != agent else { return "You and \(agent). Nothing else lives here." }
        return "You and \(agent), in \(engine). Nothing else lives here."
    }

    // MARK: 01 What you asked

    static func request(_ inputs: Inputs, agent: String) -> Request {
        let first = inputs.older ? nil : inputs.transcript.items.first { $0.kind == .user && $0.parent == nil }
        let text = LanePaths.scrub(first?.text ?? inputs.view?.asked ?? "", folder: inputs.folder)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let when = inputs.view.flatMap { Clock.askedWords($0.openedAt, now: inputs.hubNow) }
        return Request(text: text, meta: "\(sender(first?.by, inputs)) to \(agent)" + (when.map { ", \($0)" } ?? ""))
    }

    /// Who sent the request: the person the session names ("You" for the reader), or, when the hub sent it for them, the
    /// person the hub says asked ("You to the Manager").
    static func sender(_ by: String?, _ inputs: Inputs) -> String {
        if let by {
            if inputs.people.isViewer(by) || inputs.me?.id.rawValue == by { return "You" }
            if inputs.people.knows(by) || PersonNames.looksLikePerson(by) { return inputs.people.name(by) }
        }
        let source = inputs.view?.askedMeta.source.trimmingCharacters(in: .whitespaces) ?? ""
        if source.hasPrefix("You") { return "You" }
        if let range = source.range(of: " to "), range.lowerBound > source.startIndex { return String(source[..<range.lowerBound]) }
        return inputs.me == nil ? "Someone" : "You"
    }

    // MARK: 02 Where it stands

    static func status(_ inputs: Inputs, agent: String) -> Status {
        guard inputs.attached, let state = inputs.state else {
            return Status(kind: .connecting, headline: "Connecting to the session.", detail: nil,
                          word: inputs.view?.stateWord ?? "Connecting", mark: .ring)
        }
        let items = inputs.transcript.items
        let working = Status(kind: .working, headline: "It is working.",
                             detail: latestStep(items, folder: inputs.folder), word: "Working", mark: .dot(.ok))
        switch state {
        case .starting:
            let engine = engineName(inputs.view?.session?.engine)
            return Status(kind: .starting, headline: "Starting.",
                          detail: engine.map { $0 == agent ? "\(agent) is starting." : "\(agent) is starting in \($0)." } ?? "\(agent) is starting.",
                          word: "Starting", mark: .ring)
        case .running:
            return working
        case .waiting:
            guard let action = inputs.actions.first else { return working }
            let name = waitsFor(inputs)
            var detail = LaneAsk.line(action, who: asker(action, inputs, agent: agent), folder: inputs.folder)
            if inputs.actions.count > 1 { detail += inputs.actions.count == 2 ? " One more ask after it." : " \(inputs.actions.count - 1) more asks after it." }
            return Status(kind: .waiting, headline: "It waits for \(name).", detail: detail, word: "Waits for \(name)", mark: .dot(.warn))
        case .idle:
            let turn = lastTurn(items)
            if turn.finished {
                return Status(kind: .done, headline: "Done.", detail: turn.line.map { LanePaths.scrub($0, folder: inputs.folder) }.flatMap(withoutDone).map { sentences($0) }
                                ?? "\(agent) finished its turn.",
                              word: "Done", mark: .check)
            }
            return Status(kind: .idle, headline: turn.stopped ? "Its last turn was stopped." : "It is ready.",
                          detail: turn.stopped ? "Send a message in the chat to go on." : "It waits for a message in the chat.",
                          word: "Idle", mark: .hollow)
        case .exited:
            return Status(kind: .stopped, headline: "It stopped.",
                          detail: ended(inputs.session?.exit, engine: engineName(inputs.view?.session?.engine) ?? agent)
                            + " Restart it from the \u{2026} menu to go on; the conversation stays.",
                          word: "Stopped", mark: .hollow)
        case .failed:
            let said = items.last { $0.kind == .notice && $0.parent == nil && !$0.id.hasPrefix("outcome-") }
                .map { ToolWords.oneLine(LanePaths.scrub($0.text, folder: inputs.folder), limit: 160) }
            return Status(kind: .failed, headline: "It could not start.",
                          detail: (said.map { sentence($0) + " " } ?? "") + "Restart it from the \u{2026} menu to try again.",
                          word: "Failed", mark: .flame)
        case .unknown:
            return Status(kind: .idle, headline: "It is ready.", detail: nil, word: inputs.view?.stateWord ?? "Idle", mark: .hollow)
        }
    }

    /// Whom the session waits for: "you", or the person the hub names.
    static func waitsFor(_ inputs: Inputs) -> String {
        guard let responder = inputs.view?.waitsFor, responder.id != inputs.me?.id, responder.shortName.lowercased() != "you",
              !responder.shortName.isEmpty else { return "you" }
        return responder.shortName
    }

    /// Who asks: the lane's agent, or the subagent the request came from.
    static func asker(_ action: SessionAPI.PendingAction, _ inputs: Inputs, agent: String) -> String {
        inputs.transcript.agentLabel(for: action).map { "The subagent \u{201C}\(LaneApproval.label($0))\u{201D}" } ?? agent
    }

    /// The newest step of the work, as the chat's line says it: "Editing notes/plan.md.", "Ran npm test.", "Thinking.".
    static func latestStep(_ items: [LaneTranscript.Entry], folder: String?) -> String? {
        var answered = Set<String>()
        for entry in items { if case .result(let result) = entry.kind { answered.insert(result.toolUseId) } }
        // Thinking is a fallback until the first call after either side speaks.
        var thinking: String?
        for entry in items.reversed() where entry.parent == nil {
            switch entry.kind {
            case .tool(let call):
                let summary = ToolWords.summary(toolName: call.toolName, input: call.input, folder: folder,
                                                running: !answered.contains(call.toolUseId))
                return summary.kind == .agent ? "Subagent: \(sentence(summary.words))" : sentence(summary.words)
            case .thinking: thinking = "Thinking."
            case .assistant: return thinking ?? "Writing its answer."
            case .user: return thinking ?? "Reading the message."
            case .notice, .compaction, .result: continue
            }
        }
        return thinking
    }

    /// How the last turn ended: with the agent's work after the person's last message (`line`, the first line of its
    /// newest words), stopped by an interruption, or not at all (nothing asked, or nothing done since).
    static func lastTurn(_ items: [LaneTranscript.Entry]) -> (finished: Bool, stopped: Bool, line: String?) {
        var line: String?
        var worked = false
        for entry in items.reversed() where entry.parent == nil {
            switch entry.kind {
            case .notice where entry.turnResult:
                worked = true
                if line == nil { line = resultLine(entry.text) }
            case .notice:
                if entry.text.contains("interrupted by user"), !worked { return (false, true, nil) }
            case .assistant:
                worked = true
                if line == nil { line = resultLine(entry.text) }
            case .tool, .thinking:
                worked = true
            case .user:
                return (worked, false, line)
            case .result, .compaction:
                continue
            }
        }
        return (worked, false, line)
    }

    /// The first line of the agent's words that says something, without markdown, cut at a word: the last result line.
    static func resultLine(_ text: String, limit: Int = 240) -> String? {
        var fenced = false
        for raw in text.components(separatedBy: .newlines) {
            var line = raw.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("```") || line.hasPrefix("~~~") { fenced.toggle(); continue }
            if fenced || line.isEmpty || line.hasPrefix("#") || line.hasPrefix("|") { continue }
            for marker in ["- ", "* ", "+ ", "> "] where line.hasPrefix(marker) { line.removeFirst(marker.count) }
            line = line.replacingOccurrences(of: "**", with: "").replacingOccurrences(of: "`", with: "")
            line = LaneApproval.label(line).trimmingCharacters(in: .whitespaces)
            guard !line.isEmpty else { continue }
            return cut(line, limit: limit)
        }
        return nil
    }

    /// The first sentences of a line that fit in `limit` characters (a status card keeps to a line or two); a first
    /// sentence longer than that is cut at a word.
    static func sentences(_ line: String, limit: Int = 200) -> String {
        var kept = ""
        var rest = Substring(line)
        while let end = rest.firstRange(of: /[.!?](\s+|$)/) {
            let sentence = rest[..<end.upperBound].trimmingCharacters(in: .whitespaces)
            let next = kept.isEmpty ? sentence : kept + " " + sentence
            guard next.count <= limit else { break }
            kept = next
            rest = rest[end.upperBound...]
        }
        if kept.isEmpty { return cut(line, limit: limit) }
        return kept
    }

    /// The result line without its own "Done." (the headline says it).
    private static func withoutDone(_ line: String) -> String? {
        for lead in ["done.", "done!", "done:", "done,", "all done."] where line.lowercased().hasPrefix(lead) {
            let rest = line.dropFirst(lead.count).trimmingCharacters(in: .whitespaces)
            return rest.isEmpty ? nil : rest
        }
        return line
    }

    /// How the session ended, in words: a person's stop (a signal, or the exit code a signal leaves) or the engine's own.
    static func ended(_ exit: SessionAPI.ExitInfo?, engine: String = "Claude Code") -> String {
        if exit?.signal != nil { return "The session was stopped." }
        guard let code = exit?.code, code != 0 else { return "The session ended." }
        if code > 128 { return "The session was stopped." }
        return "\(engine) ended with exit code \(code)."
    }

    // MARK: The checklist

    /// The agent's own latest to-do list (its newest TodoWrite), each row with who changed it last and when. While the
    /// conversation is not read, nothing; when the agent wrote none, no rows and one quiet line.
    static func checklist(_ inputs: Inputs, agent: String) -> Checklist? {
        guard inputs.attached else { return nil }
        let calls = inputs.transcript.items.filter { entry in
            guard entry.parent == nil, case .tool(let call) = entry.kind else { return false }
            return call.toolName == "TodoWrite"
        }
        guard let latest = calls.last else {
            return Checklist(rows: [], note: inputs.older ? "No to-do list in the newest part of the conversation." : "\(agent) wrote no to-do list.")
        }
        var status: [String: String] = [:]
        var changed: [String: LaneTranscript.Entry] = [:]
        for call in calls {
            for todo in todos(call, folder: inputs.folder) where status[todo.text] != todo.status {
                status[todo.text] = todo.status
                changed[todo.text] = call
            }
        }
        let rows = todos(latest, folder: inputs.folder).map { todo in
            let when = changed[todo.text].flatMap(inputs.time).map { Clock.stepWhen($0, now: inputs.now) }
            return Check(text: todo.text, mark: mark(todo.status), who: [agent, when].compactMap { $0 }.joined(separator: " \u{B7} "))
        }
        return Checklist(rows: rows, note: rows.isEmpty ? "\(agent) cleared its to-do list." : "Done means all \(rows.count). \(agent) keeps this list.")
    }

    private static func todos(_ entry: LaneTranscript.Entry, folder: String?) -> [(text: String, status: String)] {
        guard case .tool(let call) = entry.kind, case .object(let fields) = call.input, case .array(let list)? = fields["todos"] else { return [] }
        return list.compactMap { item in
            guard case .object(let todo) = item, case .string(let content)? = todo["content"],
                  !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            let status: String = if case .string(let value)? = todo["status"] { value } else { "pending" }
            return (LaneApproval.label(LanePaths.scrub(content, folder: folder).trimmingCharacters(in: .whitespacesAndNewlines)), status)
        }
    }

    private static func mark(_ status: String) -> CheckMark {
        switch status {
        case "completed": .done
        case "in_progress": .now
        default: .open
        }
    }

    // MARK: 03 Who is on it

    static func cards(_ inputs: Inputs, agent: String, status: Status) -> [Card] {
        let known = status.kind != .connecting
        var cards = [Card(id: "agent", kind: .agent, name: agent, initial: ConversationAuthor.initial(of: agent),
                          word: known ? status.word : nil, mark: known ? status.mark : nil,
                          text: known ? agentLine(status, inputs) : nil,
                          footer: [engineName(inputs.view?.session?.engine), model(inputs)].compactMap { $0 }.joined(separator: " \u{B7} "),
                          showsWorkingStep: status.kind == .working)]
        if let me = inputs.me {
            let yours = status.kind == .waiting && waitsFor(inputs) == "you"
            let asked = sender(inputs.older ? nil : inputs.transcript.items.first { $0.kind == .user && $0.parent == nil }?.by, inputs) == "You"
            cards.append(Card(id: me.id.rawValue, kind: .person, name: me.name, initial: ConversationAuthor.initial(of: me.name),
                              word: yours ? "Answer due" : nil, mark: yours ? .dot(.warn) : nil,
                              text: yours ? "\(agent) waits for your answer in the chat." : asked ? "You asked for this lane." : "You can message this lane.",
                              footer: me.role.flatMap { $0.isEmpty ? nil : $0 }))
        }
        // Anyone else the hub names on the lane.
        for actor in inputs.view?.crew ?? [] where actor.kind == .person && actor.id != inputs.me?.id && !actor.name.isEmpty {
            cards.append(Card(id: actor.id.rawValue, kind: .person, name: actor.name, initial: ConversationAuthor.initial(of: actor.name),
                              word: actor.word, mark: actor.word == nil ? nil : .dot(tone(actor.state)), text: actor.text, footer: actor.role))
        }
        return cards
    }

    /// What the agent does now, in its card.
    private static func agentLine(_ status: Status, _ inputs: Inputs) -> String? {
        switch status.kind {
        case .working: status.detail ?? "Working on the ask."
        case .waiting: waitsFor(inputs) == "you" ? "Waits for your answer in the chat." : "Waits for \(waitsFor(inputs))'s answer."
        case .done: "Finished its turn."
        case .idle: "Ready for a message."
        case .stopped: "Stopped. Restart it from the \u{2026} menu."
        case .failed: "Could not start."
        case .starting: "Starting the session."
        case .connecting: nil
        }
    }

    /// The model the session runs: the name Claude Code gives it, or the hub's for the lead.
    static func model(_ inputs: Inputs) -> String? {
        if let id = inputs.session?.claude?.model?.trimmingCharacters(in: .whitespaces), !id.isEmpty {
            let named = inputs.models.first { $0.value == id }?.displayName?.trimmingCharacters(in: .whitespaces)
            return LaneApproval.label(named.flatMap { $0.isEmpty ? nil : $0 } ?? id)
        }
        if let lead = inputs.view?.lead, lead.kind == .agent, let engine = lead.engine?.trimmingCharacters(in: .whitespaces), !engine.isEmpty {
            return engine
        }
        return nil
    }

    private static func tone(_ state: Cockpit.LaneState?) -> Tone {
        switch state {
        case .ok?: .ok
        case .warn?: .warn
        case .bad?: .bad
        default: .muted
        }
    }

    // MARK: Words

    /// A line as a sentence: a full stop unless it ends with one, a question mark or an ellipsis.
    static func sentence(_ text: String) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        guard let last = trimmed.last else { return trimmed }
        return ".?!\u{2026}\u{201D}".contains(last) ? trimmed : trimmed + "."
    }

    static func cut(_ text: String, limit: Int) -> String {
        guard text.count > limit else { return text }
        let room = String(text.prefix(limit - 1))
        let at = room.lastIndex(of: " ").map { String(room[..<$0]) } ?? room
        return at.trimmingCharacters(in: CharacterSet(charactersIn: " ,;:")) + "\u{2026}"
    }
}

/// An ask in one line, for the lane's page and the request's bar: "Notetaker wants to edit notes/plan.md.".
enum LaneAsk {
    /// The sentence the request's bar says beside its answers.
    static func sentence(_ action: SessionAPI.PendingAction, input: SessionAPI.JSONValue?, questions: Int, who: String, folder: String?) -> String {
        switch action.kind {
        case .question:
            return questions > 1 ? "\(who) has \(questions) questions before going on." : "\(who) has a question before going on."
        case .plan: return "\(who) has a plan. Approve it to start, or send it back with what to change."
        case .permission: return permission(action.toolName, input: input ?? action.input, who: who, folder: folder, command: false)
        default: return "\(who) asks for something."
        }
    }

    /// The ask in one line, on the lane's page: what the permission is for (the whole command, cut), the question itself.
    static func line(_ action: SessionAPI.PendingAction, who: String, folder: String?) -> String {
        switch action.kind {
        case .permission:
            return permission(action.toolName, input: action.input, who: who, folder: folder, command: true)
        case .question:
            let asked = (action.questions ?? []).map { ToolWords.oneLine(LaneApproval.label($0.question), limit: 120) }
            guard let first = asked.first else { return "\(who) has a question." }
            return asked.count > 1 ? "\(who) has \(asked.count) questions. The first: \u{201C}\(first)\u{201D}" : "\(who) asks: \u{201C}\(first)\u{201D}"
        case .plan: return "\(who) has a plan to approve or send back."
        default: return "\(who) asks for something this version of Morndo cannot show."
        }
    }

    private static func permission(_ tool: String, input: SessionAPI.JSONValue, who: String, folder: String?, command: Bool) -> String {
        let fields: [String: SessionAPI.JSONValue] = if case .object(let object) = input { object } else { [:] }
        func text(_ key: String) -> String? {
            if case .string(let value)? = fields[key], !value.isEmpty { return value }
            return nil
        }
        let path = (text("file_path") ?? text("notebook_path") ?? text("path")).map { LaneApproval.label(LanePaths.relative($0, to: folder)) }
        switch tool {
        case "Edit", "MultiEdit", "NotebookEdit": return "\(who) wants to edit \(path ?? "a file")."
        case "Write": return "\(who) wants to write \(path ?? "a file")."
        case "Bash":
            guard command, let line = text("command") else { return "\(who) wants to run this command." }
            return "\(who) wants to run \u{201C}\(ToolWords.oneLine(LanePaths.scrub(line, folder: folder), limit: 72))\u{201D}."
        case "Read": return "\(who) wants to read \(path ?? "a file")."
        case "Glob", "Grep", "LS": return "\(who) wants to look through \(path ?? "the lane's folder")."
        case "WebFetch": return "\(who) wants to open \(text("url").map(ToolWords.site) ?? "a web page")."
        case "WebSearch": return "\(who) wants to search the web\(text("query").map { " for \u{201C}\(ToolWords.oneLine($0, limit: 60))\u{201D}" } ?? "")."
        default:
            let target = LaneApproval.target(in: input).map { LaneApproval.label(LanePaths.relative($0, to: folder)) }
            return "\(who) wants to use \(LaneApproval.label(tool))\(target.map { " on \($0)" } ?? "")."
        }
    }
}

/// The chat panel's width while it holds a coding-agent lane's conversation (look round 06, LD2a). It is set from what
/// must stay usable there: an 80-column diff, on one line a row, and the permission bar's three buttons, on one row.
/// The diff is the wider of the two, so it sets both minimums.
enum ChatWidth {
    /// Columns of a diff line that fit without wrapping.
    static let diffColumns = 80
    /// The diff's face: the mock-up's code-shaped detail (`.logbox`, 12 px monospaced).
    static let diffSize: CGFloat = Tokens.FontSize.fsXs
    /// The diff's +/− column and the room after a line (`DiffRow`).
    static let diffGutter: CGFloat = 26
    static let diffTrailing: CGFloat = 12
    /// The panel's own sides (`.chat`, 16 px each) and a turn's indent (the avatar 24 and its gap 10, the mock-up's `.msg`).
    static let panelSides: CGFloat = 16
    static let turnIndent: CGFloat = 34
    /// The page keeps at least this much beside a docked chat (a phone's width).
    static let pageMinimum: CGFloat = 320

    /// One column of the diff's face.
    static var advance: CGFloat {
        let font = NSFont.monospacedSystemFont(ofSize: diffSize, weight: .regular)
        return ceil(("0" as NSString).size(withAttributes: [.font: font]).width * 1000) / 1000
    }

    /// An 80-column diff, from its gutter to its end.
    static var diff: CGFloat { diffGutter + CGFloat(diffColumns) * advance + diffTrailing }

    /// What a turn's content and the requests above the composer get: the diff, opened under a call, in a turn.
    static var content: CGFloat { turnIndent + diff }

    /// The floating chat's minimum on a coding-agent lane: the content and the panel's sides. Where the page is
    /// narrower, the chat takes the page less its margins (and the diff wraps).
    static var laneFloating: CGFloat { ceil(content + 2 * panelSides) }

    /// The docked chat's minimum on a coding-agent lane: the same, since the docked chat keeps the panel's sides (it
    /// loses only the floating card's rim and shadow). Where the window cannot also keep the page's minimum, it yields
    /// down to the workspace's chat width.
    static var laneDocked: CGFloat { laneFloating }

    /// The floating chat's width: 440 (the mock-up's `.chat`), or on a coding-agent lane its minimum; never more than
    /// the page less its margins.
    static func floating(lane: Bool, page: CGFloat) -> CGFloat {
        min(lane ? max(DecisionLayout.chatWidth, laneFloating) : DecisionLayout.chatWidth, page - 2 * DecisionLayout.chatInset)
    }

    /// The docked chat's width: the workspace's (`--chat-w`), or on a coding-agent lane at least its minimum while the
    /// window keeps the page's minimum beside it.
    static func docked(lane: Bool, workspace: CGFloat, room: CGFloat?) -> CGFloat {
        guard lane else { return workspace }
        guard let room, room > 0 else { return max(workspace, laneDocked) }
        return max(workspace, min(laneDocked, room - pageMinimum))
    }
}

extension LaneModel {
    /// The overview of this lane's session for the page (look round 06).
    func overview(me: Cockpit.Actor?, people: PersonNames, now: Date = Date()) -> LaneOverview {
        LaneOverview(LaneOverview.Inputs(
            transcript: transcript, older: older, attached: attached, state: state, actions: actions, session: session,
            models: models, view: view, me: me, people: people, folder: folder, hubNow: hubNow, now: now,
            time: { [weak self] entry in self?.time(of: entry) }
        ))
    }

    /// Who writes the agent's words in the conversation: the lane's agent lead, or the agent its engine runs.
    var agent: ConversationAuthor { .agent(LaneOverview.agentName(view)) }

    /// The conversation as the chat draws it, its authors named as the workspace names them; the one built last while
    /// nothing it is built from changed (typing in the composer draws the chat again, and builds nothing).
    func conversation(me: Cockpit.Actor?, people: PersonNames, managerMessages: [Cockpit.Message] = [],
                      localManagerSends: Set<LocalManagerSend> = []) -> LaneConversation {
        let inputs = ConversationInputs(revision: transcript.revision, me: me, people: people, view: view, folder: folder,
                                        active: state == .running || state == .waiting, times: times.count, older: older,
                                        started: session?.createdAt, waiting: waitingNotes.map(\.id), managerMessages: managerMessages,
                                        localManagerSends: localManagerSends, snapshotSeenAt: snapshotSeenAt,
                                        snapshotReceivedAt: snapshotReceivedAt)
        if let kept = conversationKept, kept.inputs == inputs { return kept.conversation }
        let built = buildConversation(me: me, people: people, managerMessages: managerMessages, localManagerSends: localManagerSends)
        conversationKept = (inputs, built)
        return built
    }

    private func buildConversation(me: Cockpit.Actor?, people: PersonNames, managerMessages: [Cockpit.Message],
                                   localManagerSends: Set<LocalManagerSend>) -> LaneConversation {
        let agent = self.agent
        let names = PersonNames(me: me, members: [], more: (view?.crew ?? []) + [view?.waitsFor].compactMap { $0 })
        let requester: ConversationAuthor = {
            let source = view?.askedMeta.source ?? ""
            if source.hasPrefix("You") || source.isEmpty, let me {
                return .person(people.knows(me.id.rawValue) ? people.name(me.id.rawValue) : me.shortName,
                               initial: ConversationAuthor.initial(of: me.name), viewer: true)
            }
            if let range = source.range(of: " to ") { return .person(String(source[..<range.lowerBound])) }
            return .person(me?.shortName ?? "You", initial: me.map { ConversationAuthor.initial(of: $0.name) }, viewer: me != nil)
        }()
        let crew = view?.crew ?? []
        let author: (String?) -> ConversationAuthor = { by in
            if let by, people.knows(by) || names.knows(by) {
                let named = people.knows(by) ? people : names
                return .person(named.name(by), initial: named.initial(by), viewer: named.isViewer(by))
            }
            if let by, let actor = crew.first(where: { $0.id.rawValue == by }), actor.kind == .agent { return .agent(actor.name) }
            if let by, PersonNames.looksLikePerson(by) { return .person(people.name(by)) }
            return requester
        }
        let local = Dictionary(uniqueKeysWithValues: localManagerSends.map { ($0.id, $0) })
        let settled = Set(managerMessages.compactMap { message -> Cockpit.MessageId? in
            guard let send = local[message.id], let delivery = message.delivery else { return nil }
            if let echo = delivery.echoId, seenRelayUserIds.contains(echo) { return message.id }
            if let tag = delivery.receiptTag, seenRelayReceiptTags.contains(tag) { return message.id }
            // These are both observations on this Mac's monotonic clock.
            if let arrived = send.arrivalSeenAt, let snapshotReceivedAt, snapshotReceivedAt > arrived { return message.id }
            return nil
        })
        let items = Self.withManagerSends(transcript.items, messages: managerMessages, me: me?.id.rawValue,
                                          locallySent: Set(local.keys).subtracting(settled), omitMissing: settled,
                                          sessionStart: session.flatMap { Self.date($0.createdAt) },
                                          snapshotSeenAt: snapshotSeenAt, time: { [weak self] in self?.time(of: $0) })
        return LaneConversation(items, folder: folder, agent: agent, person: author,
                                time: { [weak self] entry in (entry.managerMessage?.at.date ?? self?.time(of: entry)).map(Clock.localTime) },
                                active: state == .running || state == .waiting, summaries: toolSummaries,
                                waiting: waitingNotes.map { note in
                                    (LaneTranscript.Entry(id: note.id, kind: .user, text: note.text, by: note.by ?? me?.id.rawValue), note.note)
                                })
    }

    /// The hub owns the row for each send. The relay continues to supply the surrounding conversation.
    static func withManagerSends(_ source: [LaneTranscript.Entry], messages: [Cockpit.Message], me: String?,
                                 locallySent: Set<Cockpit.MessageId> = [], omitMissing: Set<Cockpit.MessageId> = [], sessionStart: Date? = nil,
                                 snapshotSeenAt: Date? = nil, time: (LaneTranscript.Entry) -> Date? = { _ in nil }) -> [LaneTranscript.Entry] {
        guard !messages.isEmpty else { return source }
        var byEcho: [String: Cockpit.Message] = [:]
        var byTag: [String: Cockpit.Message] = [:]
        for message in messages {
            if let echo = message.delivery?.echoId { byEcho[echo] = message }
            if message.delivery?.echoId == nil, message.delivery?.state != "failed", let tag = message.delivery?.receiptTag {
                byTag[tag] = message
            }
        }
        let row: (Cockpit.Message) -> LaneTranscript.Entry = { message in
            var entry = LaneTranscript.Entry(id: message.id.rawValue, kind: .user, text: message.text, by: me)
            entry.managerMessage = message
            return entry
        }
        var joined = Set<Cockpit.MessageId>()
        var items = source.map { item in
            guard item.kind == .user, item.parent == nil else { return item }
            if let message = byEcho[item.id], joined.insert(message.id).inserted { return row(message) }
            guard let tag = item.managerReceiptTag, let message = byTag[tag],
                  joined.insert(message.id).inserted else { return item }
            // The relay can arrive before the thread update. Keep its words with the known receipt and owner.
            var echo = item
            echo.id = message.id.rawValue
            echo.by = me ?? item.by
            echo.managerMessage = message
            return echo
        }
        let last = source.last { $0.parent == nil }
        // Snapshot entries have no individual timestamps. A send after the snapshot is still newer than its entries.
        let newest = last == nil ? sessionStart : last.flatMap(time) ?? snapshotSeenAt
        for message in messages where !joined.contains(message.id) && !omitMissing.contains(message.id) {
            let at = message.at.date
            if message.delivery?.state == "arrived", !locallySent.contains(message.id) {
                guard let at, let newest, at > newest, sessionStart.map({ at >= $0 }) ?? true else { continue }
            }
            let entry = row(message)
            // A local send made in this session follows its opening even if the two clocks disagree.
            let positionAt: Date? = if locallySent.contains(message.id), let at, let sessionStart {
                max(at, sessionStart)
            } else { at }
            let position = items.firstIndex { item in
                guard item.parent == nil, let positionAt,
                      let other = item.managerMessage?.at.date ?? time(item) else { return false }
                return other > positionAt
            } ?? items.endIndex
            items.insert(entry, at: position)
        }
        return items
    }
}
