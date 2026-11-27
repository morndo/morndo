import AppKit
import SwiftUI

/// ⌘K: new lane, skills, models. Raised, with 36-point rows, a field with no line under it, and the focus in the
/// field. Escape closes it; Return runs the row.
struct PaletteView: View {
    let model: AppModel

    private var palette: PaletteModel { model.palette }

    var body: some View {
        @Bindable var palette = palette
        ZStack(alignment: .top) {
            Color.black.opacity(0.55)
                .contentShape(Rectangle())
                .onTapGesture { model.closePalette() }
                .accessibilityHidden(true)
            VStack(spacing: 0) {
                HStack(spacing: 12) {
                    IconView(name: "search", size: 18).foregroundStyle(Palette.muted)
                    PaletteField(
                        text: $palette.query,
                        placeholder: "Say what you want done, or type / for a skill",
                        onMove: { palette.move(by: $0) },
                        onSubmit: { Task { await model.runPalette() } },
                        onEscape: { model.closePalette() }
                    )
                    .frame(height: 40)
                    Text(palette.engine.map { id in palette.rows.first { $0.action == .pickEngine(id) }?.title ?? "Auto" } ?? "Auto")
                        .font(Fonts.sans(Tokens.FontSize.fsMd, weight: 500)).foregroundStyle(Palette.text)
                        .padding(.horizontal, 12).frame(height: 30)
                        .background(Capsule().fill(Palette.selected))
                        .accessibilityLabel("Model")
                }
                .padding(.leading, 18).padding(.trailing, 12)
                .frame(height: 56)
                Text("Each message becomes its own lane, filed under the right group. Send several in a row; they do not mix.")
                    .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                    .padding(.horizontal, 18).padding(.top, 2).padding(.bottom, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                rows
                footer
            }
            .frame(maxWidth: 640)
            .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).fill(Palette.raised))
            .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).stroke(Palette.rim, lineWidth: 1).allowsHitTesting(false))
            .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rXl))
            .shadow(color: .black.opacity(0.62), radius: 40, y: 28)
            .padding(.top, 90)
            .padding(.horizontal, 16)
            .landmark("palette", label: "Command palette")
        }
    }

    private var rows: some View {
        let visible = palette.visibleRows
        return ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(visible.enumerated()), id: \.element.id) { index, row in
                        if index == 0 || visible[index - 1].section != row.section {
                            Text(row.section.title)
                                .font(Fonts.sans(Tokens.FontSize.fsXs, weight: 600)).foregroundStyle(Palette.muted)
                                .padding(.horizontal, 10).padding(.top, 10).padding(.bottom, 4)
                                .accessibilityHidden(true)
                        }
                        PaletteRowView(row: row, selected: index == palette.selection, index: index) {
                            palette.selection = index
                            Task { await model.runPalette() }
                        }
                        .id(row.id)
                    }
                    if visible.isEmpty {
                        Text(palette.query.isEmpty ? "" : "Press Return to ask for a new lane")
                            .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.muted)
                            .padding(.horizontal, 10).frame(height: 36)
                    }
                    if let failure = palette.failure {
                        Text(failure).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.warn)
                            .padding(.horizontal, 10).padding(.vertical, 6)
                    }
                }
                .padding(.horizontal, 6).padding(.bottom, 6)
                .background(NoBounce())
            }
            .frame(maxHeight: 460)
            .onChange(of: palette.selection) { _, selection in
                if visible.indices.contains(selection) { proxy.scrollTo(visible[selection].id) }
            }
        }
    }

    private var footer: some View {
        HStack(spacing: 16) {
            HStack(spacing: 8) {
                IconView(name: "mark", size: 15)
                Text("New lane")
            }
            .foregroundStyle(Palette.text2)
            .frame(maxWidth: .infinity, alignment: .leading)
            key("\u{21A9}", "Run")
            key("\u{2191}\u{2193}", "Move")
            key("Esc", "Close")
        }
        .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
        .padding(.horizontal, 8).frame(height: 40)
        .overlay(alignment: .top) { Rectangle().fill(Palette.rim).frame(height: 1) }
        .padding(.horizontal, 6)
        .accessibilityHidden(true)
    }

    private func key(_ symbol: String, _ word: String) -> some View {
        HStack(spacing: 6) {
            Text(symbol).font(Fonts.sans(Tokens.FontSize.fs2xs, weight: 500)).padding(.horizontal, 6).padding(.vertical, 1)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXs).fill(Palette.selected))
            Text(word)
        }
    }
}

private struct PaletteRowView: View {
    let row: PaletteRow
    let selected: Bool
    let index: Int
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HoverReader { hovering in
                HStack(spacing: 10) {
                    badge
                    Text(row.title).font(Fonts.sans(Tokens.FontSize.fsMd, weight: row.section == .skills ? 600 : 500)).foregroundStyle(Palette.text)
                    if let detail = row.detail {
                        Text(detail).font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.muted)
                            .lineLimit(1).truncationMode(.tail)
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 10)
                .frame(height: 36)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(selected || hovering ? Palette.selected : .clear))
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel([row.title, row.detail].compactMap { $0 }.joined(separator: ", "))
        .accessibilityIdentifier("palette.row.\(index)")
    }

    @ViewBuilder private var badge: some View {
        switch row.section {
        case .newLane: IconView(name: "plus", size: 16).foregroundStyle(Palette.text2).frame(width: 22, height: 22)
        case .skills: IconView(name: "play", size: 14).foregroundStyle(Palette.text2).frame(width: 22, height: 22)
        case .engines:
            Text(String(row.title.prefix(2)))
                .font(Fonts.sans(Tokens.FontSize.fs3xs, weight: 700)).foregroundStyle(Palette.text)
                .frame(width: 22, height: 22).background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(Palette.selected))
        }
    }
}

/// The palette's field: an AppKit text field, so it has the focus at once and Up, Down, Return and Escape reach the
/// palette instead of moving a caret.
private struct PaletteField: NSViewRepresentable {
    @Binding var text: String
    let placeholder: String
    let onMove: (Int) -> Void
    let onSubmit: () -> Void
    let onEscape: () -> Void

    func makeNSView(context: Context) -> FocusedField {
        let field = FocusedField()
        field.isBordered = false
        field.drawsBackground = false
        field.focusRingType = .none
        field.font = NSFont(descriptor: Fonts.nsFont(Fonts.sansRegular, size: Tokens.FontSize.fsTitle, weight: 400, optical: false).fontDescriptor, size: Tokens.FontSize.fsTitle)
        field.textColor = NSColor(Palette.text)
        field.placeholderAttributedString = NSAttributedString(string: placeholder, attributes: [.foregroundColor: NSColor(Palette.muted), .font: field.font as Any])
        field.cell?.usesSingleLineMode = true
        field.cell?.isScrollable = true
        field.delegate = context.coordinator
        field.setAccessibilityIdentifier("palette.field")
        field.setAccessibilityLabel("Say what you want done")
        return field
    }

    func updateNSView(_ field: FocusedField, context: Context) {
        context.coordinator.parent = self
        if field.stringValue != text { field.stringValue = text }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class FocusedField: NSTextField {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard window != nil else { return }
            DispatchQueue.main.async { [weak self] in self?.window?.makeFirstResponder(self) }
        }
    }

    final class Coordinator: NSObject, NSTextFieldDelegate {
        var parent: PaletteField
        init(_ parent: PaletteField) { self.parent = parent }

        func controlTextDidChange(_ notification: Notification) {
            guard let field = notification.object as? NSTextField else { return }
            parent.text = field.stringValue
        }

        func control(_ control: NSControl, textView: NSTextView, doCommandBy selector: Selector) -> Bool {
            switch selector {
            case #selector(NSResponder.moveUp(_:)): parent.onMove(-1); return true
            case #selector(NSResponder.moveDown(_:)): parent.onMove(1); return true
            case #selector(NSResponder.insertNewline(_:)): parent.onSubmit(); return true
            case #selector(NSResponder.cancelOperation(_:)): parent.onEscape(); return true
            default: return false
            }
        }
    }
}
