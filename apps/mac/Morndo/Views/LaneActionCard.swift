import AppKit
import SwiftUI

/// A request the agent waits on (look slice, LD2): a readable preview (the diff of an edit, the command of a shell call,
/// the plan, the questions; never raw JSON), then the decide bar's rounded bar with one sentence and the answers: Deny,
/// Always allow with what it grants, and Allow as the bright button.
struct LaneActionCard: View {
    let lane: LaneModel
    let action: SessionAPI.PendingAction
    /// The lane's agent, who asks unless a subagent does.
    var agent = "Claude"
    @State private var questions = LaneQuestionDraft()
    @State private var editingResponse = false
    @State private var response = ""
    @FocusState private var responseFocused: Bool

    private var request: SessionAPI.PendingAction? { lane.fullRequest(action) }
    private var busy: Bool { lane.answering.contains(action.actionId) || lane.isOffline }
    private var target: String? { request.flatMap { LaneApproval.target(in: $0.input) }.map { LanePaths.relative($0, to: lane.folder) } }
    private var subagent: String? { lane.transcript.agentLabel(for: action) }
    private var who: String { subagent.map { "The subagent \u{201C}\(LaneApproval.label($0))\u{201D}" } ?? agent }

    private var fields: [String: SessionAPI.JSONValue] {
        if let request, case .object(let object) = request.input { return object }
        return [:]
    }

    private func text(_ key: String) -> String? {
        if case .string(let value) = fields[key] { return value }
        return nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if request == nil {
                if lane.actionFailures.contains(action.actionId) {
                    Button("Load the full request") { Task { await lane.fetch(action) } }
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                } else {
                    Text("Loading the full request\u{2026}").font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.muted)
                }
            }
            switch action.kind {
            case .permission: permission
            case .question: questionCard
            case .plan: planCard
            default:
                DecideBar(sentence: "\(who) asks for something this version of Morndo cannot show. Update Morndo to answer it.") { EmptyView() }
            }
        }
        .font(Fonts.sans(Tokens.FontSize.fsUi))
        .frame(maxWidth: .infinity, alignment: .leading)
        .landmark("lane.card.\(action.actionId)", label: label)
        .task(id: action) { await lane.fetch(action) }
    }

    /// For VoiceOver and the tests: the tool, who asks, what it touches, and the sentence.
    private var label: String {
        let title: String = switch action.kind {
        case .permission: LaneApproval.label(action.toolName)
        case .question: "Questions"
        case .plan: "Plan approval"
        default: "Request"
        }
        return ([title, subagent, target].compactMap { $0 }.map(LaneApproval.label) + [sentence]).joined(separator: " \u{2022} ")
    }

    // MARK: Permission

    private var sentence: String {
        switch action.kind {
        case .question:
            let count = request?.questions?.count ?? 0
            return count > 1 ? "\(who) has \(count) questions before going on." : "\(who) has a question before going on."
        case .plan: return "\(who) has a plan. Approve it to start, or send it back with what to change."
        case .permission: break
        default: return "\(who) asks for something."
        }
        let path = (text("file_path") ?? text("notebook_path") ?? text("path")).map { LaneApproval.label(LanePaths.relative($0, to: lane.folder)) }
        switch action.toolName {
        case "Edit", "MultiEdit", "NotebookEdit": return "\(who) wants to edit \(path ?? "a file")."
        case "Write": return "\(who) wants to write \(path ?? "a file")."
        case "Bash": return "\(who) wants to run this command."
        case "Read": return "\(who) wants to read \(path ?? "a file")."
        case "Glob", "Grep", "LS": return "\(who) wants to look through \(path ?? "the lane's folder")."
        case "WebFetch": return "\(who) wants to open \(text("url").map(ToolWords.site) ?? "a web page")."
        case "WebSearch": return "\(who) wants to search the web\(text("query").map { " for \u{201C}\(ToolWords.oneLine($0, limit: 60))\u{201D}" } ?? "")."
        default: return "\(who) wants to use \(LaneApproval.label(action.toolName))\(target.map { " on \(LaneApproval.label($0))" } ?? "")."
        }
    }

    private var alwaysAllow: Bool {
        request?.suggestions?.contains(where: { $0 != nil }) == true && request?.suppressAlwaysAllow != true
    }

    private var permission: some View {
        VStack(alignment: .leading, spacing: 10) {
            if request != nil { permissionPreview }
            DecideBar(sentence: sentence) {
                Button("Deny") { edit() }
                    .buttonStyle(BarButtonStyle(kind: .quiet))
                    .modifier(DefaultApprovalButton(enabled: action.defaultToNo == true && !editingResponse))
                    .disabled(busy).accessibilityIdentifier("lane.action.deny")
                if alwaysAllow {
                    Button(LaneGrant.short(request?.suggestions).map { "Always allow \($0)" } ?? "Always allow") {
                        Task { await lane.approve(action, remember: true) }
                    }
                    .buttonStyle(BarButtonStyle(kind: .quiet))
                    .help(LaneGrant.explain(request?.suggestions) ?? "")
                    .disabled(busy || request == nil)
                    .accessibilityIdentifier("lane.action.alwaysAllow")
                }
                Button { Task { await lane.approve(action) } } label: {
                    HStack(spacing: 7) { IconView(name: "check"); Text("Allow") }
                }
                .buttonStyle(BarButtonStyle(kind: .ink))
                .disabled(busy || request == nil)
                .accessibilityLabel("Allow")
                .accessibilityIdentifier("lane.action.allow")
            }
            if editingResponse {
                responseField("Why not? Claude reads this and tries another way.", id: "lane.action.denyMessage",
                              button: "Send denial", buttonID: "lane.action.denySend") {
                    await lane.answerAction(action, .deny(.init(message: response)))
                }
            }
            footnotes
        }
    }

    @ViewBuilder private var permissionPreview: some View {
        let folder = lane.folder
        switch action.toolName {
        case "Edit":
            DiffBox(path: text("file_path").map { LanePaths.relative($0, to: folder) },
                    lines: LineDiff.lines(old: LanePaths.scrub(text("old_string") ?? "", folder: folder),
                                          new: LanePaths.scrub(text("new_string") ?? "", folder: folder)),
                    height: 220)
        case "MultiEdit":
            DiffBox(path: text("file_path").map { LanePaths.relative($0, to: folder) }, lines: multiEdit, height: 220)
        case "Write":
            DiffBox(path: text("file_path").map { LanePaths.relative($0, to: folder) },
                    lines: LineDiff.lines(old: "", new: LanePaths.scrub(String((text("content") ?? "").prefix(200_000)), folder: folder)),
                    height: 220)
        case "Bash":
            CommandPreview(command: LanePaths.scrub(text("command") ?? "", folder: folder), purpose: purpose)
        case "Read", "Glob", "Grep", "LS", "WebFetch", "WebSearch":
            EmptyView()
        default:
            InputPreview(fields: fields, folder: folder)
        }
    }

    /// What the call is for, when that says more than its target.
    private var purpose: String? {
        guard let description = request?.description, description != target else { return nil }
        return LaneApproval.label(description)
    }

    private var multiEdit: [DiffLine] {
        guard case .array(let edits)? = fields["edits"] else { return [] }
        var lines: [DiffLine] = []
        for case .object(let edit) in edits {
            let old = { if case .string(let s) = edit["old_string"] { return s }; return "" }()
            let new = { if case .string(let s) = edit["new_string"] { return s }; return "" }()
            if !lines.isEmpty { lines.append(DiffLine(kind: .same, text: "\u{22EF}")) }
            lines += LineDiff.lines(old: LanePaths.scrub(old, folder: lane.folder), new: LanePaths.scrub(new, folder: lane.folder))
        }
        return lines
    }

    /// What Always allow would store, and why Claude Code asks, in quiet words under the bar.
    @ViewBuilder private var footnotes: some View {
        let grant = alwaysAllow ? LaneGrant.explain(request?.suggestions) : nil
        let reason = request?.reason.map(LaneApproval.label).flatMap { $0.isEmpty ? nil : $0 }
        if grant != nil || reason != nil {
            VStack(alignment: .leading, spacing: 3) {
                if let reason {
                    Text(verbatim: "Why it asks: \(reason)")
                }
                if let grant {
                    Text(verbatim: grant).accessibilityIdentifier("lane.action.grant")
                }
            }
            .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 14)
        }
    }

    // MARK: Questions

    private var questionCard: some View {
        let pending = request?.questions ?? []
        return VStack(alignment: .leading, spacing: 10) {
            if !pending.isEmpty {
                VStack(alignment: .leading, spacing: 16) {
                    ForEach(Array(pending.enumerated()), id: \.offset) { index, question in
                        questionView(question, index: index)
                    }
                }
                .padding(.horizontal, 18).padding(.vertical, 16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
            }
            DecideBar(sentence: sentence) {
                Button {
                    guard let answers = questions.answers(for: pending) else { return }
                    Task { await lane.answerAction(action, .answers(.init(answers: answers))) }
                } label: {
                    HStack(spacing: 7) { IconView(name: "check"); Text(pending.count > 1 ? "Send answers" : "Send answer") }
                }
                .buttonStyle(BarButtonStyle(kind: .ink))
                .disabled(busy || questions.answers(for: pending) == nil)
                .accessibilityLabel(pending.count > 1 ? "Send answers" : "Send answer")
                .accessibilityIdentifier("lane.action.submit")
            }
        }
    }

    private func questionView(_ question: SessionAPI.Question, index: Int) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            let title = LaneApproval.label(question.question)
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                if let header = question.header, !header.isEmpty {
                    Text(verbatim: LaneApproval.label(header))
                        .font(Fonts.sans(Tokens.FontSize.fs2xs, weight: 600)).foregroundStyle(Palette.text2)
                        .padding(.horizontal, 7).frame(height: 18)
                        .background(Capsule().fill(Palette.fill))
                }
                Text(verbatim: title)
                    .font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600)).foregroundStyle(Palette.text)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .landmark("lane.question.\(index)", label: title)
            if let options = question.options, !options.isEmpty {
                FlowLayout(spacing: 6) {
                    ForEach(Array(options.enumerated()), id: \.offset) { choice, option in
                        let selected = questions.selections[index, default: []].contains(choice)
                        Button {
                            questions.toggle(choice, at: index, multiple: question.multiSelect == true)
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: selected ? (question.multiSelect == true ? "checkmark.square.fill" : "checkmark.circle.fill")
                                                           : (question.multiSelect == true ? "square" : "circle"))
                                    .font(.system(size: 12)).accessibilityHidden(true)
                                Text(verbatim: LaneApproval.label(option.label))
                            }
                        }
                        .buttonStyle(PillButtonStyle(kind: selected ? .ink : .quiet, small: true))
                        .help(option.description.map(LaneApproval.label) ?? LaneApproval.label(option.label))
                        .accessibilityLabel(LaneApproval.label(option.label))
                        .accessibilityValue(selected ? "chosen" : "")
                        .accessibilityIdentifier("lane.question.\(index).option.\(choice)")
                    }
                }
            }
            TextField(question.options?.isEmpty == false ? "Or say something else" : "Your answer",
                      text: Binding(get: { questions.other[index, default: ""] }, set: { questions.other[index] = $0 }))
                .textFieldStyle(.plain)
                .font(Fonts.sans(Tokens.FontSize.fsMd))
                .padding(.horizontal, 10).frame(height: 30)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(Palette.field))
                .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).stroke(Palette.rim, lineWidth: 1).allowsHitTesting(false))
                .accessibilityIdentifier("lane.question.\(index).other")
        }
    }

    // MARK: Plan

    private var planCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let plan = request?.plan {
                let source = LanePaths.scrub(ApprovalText.plain(plan.components(separatedBy: "\n").map(LaneApproval.label).joined(separator: "\n")), folder: lane.folder)
                Bounded(height: 240) {
                    LaneMarkdown(source: source, size: Tokens.FontSize.fsMd)
                        .padding(.horizontal, 18).padding(.vertical, 14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
                .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
                .landmark("lane.plan", label: source)
            }
            DecideBar(sentence: sentence) {
                Button("Send back") { edit() }
                    .buttonStyle(BarButtonStyle(kind: .quiet))
                    .disabled(busy).accessibilityIdentifier("lane.action.rejectPlan")
                Button { Task { await lane.approve(action) } } label: {
                    HStack(spacing: 7) { IconView(name: "check"); Text("Approve plan") }
                }
                .buttonStyle(BarButtonStyle(kind: .ink))
                .disabled(busy || request == nil || request?.plan == nil)
                .accessibilityLabel("Approve plan")
                .accessibilityIdentifier("lane.action.approvePlan")
            }
            if editingResponse {
                responseField("What should change?", id: "lane.action.feedback", button: "Send feedback",
                              buttonID: "lane.action.sendFeedback") {
                    await lane.answerAction(action, .rejectPlan(.init(feedback: response)))
                }
            }
        }
    }

    private func edit() {
        editingResponse = true
        responseFocused = true
    }

    private func responseField(_ placeholder: String, id: String, button: String, buttonID: String,
                               send: @escaping @MainActor () async -> Void) -> some View {
        HStack(spacing: 8) {
            TextField(placeholder, text: $response)
                .textFieldStyle(.plain)
                .font(Fonts.sans(Tokens.FontSize.fsMd))
                .focused($responseFocused)
                .onSubmit { if !response.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { Task { await send() } } }
                .accessibilityIdentifier(id)
            Button(button) { Task { await send() } }
                .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                .disabled(busy || response.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier(buttonID)
        }
        .padding(.leading, 14).padding(.trailing, 6).frame(height: 40)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).fill(Palette.field))
        .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).stroke(Palette.edge, lineWidth: 1).allowsHitTesting(false))
    }
}

/// The decide bar (`.decidebar`): one sentence, then the answers, in a rounded bar that floats over the page. When the
/// sentence and the buttons do not fit on one row, the sentence takes its own row and the buttons go under it.
struct DecideBar<Buttons: View>: View {
    let sentence: String
    @ViewBuilder var buttons: Buttons

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 16) {
                words.frame(maxWidth: .infinity, alignment: .leading)
                HStack(spacing: 8) { buttons }.fixedSize()
            }
            VStack(alignment: .leading, spacing: 10) {
                words.padding(.top, 4)
                HStack(spacing: 8) {
                    Spacer(minLength: 0)
                    buttons
                }
            }
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 29).fill(Palette.field.opacity(0.94)).allowsHitTesting(false))
        .overlay(RoundedRectangle(cornerRadius: 29).stroke(Palette.rim, lineWidth: 1).allowsHitTesting(false))
        .shadow(color: .black.opacity(0.5), radius: 22, y: 14)
    }

    private var words: some View {
        Text(verbatim: sentence)
            .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.leading, 10)
    }
}

/// The decide bar's buttons: 38 points high, a pill; quiet or the bright one.
struct BarButtonStyle: ButtonStyle {
    var kind: PillButtonStyle.Kind = .quiet
    @Environment(\.isEnabled) private var enabled
    @Environment(\.motion) private var motion

    func makeBody(configuration: Configuration) -> some View {
        HoverReader { hovering in
            configuration.label
                .font(Fonts.sans(Tokens.FontSize.fsUi, weight: kind == .ink ? 600 : 500))
                .foregroundStyle(kind == .ink ? Palette.inkFg : Palette.text)
                .lineLimit(1)
                .padding(.horizontal, 17)
                .frame(height: Tokens.Size.hCtlL)
                .background(Capsule().fill(fill(hovering: hovering, pressed: configuration.isPressed)))
                .opacity(enabled ? 1 : 0.45)
                .motionPress(configuration.isPressed)
                .contentShape(Capsule())
        }
    }

    private func fill(hovering: Bool, pressed: Bool) -> Color {
        let tinted = pressed && Motion.plan(.press, motion).pressTint
        return switch kind {
        case .ink: tinted ? Palette.inkPressed : (hovering ? Palette.inkHover : Palette.ink)
        case .quiet: tinted ? Palette.fillPressed : (hovering ? Palette.fillHover : Palette.fill)
        }
    }
}

/// A shell call waiting for an answer: what it is for, then the whole command, wrapped, in the monospaced face.
private struct CommandPreview: View {
    let command: String
    let purpose: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let purpose { Text(verbatim: purpose).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted) }
            HStack(alignment: .top, spacing: 8) {
                Text("$").font(Fonts.mono(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted).padding(.top, 4)
                ApprovalInput(text: LaneApproval.label(command))
                    .frame(height: Self.height(for: command))
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
    }

    /// Enough lines for the command, up to eight (it scrolls past that).
    static func height(for command: String) -> CGFloat {
        let lines = command.components(separatedBy: "\n").reduce(0) { $0 + max(1, Int(ceil(Double($1.count) / 92))) }
        return CGFloat(min(8, max(1, lines))) * 17 + 10
    }
}

/// Another tool's input as readable lines, "name: value", never JSON.
private struct InputPreview: View {
    let fields: [String: SessionAPI.JSONValue]
    let folder: String?

    var body: some View {
        if !fields.isEmpty {
            Bounded(height: 200) {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(fields.keys.sorted(), id: \.self) { key in
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Text(verbatim: LaneApproval.label(key.replacingOccurrences(of: "_", with: " ")))
                                .font(Fonts.sans(Tokens.FontSize.fsXs, weight: 500)).foregroundStyle(Palette.muted)
                                .frame(width: 110, alignment: .leading)
                            Text(verbatim: value(fields[key]))
                                .font(Fonts.mono(Tokens.FontSize.fsXs)).foregroundStyle(Palette.text2)
                                .fixedSize(horizontal: false, vertical: true)
                                .textSelection(.enabled)
                        }
                    }
                }
                .padding(.horizontal, 14).padding(.vertical, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
            .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
        }
    }

    private func value(_ value: SessionAPI.JSONValue?) -> String {
        switch value {
        case .string(let text)?: return LaneApproval.label(LanePaths.scrub(String(text.prefix(4_000)), folder: folder))
        case .bool(let flag)?: return flag ? "yes" : "no"
        case .integer(let number)?: return String(number)
        case .unsigned(let number)?: return String(number)
        case .number(let number)?: return String(number)
        case .array(let items)?: return items.map { self.value($0) }.joined(separator: ", ")
        case .object(let object)?: return object.keys.sorted().map { "\($0): \(self.value(object[$0]))" }.joined(separator: "; ")
        case .null?, nil: return "none"
        }
    }
}

private struct DefaultApprovalButton: ViewModifier {
    let enabled: Bool
    func body(content: Content) -> some View {
        if enabled { content.keyboardShortcut(.defaultAction) }
        else { content }
    }
}

@MainActor
enum RequestText {
    static var paragraph: NSParagraphStyle {
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byCharWrapping
        style.lineSpacing = 3
        return style
    }

    static func makeScrollView() -> NSScrollView {
        let editor = NSTextView()
        configure(editor)
        editor.setAccessibilityLabel("The whole command")
        let scroll = NSScrollView()
        scroll.hasVerticalScroller = true
        scroll.hasHorizontalScroller = false
        scroll.autohidesScrollers = true
        scroll.drawsBackground = false
        scroll.documentView = editor
        return scroll
    }

    static func configure(_ editor: NSTextView) {
        editor.isEditable = false
        editor.isSelectable = true
        editor.isRichText = false
        editor.drawsBackground = false
        editor.font = .monospacedSystemFont(ofSize: 12.5, weight: .regular)
        editor.textColor = NSColor(Palette.text)
        editor.textContainerInset = NSSize(width: 0, height: 3)
        editor.isVerticallyResizable = true
        editor.isHorizontallyResizable = false
        editor.autoresizingMask = [.width]
        editor.minSize = .zero
        editor.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        editor.textContainer?.widthTracksTextView = true
        editor.textContainer?.lineBreakMode = .byCharWrapping
        editor.textContainer?.lineFragmentPadding = 0
        editor.defaultParagraphStyle = paragraph
        fit(editor)
    }

    static func show(_ text: String, in editor: NSTextView) {
        fit(editor)
        let font = editor.font ?? .monospacedSystemFont(ofSize: 12.5, weight: .regular)
        let color = editor.textColor ?? NSColor.labelColor
        editor.textStorage?.setAttributedString(NSAttributedString(string: text, attributes: [
            .font: font,
            .foregroundColor: color,
            .paragraphStyle: paragraph,
        ]))
    }

    static func fit(_ editor: NSTextView) {
        let scrolled = editor.enclosingScrollView?.contentSize.width ?? 0
        let width = scrolled > 1 ? scrolled : editor.frame.width
        guard width > 1 else { return }
        if abs(editor.frame.width - width) > 0.5 { editor.frame.size.width = width }
        editor.textContainer?.containerSize = NSSize(width: width, height: CGFloat.greatestFiniteMagnitude)
    }
}

/// The whole of a command, selectable, wrapped at any character so nothing hides past the edge.
private struct ApprovalInput: NSViewRepresentable {
    let text: String

    func makeNSView(context: Context) -> NSScrollView {
        RequestText.makeScrollView()
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let editor = scroll.documentView as? NSTextView else { return }
        RequestText.fit(editor)
        guard editor.string != text else { return }
        RequestText.show(text, in: editor)
        editor.scrollToBeginningOfDocument(nil)
    }
}
