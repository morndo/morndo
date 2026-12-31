import AppKit
import SwiftUI

/// New lane (the sidebar's row and ⌘K): the mock-up's palette (`.pal`) in the upper middle of the window over a dark
/// veil. One field with the engine at its end, the line that explains it, the engines, the topics (projects) with their
/// agents and the skills, and the footer with the key hints. Return files the words and keeps it open for the next one;
/// Escape closes it.
struct PaletteView: View {
    let model: AppModel

    private var palette: PaletteModel { model.palette }

    var body: some View {
        GeometryReader { window in
            ZStack(alignment: .top) {
                Color.black.opacity(0.55)
                    .contentShape(Rectangle())
                    .onTapGesture { model.closePalette() }
                    .accessibilityHidden(true)
                PaletteCard(model: model, palette: palette, windowHeight: window.size.height)
                    .frame(maxWidth: PaletteMetrics.width)
                    // `.overlay{padding:11vh 16px 16px}`: the palette hangs from 11% of the window's height.
                    .padding(.top, window.size.height * PaletteMetrics.top)
                    .padding(.horizontal, 16)
            }
        }
    }
}

/// The mock-up's sizes for the palette (`.pal`, `.pr`, `.pal h3`, `.pal footer`).
enum PaletteMetrics {
    static let width: CGFloat = 640
    static let top: CGFloat = 0.11
    static let askHeight: CGFloat = 56
    static let rowHeight: CGFloat = 36
    /// `h3{padding:10px 10px 4px}` around one 12-point line at 1.45.
    static let headLine: CGFloat = Tokens.FontSize.fsXs * Tokens.LineHeight.lhUi
    static let headHeight: CGFloat = 10 + headLine + 4
    static let footerHeight: CGFloat = 40

    /// `.rows{max-height:min(60vh,520px)}`.
    static func maxRows(windowHeight: CGFloat) -> CGFloat { min(windowHeight * 0.6, 520) }

    /// The rows' height for these rows: every row is 36 points, every section head 31.4, then the list's 6 at the foot.
    static func rowsHeight(_ rows: [PaletteRow]) -> CGFloat {
        let heads = rows.indices.filter { $0 == 0 || rows[$0 - 1].section != rows[$0].section }.count
        return CGFloat(rows.count) * rowHeight + CGFloat(heads) * headHeight + 6
    }
}

private struct PaletteCard: View {
    let model: AppModel
    @Bindable var palette: PaletteModel
    let windowHeight: CGFloat
    /// Bumped when a click on a row would take the keyboard from the field, so the field takes it back.
    @State private var focusNonce = 0

    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: Tokens.Radius.rXl) }

    var body: some View {
        VStack(spacing: 0) {
            ask
            Text(palette.hint)
                .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                .lineLimit(1).truncationMode(.tail)
                .frame(maxWidth: .infinity, minHeight: PaletteMetrics.headLine, alignment: .leading)
                .padding(.horizontal, 18).padding(.top, 10)
                .accessibilityIdentifier("palette.hint")
            rows
            if let words = model.laneCloseFailure(at: .palette) {
                FailureLine(words: words, id: "palette.lane-close.failure") { model.dismissLaneCloseFailure() }
            } else if let words = palette.failure {
                FailureLine(words: words, id: "palette.failure") { palette.dismissFailure() }
            }
            footer
        }
        // The 1-point rim is the box's border, as in CSS: what is inside starts within it.
        .padding(1)
        .frame(maxWidth: .infinity)
        .background(shape.fill(Palette.raised))
        .overlay(shape.stroke(Palette.rim, lineWidth: 1).allowsHitTesting(false))
        .clipShape(shape)
        // `--sh-float`: 0 28px 80px rgba(0,0,0,.62), 0 2px 12px rgba(0,0,0,.4).
        .shadow(color: .black.opacity(0.62), radius: 40, y: 28)
        .shadow(color: .black.opacity(0.4), radius: 6, y: 2)
        .landmark("palette", label: "New lane")
    }

    // MARK: The field

    /// `.ask`: the search icon, the topic when one is chosen, the field, and the engine with its Tab.
    private var ask: some View {
        HStack(spacing: 12) {
            IconView(name: "search", size: 18).foregroundStyle(Palette.muted)
            if let name = palette.topicName {
                TopicChip(name: name) {
                    palette.clearTopic()
                    focusNonce += 1
                }
            }
            ZStack(alignment: .leading) {
                // The placeholder is drawn here, on the typed words' own line: AppKit draws a field's placeholder higher
                // than its words for this face (Schibsted Grotesk's tall ascender).
                if palette.query.isEmpty {
                    Text(palette.placeholder)
                        .font(Fonts.sans(Tokens.FontSize.fsTitle)).foregroundStyle(Palette.muted)
                        .lineLimit(1)
                        .padding(.leading, PaletteField.textInset)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
                PaletteField(
                    text: $palette.query,
                    placeholder: palette.placeholder,
                    focusNonce: focusNonce,
                    onMove: { palette.move(by: $0) },
                    onTab: { palette.nextEngine(by: $0) },
                    onSubmit: { Task { await model.runPalette() } },
                    onEscape: { model.closePalette() },
                    onBackspaceEmpty: { palette.clearTopic() }
                )
            }
            // Its own height, centred in the 56-point row as the mock-up's input is; the words start where the input's do.
            .fixedSize(horizontal: false, vertical: true)
            .padding(.leading, 2)
            EnginePill(name: palette.engineName, label: palette.words.engine) {
                palette.nextEngine()
                focusNonce += 1
            }
        }
        .padding(.leading, 18).padding(.trailing, 12)
        .frame(height: PaletteMetrics.askHeight)
    }

    // MARK: The rows

    private var rows: some View {
        let visible = palette.visibleRows
        let height = min(PaletteMetrics.rowsHeight(visible), PaletteMetrics.maxRows(windowHeight: windowHeight))
        return ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(visible.enumerated()), id: \.element.id) { index, row in
                        if index == 0 || visible[index - 1].section != row.section {
                            Text(palette.words.title(of: row.section))
                                .font(Fonts.sans(Tokens.FontSize.fsXs, weight: 600)).foregroundStyle(Palette.muted)
                                .frame(height: PaletteMetrics.headLine)
                                .padding(.horizontal, 10).padding(.top, 10).padding(.bottom, 4)
                                .accessibilityAddTraits(.isHeader)
                        }
                        PaletteRowView(row: row, selected: palette.showsSelection && index == palette.selection, chosen: isChosen(row),
                                       index: index) {
                            focusNonce += 1
                            Task { await model.runPalette(row: row.id) }
                        }
                        .id(row.id)
                    }
                }
                .padding(.horizontal, 6).padding(.bottom, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(NoBounce())
            }
            .scrollIndicators(.automatic)
            .frame(height: height)
            .onChange(of: palette.selection) { _, selection in
                if palette.showsSelection, visible.indices.contains(selection) { proxy.scrollTo(visible[selection].id) }
            }
        }
    }

    /// The topic the next lane goes to carries a check, as the module menu marks where you are.
    private func isChosen(_ row: PaletteRow) -> Bool {
        if case .chooseTopic(let id) = row.action { return id == palette.topic }
        return false
    }

    // MARK: The footer

    /// `.pal footer`: the mark and "New lane", then Return File it, Tab Next engine (model), Esc Close.
    private var footer: some View {
        HStack(spacing: 16) {
            HStack(spacing: 8) {
                IconView(name: "mark", size: 15)
                Text("New lane")
            }
            .foregroundStyle(Palette.text2)
            .frame(maxWidth: .infinity, alignment: .leading)
            KeyHint(key: "\u{21B5}", word: "File it")
            KeyHint(key: "Tab", word: palette.words.nextEngine)
            Button { model.closePalette() } label: { KeyHint(key: "Esc", word: "Close") }
                .buttonStyle(.plain)
                .accessibilityLabel("Close")
                .accessibilityIdentifier("palette.close")
        }
        .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
        .padding(.horizontal, 8).frame(height: PaletteMetrics.footerHeight)
        .overlay(alignment: .top) { Rectangle().fill(Palette.rim).frame(height: 1) }
        .padding(.horizontal, 6)
    }
}

/// A key and what it does (`kbd` and its word).
private struct KeyHint: View {
    let key: String
    let word: String

    var body: some View {
        HStack(spacing: 6) {
            KeyCap(key: key, fill: Palette.selected)
            Text(word)
        }
        .accessibilityElement(children: .combine)
    }
}

/// `kbd`: the key's name in a small rounded box.
private struct KeyCap: View {
    let key: String
    var fill: Color = Palette.selected
    var radius: CGFloat = Tokens.Radius.rXs
    var padding: CGFloat = 6

    var body: some View {
        Text(key)
            .font(Fonts.sans(Tokens.FontSize.fs2xs, weight: 500)).foregroundStyle(Palette.text2)
            .padding(.horizontal, padding).padding(.vertical, 1)
            .background(RoundedRectangle(cornerRadius: radius).fill(fill))
    }
}

/// `.pal .cur`: the engine the next lane gets, and Tab for the next one. A click is Tab too.
private struct EnginePill: View {
    let name: String
    let label: String
    let next: () -> Void

    var body: some View {
        Button(action: next) {
            HStack(spacing: 8) {
                Text(name).font(Fonts.sans(Tokens.FontSize.fsUi, weight: 500)).foregroundStyle(Palette.text)
                KeyCap(key: "Tab", fill: Palette.edge, radius: Tokens.Radius.rSm, padding: 7)
            }
            .padding(.leading, 12).padding(.trailing, 6)
            .frame(height: 30)
            .background(Capsule().fill(Palette.selected))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .fixedSize()
        .accessibilityLabel("\(label) \(name)")
        .accessibilityHint("Tab chooses the next one")
        .accessibilityIdentifier("palette.engine")
    }
}

/// The topic the next lanes are filed under ("in Partnerships"), with its x to file them under the right group again.
private struct TopicChip: View {
    let name: String
    let clear: () -> Void

    var body: some View {
        HStack(spacing: 5) {
            Text("in \(name)")
                .font(Fonts.sans(Tokens.FontSize.fsXs, weight: 600)).foregroundStyle(Palette.text2)
                .lineLimit(1)
            Button(action: clear) {
                IconView(name: "x", size: 13).foregroundStyle(Palette.muted).frame(width: 14, height: 14).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.trailing, -3)
            .accessibilityLabel("File it under the right group")
            .accessibilityIdentifier("palette.topic.clear")
        }
        .padding(.horizontal, 9)
        .frame(height: 24)
        .background(Capsule().fill(Palette.fill))
        .fixedSize()
        .accessibilityElement(children: .contain)
        .accessibilityLabel("In \(name)")
        .accessibilityIdentifier("palette.topic")
    }
}

/// One row (`.pr`): 36 points, 14-point words, the secondary words grey on the same line, the light rounded fill
/// on the selected or pointed-at row, and the return key on the selected one. An engine the lanes cannot run keeps its
/// place and its look, says "Not in lanes yet" where its sign-in state was, and takes no click and no light.
private struct PaletteRowView: View {
    let row: PaletteRow
    let selected: Bool
    let chosen: Bool
    let index: Int
    let action: () -> Void

    private var isAuto: Bool { row.action == .chooseEngine(.auto) }

    var body: some View {
        Button(action: action) {
            HoverReader { hovering in
                HStack(spacing: 10) {
                    lead
                    Text(row.title)
                        .font(titleFont).foregroundStyle(Palette.text)
                        .lineLimit(1)
                        .layoutPriority(1)
                    Text(row.detail ?? "")
                        .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(isAuto ? Palette.text2 : Palette.muted)
                        .lineLimit(1).truncationMode(.tail)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    trail
                    if selected { KeyCap(key: "\u{21B5}", fill: Palette.edge) }
                }
                .padding(.horizontal, 10)
                .frame(height: PaletteMetrics.rowHeight)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm)
                    .fill((selected || hovering) && row.enabled ? Palette.selected : .clear))
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(RowButtonStyle())
        .disabled(!row.enabled)
        .accessibilityLabel(label)
        .accessibilityValue(chosen ? "chosen" : "")
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("palette.row.\(index)")
    }

    private var titleFont: Font {
        switch row.section {
        case .skills: .system(size: Tokens.FontSize.fsMd, weight: .semibold, design: .monospaced)
        case .engines, .topics, .places, .lane: Fonts.sans(Tokens.FontSize.fsMd, weight: isAuto ? 600 : 500)
        }
    }

    /// An engine's badge (Auto's star on the bright ink), or a topic's icon in the same 22-point column.
    @ViewBuilder private var lead: some View {
        switch row.section {
        case .engines:
            if isAuto {
                IconView(name: "star", size: 13).foregroundStyle(Palette.inkFg)
                    .frame(width: 22, height: 22)
                    .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(Palette.ink))
            } else {
                Text(row.badge ?? "")
                    .font(Fonts.sans(Tokens.FontSize.fs3xs, weight: 700)).foregroundStyle(Palette.text)
                    .frame(width: 22, height: 22)
                    .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(Palette.selected))
            }
        case .topics:
            IconView(name: row.icon ?? "target", size: 16).foregroundStyle(Palette.text)
                .padding(.horizontal, 3)
        case .places:
            IconView(name: "file", size: 16).foregroundStyle(Palette.text)
                .padding(.horizontal, 3)
        case .lane:
            Image(systemName: "xmark").frame(width: 22)
        case .skills:
            EmptyView()
        }
    }

    /// An engine's sign-in state in the hub's words ("Signed in" with a check, or "Sign in"), and the chosen topic's check.
    @ViewBuilder private var trail: some View {
        switch row.signIn {
        case .ready(let words):
            HStack(spacing: 5) {
                IconView(name: "check", size: 13).foregroundStyle(Palette.ok)
                Text(words)
            }
            .font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
        case .needed(let words):
            Text(words).font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.text2)
        case .word(let words):
            Text(words).font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(isAuto ? Palette.text2 : Palette.muted)
        case .notInLanes:
            Text(PaletteSignIn.notInLanesWords).font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
        case nil:
            if chosen { IconView(name: "check", size: 13).foregroundStyle(Palette.text) }
        }
    }

    /// What VoiceOver says: the row is a way to start a new lane (with an engine, in a topic), or a skill to run; an
    /// engine the lanes cannot run is named with what it says instead.
    private var label: String {
        let state: String? = switch row.signIn {
        case .ready(let words), .needed(let words), .word(let words): words
        case .notInLanes: PaletteSignIn.notInLanesWords
        case nil: nil
        }
        let what: String = switch row.section {
        case .engines: row.enabled ? "New lane with \(row.title)" : row.title
        case .topics: "New lane in \(row.title)"
        case .skills, .places, .lane: row.title
        }
        return [what, row.detail, state].compactMap { $0 }.joined(separator: ", ")
    }
}

/// A row's button: the row draws its own light, and a row that cannot be chosen keeps its look rather than greying.
private struct RowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { configuration.label }
}

/// The palette's field: an AppKit text field, so it has the focus at once and Up, Down, Tab, Return and Escape reach the
/// palette instead of moving the caret or the keyboard.
private struct PaletteField: NSViewRepresentable {
    /// Where a borderless field's words start inside it (measured on the window: 1 point).
    static let textInset: CGFloat = 1

    @Binding var text: String
    /// Said to VoiceOver; the palette draws it.
    let placeholder: String
    let focusNonce: Int
    let onMove: (Int) -> Void
    let onTab: (Int) -> Void
    let onSubmit: () -> Void
    let onEscape: () -> Void
    let onBackspaceEmpty: () -> Void

    func makeNSView(context: Context) -> FocusedField {
        let field = FocusedField()
        field.isBordered = false
        field.drawsBackground = false
        field.focusRingType = .none
        field.font = NSFont(descriptor: Fonts.nsFont(Fonts.sansRegular, size: Tokens.FontSize.fsTitle, weight: 400, optical: false).fontDescriptor, size: Tokens.FontSize.fsTitle)
        field.textColor = NSColor(Palette.text)
        field.cell?.usesSingleLineMode = true
        field.cell?.isScrollable = true
        field.cell?.lineBreakMode = .byTruncatingTail
        field.delegate = context.coordinator
        field.setAccessibilityIdentifier("palette.field")
        field.setAccessibilityLabel("Say what you want done")
        field.setAccessibilityPlaceholderValue(placeholder)
        context.coordinator.nonce = focusNonce
        return field
    }

    func updateNSView(_ field: FocusedField, context: Context) {
        context.coordinator.parent = self
        if field.stringValue != text { field.stringValue = text }
        if field.accessibilityPlaceholderValue() != placeholder { field.setAccessibilityPlaceholderValue(placeholder) }
        if context.coordinator.nonce != focusNonce {
            context.coordinator.nonce = focusNonce
            DispatchQueue.main.async { [weak field] in
                guard let field, field.currentEditor() == nil else { return }
                field.takeKeyboard()
            }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    /// The caret in the words' colour, as the composer's is, set up each time the field starts editing.
    final class FieldCell: NSTextFieldCell {
        override func setUpFieldEditorAttributes(_ textObj: NSText) -> NSText {
            let editor = super.setUpFieldEditorAttributes(textObj)
            (editor as? NSTextView)?.insertionPointColor = NSColor(Palette.text)
            return editor
        }
    }

    final class FocusedField: NSTextField {
        override class var cellClass: AnyClass? {
            get { FieldCell.self }
            set { super.cellClass = newValue }
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard window != nil else { return }
            DispatchQueue.main.async { [weak self] in self?.takeKeyboard() }
        }

        /// Takes the keyboard with the caret after the words (a skill's pin fills in its command to add to), rather
        /// than with the words selected, as a field that becomes first responder otherwise has them.
        func takeKeyboard() {
            guard let window, window.makeFirstResponder(self), let editor = currentEditor() else { return }
            editor.selectedRange = NSRange(location: (stringValue as NSString).length, length: 0)
        }
    }

    final class Coordinator: NSObject, NSTextFieldDelegate {
        var parent: PaletteField
        var nonce = 0
        init(_ parent: PaletteField) { self.parent = parent }

        func controlTextDidChange(_ notification: Notification) {
            guard let field = notification.object as? NSTextField else { return }
            parent.text = field.stringValue
        }

        func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
            switch selector {
            case #selector(NSResponder.moveUp(_:)): parent.onMove(-1); return true
            case #selector(NSResponder.moveDown(_:)): parent.onMove(1); return true
            case #selector(NSResponder.insertTab(_:)): parent.onTab(1); return true
            case #selector(NSResponder.insertBacktab(_:)): parent.onTab(-1); return true
            case #selector(NSResponder.insertNewline(_:)): parent.onSubmit(); return true
            case #selector(NSResponder.cancelOperation(_:)): parent.onEscape(); return true
            case #selector(NSResponder.deleteBackward(_:)) where textView.string.isEmpty:
                parent.onBackspaceEmpty(); return true
            default: return false
            }
        }
    }
}
