import AppKit
import SwiftUI

struct NewLaneSheet: View {
    let model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var topic: Cockpit.TopicId?
    @State private var engine: Cockpit.SessionEngine = .claude
    @State private var filing = false
    @State private var failure: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("New lane").font(Fonts.sans(23, weight: 650))
            LaneTaskField(text: $text)
                .frame(height: 88)
                .background(Palette.frame, in: RoundedRectangle(cornerRadius: 6))
            Picker("Topic", selection: $topic) {
                Text("Choose automatically").tag(nil as Cockpit.TopicId?)
                ForEach(model.sidebar.view?.groups ?? [], id: \.id) { group in
                    Text(group.name).tag(Optional(group.id))
                }
            }
            .pickerStyle(.menu)
            .accessibilityIdentifier("newLane.topic")
            Picker("Engine", selection: $engine) {
                Text("Claude Code").tag(Cockpit.SessionEngine.claude)
                Text("Terminal").tag(Cockpit.SessionEngine.pty)
            }
            .pickerStyle(.menu)
            .accessibilityIdentifier("newLane.engine")
            if let failure { Text(verbatim: failure).foregroundStyle(Palette.bad) }
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button(filing ? "Starting…" : "Start") { Task { await start() } }
                    .buttonStyle(PillButtonStyle(kind: .ink))
                    .disabled(filing || text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("newLane.start")
            }
        }
        .padding(24).frame(width: 460)
        .background(Palette.raised)
        .landmark("newLane.sheet", label: "New lane")
        .onAppear {
            text = model.newLaneText
            if case .topic(let active) = model.page { topic = active }
        }
    }

    private func start() async {
        guard !filing else { return }
        filing = true
        defer { filing = false }
        do {
            try await model.fileLane(text: text.trimmingCharacters(in: .whitespacesAndNewlines), topic: topic, engine: engine)
            dismiss()
        } catch {
            failure = (error as? HubFailure)?.words(record: "lane") ?? "The lane could not be started."
        }
    }
}

private struct LaneTaskField: NSViewRepresentable {
    @Binding var text: String

    func makeNSView(context: Context) -> NSScrollView {
        let editor = TaskEditor()
        editor.delegate = context.coordinator
        editor.isRichText = false
        editor.drawsBackground = false
        editor.font = .systemFont(ofSize: 13)
        editor.textColor = NSColor(Palette.text)
        editor.insertionPointColor = NSColor(Palette.text)
        editor.isAutomaticQuoteSubstitutionEnabled = false
        editor.isAutomaticDashSubstitutionEnabled = false
        editor.isAutomaticTextReplacementEnabled = false
        editor.isAutomaticSpellingCorrectionEnabled = false
        editor.isHorizontallyResizable = false
        editor.isVerticallyResizable = true
        editor.autoresizingMask = [.width]
        editor.textContainer?.widthTracksTextView = true
        editor.textContainerInset = NSSize(width: 4, height: 6)
        editor.setAccessibilityIdentifier("newLane.text")
        editor.setAccessibilityLabel("What should this lane do?")
        let scroll = NSScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.documentView = editor
        return scroll
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        context.coordinator.parent = self
        guard let editor = scroll.documentView as? TaskEditor else { return }
        if editor.string != text { editor.string = text }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: LaneTaskField
        init(_ parent: LaneTaskField) { self.parent = parent }

        func textDidChange(_ notification: Notification) {
            guard let editor = notification.object as? NSTextView else { return }
            parent.text = editor.string
            editor.needsDisplay = true
        }
    }
}

private final class TaskEditor: NSTextView {
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard window != nil else { return }
        FirstResponder.claim(self)
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        guard string.isEmpty, let font else { return }
        let attributes: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: NSColor.placeholderTextColor,
        ]
        let origin = NSPoint(x: textContainerInset.width + (textContainer?.lineFragmentPadding ?? 0), y: textContainerInset.height)
        "What should this lane do?".draw(at: origin, withAttributes: attributes)
    }
}
