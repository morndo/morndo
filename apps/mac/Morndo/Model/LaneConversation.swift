import Foundation

/// A lane's title as the page, the breadcrumb and the sidebar show it (look slice, LD2): the session's own summary
/// title when the runtime gives one, else the first line of the first message, cut at a word under 60 characters.
enum LaneTitle {
    static let limit = 60

    /// The first line of `text`, its spaces collapsed, cut at the last word that keeps it under `limit` characters
    /// (an ellipsis says it was cut).
    static func short(_ text: String, limit: Int = LaneTitle.limit) -> String {
        let line = text.split(whereSeparator: \.isNewline).lazy
            .map { $0.split(whereSeparator: \.isWhitespace).joined(separator: " ") }
            .first { !$0.isEmpty } ?? ""
        guard line.count > limit else { return line }
        let room = String(line.prefix(limit - 1))
        var cut = room
        if let space = room.lastIndex(of: " "), room.distance(from: room.startIndex, to: space) >= limit / 2 {
            cut = String(room[..<space])
        }
        while let last = cut.last, ",;:-\u{2013}\u{2014}([{".contains(last) || last == " " { cut.removeLast() }
        return cut + "\u{2026}"
    }

    /// The title to show. `sessionTitle` is the runtime's name for the session: it counts as a summary only when it is
    /// one line, short, and not just the first message again.
    static func pick(sessionTitle: String?, firstMessage: String?, laneTitle: String) -> String {
        let ask = (firstMessage ?? laneTitle).trimmingCharacters(in: .whitespacesAndNewlines)
        if let given = sessionTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !given.isEmpty,
           !given.contains(where: \.isNewline), given.count <= limit,
           given != ask, given != laneTitle.trimmingCharacters(in: .whitespacesAndNewlines) {
            return given
        }
        return short(ask.isEmpty ? laneTitle : ask)
    }
}

/// Paths as a lane shows them: relative to the lane's folder, a home folder as "~", a temporary folder by its last
/// parts. No machine path reaches the screen.
enum LanePaths {
    /// The forms the lane's folder takes in what tools print: as given, and with and without macOS's "/private".
    static func variants(of folder: String?) -> [String] {
        guard var folder = folder?.trimmingCharacters(in: .whitespacesAndNewlines), folder.hasPrefix("/") else { return [] }
        while folder.count > 1, folder.hasSuffix("/") { folder.removeLast() }
        guard folder.count > 1 else { return [] }
        var forms = [folder]
        if folder.hasPrefix("/private/") {
            forms.append(String(folder.dropFirst("/private".count)))
        } else if ["/var/", "/tmp/", "/etc/"].contains(where: folder.hasPrefix) {
            forms.append("/private" + folder)
        }
        return forms.sorted { $0.count > $1.count }
    }

    /// One path, for a line ("notes/plan.md", "~/Documents/brief.md", "…/T/report.txt").
    static func relative(_ path: String, to folder: String?) -> String {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        for form in variants(of: folder) {
            if trimmed == form { return "." }
            if trimmed.hasPrefix(form + "/") { return String(trimmed.dropFirst(form.count + 1)) }
        }
        return outside(trimmed)
    }

    /// Every path in running text: a tool's output, a message, a command.
    static func scrub(_ text: String, folder: String?) -> String {
        var result = text
        for form in variants(of: folder) {
            result = result.replacingOccurrences(of: form + "/", with: "")
            result = replace(in: result, pattern: NSRegularExpression.escapedPattern(for: form) + #"(?![\w.-])"#) { _ in "." }
        }
        // A home folder: /Users/<name> or /home/<name>.
        result = replace(in: result, pattern: #"(?<![\w.:-])/(?:Users|home)/[A-Za-z0-9._-]+(?=/|\b|$)"#) { _ in "~" }
        // macOS's temporary folders, by their last two parts.
        result = replace(in: result, pattern: #"(?<![\w.:-])(?:/private)?/(?:var/folders|tmp)/[^\s'"`<>()\[\]{},;]+"#) { match in tail(match) }
        return result
    }

    private static func outside(_ path: String) -> String {
        if let home = path.range(of: #"^/(?:Users|home)/[^/]+"#, options: .regularExpression) {
            return "~" + path[home.upperBound...]
        }
        if path.range(of: #"^(?:/private)?/(?:var/folders|tmp)/"#, options: .regularExpression) != nil { return tail(path) }
        return path
    }

    private static func tail(_ path: String) -> String {
        let parts = path.split(separator: "/")
        guard parts.count > 2 else { return path }
        return "\u{2026}/" + parts.suffix(2).joined(separator: "/")
    }

    private static func replace(in text: String, pattern: String, with make: (String) -> String) -> String {
        guard let expression = try? NSRegularExpression(pattern: pattern) else { return text }
        let source = text as NSString
        var output = ""
        var last = 0
        for match in expression.matches(in: text, range: NSRange(location: 0, length: source.length)) {
            output += source.substring(with: NSRange(location: last, length: match.range.location - last))
            output += make(source.substring(with: match.range))
            last = match.range.location + match.range.length
        }
        output += source.substring(from: last)
        return output
    }
}

/// One line of a diff.
struct DiffLine: Equatable, Sendable {
    enum Kind: Equatable, Sendable { case same, added, removed }
    var kind: Kind
    var text: String
}

enum LineDiff {
    /// The lines of `old` and `new` as a diff: unchanged lines once, removed before added. Long inputs that would cost
    /// too much to compare line by line are shown as all removed, then all added.
    static func lines(old: String, new: String) -> [DiffLine] {
        let a = split(old), b = split(new)
        guard !a.isEmpty || !b.isEmpty else { return [] }
        guard a.count * b.count <= 250_000 else {
            return a.map { DiffLine(kind: .removed, text: $0) } + b.map { DiffLine(kind: .added, text: $0) }
        }
        // Longest common subsequence, from the end.
        var table = Array(repeating: Array(repeating: 0, count: b.count + 1), count: a.count + 1)
        for i in stride(from: a.count - 1, through: 0, by: -1) {
            for j in stride(from: b.count - 1, through: 0, by: -1) {
                table[i][j] = a[i] == b[j] ? table[i + 1][j + 1] + 1 : max(table[i + 1][j], table[i][j + 1])
            }
        }
        var result: [DiffLine] = []
        var i = 0, j = 0
        while i < a.count || j < b.count {
            if i < a.count, j < b.count, a[i] == b[j] {
                result.append(DiffLine(kind: .same, text: a[i])); i += 1; j += 1
            } else if j >= b.count || (i < a.count && table[i + 1][j] >= table[i][j + 1]) {
                result.append(DiffLine(kind: .removed, text: a[i])); i += 1
            } else {
                result.append(DiffLine(kind: .added, text: b[j])); j += 1
            }
        }
        return result
    }

    static func counts(_ lines: [DiffLine]) -> (added: Int, removed: Int) {
        (lines.filter { $0.kind == .added }.count, lines.filter { $0.kind == .removed }.count)
    }

    private static func split(_ text: String) -> [String] {
        guard !text.isEmpty else { return [] }
        var lines = text.components(separatedBy: "\n")
        if lines.last == "" { lines.removeLast() }
        return lines
    }
}

/// What a tool call did, in words: one quiet line ("Edited notes/plan.md", "Ran npm test", "Asked which partner").
struct ToolSummary: Equatable, Sendable {
    enum Kind: Equatable, Sendable { case edit, write, shell, read, search, list, web, todo, question, plan, agent, other }

    var kind: Kind
    /// The verb, or the whole phrase when there is no object ("Updated the to-do list").
    var verb: String
    /// What it acted on: a path relative to the lane's folder, a command, a pattern.
    var object: String?
    /// A short note at the line's end: "+3 −1", "2 of 5 done".
    var note: String?

    var words: String { [verb, object].compactMap { $0 }.joined(separator: " ") }
}

/// A conversation's tool rows' words, worked out once per call (look round 07): the conversation is built again for
/// every streamed piece, and an edit's words carry its line diff's counts, so 400 turns of edits would diff 400 times
/// a piece. A call's words are kept while its input, folder and whether it runs stay the same.
final class ToolSummaryCache {
    private struct Key: Hashable {
        let id: String
        let running: Bool
    }

    private struct Kept {
        let input: SessionAPI.JSONValue
        let folder: String?
        let summary: ToolSummary
    }

    private var kept: [Key: Kept] = [:]

    func summary(of call: SessionAPI.ItemToolUse, folder: String?, running: Bool) -> ToolSummary {
        let key = Key(id: call.toolUseId, running: running)
        if let hit = kept[key], hit.folder == folder, hit.input == call.input { return hit.summary }
        let made = ToolWords.summary(toolName: call.toolName, input: call.input, folder: folder, running: running)
        kept[key] = Kept(input: call.input, folder: folder, summary: made)
        return made
    }
}

enum ToolWords {
    /// The words for a call. `running` while it has no result yet ("Editing", "Running").
    static func summary(toolName: String, input: SessionAPI.JSONValue, folder: String?, running: Bool = false) -> ToolSummary {
        let fields: [String: SessionAPI.JSONValue] = if case .object(let object) = input { object } else { [:] }
        func text(_ key: String) -> String? {
            if case .string(let value) = fields[key], !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return value }
            return nil
        }
        func path(_ key: String) -> String? { text(key).map { LanePaths.relative($0, to: folder) } }
        func verb(_ done: String, _ going: String) -> String { running ? going : done }

        switch toolName {
        case "Bash":
            let command = text("command").map { oneLine(LanePaths.scrub($0, folder: folder), limit: 72) }
            return ToolSummary(kind: .shell, verb: verb("Ran", "Running"), object: command ?? "a command")
        case "Edit":
            let diff = LineDiff.lines(old: text("old_string") ?? "", new: text("new_string") ?? "")
            return ToolSummary(kind: .edit, verb: verb("Edited", "Editing"), object: path("file_path"), note: changeNote(diff))
        case "MultiEdit":
            var all: [DiffLine] = []
            if case .array(let edits)? = fields["edits"] {
                for case .object(let edit) in edits {
                    let old = { if case .string(let s) = edit["old_string"] { return s }; return "" }()
                    let new = { if case .string(let s) = edit["new_string"] { return s }; return "" }()
                    all += LineDiff.lines(old: old, new: new)
                }
            }
            return ToolSummary(kind: .edit, verb: verb("Edited", "Editing"), object: path("file_path"), note: changeNote(all))
        case "Write":
            let lines = LineDiff.lines(old: "", new: text("content") ?? "")
            return ToolSummary(kind: .write, verb: verb("Wrote", "Writing"), object: path("file_path"), note: changeNote(lines))
        case "NotebookEdit":
            return ToolSummary(kind: .edit, verb: verb("Edited", "Editing"), object: path("notebook_path"))
        case "Read":
            return ToolSummary(kind: .read, verb: verb("Read", "Reading"), object: path("file_path") ?? path("path"))
        case "Grep":
            let pattern = text("pattern").map { "\u{201C}\(oneLine($0, limit: 48))\u{201D}" }
            let place = path("path").map { " in \($0)" } ?? ""
            return ToolSummary(kind: .search, verb: verb("Searched for", "Searching for"), object: (pattern ?? "text") + place)
        case "Glob":
            let place = path("path").map { " in \($0)" } ?? ""
            return ToolSummary(kind: .list, verb: verb("Found files matching", "Finding files matching"),
                               object: (text("pattern").map { oneLine($0, limit: 48) } ?? "a pattern") + place)
        case "LS":
            return ToolSummary(kind: .list, verb: verb("Listed", "Listing"), object: path("path") ?? "the folder")
        case "WebFetch":
            return ToolSummary(kind: .web, verb: verb("Read", "Reading"), object: text("url").map(site) ?? "a page")
        case "WebSearch":
            return ToolSummary(kind: .web, verb: verb("Searched the web for", "Searching the web for"),
                               object: text("query").map { "\u{201C}\(oneLine($0, limit: 56))\u{201D}" })
        case "TodoWrite":
            var done = 0, total = 0
            if case .array(let todos)? = fields["todos"] {
                for case .object(let todo) in todos {
                    total += 1
                    if case .string("completed")? = todo["status"] { done += 1 }
                }
            }
            return ToolSummary(kind: .todo, verb: verb("Updated the to-do list", "Updating the to-do list"),
                               note: total > 0 ? "\(done) of \(total) done" : nil)
        case "AskUserQuestion":
            return ToolSummary(kind: .question, verb: running ? "Asking" : "Asked", object: askedAbout(fields["questions"]))
        case "ExitPlanMode":
            return ToolSummary(kind: .plan, verb: verb("Proposed a plan", "Proposing a plan"))
        case "Agent", "Task":
            let task = text("description") ?? text("prompt").map { oneLine($0, limit: 60) } ?? "A subagent"
            return ToolSummary(kind: .agent, verb: task)
        case "BashOutput":
            return ToolSummary(kind: .shell, verb: verb("Read the output of a background command", "Reading the output of a background command"))
        case "KillShell", "KillBash":
            return ToolSummary(kind: .shell, verb: verb("Stopped a background command", "Stopping a background command"))
        case "SlashCommand":
            return ToolSummary(kind: .other, verb: verb("Ran", "Running"), object: text("command").map { oneLine($0, limit: 60) })
        case "Skill":
            return ToolSummary(kind: .other, verb: verb("Used the skill", "Using the skill"), object: text("skill") ?? text("command"))
        default:
            if toolName.hasPrefix("mcp__") {
                let parts = toolName.dropFirst(5).components(separatedBy: "__")
                let tool = (parts.count > 1 ? parts.dropFirst().joined(separator: "__") : parts.first ?? toolName).replacingOccurrences(of: "_", with: " ")
                let server = parts.count > 1 ? parts[0] : nil
                return ToolSummary(kind: .other, verb: verb("Used", "Using"), object: tool + (server.map { " from \($0)" } ?? ""))
            }
            let target = path("file_path") ?? path("path") ?? text("url").map(site) ?? text("command").map { oneLine($0, limit: 60) }
            return ToolSummary(kind: .other, verb: verb("Used", "Using"), object: LaneApproval.label(toolName) + (target.map { " on \($0)" } ?? ""))
        }
    }

    /// "Asked which partner", "Asked which file name and which sections", "Asked 3 questions".
    static func askedAbout(_ value: SessionAPI.JSONValue?) -> String? {
        guard case .array(let items)? = value else { return nil }
        let topics: [String] = items.compactMap { item in
            guard case .object(let question) = item else { return nil }
            let offers = { if case .array(let options)? = question["options"] { return !options.isEmpty }; return false }()
            if case .string(let header)? = question["header"], !header.isEmpty {
                return (offers ? "which " : "about ") + header.lowercased()
            }
            if case .string(let words)? = question["question"], !words.isEmpty {
                var asked = oneLine(words, limit: 64)
                if asked.hasSuffix("?") { asked.removeLast() }
                return asked.prefix(1).lowercased() + asked.dropFirst()
            }
            return nil
        }
        switch topics.count {
        case 0: return nil
        case 1, 2: return topics.joined(separator: " and ")
        default: return "\(topics.count) questions"
        }
    }

    private static func changeNote(_ lines: [DiffLine]) -> String? {
        let (added, removed) = LineDiff.counts(lines)
        guard added + removed > 0 else { return nil }
        return removed > 0 ? "+\(added) \u{2212}\(removed)" : "+\(added)"
    }

    /// "example.com/brief" for "https://example.com/brief?x=1".
    static func site(_ address: String) -> String {
        guard let url = URL(string: address), let host = url.host() else { return oneLine(address, limit: 60) }
        let path = url.path() == "/" ? "" : url.path()
        return oneLine(host.replacingOccurrences(of: "www.", with: "") + path, limit: 60)
    }

    static func oneLine(_ text: String, limit: Int) -> String {
        let line = LaneApproval.label(text.split(whereSeparator: \.isNewline).first.map(String.init) ?? "")
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard line.count > limit else { return line + (text.contains(where: \.isNewline) && !line.isEmpty ? " \u{2026}" : "") }
        return String(line.prefix(limit - 1)) + "\u{2026}"
    }
}

/// The answers a question tool reports back: `"Question"="Answer"` pairs in its result.
enum QuestionAnswers {
    static func parse(_ result: String) -> [(question: String, answer: String)] {
        guard let expression = try? NSRegularExpression(pattern: #""((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)""#) else { return [] }
        let source = result as NSString
        return expression.matches(in: result, range: NSRange(location: 0, length: source.length)).map {
            (source.substring(with: $0.range(at: 1)), source.substring(with: $0.range(at: 2)))
        }
    }
}

/// A link added with the composer's plus: it goes with the message, on a line of its own.
enum ComposerLink {
    /// A web address with a host, or nothing.
    static func valid(_ text: String) -> String? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed), let scheme = url.scheme?.lowercased(), ["https", "http"].contains(scheme),
              url.host()?.isEmpty == false else { return nil }
        return trimmed
    }

    /// The draft with the link on a line of its own after it.
    static func appending(_ link: String, to draft: String) -> String {
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? link : trimmed + "\n" + link
    }
}

/// The round button at the composer's end: Send, or Stop while a turn runs and there is nothing to send.
enum ComposerButton: Equatable {
    case send(enabled: Bool)
    case stop(enabled: Bool)

    static func state(text: String, canType: Bool, sending: Bool, running: Bool, offline: Bool = false) -> ComposerButton {
        let empty = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if running && empty { return .stop(enabled: !offline) }
        return .send(enabled: canType && !sending && !empty)
    }
}

/// People by their ids, as the workspace names them: the reader (`me`, who reads "You") and the members the cockpit
/// sends (`/members`, which only the owner may read). An id the workspace does not know is title-cased
/// ("sam-rivers" → "Sam Rivers"), never shown raw.
struct PersonNames: Equatable, Sendable {
    private var meId: String?
    private var meName: String?
    private var meShort: String?
    private var names: [String: String] = [:]

    init() {}

    init(me: Cockpit.Actor?, members: [Cockpit.Member] = [], more: [Cockpit.Actor] = []) {
        meId = me?.id.rawValue
        meName = me?.name
        meShort = me?.shortName
        for actor in members.map(\.person) + more where actor.kind == .person && !actor.name.isEmpty {
            names[actor.id.rawValue] = actor.name
        }
    }

    func isViewer(_ id: String) -> Bool { id == meId }
    func knows(_ id: String) -> Bool { isViewer(id) || names[id] != nil }

    /// "You" for the reader (their short name), the person's name for anyone the workspace knows, else the id
    /// title-cased.
    func name(_ id: String) -> String {
        if isViewer(id) { return meShort.flatMap { $0.isEmpty ? nil : $0 } ?? meName ?? "You" }
        return names[id] ?? Self.titleCased(id)
    }

    /// The name inside a sentence: "Answered by you", "Answered by Lea Brandt".
    func inSentence(_ id: String) -> String {
        let named = name(id)
        return isViewer(id) && named == "You" ? "you" : named
    }

    /// The letter in the person's avatar, from their own name (the reader's too, not "You").
    func initial(_ id: String) -> String {
        ConversationAuthor.initial(of: isViewer(id) ? (meName ?? name(id)) : name(id))
    }

    static func titleCased(_ id: String) -> String {
        LaneApproval.label(id.split(separator: "-").map { $0.capitalized }.joined(separator: " "))
    }

    /// A person's id, as the relay names the client that sent a message ("lea-brandt"), and not a service's.
    static func looksLikePerson(_ id: String) -> Bool {
        let parts = id.split(separator: "-")
        guard parts.count >= 2, parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isLetter) }) else { return false }
        return !["hub", "standin", "cockpit", "morndo", "manager", "agent", "server", "node", "pool", "test"].contains { word in
            parts.contains { $0.lowercased() == word }
        }
    }
}

/// Who wrote a part of the conversation.
struct ConversationAuthor: Equatable, Sendable {
    enum Kind: Equatable, Sendable { case agent, person, system }
    var kind: Kind
    var name: String
    /// The letter in the avatar.
    var initial: String
    /// The person reading: their own messages.
    var isViewer = false

    static let system = ConversationAuthor(kind: .system, name: "", initial: "")

    static func agent(_ name: String) -> ConversationAuthor {
        ConversationAuthor(kind: .agent, name: name, initial: initial(of: name))
    }

    static func person(_ name: String, initial letter: String? = nil, viewer: Bool = false) -> ConversationAuthor {
        ConversationAuthor(kind: .person, name: name, initial: letter ?? initial(of: name), isViewer: viewer)
    }

    static func initial(of name: String) -> String {
        name.first(where: { $0.isLetter || $0.isNumber }).map { String($0).uppercased() } ?? "?"
    }
}

/// A lane's conversation as the page draws it (look slice, LD2): turns by author, each with an avatar, a name and a
/// time, then what it holds: words, a quiet line per tool call, a quiet line for thinking.
/// What a lane's conversation is built from besides its entries' words: when all of it stands, so does the build.
struct ConversationInputs: Equatable {
    let revision: Int
    let me: Cockpit.Actor?
    let people: PersonNames
    let view: Cockpit.LaneView?
    let folder: String?
    let active: Bool
    let times: Int
    let older: Bool
    let started: SessionAPI.Timestamp?
    /// The sent messages still waiting for the conversation.
    let waiting: [String]
    var managerMessages: [Cockpit.Message] = []
    var localManagerSends: Set<LocalManagerSend> = []
    var snapshotSeenAt: Date?
    var snapshotReceivedAt: ContinuousClock.Instant?
}

/// A class (look round 07): a view that holds one compares it by identity, not group by group, and a lane keeps the
/// one it built while nothing it was built from changed (`LaneModel.conversation`).
final class LaneConversation: Sendable {
    struct Tool: Equatable, Sendable {
        var entry: LaneTranscript.Entry
        var call: SessionAPI.ItemToolUse
        var summary: ToolSummary
        var results: [LaneTranscript.Entry]
        /// The work a subagent did under this call.
        var children: [Block]
        /// Who answered the request this call made, on the call itself.
        var outcome: LaneTranscript.Entry?
        /// Whether the call is still going: no result yet while the lane works.
        var running: Bool
        var failed: Bool { results.contains { if case .result(let result) = $0.kind { return result.isError }; return false } }
    }

    enum Block: Identifiable, Equatable, Sendable {
        /// Words of the agent (markdown), or a turn's closing words.
        case text(LaneTranscript.Entry)
        /// A person's message.
        case said(LaneTranscript.Entry)
        /// A message the person sent that the conversation does not have yet, with what it waits for ("Waiting for the
        /// Manager"). It stands in the thread at once; when the conversation has the message, this one is gone.
        case waiting(LaneTranscript.Entry, String)
        case thinking(LaneTranscript.Entry)
        case tool(Tool)
        case notice(LaneTranscript.Entry)
        case compaction(LaneTranscript.Entry)

        var id: String {
            switch self {
            case .text(let entry), .said(let entry), .thinking(let entry), .notice(let entry), .compaction(let entry), .waiting(let entry, _): entry.id
            case .tool(let tool): tool.entry.id
            }
        }
    }

    struct Group: Identifiable, Equatable, Sendable {
        var id: String
        var author: ConversationAuthor
        var time: String?
        var blocks: [Block]
    }

    let groups: [Group]

    var newestOwnMessage: String? {
        for group in groups.reversed() where group.author.isViewer {
            for block in group.blocks.reversed() {
                switch block {
                case .said, .waiting: return block.id
                default: continue
                }
            }
        }
        return nil
    }

    /// - Parameters:
    ///   - agent: who writes the agent's words.
    ///   - person: the author of a message, from the client that sent it (`nil` is the hub's own client, which sends
    ///     the lane's first message for the person who asked).
    ///   - time: the time an entry was first seen, when known.
    ///   - active: whether the lane is working now; a call without a result in a lane that stopped is not going.
    ///   - summaries: the tool rows' words already worked out (a lane keeps them across builds).
    init(_ entries: [LaneTranscript.Entry], folder: String?, agent: ConversationAuthor,
         person: (String?) -> ConversationAuthor, time: (LaneTranscript.Entry) -> String? = { _ in nil }, active: Bool = true,
         summaries: ToolSummaryCache? = nil, waiting: [(entry: LaneTranscript.Entry, note: String)] = []) {
        let toolIDs = Set(entries.compactMap { entry -> String? in
            if case .tool(let call) = entry.kind { return call.toolUseId }
            return nil
        })
        var results: [String: [LaneTranscript.Entry]] = [:]
        var children: [String: [LaneTranscript.Entry]] = [:]
        var outcomes: [String: LaneTranscript.Entry] = [:]
        var roots: [LaneTranscript.Entry] = []
        for entry in entries {
            if case .result(let result) = entry.kind, toolIDs.contains(result.toolUseId) {
                results[result.toolUseId, default: []].append(entry)
            } else if let about = entry.answers, toolIDs.contains(about) {
                outcomes[about] = entry
            } else if let parent = entry.parent, toolIDs.contains(parent) {
                children[parent, default: []].append(entry)
            } else {
                roots.append(entry)
            }
        }

        func block(_ entry: LaneTranscript.Entry) -> Block? {
            switch entry.kind {
            case .assistant: return .text(entry)
            case .user: return entry.parent == nil ? .said(entry) : .notice(entry)
            case .thinking: return .thinking(entry)
            case .compaction: return .compaction(entry)
            case .notice: return entry.turnResult ? .text(entry) : .notice(entry)
            case .result: return .notice(entry)
            case .tool(let call):
                let done = results[call.toolUseId] ?? []
                let going = done.isEmpty && active
                return .tool(Tool(
                    entry: entry, call: call,
                    summary: summaries?.summary(of: call, folder: folder, running: going)
                        ?? ToolWords.summary(toolName: call.toolName, input: call.input, folder: folder, running: going),
                    results: done, children: (children[call.toolUseId] ?? []).compactMap(block), outcome: outcomes[call.toolUseId],
                    running: going
                ))
            }
        }

        var groups: [Group] = []
        for entry in roots {
            guard let made = block(entry) else { continue }
            let author: ConversationAuthor
            switch made {
            case .said: author = person(entry.by)
            case .notice, .compaction: author = groups.last?.author ?? .system
            default: author = agent
            }
            if var last = groups.last, last.author == author {
                last.blocks.append(made)
                if last.time == nil { last.time = time(entry) }
                groups[groups.count - 1] = last
            } else {
                groups.append(Group(id: entry.id, author: author, time: time(entry), blocks: [made]))
            }
        }
        // What was sent and is not in the conversation yet stands at its end, as the person's own words.
        for sent in waiting {
            let author = person(sent.entry.by)
            let made = Block.waiting(sent.entry, sent.note)
            if var last = groups.last, last.author == author {
                last.blocks.append(made)
                groups[groups.count - 1] = last
            } else {
                groups.append(Group(id: sent.entry.id, author: author, time: nil, blocks: [made]))
            }
        }
        self.groups = groups
    }
}
