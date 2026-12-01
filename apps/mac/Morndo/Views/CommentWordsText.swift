import AppKit
import SwiftUI

/// A text field of an item whose words can be commented on (the chart's line, the stuck box's story): drawn as the page
/// draws that text, selectable, with the comments' words lit in it. In the mode a selection offers the Comment bubble;
/// in the mode or out of it a click on lit words opens their thread. Where the lit words and the selection stand is
/// handed to the comment layer as anchors (`CommentFrames`), for the margin's markers and the bubble.
struct CommentWordsText: View {
    let text: String
    let item: Cockpit.CommentItem
    let field: String
    let comments: CommentModel
    var size: CGFloat
    var weight: CGFloat = 400
    var color: Color
    /// The line box as the page sets it (`cssLine`); nil for the face's own line height.
    var multiple: CGFloat?
    /// The target a plain click comments on in the mode.
    var clickKey: String?
    @State private var rects: [String: CGRect] = [:]

    private var itemKey: String { CommentAnchors.itemKey(item.kind, item.id) }

    var body: some View {
        let lights = comments.lit(field: field, item: itemKey, text: text)
        let current: Cockpit.CommentId? = if case .thread(let id) = comments.box { id } else { nil }
        let extra = multiple.map { size * $0 - CSSLine.drawn(size: size) } ?? 0
        WordsTextRepresentable(
            text: text, font: Fonts.nsFont(Fonts.sansRegular, size: size, weight: weight, optical: false), color: NSColor(color),
            lineSpacing: max(0, extra), inset: extra / 2, lights: lights, current: current, mode: comments.on,
            accent: ThemeState.shared.colors.sun, base: ThemeState.shared.colors.bg, identifier: "comment.words.\(field)",
            onSelect: { range in comments.select(item: item, field: field, text: text, range: range) },
            onOpen: { id in comments.openThread(id) },
            onClick: { if comments.on, let clickKey, let spot = comments.spot(clickKey) { comments.open(spot) } },
            onRects: { next in if rects != next { rects = next } }
        )
        .alignmentGuide(.firstTextBaseline) { _ in extra / 2 + Fonts.nsFont(Fonts.sansRegular, size: size, weight: weight, optical: false).ascender.rounded() }
        .overlay(alignment: .topLeading) {
            ZStack(alignment: .topLeading) {
                ForEach(rects.keys.sorted(), id: \.self) { key in
                    if let rect = rects[key] {
                        Color.clear
                            .frame(width: max(1, rect.width), height: max(1, rect.height))
                            .padding(.leading, rect.minX).padding(.top, rect.minY)
                            .commentFrame(key)
                    }
                }
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
        .commentFrame("words.\(itemKey).\(field)")
    }
}

/// The text view under `CommentWordsText`.
private struct WordsTextRepresentable: NSViewRepresentable {
    let text: String
    let font: NSFont
    let color: NSColor
    let lineSpacing: CGFloat
    let inset: CGFloat
    let lights: [CommentLight]
    let current: Cockpit.CommentId?
    let mode: Bool
    let accent: RGBA
    let base: RGBA
    let identifier: String
    let onSelect: @MainActor (NSRange) -> Void
    let onOpen: @MainActor (Cockpit.CommentId) -> Void
    let onClick: @MainActor () -> Void
    let onRects: @MainActor ([String: CGRect]) -> Void

    func makeNSView(context: Context) -> WordsTextView {
        let view = WordsTextView.make()
        view.delegate = context.coordinator
        return view
    }

    func updateNSView(_ view: WordsTextView, context: Context) {
        context.coordinator.parent = self
        view.handlers = (onOpen, onClick, onRects)
        view.mode = mode
        view.setAccessibilityIdentifier(identifier)
        view.show(text: text, font: font, color: color, lineSpacing: lineSpacing, inset: inset, lights: lights, current: current,
                  mode: mode, accent: accent, base: base)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView view: WordsTextView, context: Context) -> CGSize? {
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil }
        return view.fit(width: width)
    }

    func makeCoordinator() -> Coordinator { Coordinator(parent: self) }

    @MainActor
    final class Coordinator: NSObject, NSTextViewDelegate {
        var parent: WordsTextRepresentable

        init(parent: WordsTextRepresentable) { self.parent = parent }

        func textViewDidChangeSelection(_ notification: Notification) {
            guard let view = notification.object as? WordsTextView, !view.showing else { return }
            parent.onSelect(view.selectedRange())
            view.reportRects()
        }
    }
}

/// A text view that reads as the page's text: no background, no padding at the sides, not editable, selectable.
final class WordsTextView: NSTextView {
    var handlers: (open: @MainActor (Cockpit.CommentId) -> Void, click: @MainActor () -> Void, rects: @MainActor ([String: CGRect]) -> Void)?
    var mode = false
    /// While the text and its lights are being set, a selection change is not the person's.
    private(set) var showing = false
    private var lights: [CommentLight] = []
    private var pendingClick: DispatchWorkItem?
    private var shown: (text: String, key: String)?
    private var reported: [String: CGRect] = [:]

    override init(frame frameRect: NSRect, textContainer container: NSTextContainer?) {
        super.init(frame: frameRect, textContainer: container)
        setUp()
    }

    /// A text view with its own TextKit 1 stack: no padding at the line's sides, its width following the view's.
    static func make() -> WordsTextView {
        let storage = NSTextStorage()
        let layout = NSLayoutManager()
        storage.addLayoutManager(layout)
        let container = NSTextContainer(containerSize: NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        container.widthTracksTextView = true
        layout.addTextContainer(container)
        return WordsTextView(frame: .zero, textContainer: container)
    }

    required init?(coder: NSCoder) { nil }

    private func setUp() {
        isEditable = false
        isSelectable = true
        isRichText = true
        drawsBackground = false
        isVerticallyResizable = false
        isHorizontallyResizable = false
        textContainerInset = .zero
        isAutomaticLinkDetectionEnabled = false
        usesFindBar = false
        allowsUndo = false
        setAccessibilityRole(.staticText)
    }

    /// The text, its colour and line box, and its lit words: in the mode a fill in the workspace colour (stronger for
    /// the box's own), out of it a quiet underline.
    func show(text: String, font: NSFont, color: NSColor, lineSpacing: CGFloat, inset: CGFloat, lights: [CommentLight],
              current: Cockpit.CommentId?, mode: Bool, accent: RGBA, base: RGBA) {
        let key = "\(text)|\(font.fontName)|\(font.pointSize)|\(color)|\(lineSpacing)|\(inset)|\(lights.map { "\($0.range)\($0.comment?.rawValue ?? "-")" })|\(current?.rawValue ?? "")|\(mode)|\(accent)|\(base)"
        guard shown?.key != key else { return }
        showing = true
        defer { showing = false }
        let selection = selectedRange()
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = lineSpacing
        let attributed = NSMutableAttributedString(string: text, attributes: [.font: font, .foregroundColor: color, .paragraphStyle: paragraph])
        let length = (text as NSString).length
        for light in lights where NSMaxRange(light.range) <= length {
            let strong = light.comment == nil || light.comment == current
            if mode || strong {
                let fill = RGBA.mix(base, accent, strong ? 0.30 : 0.18)
                attributed.addAttributes([.backgroundColor: NSColor(Color(fill)), .foregroundColor: NSColor(strong ? Palette.textHi : Palette.text)], range: light.range)
            } else {
                attributed.addAttributes([.underlineStyle: NSUnderlineStyle.single.rawValue,
                                          .underlineColor: NSColor(Color(accent).opacity(0.7))], range: light.range)
            }
        }
        textStorage?.setAttributedString(attributed)
        textContainerInset = NSSize(width: 0, height: inset)
        self.lights = lights
        if shown?.text == text, NSMaxRange(selection) <= length {
            // Words the person selected that are now lit (the Comment bubble pressed, or their thread opened) are the
            // lit words: in the mode no selection sits over them, as a grey block over the workspace colour.
            let lit = mode && selection.length > 0 && lights.contains { light in
                (light.comment == nil || light.comment == current) && NSLocationInRange(selection.location, light.range)
                    && NSMaxRange(selection) <= NSMaxRange(light.range)
            }
            setSelectedRange(lit ? NSRange(location: NSMaxRange(selection), length: 0) : selection)
        }
        shown = (text, key)
        setAccessibilityValue(text)
        needsLayout = true
        DispatchQueue.main.async { [weak self] in self?.reportRects() }
    }

    /// The height of the text at a width (or its one line's width when none is offered). Measured in a text stack of its
    /// own: SwiftUI measures a view at several widths, down to none, before it places it at one, and measuring in the
    /// container that draws left the text laid out at the last width asked for until the next layout.
    func fit(width: CGFloat?) -> CGSize {
        guard let storage = textStorage else { return .zero }
        let target = width ?? CGFloat.greatestFiniteMagnitude
        let measured = NSTextStorage(attributedString: storage)
        let layout = NSLayoutManager()
        measured.addLayoutManager(layout)
        let container = NSTextContainer(containerSize: NSSize(width: target, height: .greatestFiniteMagnitude))
        container.lineFragmentPadding = 0
        layout.addTextContainer(container)
        layout.ensureLayout(for: container)
        let used = layout.usedRect(for: container)
        return CGSize(width: width ?? ceil(used.width), height: ceil(used.height) + textContainerInset.height * 2)
    }

    override func layout() {
        super.layout()
        if let container = textContainer, container.containerSize.width != bounds.width, bounds.width > 0 {
            container.containerSize = NSSize(width: bounds.width, height: .greatestFiniteMagnitude)
        }
        // After this layout pass, not inside it: the rects go into the page's state.
        DispatchQueue.main.async { [weak self] in self?.reportRects() }
    }

    /// Where each comment's words begin (their first line), and the selection's first line, in this view.
    func reportRects() {
        guard let layout = layoutManager, let container = textContainer, let rects = handlers?.rects else { return }
        func firstLine(_ range: NSRange) -> CGRect? {
            let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            guard glyphs.length > 0 else { return nil }
            var first: CGRect?
            layout.enumerateEnclosingRects(forGlyphRange: glyphs, withinSelectedGlyphRange: NSRange(location: NSNotFound, length: 0), in: container) { rect, stop in
                first = rect
                stop.pointee = true
            }
            return first.map { $0.offsetBy(dx: textContainerOrigin.x, dy: textContainerOrigin.y) }
        }
        var next: [String: CGRect] = [:]
        for light in lights {
            guard let rect = firstLine(light.range) else { continue }
            next["light.\(light.comment?.rawValue ?? "draft")"] = rect
        }
        let selection = selectedRange()
        if mode, selection.length > 0, let rect = firstLine(selection) { next["selection"] = rect }
        guard next != reported else { return }
        reported = next
        rects(next)
    }

    override func mouseDown(with event: NSEvent) {
        pendingClick?.cancel()
        pendingClick = nil
        if event.clickCount == 1, let id = light(at: convert(event.locationInWindow, from: nil)) {
            handlers?.open(id)
            return
        }
        super.mouseDown(with: event)
        // A plain click in the mode comments on what the text belongs to; a second click (a word's selection) does not.
        guard mode, event.clickCount == 1, selectedRange().length == 0, let click = handlers?.click else { return }
        let work = DispatchWorkItem { MainActor.assumeIsolated { click() } }
        pendingClick = work
        DispatchQueue.main.asyncAfter(deadline: .now() + NSEvent.doubleClickInterval, execute: work)
    }

    /// The comment whose lit words are at a point of this view.
    private func light(at point: NSPoint) -> Cockpit.CommentId? {
        guard let layout = layoutManager, let container = textContainer else { return nil }
        let inner = NSPoint(x: point.x - textContainerOrigin.x, y: point.y - textContainerOrigin.y)
        var fraction: CGFloat = 0
        let index = layout.characterIndex(for: inner, in: container, fractionOfDistanceBetweenInsertionPoints: &fraction)
        let glyph = layout.glyphIndexForCharacter(at: index)
        let box = layout.boundingRect(forGlyphRange: NSRange(location: glyph, length: 1), in: container)
        guard box.contains(inner) else { return nil }
        return lights.first { $0.comment != nil && NSLocationInRange(index, $0.range) }?.comment
    }

    override func resetCursorRects() {
        super.resetCursorRects()
        guard let layout = layoutManager, let container = textContainer else { return }
        for light in lights where light.comment != nil {
            let glyphs = layout.glyphRange(forCharacterRange: light.range, actualCharacterRange: nil)
            layout.enumerateEnclosingRects(forGlyphRange: glyphs, withinSelectedGlyphRange: NSRange(location: NSNotFound, length: 0), in: container) { rect, _ in
                self.addCursorRect(rect.offsetBy(dx: self.textContainerOrigin.x, dy: self.textContainerOrigin.y), cursor: .pointingHand)
            }
        }
    }
}
