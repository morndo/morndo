import SwiftUI

// Parts the hub's pages share (look round 09: the topic and project pages, Drafts, Skills, Settings), drawn as the
// mock-up's CSS draws them (docs/design/cockpit/src/shell.html).

/// A page's column (`.doc`): its width, the 36-point sides, 40 above and 32 below, centred in the pane.
struct PageColumn<Content: View>: View {
    /// The column's width without its sides: `.doc` 832 (760), `.doc.topic` 980 (908); nil for `.doc.wide`, which takes the
    /// pane's whole width.
    var width: CGFloat?
    var spacing: CGFloat = Tokens.Space.sp8
    let id: String
    var label: String?
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: spacing) { content }
            .frame(maxWidth: width ?? .infinity, alignment: .leading)
            .padding(.horizontal, DecisionLayout.side)
            .padding(.top, Tokens.Space.sp8)
            .padding(.bottom, Tokens.Space.sp7)
            .frame(maxWidth: .infinity)
            .landmark(id, label: label)
    }
}

/// A page's head (`header.sec`): the serif title and the intro under it, 6 points apart.
struct PageHead: View {
    let title: String
    var intro: String?
    var titleID: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            PageTitle(text: title).accessibilityIdentifier(titleID ?? "page.title")
            if let intro, !intro.isEmpty {
                Prose(text: intro).frame(maxWidth: Tokens.Size.wRead, alignment: .leading)
            }
        }
    }
}

/// A section's head (`.headrow`): its serif italic name, and a quiet line beside it on the same baseline. In a page that
/// takes comments, the section's count follows its name, the mode's "Comment on this section" stands at the row's end,
/// and a note whose words take comments is selectable text (`CommentWordsText`).
struct PageSectionHead: View {
    let title: String
    var note: String?
    /// The note's size and colour: 12.5 in the quiet grey, or the chart's 14 in the second text colour (`.gc-in`).
    var noteSize: CGFloat = Tokens.FontSize.fsSm
    var noteColor: Color = Palette.muted
    /// A name on its own (`h2.h2` outside a `.headrow`) has only its own 2 points at the side.
    var standalone = false
    /// The comment mode, and the key of the section this heads.
    var comments: CommentModel? = nil
    var section: String? = nil
    /// The item and field the note's words belong to, when they take comments.
    var noteWords: (item: Cockpit.CommentItem, field: String)? = nil

    var body: some View {
        let words = comments != nil && noteWords != nil && !(note ?? "").isEmpty
        CommentHeadRow(section: section, comments: comments) {
            Text(title).style(Styles.label).padding(.horizontal, 2).fixedSize()
                .cssLine(size: Tokens.FontSize.fsXl, multiple: Tokens.LineHeight.lhTight, serif: true)
            if let comments, let section { CommentCountSlot(section: section, comments: comments) }
        } note: {
            if let note, !note.isEmpty {
                if let comments, let noteWords {
                    CommentWordsText(text: note, item: noteWords.item, field: noteWords.field, comments: comments,
                                     size: noteSize, color: noteColor, clickKey: section)
                } else {
                    Text(note).font(Fonts.sans(noteSize)).foregroundStyle(noteColor)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .frame(minHeight: standalone ? 0 : 24)
        .padding(.horizontal, standalone ? 0 : 2)
        .accessibilityElement(children: words ? .contain : .combine)
        .accessibilityAddTraits(.isHeader)
        .modifier(OptionalCommentHead(section: section))
    }
}

/// Reports a section's heading row, when the row heads a section of the comment mode.
private struct OptionalCommentHead: ViewModifier {
    let section: String?

    func body(content: Content) -> some View {
        if let section { content.commentHead(section) } else { content }
    }
}

/// The ground of a box (`.box`): the surface, 12-point corners.
struct BoxGround: View {
    var body: some View { RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface) }
}

/// The fold's arrow: one chevron, pointing down while the fold is closed and up while it is open. Drawn as a path, so the
/// two states are the same shape mirrored (the icon set's "up" is a different arrow, and a turned icon is motion).
struct FoldChevron: Shape {
    let up: Bool

    func path(in rect: CGRect) -> Path {
        let top = rect.minY + rect.height * 0.32, bottom = rect.minY + rect.height * 0.68
        var path = Path()
        path.move(to: CGPoint(x: rect.minX + rect.width * 0.1, y: up ? bottom : top))
        path.addLine(to: CGPoint(x: rect.midX, y: up ? top : bottom))
        path.addLine(to: CGPoint(x: rect.maxX - rect.width * 0.1, y: up ? bottom : top))
        return path
    }
}

/// Everything a page keeps closed until asked (`details.more`): the arrow, its name, a quiet line; opened, what it holds
/// 20 points under it.
struct Fold<Content: View>: View {
    let title: String
    var note: String?
    let id: String
    @Binding var open: Bool
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            Button { open.toggle() } label: {
                HoverReader { hovering in
                    HStack(spacing: 8) {
                        // The arrow points down while closed and up while open (the mock-up turns it half a turn).
                        FoldChevron(up: open)
                            .stroke(style: StrokeStyle(lineWidth: 1.5, lineCap: .round, lineJoin: .round))
                            .frame(width: 13, height: 13)
                        Text(title).font(Fonts.sans(Tokens.FontSize.fsUi, weight: 500))
                        if let note, !note.isEmpty {
                            Text(note).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                        }
                    }
                    .foregroundStyle(hovering ? Palette.text : Palette.text2)
                    .lineLimit(1)
                    .padding(.leading, 9).padding(.trailing, 13)
                    .frame(height: 32)
                    .background(Capsule().fill(hovering ? Palette.fill : .clear))
                    .contentShape(Capsule())
                }
            }
            .buttonStyle(.plain)
            .padding(.leading, -4)
            .accessibilityLabel([title, note].compactMap { $0 }.joined(separator: ", "))
            .accessibilityValue(open ? "open" : "closed")
            .accessibilityIdentifier(id)
            if open { content }
        }
    }
}

/// A choice of a few (`.seg`): the buttons on a light pill, the chosen one in ink.
struct SegmentedPick<Value: Hashable>: View {
    let options: [(Value, String)]
    let selected: Value?
    let id: String
    var label: String
    let pick: (Value) -> Void

    var body: some View {
        HStack(spacing: 2) {
            ForEach(Array(options.enumerated()), id: \.offset) { _, option in
                let on = option.0 == selected
                Button { pick(option.0) } label: {
                    Text(option.1)
                        .font(Fonts.sans(Tokens.FontSize.fsUi, weight: on ? 600 : 500))
                        .foregroundStyle(on ? Palette.inkFg : Palette.text2)
                        .padding(.horizontal, 14)
                        .frame(height: 28)
                        .background(Capsule().fill(on ? Palette.ink : .clear))
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(option.1)
                .accessibilityAddTraits(on ? .isSelected : [])
                .accessibilityIdentifier("\(id).\(option.1)")
            }
        }
        .padding(3)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).fill(Palette.fill))
        .fixedSize()
        .accessibilityElement(children: .contain)
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }
}

/// An on-off switch (`.sw`): 34 by 20, the knob at the left on the tile's grey, at the right on ink.
struct OnOffSwitch: View {
    let on: Bool
    let label: String
    let id: String
    let toggle: () -> Void

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: 0) {
                if on { Spacer(minLength: 0) }
                Circle().fill(on ? Palette.inkFg : Palette.muted).frame(width: 16, height: 16)
                if !on { Spacer(minLength: 0) }
            }
            .padding(2)
            .frame(width: 34, height: 20)
            .background(Capsule().fill(on ? Palette.ink : Palette.tileOn))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityValue(on ? "on" : "off")
        .accessibilityAddTraits(.isToggle)
        .accessibilityIdentifier(id)
    }
}

/// A row's words in a box of rows (`.list li > div`, `.setrow > div`): its name in medium weight, the quiet line under it.
struct RowText: View {
    let title: String
    let line: String
    var lineSize: CGFloat = Tokens.FontSize.fsXs

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(title).font(Fonts.sans(Tokens.FontSize.fsUi, weight: 500)).foregroundStyle(Palette.text)
                .cssLine(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
                .fixedSize(horizontal: false, vertical: true)
            if !line.isEmpty {
                // The quiet words stand on the row's 13-point line at 1.45, as an inline span does.
                Text(line).font(Fonts.sans(lineSize)).foregroundStyle(Palette.muted)
                    .cssLine(size: lineSize, multiple: Tokens.FontSize.fsUi * Tokens.LineHeight.lhUi / lineSize)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// A failed command on a page, said where the person is.
struct PageFailure: View {
    let words: String?
    let id: String
    let dismiss: () -> Void

    var body: some View {
        if let words {
            FailureLine(words: words, id: id, dismiss: dismiss)
                .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
        }
    }
}

/// A lane's state as the tables mark it (`sign`): a flame when it is stuck, a check when done, the pause mark while parked,
/// a hollow dot while idle or next, else a dot in the state's colour.
struct LaneStateMark: View {
    let state: Cockpit.LaneState

    var body: some View {
        Group {
            switch ManagerWords.mark(state) {
            case .flame: IconView(name: "flame", size: 13).foregroundStyle(Palette.bad)
            case .check: IconView(name: "check", size: 13).foregroundStyle(Palette.ok)
            case .dot(let tone): Dot(color: StateMark.color(tone))
            case .hollow: Circle().strokeBorder(Palette.muted, lineWidth: 1.5).frame(width: 7, height: 7)
            case .pause: IconView(name: "pause", size: 13).foregroundStyle(Palette.muted)
            case .ring: Spinner(color: Palette.muted)
            }
        }
        .accessibilityHidden(true)
    }
}

extension View {
    /// A line box as CSS sets it (`line-height`), on the line TextKit actually draws: one line of a face is its ascent and
    /// its descent each rounded to a whole point (measured, look round 09: 14-point Schibsted Grotesk draws 18 points a
    /// line, not its 17.28), so the extra between lines and the half above and below are taken from that. A line box
    /// smaller than the face's (the figures' 64-point numbers at 0.9) overlaps the glyphs by as much above as below.
    func cssLine(size: CGFloat, multiple: CGFloat, serif: Bool = false) -> some View {
        let extra = size * multiple - CSSLine.drawn(size: size, serif: serif)
        return lineSpacing(max(0, extra)).padding(.vertical, extra / 2)
    }
}

enum CSSLine {
    /// The height TextKit gives one line of the face at a size: its ascent and descent each rounded to a whole point.
    static func drawn(size: CGFloat, serif: Bool = false) -> CGFloat {
        let font = Fonts.nsFont(serif ? Fonts.serifRegular : Fonts.sansRegular, size: size, weight: 400, optical: serif)
        return font.ascender.rounded() + (-font.descender).rounded() + font.leading.rounded()
    }
}

/// The tables' columns as CSS's automatic table layout sets them (`table{width:100%}`): each column as wide as its widest
/// cell, and what is left of the table's width shared among them in proportion to those widths.
enum TableColumns {
    static func widths(total: CGFloat, natural: [CGFloat], floor: CGFloat = 150) -> [CGFloat] {
        let sum = natural.reduce(0, +)
        guard sum > 0 else { return natural }
        if total > sum { return natural.map { $0 + (total - sum) * $0 / sum } }
        guard squeezed(total: total, natural: natural) else { return natural }
        // Narrower than the words need: the first column (the one that wraps well) gives up its room first, down to a
        // floor; the others then share what is still missing, so the table never runs past its page.
        let over = sum - total
        let give = min(over, max(0, natural[0] - floor))
        let rest = over - give
        let others = sum - natural[0]
        let factor = rest > 0 && others > 0 ? max(0.4, (others - rest) / others) : 1
        return natural.enumerated().map { index, width in index == 0 ? width - give : width * factor }
    }

    /// Whether the room is known and narrower than the columns' words need on one line each.
    static func squeezed(total: CGFloat, natural: [CGFloat]) -> Bool {
        total > 0 && total < natural.reduce(0, +)
    }

    /// The widest word of a text at a size and weight: the narrowest its column can wrap to.
    static func longestWord(_ text: String, size: CGFloat, weight: CGFloat = 400) -> CGFloat {
        text.split(whereSeparator: \.isWhitespace).map { width(String($0), size: size, weight: weight) }.max() ?? 0
    }

    /// A line of the sans face's width at a size and weight.
    static func width(_ text: String, size: CGFloat, weight: CGFloat = 400) -> CGFloat {
        let font = Fonts.nsFont(Fonts.sansRegular, size: size, weight: weight, optical: false)
        return ceil((text as NSString).size(withAttributes: [.font: font]).width)
    }

    /// How far CSS sets a state's box (its mark and word) below the cell's line: the box's baseline is the mark's bottom
    /// edge, half the mark's height below its middle (the Manager table's rule, look round 07).
    static func stateDrop(markHeight: CGFloat) -> CGFloat {
        let size = Tokens.FontSize.fsUi, line = size * Tokens.LineHeight.lhUi
        let font = Fonts.nsFont(Fonts.sansRegular, size: size, weight: 400, optical: false)
        let baseline = (line - (font.ascender - font.descender)) / 2 + font.ascender
        return baseline - (line + markHeight) / 2
    }

    /// A state mark's height (`.i.sm` 13, `.spin` 9, `.dot` 7).
    static func markHeight(_ state: Cockpit.LaneState) -> CGFloat {
        switch ManagerWords.mark(state) {
        case .flame, .check, .pause: 13
        case .ring: 9
        case .dot, .hollow: 7
        }
    }
}
