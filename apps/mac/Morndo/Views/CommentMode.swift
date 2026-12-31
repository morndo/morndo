import AppKit
import SwiftUI

// The comment mode's views (comments, slice 2; the owner's approved sketch, `comment-mode.html`): Comment and the page's
// count in the toolbar, the mode's bar under it, the layer over the page (what a click would comment on, ringed and named
// by one badge; the section pills; the marks; the selection's bubble; the box that becomes the thread), the Comments
// panel where the chat docks, and the note that offers Undo. Every motion is the helper's (`Motion`).

/// The comment colour: the workspace colour, the sunrise in Ink (`--cm: var(--sun)`).
enum CommentInk {
    static var mark: Color { Palette.sun }
    static func alpha(_ share: Double) -> Color { Palette.sun.opacity(share) }
    /// `color-mix(in srgb, var(--cm) <share>, <base>)`.
    static func over(_ base: RGBA, _ share: Double) -> Color { Color(RGBA.mix(base, ThemeState.shared.colors.sun, share)) }
    static var surface: RGBA { ThemeState.shared.colors.surface }
    static var bg: RGBA { ThemeState.shared.colors.bg }
}

/// The comment icon, by the design's icon rules (one line weight, one solid part: the bubble's tail).
struct CommentGlyph: View {
    var size: CGFloat = 16

    var body: some View {
        Canvas { context, canvas in
            let s = canvas.width / 24
            func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x * s, y: y * s) }
            var outline = Path()
            outline.move(to: p(11, 16.5))
            outline.addArc(tangent1End: p(20.5, 16.5), tangent2End: p(20.5, 4), radius: 2.5 * s)
            outline.addArc(tangent1End: p(20.5, 4), tangent2End: p(3.5, 4), radius: 2.5 * s)
            outline.addArc(tangent1End: p(3.5, 4), tangent2End: p(3.5, 16.5), radius: 2.5 * s)
            outline.addArc(tangent1End: p(3.5, 16.5), tangent2End: p(20.5, 16.5), radius: 2.5 * s)
            outline.addLine(to: p(7, 16.5))
            outline.move(to: p(7.5, 8.5))
            outline.addLine(to: p(16.5, 8.5))
            outline.move(to: p(7.5, 12))
            outline.addLine(to: p(13, 12))
            context.stroke(outline, with: .foreground, style: StrokeStyle(lineWidth: 1.75 * s, lineCap: .round, lineJoin: .round))
            var tail = Path()
            tail.move(to: p(7, 16.5))
            tail.addLine(to: p(11, 16.5))
            tail.addLine(to: p(7, 20.5))
            tail.closeSubpath()
            context.fill(tail, with: .foreground)
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// The pointer in the mode: a speech bubble with a plus, its tail's tip on the spot (the sketch's comment pointer).
@MainActor
enum CommentPointer {
    static let image: Image = {
        let picture = NSImage(size: NSSize(width: 24, height: 24), flipped: true) { _ in
            let bubble = NSBezierPath()
            bubble.move(to: NSPoint(x: 8, y: 2))
            bubble.line(to: NSPoint(x: 19, y: 2))
            bubble.appendArc(from: NSPoint(x: 22, y: 2), to: NSPoint(x: 22, y: 5), radius: 3)
            bubble.line(to: NSPoint(x: 22, y: 13))
            bubble.appendArc(from: NSPoint(x: 22, y: 16), to: NSPoint(x: 19, y: 16), radius: 3)
            bubble.line(to: NSPoint(x: 10.5, y: 16))
            bubble.line(to: NSPoint(x: 2.5, y: 21.5))
            bubble.line(to: NSPoint(x: 5, y: 14.5))
            bubble.line(to: NSPoint(x: 5, y: 5))
            bubble.appendArc(from: NSPoint(x: 5, y: 2), to: NSPoint(x: 8, y: 2), radius: 3)
            bubble.close()
            NSColor.white.setFill()
            bubble.fill()
            NSColor(white: 0.07, alpha: 1).setStroke()
            bubble.lineWidth = 1.25
            bubble.lineJoinStyle = .round
            bubble.stroke()
            let plus = NSBezierPath()
            plus.move(to: NSPoint(x: 13.5, y: 5.5))
            plus.line(to: NSPoint(x: 13.5, y: 12.5))
            plus.move(to: NSPoint(x: 10, y: 9))
            plus.line(to: NSPoint(x: 17, y: 9))
            plus.lineWidth = 1.75
            plus.lineCapStyle = .round
            plus.stroke()
            return true
        }
        return Image(nsImage: picture)
    }()

    static var style: PointerStyle { .image(image, hotSpot: UnitPoint(x: 2.5 / 24, y: 21.5 / 24)) }
}

// MARK: - The keyboard

extension FocusedValues {
    /// The comment mode's surface that holds the focused view: the box, the bar and the panel each publish their own
    /// (`focusedValue`).
    @Entry var commentSurface: CommentSurface?
}

/// Tells the comment model which of the mode's surfaces holds SwiftUI's keyboard focus, as the focused view reports it
/// (`FocusedValue`: "values from the focused view or one of its ancestors"). With keyboard navigation on, Tab takes the
/// keyboard to the box's, the bar's and the panel's buttons, and the mode's keys (`CommentKeys`) then leave Tab, Space
/// and Return to them.
struct CommentFocusReader: View {
    let comments: CommentModel
    @FocusedValue(\.commentSurface) private var surface

    var body: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .accessibilityHidden(true)
            .onChange(of: surface, initial: true) { _, now in comments.keyboardIn = now }
    }
}

// MARK: - The toolbar

/// Comment beside Chat, with its key, and the page's count of open comments, which opens the panel (`.cmgrp`).
struct CommentToolbarButtons: View {
    let model: AppModel
    /// A narrow page: Comment is its icon alone.
    var compact = false

    var body: some View {
        let comments = model.comments
        HStack(spacing: 4) {
            Button { model.toggleComments() } label: {
                HoverReader { hovering in
                    HStack(spacing: 7) {
                        CommentGlyph(size: 13).foregroundStyle(comments.on ? CommentInk.mark : (hovering ? Palette.text : Palette.text2))
                        if !compact {
                            Text("Comment").font(Fonts.sans(Tokens.FontSize.fsUi, weight: 500))
                            Text("C")
                                .font(Fonts.sans(Tokens.FontSize.fs3xs, weight: 500))
                                .foregroundStyle(comments.on ? Palette.text2 : Palette.muted)
                                .padding(.horizontal, 5)
                                .frame(height: 16)
                                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXs).fill(comments.on ? CommentInk.alpha(0.18) : Palette.fill))
                                .accessibilityHidden(true)
                        }
                    }
                    .foregroundStyle(comments.on ? Palette.textHi : (hovering ? Palette.text : Palette.text2))
                    .padding(.leading, compact ? 0 : 10).padding(.trailing, compact ? 0 : 9)
                    .frame(width: compact ? 30 : nil, height: 30)
                    .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm)
                        .fill(comments.on ? CommentInk.over(CommentInk.surface, 0.15) : (hovering ? Palette.fill : Palette.surface)))
                    .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rSm)
                        .strokeBorder(comments.on ? CommentInk.alpha(0.45) : .clear, lineWidth: 1).allowsHitTesting(false))
                    .contentShape(Rectangle())
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Comment")
            .accessibilityValue(comments.on ? "on" : "off")
            .accessibilityHint("Comment mode. Press C.")
            .accessibilityIdentifier("toolbar.comment")
            .help("Comment mode (C)")
            if !comments.threads.isEmpty { count(comments) }
        }
    }

    private func count(_ comments: CommentModel) -> some View {
        let open = comments.openCount
        return Button { model.toggleCommentsPanel() } label: {
            HoverReader { hovering in
                Group {
                    if open > 0 {
                        Text("\(open)").font(Fonts.sans(Tokens.FontSize.fsXs, weight: 600)).monospacedDigit()
                    } else {
                        IconView(name: "check", size: 13)
                    }
                }
                .foregroundStyle(hovering || comments.panelOpen ? Palette.text : Palette.text2)
                .padding(.horizontal, 9)
                .frame(minWidth: 30, minHeight: 30)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(hovering || comments.panelOpen ? Palette.fill : Palette.surface))
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(open > 0 ? "\(open) open \(open == 1 ? "comment" : "comments") on this page. Show them" : "Every comment on this page is resolved. Show them")
        .accessibilityValue(comments.panelOpen ? "shown" : "hidden")
        .accessibilityIdentifier("toolbar.comment.count")
        .help("Comments on this page")
    }
}

// MARK: - The bar

/// The mode's bar under the toolbar: what to do and how to leave (`.cmbar`). It takes its own room, so nothing hides
/// under it.
struct CommentBar: View {
    let model: AppModel

    static func tip(_ comments: CommentModel) -> String {
        comments.source?.spots.isEmpty == false ? "Select text or click anything to comment \u{B7} Esc to leave" : "Nothing to comment on this page"
    }

    var body: some View {
        let comments = model.comments
        let tip = Self.tip(comments)
        HStack(spacing: 9) {
            CommentGlyph(size: 13).foregroundStyle(CommentInk.mark)
            Text("\(Text("Comment mode").font(Fonts.sans(Tokens.FontSize.fsSm, weight: 600)).foregroundStyle(Palette.text))\(Text(" \u{B7} ").foregroundStyle(Palette.muted))\(Text(tip).foregroundStyle(Palette.text2))")
                .font(Fonts.sans(Tokens.FontSize.fsSm))
                .lineLimit(1)
                .truncationMode(.tail)
            Spacer(minLength: 8)
            if !comments.threads.isEmpty {
                Button(comments.openCount > 0 ? "All comments \u{B7} \(comments.openCount)" : "All comments") { model.toggleCommentsPanel() }
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true, height: 24, sides: 10))
                    .accessibilityIdentifier("comment.bar.all")
            }
            Button("Done") { model.leaveComments() }
                .buttonStyle(PillButtonStyle(kind: .quiet, small: true, height: 24, sides: 10))
                .accessibilityIdentifier("comment.bar.done")
        }
        .padding(.leading, 14).padding(.trailing, 8)
        .frame(height: 32)
        .background(CommentInk.over(CommentInk.bg, 0.08))
        .overlay(alignment: .bottom) { Rectangle().fill(CommentInk.alpha(0.26)).frame(height: 1) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Comment mode \u{B7} \(tip)")
        .accessibilityIdentifier("comment.bar")
        .focusedValue(\.commentSurface, .bar)
    }
}

// MARK: - What the page reports

/// Where the page's targets, its section pills' and counts' room, its words and their lit words stand, for the layer.
/// Each is reported with `commentFrame`, which keeps what the views inside it reported.
struct CommentFrames: PreferenceKey {
    static var defaultValue: [String: Anchor<CGRect>] { [:] }

    static func reduce(value: inout [String: Anchor<CGRect>], nextValue: () -> [String: Anchor<CGRect>]) {
        value.merge(nextValue()) { $1 }
    }
}

extension View {
    /// Reports this view's frame to the comment layer under a name, keeping the frames the views inside it reported: a
    /// section's frame around its items', its heading's and its pill's, the words' frame around their lit words'. (An
    /// `anchorPreference` would replace them: the layer then had no pill, no item's count and no item to ring.)
    func commentFrame(_ name: String) -> some View {
        transformAnchorPreference(key: CommentFrames.self, value: .bounds) { frames, anchor in frames[name] = anchor }
    }

    /// A target of the mode: its frame for the layer, and in the mode its name and its action for VoiceOver.
    func commentSpot(_ key: String, _ comments: CommentModel) -> some View {
        modifier(CommentSpotModifier(key: key, comments: comments))
    }

    /// The frame of a section's heading row, under which the section's box opens.
    func commentHead(_ key: String) -> some View {
        commentFrame("head.\(key)")
    }

    /// The layer of the mode over a page's content.
    func commentLayer(_ model: AppModel) -> some View {
        overlayPreferenceValue(CommentFrames.self) { anchors in
            GeometryReader { proxy in
                CommentLayer(model: model, frames: anchors.mapValues { proxy[$0] }, size: proxy.size)
            }
        }
    }
}

struct CommentSpotModifier: ViewModifier {
    let key: String
    let comments: CommentModel
    @AccessibilityFocusState private var focused: Bool

    func body(content: Content) -> some View {
        let reported = content.commentFrame("spot.\(key)")
        if comments.on, let spot = comments.spot(key) {
            let open = comments.openThread(on: key) != nil
            reported
                .accessibilityElement(children: spot.isSection ? .contain : .ignore)
                .accessibilityLabel("\(spot.type): \(spot.name). \(open ? "Open its comments" : "Comment on it")")
                .accessibilityIdentifier("comment.target.\(key)")
                .accessibilityAddTraits(spot.isSection ? [] : .isButton)
                .accessibilityAddTraits(comments.keyed == key ? .isSelected : [])
                .accessibilityAction { comments.open(spot, byKey: true) }
                .accessibilityFocused($focused)
                .onChange(of: comments.targetRequest) { _, _ in if comments.keyed == key { focused = true } }
        } else {
            reported
        }
    }
}

/// A section's heading row: what leads it (the name, its count), the quiet line beside it (its note), and in the mode the
/// room for "Comment on this section" at the row's end. The page keeps its own width rules when a panel takes room beside
/// it: the note stays beside the name while it has a readable column there (`readable` points), wrapping in it; else it goes
/// under the name, in the row's whole width, as the sketch's heading wraps; the pill stays at the end of the name's row, or
/// under the row when the row has no room for it.
struct CommentHeadRow<Lead: View, Note: View>: View {
    /// The least width of a note beside the name.
    static var readable: CGFloat { 240 }

    let section: String?
    let comments: CommentModel?
    var spacing: CGFloat = 8
    @ViewBuilder var lead: Lead
    @ViewBuilder var note: Note

    init(section: String?, comments: CommentModel?, spacing: CGFloat = 8, @ViewBuilder lead: () -> Lead, @ViewBuilder note: () -> Note) {
        self.section = section
        self.comments = comments
        self.spacing = spacing
        self.lead = lead()
        self.note = note()
    }

    private var pill: Bool {
        if let comments, let section, comments.on, comments.spot(section) != nil { return true }
        return false
    }

    var body: some View {
        if Note.self == EmptyView.self {
            ledOnly
        } else {
            ViewThatFits(in: .horizontal) {
                // All in one line, the note as long as it is.
                HStack(alignment: .firstTextBaseline, spacing: spacing) {
                    lead
                    note
                    pillAtEnd
                }
                // The note beside the name, wrapping in a readable column.
                HStack(alignment: .firstTextBaseline, spacing: spacing) {
                    lead
                    note.frame(minWidth: Self.readable, idealWidth: Self.readable, maxWidth: .infinity, alignment: .leading)
                    pillAtEnd
                }
                // The note under the name.
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: spacing) {
                        lead
                        pillAtEnd
                    }
                    note.frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
    }

    /// A heading with no note: the name and its count, the pill at the end of the row or under it.
    @ViewBuilder private var ledOnly: some View {
        if let comments, let section, pill {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: spacing) {
                    lead
                    Spacer(minLength: 14)
                    CommentPillSlot(section: section, comments: comments)
                }
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .firstTextBaseline, spacing: spacing) { lead }
                    HStack(spacing: 0) {
                        Spacer(minLength: 0)
                        CommentPillSlot(section: section, comments: comments)
                    }
                }
            }
        } else {
            HStack(alignment: .firstTextBaseline, spacing: spacing) { lead }
        }
    }

    @ViewBuilder private var pillAtEnd: some View {
        if let comments, let section, pill {
            Spacer(minLength: 14)
            CommentPillSlot(section: section, comments: comments)
        }
    }
}

extension CommentHeadRow where Note == EmptyView {
    init(section: String?, comments: CommentModel?, spacing: CGFloat = 8, @ViewBuilder lead: () -> Lead) {
        self.init(section: section, comments: comments, spacing: spacing, lead: lead, note: { EmptyView() })
    }
}

/// Room in a section's heading row for its "Comment on this section" pill, in the mode (the layer draws the pill there).
struct CommentPillSlot: View {
    let section: String
    let comments: CommentModel

    /// The pill's size: its words, the icon 6 points before them, 9 points before the icon and 11 after the words.
    static let size: CGSize = {
        let words: CGFloat = TableColumns.width("Comment on this section", size: Tokens.FontSize.fsXs, weight: 500)
        let room: CGFloat = 13 + 6 + 9 + 11 + 2
        return CGSize(width: ceil(words) + room, height: 26)
    }()

    var body: some View {
        if comments.on, comments.spot(section) != nil {
            Color.clear
                .frame(width: Self.size.width, height: Self.size.height)
                .commentFrame("pill.\(section)")
                .alignmentGuide(.firstTextBaseline) { $0.height / 2 + 6 }
                .accessibilityHidden(true)
        }
    }
}

/// Room after a section's name for its count, while it has open comments (the layer draws the count there).
struct CommentCountSlot: View {
    let section: String
    let comments: CommentModel

    var body: some View {
        let count = comments.messageCount(for: section)
        if count > 0 {
            Color.clear
                .frame(width: CommentPin.width(count), height: 20)
                .padding(.leading, 2)
                .commentFrame("count.\(section)")
                .alignmentGuide(.firstTextBaseline) { $0.height / 2 + 5 }
                .accessibilityHidden(true)
        }
    }
}

// MARK: - The layer

/// Where the layer puts each of its parts.
enum CommentPlace: Equatable, Sendable {
    /// The whole page: what catches the pointer in the mode.
    case fill
    /// Exactly this frame: a ring.
    case frame(CGRect)
    /// On an item's top right corner: its count.
    case corner(CGRect)
    /// Inside a row, at its end, vertically centred: a deal's count (the row keeps the room).
    case inRow(CGRect)
    /// On a ring, clear of the pills, inside what shows: the one badge.
    case badge(CGRect, [CGRect])
    /// At a point: a section's pill or count, in the room its heading keeps.
    case origin(CGPoint)
    /// Centred on a point: a words' marker in the margin.
    case marker(CGPoint)
    /// Under (or over) what it is about: the box.
    case box(CGRect)
    /// Over a selection's first line: the bubble.
    case bubble(CGRect)
}

private struct CommentPlaceKey: LayoutValueKey {
    static let defaultValue = CommentPlace.fill
}

/// Places the layer's parts over the page: each where its `CommentPlace` says, the badge and the box by the rules of
/// `CommentBadge` and `CommentBoxPlacement`, inside what shows of the page.
private struct CommentPlacer: Layout {
    var visible: CGRect

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        proposal.replacingUnspecifiedDimensions()
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for subview in subviews {
            let frame: CGRect
            switch subview[CommentPlaceKey.self] {
            case .fill:
                frame = CGRect(origin: .zero, size: bounds.size)
            case .frame(let rect):
                frame = rect
            case .corner(let item):
                let size = subview.sizeThatFits(.unspecified)
                let x = min(item.maxX - size.width * 0.62, visible.maxX - size.width - 2)
                frame = CGRect(x: x, y: item.minY - size.height * 0.45, width: size.width, height: size.height)
            case .inRow(let row):
                frame = CommentPin.place(inRow: row, size: subview.sizeThatFits(.unspecified))
            case .badge(let ring, let pills):
                frame = CommentBadge.place(ring: ring, size: subview.sizeThatFits(.unspecified), visible: visible, avoiding: pills)
            case .origin(let point):
                frame = CGRect(origin: point, size: subview.sizeThatFits(.unspecified))
            case .marker(let center):
                let size = subview.sizeThatFits(.unspecified)
                frame = CGRect(x: center.x - size.width / 2, y: center.y - size.height / 2, width: size.width, height: size.height)
            case .box(let anchor):
                let width = min(CommentBox.width, max(200, visible.width - 2 * CommentBoxPlacement.margin))
                let height = subview.sizeThatFits(ProposedViewSize(width: width, height: nil)).height
                frame = CommentBoxPlacement.place(anchor: anchor, size: CGSize(width: width, height: height), visible: visible)
            case .bubble(let words):
                let size = subview.sizeThatFits(.unspecified)
                let x = min(max(words.midX - size.width / 2, visible.minX + 8), max(visible.minX + 8, visible.maxX - 8 - size.width))
                frame = CGRect(x: x, y: max(visible.minY + 4, words.minY - size.height - 10), width: size.width, height: size.height)
            }
            subview.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY), anchor: .topLeading,
                          proposal: ProposedViewSize(width: frame.width, height: frame.height))
        }
    }
}

/// The layer over the page: in the mode what catches the pointer, the rings and the one badge, the section pills; in
/// the mode and out of it the marks (an item's count, a section's count, a words' marker), the bubble and the box.
private struct CommentLayer: View {
    let model: AppModel
    let frames: [String: CGRect]
    let size: CGSize

    private var comments: CommentModel { model.comments }

    var body: some View {
        let comments = self.comments
        let visible = comments.visible.isEmpty ? CGRect(origin: .zero, size: size) : comments.visible.intersection(CGRect(origin: .zero, size: size))
        let spots = comments.source?.spots ?? []
        let pills = spots.filter(\.isSection).compactMap { frames["pill.\($0.key)"] }
        let boxKey = comments.boxRing
        let named = comments.on ? comments.badgeKey : nil
        CommentPlacer(visible: visible.isNull ? CGRect(origin: .zero, size: size) : visible) {
            if comments.on, !spots.isEmpty {
                CommentCatcher(comments: comments, frames: frames)
                    .layoutValue(key: CommentPlaceKey.self, value: .fill)
            }
            // The box's target, then what the pointer or the keyboard is on.
            if let boxKey, let frame = frames["spot.\(boxKey)"] {
                ring(frame, section: boxKey.hasPrefix("section."), strong: true)
            }
            if comments.on {
                ForEach(comments.ringedKeys, id: \.self) { key in
                    if let frame = frames["spot.\(key)"] { ring(frame, section: key.hasPrefix("section."), strong: key == comments.keyed && comments.lastInput == .keyboard) }
                }
            }
            marks(spots: spots, visible: visible)
            if comments.on {
                ForEach(spots.filter(\.isSection), id: \.key) { spot in
                    if let slot = frames["pill.\(spot.key)"] {
                        CommentSectionPill(spot: spot, comments: comments)
                            .layoutValue(key: CommentPlaceKey.self, value: .origin(slot.origin))
                    }
                }
            }
            if let named, let spot = comments.spot(named), let frame = frames["spot.\(named)"] {
                CommentBadgeView(type: spot.type)
                    .layoutValue(key: CommentPlaceKey.self, value: .badge(ring(of: frame, section: spot.isSection), pills))
            }
            if comments.on, comments.selection != nil, let words = frames["selection"] {
                CommentBubble { comments.commentOnSelection() }
                    .layoutValue(key: CommentPlaceKey.self, value: .bubble(words))
            }
            if comments.box != nil {
                CommentBox(model: model)
                    .layoutValue(key: CommentPlaceKey.self, value: .box(boxAnchor(visible: visible)))
            }
        }
        .onChange(of: frames, initial: true) { _, next in comments.frames = next }
    }

    private func ring(of frame: CGRect, section: Bool) -> CGRect {
        let pad: CGFloat = section ? 10 : 6
        return frame.insetBy(dx: -pad, dy: -pad)
    }

    private func ring(_ frame: CGRect, section: Bool, strong: Bool) -> some View {
        RoundedRectangle(cornerRadius: Tokens.Radius.rMd)
            .fill(CommentInk.alpha(strong ? 0.07 : 0.05))
            .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rMd).stroke(strong ? CommentInk.mark : CommentInk.alpha(0.75), lineWidth: strong ? 2 : 1.5))
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .layoutValue(key: CommentPlaceKey.self, value: .frame(ring(of: frame, section: section)))
    }

    /// Where the box opens: under the words it is about, under a section's heading, under its item.
    private func boxAnchor(visible: CGRect) -> CGRect {
        switch comments.box {
        case .draft(let spot, let words?):
            if let light = frames["light.draft"] { return light }
            return frames["spot.\(spot.key)"] ?? fallback(visible, words.field)
        case .draft(let spot, nil):
            return (spot.isSection ? frames["head.\(spot.key)"] : nil) ?? frames["spot.\(spot.key)"] ?? fallback(visible, spot.key)
        case .thread(let id):
            if let light = frames["light.\(id.rawValue)"] { return light }
            guard let spot = comments.boxSpot else { return fallback(visible, id.rawValue) }
            return (spot.isSection ? frames["head.\(spot.key)"] : nil) ?? frames["spot.\(spot.key)"] ?? fallback(visible, spot.key)
        case nil:
            return fallback(visible, "")
        }
    }

    /// A comment on something the page does not show: the box at the top of what shows.
    private func fallback(_ visible: CGRect, _: String) -> CGRect {
        CGRect(x: visible.midX - CommentBox.width / 2, y: visible.minY + 8, width: 0, height: 0)
    }

    /// The marks, in the mode and out of it: an item's count on its corner, a section's after its name, a words' marker
    /// in the margin level with the words.
    @ViewBuilder
    private func marks(spots: [CommentSpot], visible: CGRect) -> some View {
        ForEach(spots, id: \.key) { spot in
            let count = comments.messageCount(for: spot.key)
            if count > 0, let thread = comments.openThread(on: spot.key) {
                let label = "\(spot.what): \(count) \(count == 1 ? "message" : "messages")\(comments.unread(thread) ? ", a new answer" : ""). Open the thread"
                if spot.isSection {
                    if let slot = frames["count.\(spot.key)"] {
                        CommentPin(count: count, mode: comments.on, unread: comments.unread(thread), label: label) { comments.openThread(thread.id) }
                            .accessibilityIdentifier("comment.count.\(spot.key)")
                            .layoutValue(key: CommentPlaceKey.self, value: .origin(slot.origin))
                    }
                } else if let frame = frames["spot.\(spot.key)"] {
                    CommentPin(count: count, mode: comments.on, unread: comments.unread(thread), label: label) { comments.openThread(thread.id) }
                        .accessibilityIdentifier("comment.pin.\(spot.key)")
                        .layoutValue(key: CommentPlaceKey.self, value: spot.type == "Deal" ? .inRow(frame) : .corner(frame))
                }
            }
        }
        ForEach(comments.threads.filter { $0.state == .open }, id: \.id) { thread in
            if case .words(let target) = thread.target, let light = frames["light.\(thread.id.rawValue)"] {
                let field = frames["words.\(CommentAnchors.itemKey(target.item.kind, target.item.id)).\(target.words.field)"] ?? light
                let margin = marginX(for: field, visible: visible)
                CommentPin(count: thread.messages.count, mode: comments.on, unread: comments.unread(thread), round: true,
                           label: "Highlighted words \u{201C}\(target.words.quote)\u{201D}: \(thread.messages.count) \(thread.messages.count == 1 ? "message" : "messages"). Open the thread") {
                    comments.openThread(thread.id)
                }
                .accessibilityIdentifier("comment.marker.\(thread.id.rawValue)")
                .layoutValue(key: CommentPlaceKey.self, value: .marker(CGPoint(x: margin, y: light.midY)))
            }
        }
    }

    /// The margin beside the section that holds the words: just right of it, inside what shows.
    private func marginX(for field: CGRect, visible: CGRect) -> CGFloat {
        let sections = (comments.source?.spots ?? []).filter(\.isSection).compactMap { frames["spot.\($0.key)"] }
        let holder = sections.filter { $0.contains(CGPoint(x: field.midX, y: field.midY)) }.min { $0.width * $0.height < $1.width * $1.height }
        let right = (holder ?? field).maxX + 18
        return min(right, visible.maxX - 14)
    }
}

/// In the mode: what is under the pointer is ringed, and a click comments on it. The page's own links and buttons step
/// aside until the mode is left; words stay selectable (they are holes in it).
private struct CommentCatcher: View {
    let comments: CommentModel
    let frames: [String: CGRect]
    /// The target this layer last said the pointer is on.
    @State private var over: String?

    var body: some View {
        let holes = frames.filter { $0.key.hasPrefix("words.") }.map(\.value)
        Color.clear
            .contentShape(CatcherShape(holes: holes), eoFill: true)
            .onContinuousHover(coordinateSpace: .local) { phase in
                // Leaving takes back only what this layer said: a section's pill may have said where the pointer is since.
                switch phase {
                case .active(let point):
                    let key = spot(at: point)
                    if let key { comments.point(at: key) } else if let over { comments.pointerLeft(over) }
                    over = key
                case .ended:
                    if let over { comments.pointerLeft(over) }
                    over = nil
                }
            }
            .gesture(SpatialTapGesture().onEnded { value in
                if let key = spot(at: value.location), let spot = comments.spot(key) {
                    if comments.boxSpot?.key != key { comments.open(spot) }
                } else {
                    comments.closeBox()
                    comments.clearSelection()
                }
            })
            .pointerStyle(CommentPointer.style)
            .accessibilityHidden(true)
    }

    private func spot(at point: CGPoint) -> String? {
        CommentBadge.target(at: point, spots: comments.source?.spots ?? [], frames: frames)
    }
}

/// The page with holes where words are.
private struct CatcherShape: Shape {
    let holes: [CGRect]

    func path(in rect: CGRect) -> Path {
        var path = Path(rect)
        for hole in holes { path.addRect(hole) }
        return path
    }
}

/// What a click would comment on, named in the workspace colour: one at a time.
private struct CommentBadgeView: View {
    let type: String

    var body: some View {
        Text(type)
            .font(Fonts.sans(Tokens.FontSize.fs3xs, weight: 600))
            .tracking(0.1)
            .foregroundStyle(Palette.inkFg)
            .lineLimit(1)
            .fixedSize()
            .padding(.horizontal, 8)
            .frame(height: 19)
            .background(Capsule().fill(CommentInk.mark))
            .allowsHitTesting(false)
            .accessibilityElement()
            .accessibilityLabel(type)
            .accessibilityIdentifier("comment.badge")
    }
}

/// "Comment on this section", in its heading, in the mode (`.cm-sec`).
private struct CommentSectionPill: View {
    let spot: CommentSpot
    let comments: CommentModel

    var body: some View {
        let id = spot.key.dropFirst("section.".count)
        Button { comments.open(spot) } label: {
            HoverReader { hovering in
                HStack(spacing: 6) {
                    CommentGlyph(size: 13).foregroundStyle(CommentInk.mark)
                    Text("Comment on this section").font(Fonts.sans(Tokens.FontSize.fsXs, weight: 500)).foregroundStyle(Palette.text)
                        .lineLimit(1).fixedSize()
                }
                .padding(.leading, 9).padding(.trailing, 11)
                .frame(height: CommentPillSlot.size.height)
                .background(Capsule().fill(CommentInk.alpha(hovering || comments.keyed == spot.key ? 0.24 : 0.12)))
                .contentShape(Capsule())
                .onChange(of: hovering) { _, now in
                    if now { comments.point(at: spot.key) } else { comments.pointerLeft(spot.key) }
                }
            }
        }
        .buttonStyle(.plain)
        .frame(width: CommentPillSlot.size.width, alignment: .trailing)
        .accessibilityLabel("Comment on this section: \(spot.name)")
        .accessibilityAddTraits(comments.keyed == spot.key ? .isSelected : [])
        .accessibilityIdentifier("comment.section.\(id)")
    }
}

/// A mark: an item's or a section's count of messages, or the words' marker in the margin (`.cm-pin`). In the mode it
/// takes the workspace colour; outside it it stays, quietly, and still opens its thread.
struct CommentPin: View {
    let count: Int
    let mode: Bool
    var unread = false
    var round = false
    let label: String
    let open: () -> Void

    static func width(_ count: Int) -> CGFloat { CGFloat(30 + 7 * String(count).count) }

    /// How far in from a row's end its count stands.
    nonisolated static let rowInset: CGFloat = 8

    /// The count of a row (a deal's): inside the row at its end, vertically centred on it, never on the divider between
    /// two rows. The row keeps the room for it (`rowRoom`).
    nonisolated static func place(inRow row: CGRect, size: CGSize) -> CGRect {
        CGRect(x: row.maxX - rowInset - size.width, y: row.midY - size.height / 2, width: size.width, height: size.height)
    }

    /// What a row gives up at its end while it carries a count: the count, its inset and a gap before it.
    static func rowRoom(_ count: Int) -> CGFloat { width(count) + rowInset + 8 }

    var body: some View {
        Button(action: open) {
            HoverReader { hovering in
                HStack(spacing: 4) {
                    if !round { CommentGlyph(size: 11) }
                    Text("\(count)").font(Fonts.sans(Tokens.FontSize.fs2xs, weight: 600)).monospacedDigit()
                }
                .foregroundStyle(mode ? Palette.inkFg : (hovering ? Palette.text : Palette.text2))
                .padding(.leading, round ? 0 : 6).padding(.trailing, round ? 0 : 7)
                .frame(minWidth: 20, minHeight: 20)
                .frame(width: round ? 20 : nil)
                .background(Capsule().fill(mode ? CommentInk.mark : (hovering ? Palette.field : Palette.raised)))
                .overlay(Capsule().strokeBorder(mode ? .clear : Palette.rim, lineWidth: 1).allowsHitTesting(false))
                .overlay(alignment: .topTrailing) {
                    if unread {
                        Circle().fill(mode ? Palette.textHi : CommentInk.mark).frame(width: 7, height: 7)
                            .overlay(Circle().stroke(Palette.bg, lineWidth: 2))
                            .padding(.top, -2).padding(.trailing, -2)
                    }
                }
                .shadow(color: .black.opacity(0.35), radius: 4, y: 2)
                .contentShape(Capsule())
            }
        }
        .buttonStyle(.plain)
        .fixedSize()
        .accessibilityLabel(label)
        .help("Open the thread")
    }
}

/// The selection's bubble: Comment on the selected words (`.cm-bub`).
private struct CommentBubble: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HoverReader { hovering in
                HStack(spacing: 7) {
                    CommentGlyph(size: 13).foregroundStyle(CommentInk.mark)
                    Text("Comment").font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600)).foregroundStyle(Palette.text)
                }
                .padding(.leading, 10).padding(.trailing, 13)
                .frame(height: 32)
                .background(Capsule().fill(hovering ? Palette.field : Palette.raised))
                .overlay(Capsule().strokeBorder(Palette.rim, lineWidth: 1).allowsHitTesting(false))
                .shadow(color: .black.opacity(0.5), radius: 28, y: 20)
                .contentShape(Capsule())
            }
        }
        .buttonStyle(.plain)
        .fixedSize()
        .accessibilityLabel("Comment on the selected words")
        .accessibilityIdentifier("comment.bubble")
    }
}

// MARK: - The box

/// The box: a comment being written, then its thread, anchored to what it is about (`.cm-pop`): what it is about (and
/// the words), the messages, who it goes to, the field; Resolve once it is a thread.
struct CommentBox: View {
    nonisolated static let width: CGFloat = 344

    let model: AppModel
    @FocusState private var field: Bool
    @State private var choosing = false
    @State private var messagesHeight: CGFloat = 0

    private var comments: CommentModel { model.comments }

    var body: some View {
        let comments = self.comments
        let spot = comments.boxSpot
        let thread = comments.boxThread
        VStack(alignment: .leading, spacing: 0) {
            // The parts with the box's controls say the keyboard is in the box; the messages, whose words can be selected,
            // do not.
            header(spot: spot, thread: thread)
                .focusedValue(\.commentSurface, .box)
            if let thread {
                messages(thread)
            }
            if let words = comments.failure {
                FailureLine(words: words, id: "comment.box.failure") { comments.dismissFailure() }
                    .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rMd))
                    .padding(.horizontal, 8).padding(.bottom, 8)
                    .focusedValue(\.commentSurface, .box)
            }
            if thread == nil || comments.canReply {
                compose(thread: thread)
                    .focusedValue(\.commentSurface, .box)
            }
        }
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).fill(Palette.raised))
        .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).strokeBorder(Palette.rim, lineWidth: 1).allowsHitTesting(false))
        .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rXl))
        .shadow(color: .black.opacity(0.62), radius: 40, y: 28)
        .shadow(color: .black.opacity(0.4), radius: 6, y: 2)
        .contentShape(RoundedRectangle(cornerRadius: Tokens.Radius.rXl))
        .onTapGesture {}
        .pointerStyle(.default)
        .accessibilityElement(children: .contain)
        .accessibilityLabel((thread == nil ? "Comment on " : "Comments on ") + (spot.map(\.what) ?? "the page"))
        .accessibilityIdentifier("comment.box")
        // Tab goes through the box's own controls before it leaves the box, as between a window's controls. Without the
        // section, Tab follows the window's layout order, row by row: the box floats over the page, and a sidebar row
        // beside its To chip came first, so Tab from the field went to the sidebar.
        .focusSection()
        .onAppear { takeKeyboard() }
        .onChange(of: comments.fieldRequest) { _, _ in takeKeyboard() }
    }

    /// The field takes the keyboard, and asks again a moment later: the click that opened the box may still be handing
    /// the keyboard around (as the chat's composer does).
    private func takeKeyboard() {
        field = true
        for delay in [0.05, 0.3] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { field = true }
        }
    }

    private func header(spot: CommentSpot?, thread: Cockpit.CommentView?) -> some View {
        let words = comments.boxWords
        let type = words != nil ? "Words" : (spot?.type ?? "Page")
        let name = spot?.name ?? ""
        let title = words != nil ? "Words in \(name)" : "\(type) \u{B7} \(name)"
        return HStack(alignment: .top, spacing: 6) {
            VStack(alignment: .leading, spacing: 6) {
                Text("\(Text(type).font(Fonts.sans(Tokens.FontSize.fsXs, weight: 600)).foregroundStyle(Palette.text2))\(Text(words != nil ? " in \(name)" : " \u{B7} \(name)").foregroundStyle(Palette.muted))")
                    .font(Fonts.sans(Tokens.FontSize.fsXs))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityElement()
                    .accessibilityLabel(title)
                    .accessibilityIdentifier("comment.box.title")
                if let words {
                    Text("\u{201C}\(words.quote)\u{201D}")
                        .font(Fonts.serif(Tokens.FontSize.fsMd, italic: true)).foregroundStyle(Palette.text2)
                        .lineLimit(4)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.leading, 10)
                        .overlay(alignment: .leading) { Rectangle().fill(CommentInk.mark).frame(width: 2) }
                        .accessibilityElement()
                        .accessibilityLabel(words.quote)
                        .accessibilityIdentifier("comment.box.quote")
                }
            }
            .padding(.top, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            if let thread {
                if thread.state == .resolved {
                    Button("Reopen") { Task { await comments.reopen() } }
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true, sides: 11))
                        .disabled(comments.sending)
                        .accessibilityIdentifier("comment.box.reopen")
                } else {
                    Button { Task { await comments.resolve() } } label: {
                        HStack(spacing: 6) {
                            IconView(name: "check", size: 13)
                            Text("Resolve")
                        }
                    }
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true, sides: 11))
                    .disabled(comments.sending)
                    .accessibilityLabel("Resolve")
                    .accessibilityIdentifier("comment.box.resolve")
                }
            }
            Button { model.closeCommentBox() } label: { IconView(name: "x", size: 14) }
                .buttonStyle(IconButtonStyle())
                .accessibilityLabel("Close")
                .accessibilityIdentifier("comment.box.close")
                .help("Close (Esc)")
        }
        .padding(.leading, 14).padding(.trailing, 8).padding(.top, 10).padding(.bottom, 8)
    }

    private func messages(_ thread: Cockpit.CommentView) -> some View {
        let now = model.comments.hubNow
        return ScrollView {
            VStack(alignment: .leading, spacing: 13) {
                if let changed = CommentThreadWords.changedWords(thread) {
                    // The comment keeps the words it was made on, as they were; it says they are not the page's now.
                    VStack(alignment: .leading, spacing: 4) {
                        Text(changed.says).font(Fonts.sans(Tokens.FontSize.fsXs, weight: 600)).foregroundStyle(Palette.warn)
                        Text("\u{201C}\(changed.quote)\u{201D}")
                            .font(Fonts.serif(Tokens.FontSize.fsSm, italic: true)).foregroundStyle(Palette.text2)
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("\(changed.says) \(changed.quote)")
                    .accessibilityIdentifier("comment.box.changed")
                }
                ForEach(Array(thread.messages.enumerated()), id: \.element.id) { index, message in
                    VStack(alignment: .leading, spacing: 3) {
                        CommentMessageRow(message: message, me: model.workspace?.me.id, now: now)
                            .accessibilityIdentifier("comment.box.message.\(index)")
                        if index == 0 {
                            // Its own element: who the comment went to, under the comment.
                            Text("Sent to \(thread.recipient.name)")
                                .font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
                                .padding(.leading, 31)
                                .accessibilityIdentifier("comment.box.sent")
                        }
                    }
                }
                switch CommentThreadWords.state(thread) {
                case .waiting(let name):
                    Text("Waiting for \(name)\u{2019}s answer")
                        .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted)
                        .padding(.leading, 31)
                        .accessibilityIdentifier("comment.box.waiting")
                case .resolved:
                    HStack(spacing: 5) {
                        IconView(name: "check", size: 12)
                        Text("Resolved")
                    }
                    .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                    .frame(maxWidth: .infinity)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("comment.box.resolved")
                case .answered, .notice:
                    EmptyView()
                }
            }
            .padding(.horizontal, 14).padding(.top, 10).padding(.bottom, 12)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { messagesHeight = $0 }
        }
        .scrollIndicators(.automatic)
        .frame(height: min(max(messagesHeight, 1), 300))
        .overlay(alignment: .top) { Rectangle().fill(Palette.rim).frame(height: 1) }
        .defaultScrollAnchor(.bottom)
    }

    private func compose(thread: Cockpit.CommentView?) -> some View {
        @Bindable var comments = comments
        let to = comments.recipientName
        return CommentComposer(
            placeholder: thread == nil ? "Comment for \(to)" : "Reply to \(to)",
            draft: $comments.draft, field: $field,
            fieldLabel: thread == nil ? "Comment" : "Reply", fieldID: "comment.box.field",
            onSubmit: { Task { await comments.submit() } }
        ) {
            if choosing, thread == nil {
                recipientList
            }
        } tools: {
            HStack(spacing: 6) {
                toChip(to: to, changeable: thread == nil)
                Spacer(minLength: 4)
                Text("\u{21B5} to send").font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
                    .lineLimit(1).fixedSize()
                    .accessibilityHidden(true)
                RoundSendButton(state: .send(enabled: comments.canSend), diameter: 30, sendID: "comment.box.send", stopID: "comment.box.stop",
                                onSend: { Task { await comments.submit() } }, onStop: {})
                    .accessibilityLabel("Send to \(to)")
            }
        }
        .padding(.horizontal, 8).padding(.bottom, 8)
        .padding(.top, thread == nil ? 0 : 8)
    }

    /// "To Manager": who the comment goes to, before it is sent; pressed, the agents of the page to choose from. A reply
    /// goes to the thread's agent.
    private func toChip(to: String, changeable: Bool) -> some View {
        Button { if changeable { choosing.toggle() } } label: {
            HoverReader { hovering in
                HStack(spacing: 6) {
                    Text("To").font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.text2).padding(.leading, 4)
                    CommentAvatar(name: to, person: false, size: 20)
                    Text(to).font(Fonts.sans(Tokens.FontSize.fsSm, weight: 600)).foregroundStyle(Palette.text).lineLimit(1)
                    if changeable { IconView(name: "down", size: 12).foregroundStyle(Palette.text2) }
                }
                .padding(.leading, 4).padding(.trailing, 8)
                .frame(height: 28)
                .background(Capsule().fill(changeable && (hovering || choosing) ? Palette.fillHover : Palette.fill))
                .contentShape(Capsule())
            }
        }
        .buttonStyle(.plain)
        .disabled(!changeable)
        .accessibilityLabel("To \(to)")
        .accessibilityHint(changeable ? "Change who it goes to" : "")
        .accessibilityIdentifier("comment.box.to")
    }

    /// The agents a comment can go to: the Manager first, then the page's agents (`.cm-tomenu`).
    private var recipientList: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(comments.recipients, id: \.id) { actor in
                Button {
                    comments.choose(actor)
                    choosing = false
                    field = true
                } label: {
                    HoverReader { hovering in
                        HStack(spacing: 9) {
                            CommentAvatar(name: actor.name, person: false, size: 22)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(actor.name).font(Fonts.sans(Tokens.FontSize.fsSm, weight: 600)).foregroundStyle(Palette.text)
                                if let role = actor.text ?? actor.role {
                                    Text(role).font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(hovering ? Palette.text2 : Palette.muted).lineLimit(1)
                                } else if actor.id == CommentAnchors.manager.id {
                                    Text("Sees every lane and every topic").font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(hovering ? Palette.text2 : Palette.muted)
                                }
                            }
                            Spacer(minLength: 4)
                            if comments.isRecipient(actor) { IconView(name: "check", size: 13).foregroundStyle(CommentInk.mark) }
                        }
                        .padding(.leading, 8).padding(.trailing, 10).padding(.vertical, 5)
                        .frame(minHeight: 40)
                        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(hovering ? Palette.fill : .clear))
                        .contentShape(Rectangle())
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel(actor.name)
                .accessibilityIdentifier("comment.box.to.\(actor.id.rawValue)")
            }
        }
        .padding(4)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rMd).fill(Palette.raised))
        .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rMd).strokeBorder(Palette.rim, lineWidth: 1).allowsHitTesting(false))
        .padding(.bottom, 4)
    }
}

/// An avatar in the box and the panel: the Manager's mark, an agent's letter in a rounded square, a person's round.
struct CommentAvatar: View {
    let name: String
    let person: Bool
    var size: CGFloat = 22

    var body: some View {
        if !person, name == CommentAnchors.manager.name {
            IconView(name: "mark", size: size - 2).foregroundStyle(Palette.text).frame(width: size, height: size)
        } else {
            ConversationAvatar(author: person ? .person(name) : .agent(name), size: size)
        }
    }
}

/// The comment field and its controls (`.cm-compose`).
struct CommentComposer<Header: View, Tools: View>: View {
    let placeholder: String
    @Binding var draft: String
    let field: FocusState<Bool>.Binding
    let fieldLabel: String
    let fieldID: String
    let onSubmit: () -> Void
    @ViewBuilder var header: Header
    @ViewBuilder var tools: Tools

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            header
            TextField(placeholder, text: $draft, axis: .vertical)
                .textFieldStyle(.plain)
                .font(Fonts.sans(Tokens.FontSize.fsMd))
                .foregroundStyle(Palette.text)
                .lineLimit(2...6)
                .focused(field)
                .caretAtEnd(focused: field.wrappedValue, text: draft)
                .onSubmit(onSubmit)
                .padding(.horizontal, 2).padding(.top, 6).padding(.bottom, 4)
                .frame(minHeight: 44, alignment: .topLeading)
                .accessibilityLabel(fieldLabel)
                .accessibilityIdentifier(fieldID)
            tools
        }
        .padding(.leading, 10).padding(.trailing, 6).padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.field))
        .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rLg)
            .strokeBorder(field.wrappedValue ? Palette.edge : Palette.rim, lineWidth: 1).allowsHitTesting(false))
    }
}

/// One message of a thread: who and when, then the words (`.cm-msg`).
struct CommentMessageRow: View {
    let message: Cockpit.CommentMessage
    let me: Cockpit.PersonId?
    let now: Date

    var body: some View {
        let notice = message.system == true
        let mine = !notice && (message.author.id == me || (me == nil && message.author.kind == .person))
        let name = notice ? "Notice" : mine ? "You" : message.author.name
        HStack(alignment: .top, spacing: 9) {
            CommentAvatar(name: message.author.name, person: message.author.kind == .person, size: 22)
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    Text(name).font(Fonts.sans(Tokens.FontSize.fsSm, weight: 600)).foregroundStyle(Palette.text)
                    Text(CommentThreadWords.when(message.at, now: now)).font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
                }
                .padding(.top, 2)
                Text(PageLinkWords.plain(message.text))
                    .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(mine ? Palette.text : Palette.prose)
                    .lineBox(size: Tokens.FontSize.fsMd, multiple: Tokens.LineHeight.lhBody)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(name): \(message.text)")
    }
}

// MARK: - The panel

/// The Comments panel, where the chat docks: the page's comments, open ones first, each naming what it points at and who
/// answered; choosing one brings it into view and opens its thread there (`.cm-panel`).
struct CommentsPanel: View {
    let model: AppModel

    var body: some View {
        let comments = model.comments
        let open = comments.threads.filter { $0.state == .open }
        let resolved = comments.threads.filter { $0.state != .open }
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 0) {
                    Text("Comments").font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600)).foregroundStyle(Palette.text)
                        .frame(height: 28)
                        .accessibilityAddTraits(.isHeader)
                    Text("\(comments.source?.name ?? "This page") \u{B7} \(open.count) open \u{B7} \(resolved.count) resolved")
                        .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                        .padding(.top, -3)
                        .accessibilityIdentifier("comment.panel.sub")
                }
                Spacer(minLength: 8)
                Button { model.toggleCommentsPanel() } label: { IconView(name: "x", size: 14) }
                    .buttonStyle(IconButtonStyle())
                    .accessibilityLabel("Close comments")
                    .accessibilityIdentifier("comment.panel.close")
            }
            .padding(.leading, 18).padding(.trailing, 12).padding(.top, 12).padding(.bottom, 10)
            .overlay(alignment: .bottom) { Rectangle().fill(Palette.rim).frame(height: 1) }
            ScrollView {
                VStack(alignment: .leading, spacing: 4) {
                    if comments.threads.isEmpty {
                        Text(comments.loadFailure ?? "No comments on this page yet. Press C, then click anything on the page to comment on it.")
                            .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.text2)
                            .lineBox(size: Tokens.FontSize.fsMd, multiple: 1.5)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 8).padding(.vertical, 18)
                    }
                    if !open.isEmpty { heading("Open \u{B7} \(open.count)") }
                    ForEach(Array(open.enumerated()), id: \.element.id) { index, thread in entry(thread, index: index) }
                    if !resolved.isEmpty { heading("Resolved \u{B7} \(resolved.count)") }
                    ForEach(Array(resolved.enumerated()), id: \.element.id) { index, thread in entry(thread, index: open.count + index) }
                }
                .padding(.horizontal, 10).padding(.top, 6).padding(.bottom, 14)
            }
            .scrollIndicators(.automatic)
            HStack(spacing: 6) {
                if comments.on {
                    Text("Click anything on the page to comment \u{B7}")
                    Text("Esc").font(Fonts.sans(Tokens.FontSize.fs2xs, weight: 500)).padding(.horizontal, 5).frame(height: 18)
                        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXs).fill(Palette.fill))
                    Text("leaves the mode")
                } else {
                    Text("Press")
                    Text("C").font(Fonts.sans(Tokens.FontSize.fs2xs, weight: 500)).padding(.horizontal, 5).frame(height: 18)
                        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXs).fill(Palette.fill))
                    Text("to comment on the page")
                }
            }
            .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
            .lineLimit(1)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .padding(.leading, 18).padding(.trailing, 14)
            .overlay(alignment: .top) { Rectangle().fill(Palette.rim).frame(height: 1) }
            .accessibilityElement(children: .combine)
        }
        .background(Palette.raised)
        .overlay(alignment: .leading) { Rectangle().fill(Palette.line).frame(width: 1).allowsHitTesting(false) }
        .landmark("comment.panel", label: "Comments")
        .focusedValue(\.commentSurface, .panel)
    }

    private func heading(_ words: String) -> some View {
        HStack(spacing: 8) {
            Text(words).font(Fonts.sans(Tokens.FontSize.fs2xs, weight: 600)).foregroundStyle(Palette.muted)
            Rectangle().fill(Palette.rim).frame(height: 1)
        }
        .padding(.horizontal, 8).padding(.top, 12).padding(.bottom, 4)
        .accessibilityAddTraits(.isHeader)
    }

    private func entry(_ thread: Cockpit.CommentView, index: Int) -> some View {
        let comments = model.comments
        let current = comments.boxThread?.id == thread.id
        let resolved = thread.state != .open
        let state = CommentThreadWords.state(thread)
        let what = CommentThreadWords.what(thread)
        let first = thread.messages.first?.text ?? ""
        return Button { model.chooseComment(thread.id) } label: {
            HoverReader { hovering in
                VStack(alignment: .leading, spacing: 7) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        whatText(thread)
                            .lineLimit(1).truncationMode(.tail)
                        Spacer(minLength: 4)
                        if resolved {
                            HStack(spacing: 4) {
                                IconView(name: "check", size: 11)
                                Text("Resolved")
                            }
                            .font(Fonts.sans(Tokens.FontSize.fs2xs))
                        } else {
                            Text(CommentThreadWords.when(thread.at, now: comments.hubNow)).font(Fonts.sans(Tokens.FontSize.fs2xs))
                        }
                    }
                    .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(current ? Palette.text2 : Palette.muted)
                    if case .words(let target) = thread.target {
                        Text("\u{201C}\(target.words.quote)\u{201D}")
                            .font(Fonts.serif(Tokens.FontSize.fsSm, italic: true)).foregroundStyle(Palette.text2)
                            .lineLimit(2)
                            .padding(.leading, 10)
                            .overlay(alignment: .leading) { Rectangle().fill(CommentInk.mark).frame(width: 2) }
                        if thread.wordsChanged {
                            Text("These words have changed.").font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.warn)
                        }
                    }
                    Text(first).font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(resolved ? Palette.text2 : Palette.text)
                        .lineBox(size: Tokens.FontSize.fsMd, multiple: 1.45)
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 7) {
                        switch state {
                        case .answered(let name):
                            CommentAvatar(name: name, person: false, size: 18)
                        case .waiting:
                            Dot(color: CommentInk.mark)
                        case .notice:
                            Dot(color: Palette.warn)
                        case .resolved:
                            CommentAvatar(name: thread.recipient.name, person: thread.recipient.kind == .person, size: 18)
                        }
                        Text(CommentThreadWords.line(thread)).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(current ? Palette.text2 : Palette.muted)
                    }
                }
                .padding(.horizontal, 12).padding(.top, 11).padding(.bottom, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(current ? Palette.selected : (hovering ? Palette.hover : .clear)))
                .overlay(alignment: .leading) {
                    if current { Rectangle().fill(CommentInk.mark).frame(width: 2).padding(.vertical, 6) }
                }
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(what). \(first). \(CommentThreadWords.line(thread))")
        .accessibilityAddTraits(current ? [.isButton, .isSelected] : .isButton)
        .accessibilityIdentifier("comment.panel.entry.\(index)")
    }

    /// "Words in Forecast vs goal", "Deal · Brightmoor Retail": the kind in the second text colour.
    private func whatText(_ thread: Cockpit.CommentView) -> Text {
        switch thread.target {
        case .words(let target): Text("\(Text("Words").fontWeight(.semibold).foregroundStyle(Palette.text2)) in \(target.item.label)")
        case .item(let target): Text("\(Text(CommentThreadWords.type(target.item.kind)).fontWeight(.semibold).foregroundStyle(Palette.text2)) \u{B7} \(target.item.label)")
        case .section(let target): Text("\(Text("Section").fontWeight(.semibold).foregroundStyle(Palette.text2)) \u{B7} \(target.label)")
        }
    }
}

// MARK: - The note

/// The note after Resolve: the thread is closed, with Undo (`.receipt`).
struct CommentUndoNote: View {
    let model: AppModel

    var body: some View {
        let comments = model.comments
        HStack(spacing: 10) {
            IconView(name: "check", size: 14).foregroundStyle(Palette.ok)
            Text("Comment resolved").font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text)
            Button("Undo") { Task { await comments.undoResolve() } }
                .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                .accessibilityIdentifier("comment.undo.button")
            Button { comments.dismissUndo() } label: { IconView(name: "x", size: 12) }
                .buttonStyle(IconButtonStyle())
                .accessibilityLabel("Dismiss")
        }
        .padding(.leading, 14).padding(.trailing, 6).padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).fill(Palette.raised))
        .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).stroke(Palette.rim, lineWidth: 1).allowsHitTesting(false))
        .shadow(color: .black.opacity(0.5), radius: 20, y: 10)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Comment resolved")
        .accessibilityIdentifier("comment.undo")
    }
}

/// What a comment command that failed says when no box is open to say it (after Resolve closed it): one line on the page.
struct CommentFailureNote: View {
    let words: String
    let dismiss: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            Dot(color: Palette.warn)
            Text(words).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("comment.note.words")
            Button { dismiss() } label: { IconView(name: "x", size: 12) }
                .buttonStyle(IconButtonStyle())
                .accessibilityLabel("Dismiss")
                .accessibilityIdentifier("comment.note.dismiss")
        }
        .padding(.leading, 14).padding(.trailing, 6).padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).fill(Palette.raised))
        .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).stroke(Palette.rim, lineWidth: 1).allowsHitTesting(false))
        .shadow(color: .black.opacity(0.5), radius: 20, y: 10)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("comment.note")
    }
}
