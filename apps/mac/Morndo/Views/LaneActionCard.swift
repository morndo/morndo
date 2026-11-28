import AppKit
import SwiftUI

struct LaneActionCard: View {
    let lane: LaneModel
    let action: SessionAPI.PendingAction
    @State private var questions = LaneQuestionDraft()
    @State private var editingResponse = false
    @State private var response = ""
    @FocusState private var responseFocused: Bool

    private var request: SessionAPI.PendingAction? { lane.fullRequest(action) }
    private var busy: Bool { lane.answering.contains(action.actionId) || lane.isOffline }
    private var target: String? { request.flatMap { LaneApproval.target(in: $0.input) } }
    private var agent: String? { lane.transcript.agentLabel(for: action) }
    private var title: String {
        switch action.kind {
        case .permission: LaneApproval.label(action.toolName)
        case .question: "Questions"
        case .plan: "Plan approval"
        default: "Request"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                Image(systemName: action.kind == .permission ? "lock.shield" : "bubble.left").foregroundStyle(Palette.warn)
                Text(verbatim: title).font(Fonts.sans(13, weight: 650))
                if let agent { Text(verbatim: "Requested by \(LaneApproval.label(agent))").foregroundStyle(Palette.muted) }
            }
            if request == nil {
                if lane.actionFailures.contains(action.actionId) {
                    Button("Load the full request") { Task { await lane.fetch(action) } }
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                } else {
                    Text("Loading the full request…").foregroundStyle(Palette.muted)
                }
            }
            switch action.kind {
            case .permission: permission
            case .question: questionCard
            case .plan: planCard
            default: Text("This request type requires a newer version of Morndo.").foregroundStyle(Palette.muted)
            }
        }
        .font(Fonts.sans(12))
        .padding(11).frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.raised, in: RoundedRectangle(cornerRadius: 9))
        .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(Palette.rim).allowsHitTesting(false))
        .landmark("lane.card.\(action.actionId)", label: [title, agent, target].compactMap { $0 }.map(LaneApproval.label).joined(separator: " • "))
        .task(id: action) { await lane.fetch(action) }
    }

    private var permission: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let request {
                let raw = LaneApproval.json(request.input)
                ApprovalInput(text: raw)
                    .frame(height: raw.count > 230 ? 86 : 48)
                    .background(Palette.frame, in: RoundedRectangle(cornerRadius: 6))
                if let description = request.description, description != target {
                    Text(verbatim: "Description: \(LaneApproval.label(description))")
                        .foregroundStyle(Palette.muted).lineLimit(2)
                }
            }
            if let grant = LaneGrant.explain(request?.suggestions), request?.suppressAlwaysAllow != true {
                Text(verbatim: grant)
                    .foregroundStyle(Palette.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("lane.action.grant")
            }
            HStack {
                Button("Deny") { edit() }
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                    .modifier(DefaultApprovalButton(enabled: action.defaultToNo == true && !editingResponse))
                    .disabled(busy).accessibilityIdentifier("lane.action.deny")
                Spacer()
                if request?.suggestions?.contains(where: { $0 != nil }) == true && request?.suppressAlwaysAllow != true {
                    Button("Always allow") { Task { await lane.approve(action, remember: true) } }
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                        .disabled(busy || request == nil)
                        .accessibilityIdentifier("lane.action.alwaysAllow")
                }
                Button("Allow") { Task { await lane.approve(action) } }
                    .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                    .disabled(busy || request == nil).accessibilityIdentifier("lane.action.allow")
            }
            if editingResponse {
                responseField("Why are you denying this?", id: "lane.action.denyMessage",
                              button: "Send denial", buttonID: "lane.action.denySend") {
                    await lane.answerAction(action, .deny(.init(message: response)))
                }
            }
        }
    }

    private var questionCard: some View {
        let pending = request?.questions ?? []
        return VStack(alignment: .leading, spacing: 7) {
            ForEach(Array(pending.enumerated()), id: \.offset) { index, question in
                VStack(alignment: .leading, spacing: 5) {
                    let title = LaneApproval.label(question.question)
                    Text(verbatim: title).fontWeight(.semibold).landmark("lane.question.\(index)", label: title)
                    if let options = question.options, !options.isEmpty {
                        HStack(spacing: 6) {
                            ForEach(Array(options.enumerated()), id: \.offset) { choice, option in
                                let selected = questions.selections[index, default: []].contains(choice)
                                Button {
                                    questions.toggle(choice, at: index, multiple: question.multiSelect == true)
                                } label: {
                                    Label(LaneApproval.label(option.label), systemImage: selected ? "checkmark.circle.fill" : "circle")
                                }
                                .buttonStyle(PillButtonStyle(kind: selected ? .ink : .quiet, small: true))
                                .help(option.description.map(LaneApproval.label) ?? LaneApproval.label(option.label))
                                .accessibilityIdentifier("lane.question.\(index).option.\(choice)")
                            }
                        }
                    }
                    TextField("Other", text: Binding(get: { questions.other[index, default: ""] },
                                                    set: { questions.other[index] = $0 }))
                        .textFieldStyle(.roundedBorder)
                        .accessibilityIdentifier("lane.question.\(index).other")
                }
            }
            HStack {
                Spacer()
                Button("Submit") {
                    guard let answers = questions.answers(for: pending) else { return }
                    Task { await lane.answerAction(action, .answers(.init(answers: answers))) }
                }
                .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                .disabled(busy || questions.answers(for: pending) == nil)
                .accessibilityIdentifier("lane.action.submit")
            }
        }
    }

    private var planCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let plan = request?.plan {
                let source = ApprovalText.plain(plan.components(separatedBy: "\n").map(LaneApproval.label).joined(separator: "\n"))
                ViewThatFits(in: .vertical) {
                    Text(verbatim: source).frame(maxWidth: .infinity, alignment: .leading)
                    ScrollView {
                        Text(verbatim: source).frame(maxWidth: .infinity, alignment: .leading).background(NoBounce())
                    }
                }
                .frame(maxHeight: 150)
                .landmark("lane.plan", label: source)
            }
            HStack {
                Button("Reject") { edit() }
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                    .disabled(busy).accessibilityIdentifier("lane.action.rejectPlan")
                Spacer()
                Button("Approve") { Task { await lane.approve(action) } }
                    .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                    .disabled(busy || request == nil || request?.plan == nil)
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
        HStack {
            TextField(placeholder, text: $response)
                .accessibilityIdentifier(id)
                .textFieldStyle(.roundedBorder)
                .focused($responseFocused)
            Button(button) { Task { await send() } }
                .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                .disabled(busy || response.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier(buttonID)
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
        return style
    }

    static func makeScrollView() -> NSScrollView {
        let editor = NSTextView()
        configure(editor)
        editor.setAccessibilityLabel("Whole tool input")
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
        editor.font = .monospacedSystemFont(ofSize: 11, weight: .regular)
        editor.textColor = NSColor(Palette.text)
        editor.textContainerInset = NSSize(width: 6, height: 4)
        editor.isVerticallyResizable = true
        editor.isHorizontallyResizable = false
        editor.autoresizingMask = [.width]
        editor.minSize = .zero
        editor.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        editor.textContainer?.widthTracksTextView = true
        editor.textContainer?.lineBreakMode = .byCharWrapping
        editor.textContainer?.lineFragmentPadding = 2
        editor.defaultParagraphStyle = paragraph
        fit(editor)
    }

    static func show(_ text: String, in editor: NSTextView) {
        fit(editor)
        let font = editor.font ?? .monospacedSystemFont(ofSize: 11, weight: .regular)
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
