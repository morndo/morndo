import AppKit
import SwiftUI

/// The composer, as the mock-up draws it (`.composer`; look slice, LD2): a field of its own in the field colour with
/// 16-point corners, the words on top and a row of tools under them: a plus, the engine with its chevron, and a round
/// button that sends, or stops the turn while one runs and there is nothing to send. The brief and the chat (a thread's,
/// or a coding-agent lane's conversation) use it; the chat's is the small one (`.composer.s`).
struct ComposerFrame<Field: View, Engine: View>: View {
    enum Size { case regular, small }

    var size: Size = .regular
    var focused = false
    /// The brief's and the Manager's composer (`.dock .composer`): in a colour theme its border takes a little of the accent.
    var dock = false
    /// The plus's words; without them it is a round plus (`.addf.icon`), or with `plainAdd` the plus alone (`.ib`).
    var addWords: String?
    var plainAdd = false
    var addID: String
    var onAddLink: (String) -> Void
    var button: ComposerButton
    var sendID: String
    var stopID: String
    var onSend: () -> Void
    var onStop: () -> Void = {}
    @ViewBuilder var field: Field
    @ViewBuilder var engine: Engine

    private var padding: CGFloat { size == .small ? 6 : Tokens.Space.sp2 }

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp1) {
            field
                .padding(.horizontal, Tokens.Space.sp2)
                .frame(maxWidth: .infinity, minHeight: size == .small ? 34 : 40, alignment: .leading)
            HStack(spacing: Tokens.Space.sp1) {
                AddLinkButton(words: addWords, plain: plainAdd, id: addID, onAdd: onAddLink)
                Spacer(minLength: 0)
                engine
                RoundSendButton(state: button, diameter: size == .small ? Tokens.Size.hCtlS : Tokens.Size.hCtl,
                                sendID: sendID, stopID: stopID, onSend: onSend, onStop: onStop)
            }
        }
        .padding(padding)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).fill(Palette.field))
        .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).stroke(border, lineWidth: 1).allowsHitTesting(false))
    }

    /// The border: the edge while the field has the keyboard, else the rim; a dock in a colour theme has the accent at 26% over
    /// the line (`color-mix(in srgb, var(--accent) 26%, var(--line-2))`).
    private var border: Color {
        if focused { return Palette.edge }
        guard dock, let accent = ThemeState.shared.colors.accent else { return Palette.rim }
        return Color(RGBA.mix(ThemeState.shared.colors.line2, accent, 0.26))
    }
}

/// The round button at the composer's end: an arrow that is grey until there is something to send, or, while a turn
/// runs and the field is empty, Stop (as the chat apps do).
struct RoundSendButton: View {
    let state: ComposerButton
    var diameter: CGFloat = Tokens.Size.hCtl
    let sendID: String
    let stopID: String
    let onSend: () -> Void
    let onStop: () -> Void

    var body: some View {
        switch state {
        case .send(let enabled):
            Button(action: onSend) {
                IconView(name: "up", size: diameter > 30 ? 18 : 16)
                    .foregroundStyle(enabled ? Palette.inkFg : Palette.muted)
                    .frame(width: diameter, height: diameter)
                    .background(Circle().fill(enabled ? Palette.ink : Palette.fillHover))
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .disabled(!enabled)
            .accessibilityLabel("Send")
            .accessibilityIdentifier(sendID)
            .help("Send (Return)")
        case .stop(let enabled):
            Button(action: onStop) {
                RoundedRectangle(cornerRadius: 2.5)
                    .fill(Palette.inkFg)
                    .frame(width: diameter * 0.32, height: diameter * 0.32)
                    .frame(width: diameter, height: diameter)
                    .background(Circle().fill(Palette.ink))
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .disabled(!enabled)
            .accessibilityLabel("Stop")
            .accessibilityIdentifier(stopID)
            .help("Stop the turn (\u{2318}.)")
        }
    }
}

/// The plus under the words: adds a link to the message. With words it is the brief's pill ("Add files or links").
struct AddLinkButton: View {
    let words: String?
    /// The plus alone in a 30-point square (`.ib`: the Manager's composer), no outline, the quiet grey until hovered.
    var plain = false
    let id: String
    let onAdd: (String) -> Void
    @State private var open = false
    @State private var link = ""

    var body: some View {
        Button { open.toggle() } label: {
            HoverReader { hovering in
                if plain {
                    IconView(name: "plus", size: 18)
                        .foregroundStyle(hovering ? Palette.text : Palette.muted)
                        .frame(width: 30, height: 30)
                        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(hovering ? Palette.fill : .clear))
                        .contentShape(RoundedRectangle(cornerRadius: Tokens.Radius.rSm))
                } else {
                    HStack(spacing: 6) {
                        IconView(name: "plus", size: 13)
                        if let words { Text(words).font(Fonts.sans(Tokens.FontSize.fsSm)) }
                    }
                    .foregroundStyle(hovering ? Palette.text : Palette.text2)
                    .padding(.leading, words == nil ? 0 : 9).padding(.trailing, words == nil ? 0 : 12)
                    .frame(width: words == nil ? Tokens.Size.hCtlS : nil, height: Tokens.Size.hCtlS)
                    .background(Capsule().fill(hovering ? Palette.fillHover : .clear))
                    .overlay(Capsule().stroke(Palette.edge, lineWidth: 1).allowsHitTesting(false))
                    .contentShape(Capsule())
                }
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(words ?? "Add a link")
        .accessibilityIdentifier(id)
        .help("Add a link to the message")
        .blocksIdleUpdate(open)
        // Dismissing the popover keeps the link for the next time it opens.
        .blocksIdleUpdate(!link.isEmpty, reason: .unsentInput)
        .popover(isPresented: $open, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: 10) {
                Text("Add a link").font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600)).foregroundStyle(Palette.text)
                TextField("https://", text: $link)
                    .textFieldStyle(.roundedBorder)
                    .frame(width: 280)
                    .onSubmit(add)
                    .accessibilityIdentifier("\(id).field")
                HStack {
                    Text("It goes with the message, on a line of its own.")
                        .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                    Spacer(minLength: 8)
                    Button("Add", action: add)
                        .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                        .disabled(ComposerLink.valid(link) == nil)
                        .accessibilityIdentifier("\(id).add")
                }
            }
            .padding(14)
        }
    }

    private func add() {
        guard let url = ComposerLink.valid(link) else { return }
        onAdd(url)
        link = ""
        open = false
    }
}

/// The engine and its chevron, as a menu (`.model`).
struct EngineButton<Items: View>: View {
    let name: String
    var small = false
    let id: String
    @ViewBuilder var items: Items

    var body: some View {
        Menu {
            items
        } label: {
            HStack(spacing: 5) {
                Text(name).font(Fonts.sans(small ? Tokens.FontSize.fsSm : Tokens.FontSize.fsUi, weight: 500))
                IconView(name: "down", size: 11)
            }
            .foregroundStyle(Palette.text2)
            .padding(.horizontal, 10).frame(height: Tokens.Size.hCtlS)
            .contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .accessibilityLabel("Engine \(name)")
        .accessibilityIdentifier(id)
    }
}

/// The lane's words: a multi-line field where Return sends and Shift-Return starts a new line, with its placeholder
/// drawn where the words go. It grows with what is typed, up to a few lines, then scrolls.
struct LaneEditor: NSViewRepresentable {
    @Binding var text: String
    @Binding var height: CGFloat
    @Binding var focused: Bool
    var placeholder: String
    var enabled: Bool
    var focusNonce: Int
    var send: () -> Void

    /// The chat panel's composer (`.composer.s`): 14-point words, one line at the small field's 34 points.
    static let font = Fonts.nsFont(Fonts.sansRegular, size: Tokens.FontSize.fsMd, weight: 400, optical: false)
    static let minHeight: CGFloat = 34
    static let maxHeight: CGFloat = 176

    func makeNSView(context: Context) -> NSScrollView {
        let editor = Editor()
        editor.delegate = context.coordinator
        editor.isRichText = false
        editor.drawsBackground = false
        editor.isHorizontallyResizable = false
        editor.isVerticallyResizable = true
        editor.autoresizingMask = [.width]
        editor.textContainer?.widthTracksTextView = true
        editor.textContainer?.lineFragmentPadding = 0
        editor.textContainerInset = NSSize(width: 0, height: 8)
        editor.font = Self.font
        editor.textColor = NSColor(Palette.text)
        editor.insertionPointColor = NSColor(Palette.text)
        editor.isAutomaticQuoteSubstitutionEnabled = false
        editor.isAutomaticDashSubstitutionEnabled = false
        editor.isAutomaticTextReplacementEnabled = false
        editor.isAutomaticSpellingCorrectionEnabled = false
        editor.setAccessibilityIdentifier("lane.composer")
        editor.setAccessibilityLabel("Message")
        let scroll = NSScrollView()
        scroll.drawsBackground = false
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.verticalScrollElasticity = .none
        scroll.documentView = editor
        return scroll
    }

    func updateNSView(_ view: NSScrollView, context: Context) {
        context.coordinator.owner = self
        guard let editor = view.documentView as? Editor else { return }
        if editor.string != text {
            Self.show(text, in: editor)
            context.coordinator.measure(editor)
        }
        editor.placeholder = placeholder
        editor.setAccessibilityPlaceholderValue(placeholder)
        editor.isEditable = enabled
        editor.setAccessibilityEnabled(enabled)
        editor.send = send
        let focus = $focused
        editor.onFocus = { taken in Task { @MainActor in if focus.wrappedValue != taken { focus.wrappedValue = taken } } }
        if focusNonce != 0, focusNonce != context.coordinator.appliedNonce, editor.window != nil {
            context.coordinator.appliedNonce = focusNonce
            FirstResponder.claim(editor)
        }
    }

    /// Words put into the editor from outside (a draft kept, a send that failed): the caret is at their end, nothing selected.
    static func show(_ text: String, in editor: NSTextView) {
        editor.string = text
        editor.setSelectedRange(NSRange(location: (text as NSString).length, length: 0))
    }

    func makeCoordinator() -> Coordinator { Coordinator(owner: self) }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var owner: LaneEditor
        var appliedNonce = 0
        init(owner: LaneEditor) { self.owner = owner }

        func textDidChange(_ notification: Notification) {
            guard let editor = notification.object as? NSTextView else { return }
            owner.text = editor.string
            editor.needsDisplay = true
            measure(editor)
        }

        /// The height the words need, between one line and a few.
        func measure(_ editor: NSTextView) {
            guard let container = editor.textContainer, let layout = editor.layoutManager else { return }
            layout.ensureLayout(for: container)
            let used = layout.usedRect(for: container).height + editor.textContainerInset.height * 2
            let next = min(LaneEditor.maxHeight, max(LaneEditor.minHeight, ceil(used)))
            guard abs(next - owner.height) > 0.5 else { return }
            let binding = owner.$height
            Task { @MainActor in binding.wrappedValue = next }
        }
    }

    final class Editor: NSTextView {
        var send: (() -> Void)?
        var onFocus: ((Bool) -> Void)?
        var placeholder = "" { didSet { if placeholder != oldValue { needsDisplay = true } } }

        override func becomeFirstResponder() -> Bool {
            let taken = super.becomeFirstResponder()
            if taken { onFocus?(true) }
            return taken
        }

        override func resignFirstResponder() -> Bool {
            let given = super.resignFirstResponder()
            if given { onFocus?(false) }
            return given
        }

        override func keyDown(with event: NSEvent) {
            if isEditable, !hasMarkedText(), event.keyCode == 36 || event.keyCode == 76 {
                if event.modifierFlags.contains(.shift) { insertNewline(nil) }
                else { send?() }
                return
            }
            super.keyDown(with: event)
        }

        override func draw(_ dirtyRect: NSRect) {
            super.draw(dirtyRect)
            guard string.isEmpty, !placeholder.isEmpty, let font else { return }
            let origin = NSPoint(x: textContainerInset.width + (textContainer?.lineFragmentPadding ?? 0), y: textContainerInset.height)
            placeholder.draw(at: origin, withAttributes: [.font: font, .foregroundColor: NSColor(Palette.muted)])
        }
    }
}
