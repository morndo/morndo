import SwiftUI

/// The sizes of a lane's conversation, which lives in the chat panel (look round 06, LD2a): the mock-up's chat (`.msg`):
/// a 24-point avatar and 10 to the words, the name 13 semibold, the time 11.5, the words 14 at 1.55; a quiet line 13.
enum ConversationMetrics {
    static let avatar: CGFloat = 24
    static let gutter: CGFloat = 10
    static var indent: CGFloat { avatar + gutter }
    static let text: CGFloat = Tokens.FontSize.fsMd
    static let name: CGFloat = Tokens.FontSize.fsUi
    static let time: CGFloat = Tokens.FontSize.fs2xs
    /// A quiet line: a tool call, thinking, a note.
    static let quiet: CGFloat = Tokens.FontSize.fsUi
}

/// A rounded square with an agent's letter, or a round one with a person's (`.av`, `.av.person`).
struct ConversationAvatar: View {
    let author: ConversationAuthor
    var size: CGFloat = ConversationMetrics.avatar

    var body: some View {
        Group {
            if author.kind == .person {
                Text(author.initial)
                    .font(Fonts.sans(size * 0.48, weight: 700)).foregroundStyle(Palette.text)
                    .frame(width: size, height: size)
                    .background(Circle().fill(Palette.raised))
                    .overlay(Circle().strokeBorder(Palette.line2, lineWidth: 1))
            } else {
                Text(author.initial)
                    .font(Fonts.sans(size * 0.48, weight: 700)).foregroundStyle(Palette.inkFg)
                    .frame(width: size, height: size)
                    .background(RoundedRectangle(cornerRadius: size / 3).fill(Palette.text2))
            }
        }
        .accessibilityHidden(true)
    }
}

/// One turn of the conversation: the avatar, the name in semibold and the time in grey, then what it holds, with no box
/// around it. Equatable (look round 07): a turn whose words did not change is not drawn again when the turns around it
/// change; its parts that follow the lane (thinking, a call under way) follow it themselves.
struct ConversationTurn: View, Equatable {
    let group: LaneConversation.Group
    let lane: LaneModel
    let folder: String?
    /// Whether the turn is the newest and the lane still works on it.
    let live: Bool
    var managerChat: ChatModel? = nil
    var newestOwn: String? = nil

    nonisolated static func == (lhs: ConversationTurn, rhs: ConversationTurn) -> Bool {
        lhs.lane === rhs.lane && lhs.live == rhs.live && lhs.folder == rhs.folder && lhs.group == rhs.group && lhs.newestOwn == rhs.newestOwn
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            if group.author.kind != .system {
                HStack(spacing: ConversationMetrics.gutter) {
                    ConversationAvatar(author: group.author)
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(group.author.name)
                            .font(Fonts.sans(ConversationMetrics.name, weight: 600)).foregroundStyle(Palette.text)
                        if let time = group.time {
                            Text(time).font(Fonts.sans(ConversationMetrics.time)).foregroundStyle(Palette.muted)
                        }
                    }
                }
                .accessibilityElement(children: .combine)
            }
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(group.blocks.enumerated()), id: \.element.id) { index, block in
                    ConversationBlock(block: block, lane: lane, folder: folder,
                                      live: live && index == group.blocks.count - 1, managerChat: managerChat,
                                      newestOwn: block.id == newestOwn)
                        .padding(.top, index == 0 ? 0 : Self.gap(group.blocks[index - 1], block))
                }
            }
            .padding(.leading, group.author.kind == .system ? 0 : ConversationMetrics.indent)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("lane.group.\(group.id)")
    }

    /// Quiet lines stand close together; words get room around them.
    static func gap(_ previous: LaneConversation.Block, _ next: LaneConversation.Block) -> CGFloat {
        quiet(previous) && quiet(next) ? 2 : 12
    }

    static func quiet(_ block: LaneConversation.Block) -> Bool {
        switch block {
        case .tool, .thinking, .notice, .compaction: true
        case .text, .said, .waiting: false
        }
    }
}

/// One part of a turn.
struct ConversationBlock: View {
    let block: LaneConversation.Block
    let lane: LaneModel
    let folder: String?
    let live: Bool
    var managerChat: ChatModel? = nil
    var newestOwn = false

    var body: some View {
        switch block {
        case .said(let entry):
            let words = LanePaths.scrub(entry.text, folder: folder)
            VStack(alignment: .leading, spacing: 6) {
                Text(PageLinkWords.plain(words))
                    .font(Fonts.sans(ConversationMetrics.text)).foregroundStyle(Palette.prose)
                    .lineSpacing(Fonts.lineSpacing(size: ConversationMetrics.text, multiple: Tokens.LineHeight.lhBody))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                ShowAll(entry: entry, lane: lane)
            }
            .landmark("lane.item.\(entry.id)", label: words)
            if let message = entry.managerMessage, let delivery = message.delivery, let managerChat,
               ChatMessageCopy.showsDelivery(delivery.state, for: message.id, newestOwn: newestOwn ? message.id : nil) {
                ChatDeliveryLine(delivery: delivery, sending: managerChat.sending) {
                    Task { await managerChat.retry(message, managerSession: lane.session?.sessionId) }
                }
                .frame(maxWidth: .infinity, alignment: .trailing)
            }
        case .waiting(let entry, let note):
            let words = LanePaths.scrub(entry.text, folder: folder)
            VStack(alignment: .leading, spacing: 6) {
                Text(PageLinkWords.plain(words))
                    .font(Fonts.sans(ConversationMetrics.text)).foregroundStyle(Palette.prose)
                    .lineSpacing(Fonts.lineSpacing(size: ConversationMetrics.text, multiple: Tokens.LineHeight.lhBody))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .landmark("lane.item.\(entry.id)", label: words)
                HStack(spacing: 6) {
                    Image(systemName: "clock").font(.system(size: 11)).accessibilityHidden(true)
                    Text(note)
                }
                .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("lane.waiting")
            }
        case .text(let entry):
            let markdown = LaneMarkdown(source: LanePaths.scrub(entry.text, folder: folder), size: ConversationMetrics.text)
            VStack(alignment: .leading, spacing: 6) {
                markdown
                ShowAll(entry: entry, lane: lane)
            }
            .landmark(entry.marker ?? "lane.item.\(entry.id)", label: markdown.plainText)
        case .thinking(let entry):
            ThinkingLine(entry: entry, lane: lane, folder: folder, live: live)
        case .tool(let tool):
            ToolLine(tool: tool, lane: lane, folder: folder)
        case .notice(let entry):
            NoticeLine(entry: entry, lane: lane, folder: folder)
        case .compaction(let entry):
            CompactionLine(entry: entry, lane: lane, folder: folder)
        }
    }
}

/// "Show all" under an entry the snapshot cut.
struct ShowAll: View {
    let entry: LaneTranscript.Entry
    let lane: LaneModel

    var body: some View {
        if entry.truncated {
            Button("Show all") { Task { await lane.expand(entry) } }
                .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
        }
    }
}

/// The row a quiet line is drawn in: an icon, the words, a note at the end, and a chevron that turns when it is open.
private struct QuietRow<Words: View>: View {
    let icon: QuietIcon
    var note: String? = nil
    var noteTone: Color = Palette.muted
    var working = false
    let open: Bool
    var opens = true
    @ViewBuilder var words: Words

    var body: some View {
        HoverReader { hovering in
            HStack(spacing: 8) {
                icon.view.frame(width: 16, height: 16).foregroundStyle(Palette.muted)
                words
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .layoutPriority(1)
                if let note {
                    DiffNote(text: note, tone: noteTone)
                }
                if working { Spinner(color: Palette.muted).frame(width: 12, height: 12) }
                if opens {
                    IconView(name: "right", size: 12)
                        .foregroundStyle(Palette.muted)
                        .rotationEffect(.degrees(open ? 90 : 0))
                        .opacity(hovering || open ? 1 : 0)
                }
                Spacer(minLength: 0)
            }
            .font(Fonts.sans(ConversationMetrics.quiet))
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(hovering && opens ? Palette.hover : .clear))
            .padding(.horizontal, -8)
            .contentShape(Rectangle())
        }
    }
}

/// "+3 −1": additions in green, removals in red; any other note quiet.
private struct DiffNote: View {
    let text: String
    let tone: Color

    var body: some View {
        let parts = text.split(separator: " ")
        if parts.allSatisfy({ $0.hasPrefix("+") || $0.hasPrefix("\u{2212}") }) {
            HStack(spacing: 4) {
                ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
                    Text(part).foregroundStyle(part.hasPrefix("+") ? Palette.ok : Palette.bad)
                }
            }
            .font(Fonts.mono(Tokens.FontSize.fsXs))
        } else {
            Text(text).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(tone)
        }
    }
}

/// The icon at the start of a quiet line, by what the call did.
enum QuietIcon {
    case design(String)
    case symbol(String)

    @ViewBuilder var view: some View {
        switch self {
        case .design(let name): IconView(name: name, size: 14)
        case .symbol(let name): Image(systemName: name).font(.system(size: 12, weight: .regular)).accessibilityHidden(true)
        }
    }

    static func of(_ kind: ToolSummary.Kind) -> QuietIcon {
        switch kind {
        case .edit: .design("pen")
        case .write: .design("file")
        case .shell: .symbol("terminal")
        case .read: .symbol("doc.text")
        case .search: .design("search")
        case .list: .symbol("folder")
        case .web: .symbol("globe")
        case .todo: .symbol("checklist")
        case .question: .design("chat")
        case .plan: .symbol("list.bullet.rectangle")
        case .agent: .design("subagent")
        case .other: .design("plug")
        }
    }
}

/// A tool call as one quiet line in words ("Edited notes/plan.md +3 −1"), who answered its request under it, and,
/// opened, what it did: the diff, the command and its output, the answers, the plan.
struct ToolLine: View {
    let tool: LaneConversation.Tool
    let lane: LaneModel
    let folder: String?
    @State private var open = false
    @Environment(\.motion) private var motion

    private var agent: Bool { tool.summary.kind == .agent }
    private var identifier: String { "lane.item.\(tool.entry.id)" }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button { Motion.perform(.disclosure, motion) { open.toggle() } } label: {
                QuietRow(icon: QuietIcon.of(tool.summary.kind), note: tool.summary.note, working: tool.running && !agent, open: open) {
                    words
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(agent ? tool.summary.words : (open ? "\(tool.summary.words), open" : tool.summary.words))
            .accessibilityIdentifier(agent ? identifier : "lane.line.\(tool.entry.id)")
            .help(open ? "Hide what it did" : "Show what it did")
            if let outcome = tool.outcome {
                OutcomeLine(entry: outcome)
            }
            if tool.failed, !open, let reason = failure {
                Text(verbatim: reason)
                    .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(tool.outcome != nil ? Palette.text2 : Palette.bad)
                    .lineLimit(2)
                    .padding(.leading, 24)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if open {
                // The detail takes the turn's whole column (an 80-column diff fits the chat's width, `ChatWidth`); a
                // subagent's own work stays nested under its line.
                ToolDetail(tool: tool, lane: lane, folder: folder)
                    .padding(.leading, agent ? 24 : 0).padding(.top, 4).padding(.bottom, 6)
                    .motionTransition(.disclosure)
            }
        }
        .landmark(agent ? "lane.subagent.\(tool.call.toolUseId)" : identifier, label: agent ? tool.summary.words : label)
    }

    private var words: Text {
        let verb = Text(verbatim: tool.summary.verb).foregroundStyle(agent ? Palette.text2 : Palette.muted)
        guard let object = tool.summary.object else { return verb }
        let rest = Text(verbatim: object).foregroundStyle(Palette.text2)
        return Text("\(verb) \(rest)")
    }

    /// What went wrong, or what the person said when they denied it: the first lines of the failed result.
    private var failure: String? {
        let text = tool.results.compactMap { entry -> String? in
            if case .result(let result) = entry.kind, result.isError { return entry.text }
            return nil
        }.first
        guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
        let scrubbed = LanePaths.scrub(text, folder: folder)
        return tool.outcome != nil ? "\u{201C}\(scrubbed)\u{201D}" : scrubbed
    }

    /// For VoiceOver and the tests: the line, who answered, and what the call returned.
    private var label: String {
        var parts = [tool.summary.words]
        if let note = tool.summary.note { parts.append(note) }
        if let outcome = tool.outcome { parts.append(outcome.text) }
        if tool.failed { parts.append("failed") }
        for entry in tool.results {
            let text = LanePaths.scrub(entry.text, folder: folder)
            parts.append(text.count > 400 ? String(text.prefix(400)) + "\u{2026}" : text)
        }
        return parts.joined(separator: " \u{2022} ")
    }
}

/// Who answered a request, on the call it was about: "Allowed by Mara Lind."
struct OutcomeLine: View {
    let entry: LaneTranscript.Entry

    private var tone: Color {
        if entry.text.hasPrefix("Denied") || entry.text.hasPrefix("Plan sent back") { return Palette.bad }
        if entry.text.hasPrefix("Request") { return Palette.muted }
        return Palette.ok
    }

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: tone == Palette.bad ? "xmark" : tone == Palette.ok ? "checkmark" : "minus")
                .font(.system(size: 10, weight: .semibold)).foregroundStyle(tone)
                .accessibilityHidden(true)
            Text(verbatim: entry.text).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
        }
        .padding(.leading, 24)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(entry.text)
        .accessibilityIdentifier(entry.marker ?? "lane.outcome.\(entry.id)")
    }
}

/// What a call did, opened under its line.
struct ToolDetail: View {
    let tool: LaneConversation.Tool
    let lane: LaneModel
    let folder: String?

    private var fields: [String: SessionAPI.JSONValue] {
        if case .object(let object) = tool.call.input { return object }
        return [:]
    }

    private func text(_ key: String) -> String? {
        if case .string(let value) = fields[key] { return value }
        return nil
    }

    private var output: String {
        tool.results.map { LanePaths.scrub($0.text, folder: folder) }.joined(separator: "\n")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            switch tool.call.toolName {
            case "Edit":
                DiffBox(path: text("file_path").map { LanePaths.relative($0, to: folder) },
                        lines: LineDiff.lines(old: LanePaths.scrub(text("old_string") ?? "", folder: folder),
                                              new: LanePaths.scrub(text("new_string") ?? "", folder: folder)))
            case "MultiEdit":
                DiffBox(path: text("file_path").map { LanePaths.relative($0, to: folder) }, lines: multiEdit)
            case "Write":
                DiffBox(path: text("file_path").map { LanePaths.relative($0, to: folder) },
                        lines: LineDiff.lines(old: "", new: LanePaths.scrub(text("content") ?? "", folder: folder)))
            case "Bash":
                CommandBox(command: LanePaths.scrub(text("command") ?? "", folder: folder),
                           purpose: text("description").map(LaneApproval.label), output: output, failed: tool.failed)
            case "TodoWrite":
                TodoList(todos: fields["todos"])
            case "AskUserQuestion":
                AnsweredQuestions(questions: fields["questions"], answers: QuestionAnswers.parse(tool.results.map(\.text).joined(separator: "\n")))
            case "ExitPlanMode":
                LaneMarkdown(source: LanePaths.scrub(text("plan") ?? "", folder: folder), size: Tokens.FontSize.fsMd)
                    .padding(.horizontal, 16).padding(.vertical, 14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
            case "Agent", "Task":
                SubagentWork(tool: tool, lane: lane, folder: folder)
            default:
                if output.isEmpty && tool.running {
                    Text("Working on it\u{2026}").font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.muted)
                } else {
                    OutputBox(text: output, failed: tool.failed)
                }
            }
            if tool.entry.truncated || tool.results.contains(where: \.truncated) {
                HStack(spacing: 8) {
                    ShowAll(entry: tool.entry, lane: lane)
                    ForEach(tool.results.filter(\.truncated)) { ShowAll(entry: $0, lane: lane) }
                }
            }
        }
    }

    private var multiEdit: [DiffLine] {
        guard case .array(let edits)? = fields["edits"] else { return [] }
        var lines: [DiffLine] = []
        for case .object(let edit) in edits {
            let old = { if case .string(let s) = edit["old_string"] { return s }; return "" }()
            let new = { if case .string(let s) = edit["new_string"] { return s }; return "" }()
            if !lines.isEmpty { lines.append(DiffLine(kind: .same, text: "\u{22EF}")) }
            lines += LineDiff.lines(old: LanePaths.scrub(old, folder: folder), new: LanePaths.scrub(new, folder: folder))
        }
        return lines
    }
}

/// Its content at the content's own height, up to `height`; past that it scrolls. (A flexible frame with only a maximum
/// takes all the room it is offered up to that maximum, so the height is measured.)
struct Bounded<Content: View>: View {
    let height: CGFloat
    @ViewBuilder var content: Content
    @State private var measured: CGFloat = 0

    var body: some View {
        ScrollView {
            content
                .fixedSize(horizontal: false, vertical: true)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { measured = $0 }
                .background(NoBounce())
        }
        .scrollDisabled(measured <= height)
        .scrollIndicators(measured > height ? .automatic : .never)
        .frame(height: min(measured, height))
    }
}

/// A diff: the file, then its lines, added in green and removed in red, in the monospaced face.
struct DiffBox: View {
    let path: String?
    let lines: [DiffLine]
    var height: CGFloat = 340
    /// The path wraps instead of being shortened in the middle (an approval shows it whole).
    var wholePath = false

    private static let shown = 400

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let path {
                HStack(spacing: 8) {
                    IconView(name: "file", size: 13).foregroundStyle(Palette.muted)
                    Text(verbatim: LaneApproval.label(path)).font(Fonts.mono(Tokens.FontSize.fsXs)).foregroundStyle(Palette.text2)
                        .lineLimit(wholePath ? nil : 1).truncationMode(.middle)
                        .fixedSize(horizontal: false, vertical: wholePath)
                    Spacer(minLength: 8)
                    let counts = LineDiff.counts(lines)
                    if counts.added > 0 { Text("+\(counts.added)").foregroundStyle(Palette.ok) }
                    if counts.removed > 0 { Text("\u{2212}\(counts.removed)").foregroundStyle(Palette.bad) }
                }
                .font(Fonts.mono(Tokens.FontSize.fsXs))
                .padding(.horizontal, 12).padding(.vertical, wholePath ? 7 : 0).frame(minHeight: 32, maxHeight: wholePath ? nil : 32)
                Rectangle().fill(Palette.line).frame(height: 1)
            }
            Bounded(height: height) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(lines.prefix(Self.shown).enumerated()), id: \.offset) { _, line in
                        DiffRow(line: line)
                    }
                    if lines.count > Self.shown {
                        Text("\(lines.count - Self.shown) more lines")
                            .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                            .padding(.horizontal, 12).padding(.vertical, 6)
                    }
                }
                .padding(.vertical, 6)
                .textSelection(.enabled)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
        .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(DiffBox.words(path: path, lines: lines))
    }

    static func words(path: String?, lines: [DiffLine]) -> String {
        let counts = LineDiff.counts(lines)
        let head = [path, "\(counts.added) lines added, \(counts.removed) removed"].compactMap { $0 }.joined(separator: ": ")
        let body = lines.prefix(60).map { ($0.kind == .added ? "+ " : $0.kind == .removed ? "- " : "  ") + LaneApproval.label($0.text) }
        return ([head] + body).joined(separator: "\n")
    }
}

private struct DiffRow: View {
    let line: DiffLine

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 0) {
            Text(line.kind == .added ? "+" : line.kind == .removed ? "\u{2212}" : " ")
                .foregroundStyle(line.kind == .added ? Palette.ok : line.kind == .removed ? Palette.bad : Palette.faint)
                .frame(width: ChatWidth.diffGutter)
            Text(verbatim: line.text.isEmpty ? " " : LaneApproval.label(line.text))
                .foregroundStyle(line.kind == .same ? Palette.muted : Palette.text)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(Fonts.mono(ChatWidth.diffSize))
        .lineSpacing(3)
        .padding(.trailing, ChatWidth.diffTrailing).padding(.vertical, 1)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint)
    }

    private var tint: Color {
        switch line.kind {
        case .added: Palette.ok.opacity(0.11)
        case .removed: Palette.bad.opacity(0.11)
        case .same: .clear
        }
    }
}

/// A shell call: what it is for, the command after a prompt, then what it printed.
struct CommandBox: View {
    let command: String
    let purpose: String?
    let output: String
    let failed: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let purpose, !purpose.isEmpty {
                Text(verbatim: purpose).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                    .padding(.horizontal, 12).padding(.top, 10)
            }
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("$").foregroundStyle(Palette.muted)
                Text(verbatim: LaneApproval.label(command)).foregroundStyle(Palette.text)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            .font(Fonts.mono(Tokens.FontSize.fsSm))
            .padding(.horizontal, 12).padding(.vertical, 10)
            if !output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Rectangle().fill(Palette.line).frame(height: 1)
                OutputText(text: output, failed: failed)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
        .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
    }
}

/// What a call returned, in the monospaced face, in a box.
struct OutputBox: View {
    let text: String
    let failed: Bool

    var body: some View {
        OutputText(text: text.isEmpty ? "No output." : text, failed: failed)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
            .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
    }
}

private struct OutputText: View {
    let text: String
    let failed: Bool

    private static let limit = 8_000

    var body: some View {
        Bounded(height: 260) {
            Text(verbatim: text.count > Self.limit ? String(text.prefix(Self.limit)) + "\n\u{2026}" : text)
                .font(Fonts.mono(Tokens.FontSize.fsXs))
                .foregroundStyle(failed ? Palette.bad : Palette.text2)
                .lineSpacing(3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12).padding(.vertical, 10)
                .textSelection(.enabled)
        }
    }
}

/// The to-do list a call set: done, under way, still to do.
private struct TodoList: View {
    let todos: SessionAPI.JSONValue?

    private var items: [(text: String, status: String)] {
        guard case .array(let list)? = todos else { return [] }
        return list.compactMap { item in
            guard case .object(let todo) = item, case .string(let content)? = todo["content"] else { return nil }
            let status: String = if case .string(let value)? = todo["status"] { value } else { "pending" }
            return (LaneApproval.label(content), status)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                HStack(alignment: .firstTextBaseline, spacing: 9) {
                    Image(systemName: item.status == "completed" ? "checkmark.circle.fill" : item.status == "in_progress" ? "circle.lefthalf.filled" : "circle")
                        .font(.system(size: 12))
                        .foregroundStyle(item.status == "completed" ? Palette.ok : item.status == "in_progress" ? Palette.warn : Palette.muted)
                        .accessibilityHidden(true)
                    Text(verbatim: item.text)
                        .font(Fonts.sans(Tokens.FontSize.fsMd))
                        .foregroundStyle(item.status == "completed" ? Palette.muted : Palette.text2)
                        .strikethrough(item.status == "completed", color: Palette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }
}

/// The questions a call asked and the answers it got.
private struct AnsweredQuestions: View {
    let questions: SessionAPI.JSONValue?
    let answers: [(question: String, answer: String)]

    private var asked: [String] {
        guard case .array(let list)? = questions else { return [] }
        return list.compactMap { item in
            guard case .object(let question) = item, case .string(let words)? = question["question"] else { return nil }
            return words
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(asked.enumerated()), id: \.offset) { _, question in
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: LaneApproval.label(question))
                        .font(Fonts.sans(Tokens.FontSize.fsMd, weight: 500)).foregroundStyle(Palette.text)
                        .fixedSize(horizontal: false, vertical: true)
                    let answer = answers.first { $0.question == question }?.answer
                    Text(verbatim: answer.map { LaneApproval.label($0) } ?? "Not answered")
                        .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(answer == nil ? Palette.muted : Palette.prose)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }
        }
    }
}

/// A subagent's own work, nested under its call.
private struct SubagentWork: View {
    let tool: LaneConversation.Tool
    let lane: LaneModel
    let folder: String?

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            Capsule().fill(Palette.line).frame(width: 2)
            VStack(alignment: .leading, spacing: 0) {
                if tool.children.isEmpty {
                    Text(tool.running ? "Working on it\u{2026}" : "It said nothing on the way.")
                        .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.muted)
                }
                ForEach(Array(tool.children.enumerated()), id: \.element.id) { index, block in
                    ConversationBlock(block: block, lane: lane, folder: folder, live: false)
                        .padding(.top, index == 0 ? 0 : ConversationTurn.gap(tool.children[index - 1], block))
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }
}

/// Thinking: "Thought for 4 s", which opens to the thought itself.
struct ThinkingLine: View {
    let entry: LaneTranscript.Entry
    let lane: LaneModel
    let folder: String?
    let live: Bool
    @State private var open = false
    @Environment(\.motion) private var motion

    private var title: String {
        if let seconds = lane.thinkingSeconds[entry.id] { return "Thought for \(seconds) s" }
        return live && lane.state == .running ? "Thinking\u{2026}" : "Thought"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button { Motion.perform(.disclosure, motion) { open.toggle() } } label: {
                QuietRow(icon: .symbol("lightbulb"), working: live && lane.state == .running && lane.thinkingSeconds[entry.id] == nil, open: open) {
                    Text(title).foregroundStyle(Palette.muted)
                }
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("lane.item.\(entry.id)")
            .accessibilityLabel(open ? "Thinking \u{2022} \(entry.text)" : "Thinking")
            if open {
                HStack(alignment: .top, spacing: 12) {
                    Capsule().fill(Palette.line).frame(width: 2)
                    Text(verbatim: LanePaths.scrub(entry.text, folder: folder))
                        .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.muted)
                        .lineSpacing(Fonts.lineSpacing(size: Tokens.FontSize.fsMd, multiple: Tokens.LineHeight.lhBody))
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                .fixedSize(horizontal: false, vertical: true)
                .padding(.leading, 7).padding(.vertical, 4)
                ShowAll(entry: entry, lane: lane)
            }
        }
    }
}

/// A run of notes from the Manager's window, using the lane chat disclosure row.
struct ManagerNotesRow: View {
    let message: Cockpit.Message
    let notes: [Cockpit.ManagerChatNote]
    let open: Bool
    let toggle: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button(action: toggle) {
                QuietRow(icon: .symbol("text.alignleft"), open: open) {
                    Text(message.text).foregroundStyle(Palette.muted)
                }
            }
            .buttonStyle(.plain)
            .help(open ? "Hide notes" : "Show notes")
            .accessibilityIdentifier("chat.notes.\(message.id.rawValue)")
            if open {
                let sections = ChatMessageCopy.noteSections(notes)
                ForEach(sections.indices, id: \.self) { index in
                    let section = sections[index]
                    VStack(alignment: .leading, spacing: 3) {
                        Text(verbatim: section.heading)
                            .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted)
                        ForEach(section.lines.indices, id: \.self) { line in
                            Text(verbatim: section.lines[line])
                                .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
                                .fixedSize(horizontal: false, vertical: true)
                                .textSelection(.enabled)
                        }
                    }
                    .padding(.leading, 24)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("chat.note.\(message.id.rawValue).\(index)")
                }
            }
        }
    }
}

/// A note in the conversation: the turn was stopped, the runtime said something, a request ended.
struct NoticeLine: View {
    let entry: LaneTranscript.Entry
    let lane: LaneModel
    let folder: String?
    @State private var open = false

    var body: some View {
        if case .result = entry.kind {
            // A tool's output whose call is not loaded: a quiet line that opens to it, never prose.
            VStack(alignment: .leading, spacing: 4) {
                Button { open.toggle() } label: {
                    QuietRow(icon: .symbol("text.alignleft"), open: open) { Text("Output of an earlier step").foregroundStyle(Palette.muted) }
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Output of an earlier step")
                if open { OutputBox(text: LanePaths.scrub(entry.text, folder: folder), failed: false).padding(.leading, 24) }
            }
            .landmark("lane.item.\(entry.id)", label: entry.text)
        } else {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "info.circle").font(.system(size: 11)).foregroundStyle(Palette.faint).accessibilityHidden(true)
                Text(verbatim: words)
                    .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.vertical, 2)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(entry.text)
            .accessibilityIdentifier(entry.marker ?? "lane.item.\(entry.id)")
        }
    }

    /// The CLI's own notes in words.
    private var words: String {
        let text = LanePaths.scrub(entry.text, folder: folder).trimmingCharacters(in: .whitespacesAndNewlines)
        let who = entry.by.map { " by \(lane.people().inSentence($0))" } ?? ""
        switch text {
        case "[Request interrupted by user]": return "Stopped\(who)."
        case "[Request interrupted by user for tool use]": return "Stopped\(who) while a step waited."
        default: return text
        }
    }
}

/// The conversation was compacted: one quiet line that opens to the summary Claude Code kept.
struct CompactionLine: View {
    let entry: LaneTranscript.Entry
    let lane: LaneModel
    let folder: String?
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button { open.toggle() } label: {
                QuietRow(icon: .symbol("arrow.down.right.and.arrow.up.left"), open: open) {
                    Text("Compacted the conversation").foregroundStyle(Palette.muted)
                }
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("lane.compaction.\(entry.id)")
            .accessibilityLabel(open ? "Compacted \u{2022} \(entry.text)" : "Compacted")
            if open {
                Text(verbatim: LanePaths.scrub(entry.text, folder: folder))
                    .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .padding(.leading, 24)
                ShowAll(entry: entry, lane: lane)
            }
        }
        .landmark("lane.item.\(entry.id)", label: "Compacted")
    }
}
