import AppKit
import SwiftUI

/// The design's buttons: `ink` (the one that does the thing), `quiet` (a light laid on the surface), and a plain link.
struct PillButtonStyle: ButtonStyle {
    enum Kind { case ink, quiet }
    var kind: Kind = .quiet
    var small = false
    /// A height and sides of its own (the decide bar's 38-point buttons), instead of the control sizes.
    var height: CGFloat?
    var sides: CGFloat?
    @Environment(\.motion) private var motion
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        HoverReader { hovering in
            let live = isEnabled
            let pressed = live && configuration.isPressed
            configuration.label
                .font(Fonts.sans(small ? Tokens.FontSize.fsXs : Tokens.FontSize.fsUi, weight: kind == .ink ? 600 : 500))
                .foregroundStyle((kind == .ink ? Palette.inkFg : Palette.text).opacity(live ? 1 : 0.4))
                .padding(.horizontal, sides ?? (small ? 11 : 15))
                .frame(height: height ?? (small ? Tokens.Size.hCtlS : Tokens.Size.hCtl))
                .background(Capsule().fill(background(hovering: live && hovering, pressed: pressed).opacity(live ? 1 : 0.4)))
                .motionPress(pressed)
                .contentShape(Capsule())
        }
    }

    private func background(hovering: Bool, pressed: Bool) -> Color {
        // With Reduce Motion on a press does not shrink the button; its tint shows it.
        let tinted = pressed && Motion.plan(.press, motion).pressTint
        return switch kind {
        case .ink: tinted ? Palette.inkPressed : (hovering ? Palette.inkHover : Palette.ink)
        case .quiet: tinted ? Palette.fillPressed : (hovering ? Palette.fillHover : Palette.fill)
        }
    }
}

/// An underlined text button: "Undo".
struct LinkButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(Fonts.sans(Tokens.FontSize.fsUi, weight: 500))
            .foregroundStyle(Palette.text)
            .underline(true, color: Palette.text)
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}

/// A soft icon button in the toolbar.
struct IconButtonStyle: ButtonStyle {
    var active = false

    func makeBody(configuration: Configuration) -> some View {
        HoverReader { hovering in
            configuration.label
                .foregroundStyle(hovering || active ? Palette.text : Palette.muted)
                .frame(width: 30, height: 30)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(hovering || configuration.isPressed ? Palette.fill : .clear))
                .contentShape(Rectangle())
        }
    }
}

/// Chips that wrap onto the next line when the row is full.
struct FlowLayout: Layout {
    var spacing: CGFloat = 6
    var rowSpacing: CGFloat? = nil
    var wrapLabels = false
    var alignTrailing = false
    var trailingLast = false

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        var size = arrange(width: proposal.width ?? .infinity, subviews: subviews).size
        if trailingLast, let width = proposal.finiteWidth { size.width = width }
        return size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let result = arrange(width: bounds.width, subviews: subviews)
        var rowEnds: [CGFloat: CGFloat] = [:]
        if alignTrailing {
            for item in result.items { rowEnds[item.origin.y] = item.origin.x + item.width }
        }
        for (index, item) in result.items.enumerated() {
            let x: CGFloat
            if trailingLast && index == result.items.count - 1 {
                x = bounds.width - item.width
            } else {
                let offset = rowEnds[item.origin.y].map { bounds.width - $0 } ?? 0
                x = item.origin.x + offset
            }
            subviews[index].place(at: CGPoint(x: bounds.minX + x, y: bounds.minY + item.origin.y),
                                  proposal: item.proposal)
        }
    }

    private struct Item {
        var origin: CGPoint
        var width: CGFloat
        var proposal: ProposedViewSize
    }

    private func arrange(width: CGFloat, subviews: Subviews) -> (size: CGSize, items: [Item]) {
        var items: [Item] = []
        var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0, maxX: CGFloat = 0
        for subview in subviews {
            let ideal = subview.sizeThatFits(.unspecified)
            let wraps = wrapLabels && ideal.width > width
            let proposal = wraps ? ProposedViewSize(width: width, height: nil) : .unspecified
            let size = wraps ? subview.sizeThatFits(proposal) : ideal
            if x > 0, x + size.width > width {
                x = 0
                y += rowHeight + (rowSpacing ?? spacing)
                rowHeight = 0
            }
            items.append(Item(origin: CGPoint(x: x, y: y), width: size.width, proposal: proposal))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
            maxX = max(maxX, x - spacing)
        }
        return (CGSize(width: maxX, height: y + rowHeight), items)
    }
}

/// Tells its content whether the pointer is over it.
struct HoverReader<Content: View>: View {
    @ViewBuilder var content: (Bool) -> Content
    @State private var hovering = false

    var body: some View {
        content(hovering).onHover { hovering = $0 }
    }
}

/// A small status dot (the design's `.dot`).
struct Dot: View {
    let color: Color
    var size: CGFloat = 7

    var body: some View {
        Circle().fill(color).frame(width: size, height: size).accessibilityHidden(true)
    }
}

/// Switches off the rubber band of the scroll view this sits in: the frame and the sidebar never move, and a page does
/// not bounce either (docs/design/cockpit/README.md, "The window").
@MainActor
enum ScrollBounce {
    static func pin(_ scroll: NSScrollView) {
        scroll.verticalScrollElasticity = .none
        scroll.horizontalScrollElasticity = .none
        scroll.hasHorizontalScroller = false
        scroll.verticalScroller?.setAccessibilityElement(false)
        scroll.verticalScroller?.setAccessibilityChildren([])
    }
}

struct NoBounce: NSViewRepresentable {
    /// Hands the scroll view over, to a view that scrolls it itself (the chat's scroll to a new message, `ChatScroller`).
    var found: (@MainActor (NSScrollView) -> Void)? = nil

    func makeNSView(context: Context) -> NSView {
        let view = ProbeView()
        view.found = found
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {}

    private final class ProbeView: NSView {
        var found: (@MainActor (NSScrollView) -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            var parent = superview
            while let current = parent {
                if let scroll = current as? NSScrollView {
                    // The bar's own parts (page buttons) are not controls a person presses; they are not buttons to
                    // assistive tools either, so none shows up as an unnamed button.
                    ScrollBounce.pin(scroll)
                    found?(scroll)
                    return
                }
                parent = current.superview
            }
        }
    }
}

/// A region that drags the window, so the custom toolbar moves it as a title bar does.
struct WindowDragArea: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView { DragView() }
    func updateNSView(_ nsView: NSView, context: Context) {}

    private final class DragView: NSView {
        override var mouseDownCanMoveWindow: Bool { true }
        override func mouseDown(with event: NSEvent) {
            if event.clickCount == 2 { window?.performZoom(nil) } else { window?.performDrag(with: event) }
        }
    }
}

/// A word the page reads from the hub, shown as one block of reading text (`.prose`, 16 at 1.75), on CSS's line box.
struct Prose: View {
    let text: String
    var body: some View {
        Text(text).style(Styles.prose)
            .lineBox(size: Tokens.FontSize.fsLg, multiple: Tokens.LineHeight.lhRead)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// "01", "02": a section's number in a faint mono, then its name (`.label`), on the serif 21's 1.15 line box.
struct SectionLabel: View {
    let number: Int
    let title: String
    var note: String?

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Tokens.Space.sp3) {
            Text(String(format: "%02d", number)).style(Styles.labelNumber)
            Text(title).style(Styles.label)
            if let note { Text(note).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted) }
        }
        .padding(.vertical, Fonts.lineSpacing(size: Tokens.FontSize.fsXl, multiple: Tokens.LineHeight.lhTight, serif: true) / 2)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// A page's serif title (`.h1`: 40 at 1.1, 28 on the narrow page) on CSS's line box, its lines balanced as the mock-up's
/// `text-wrap: balance` sets them: the narrowest width that keeps the title's number of lines (`BalancedLines`).
struct PageTitle: View {
    let text: String
    var narrow = false

    /// The title on the narrow page: serif 28 (`.h1{font-size:var(--fs-2xl)}`).
    static let narrowStyle = TextStyle(font: Fonts.serif(Tokens.FontSize.fs2xl), color: Palette.textHi,
                                       lineSpacing: Fonts.lineSpacing(size: Tokens.FontSize.fs2xl, multiple: 1.1, serif: true), tracking: -0.56)

    var body: some View {
        BalancedLines {
            Text(text)
                .style(narrow ? Self.narrowStyle : Styles.h1)
                .lineBox(size: narrow ? Tokens.FontSize.fs2xl : Tokens.FontSize.fs4xl, multiple: 1.1, serif: true)
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// Lays its text out at the narrowest width that keeps the number of lines it takes at the width offered, so its
/// lines come out about equally long (CSS's `text-wrap: balance`, which SwiftUI does not have). It still takes the
/// whole width offered; the text stands at its leading edge.
struct BalancedLines: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let text = subviews.first else { return .zero }
        guard let width = proposal.width, width.isFinite else { return text.sizeThatFits(proposal) }
        return CGSize(width: width, height: text.sizeThatFits(ProposedViewSize(width: width, height: nil)).height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard let text = subviews.first else { return }
        let width = Self.balancedWidth(bounds.width) { text.sizeThatFits(ProposedViewSize(width: $0, height: nil)).height }
        text.place(at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(width: width, height: bounds.height))
    }

    /// The narrowest width, to a quarter point, at which the text is no taller than at `width`.
    static func balancedWidth(_ width: CGFloat, height: (CGFloat) -> CGFloat) -> CGFloat {
        guard width > 0 else { return width }
        let tall = height(width)
        var low: CGFloat = 0, high = width
        while high - low > 0.25 {
            let mid = (low + high) / 2
            if height(mid) <= tall + 0.5 { high = mid } else { low = mid }
        }
        return high
    }
}

/// A text on CSS's line box (look round 06): the extra a line box adds to the face's own line height goes between lines
/// and, halved, above the first and below the last, as the mock-up's lines stand.
struct LineBox: ViewModifier {
    let size: CGFloat
    let multiple: CGFloat
    var serif = false

    func body(content: Content) -> some View {
        let extra = Fonts.lineSpacing(size: size, multiple: multiple, serif: serif)
        content.lineSpacing(extra).padding(.vertical, extra / 2)
    }
}

extension View {
    func lineBox(size: CGFloat, multiple: CGFloat, serif: Bool = false) -> some View {
        modifier(LineBox(size: size, multiple: multiple, serif: serif))
    }
}

extension View {
    /// An element VoiceOver and the UI tests can find, with the children it holds still reachable.
    func landmark(_ identifier: String, label: String? = nil) -> some View {
        accessibilityElement(children: .contain)
            .accessibilityIdentifier(identifier)
            .modifier(OptionalLabel(label: label))
    }
}

private struct OptionalLabel: ViewModifier {
    let label: String?
    func body(content: Content) -> some View {
        if let label { content.accessibilityLabel(label) } else { content }
    }
}

/// A refused or failed command, said in words where the person is, with a way to dismiss it.
struct FailureLine: View {
    let words: String
    let id: String
    let dismiss: () -> Void
    /// A "Sign in" button beside Dismiss, when the refusal can be mended by signing a server's agent CLI in.
    var signIn: (() -> Void)?

    var body: some View {
        HStack(spacing: 10) {
            Dot(color: Palette.warn)
            Text(words).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2).fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier(id)
            Spacer(minLength: 8)
            if let signIn {
                Button("Sign in", action: signIn)
                    .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                    .accessibilityIdentifier("\(id).signin")
            }
            Button("Dismiss", action: dismiss)
                .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                .accessibilityIdentifier("\(id).dismiss")
        }
        .padding(.horizontal, Tokens.Space.sp4)
        .padding(.vertical, 8)
        .background(Palette.surface)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("\(id).line")
    }
}

/// A lane waiting for a passkey check it did not start: one line, and the button that opens the check.
struct StepUpLine: View {
    let lane: LaneModel

    var body: some View {
        HStack(spacing: 10) {
            Dot(color: Palette.warn)
            Text("This lane waits for a passkey check to go on.")
                .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2).fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("lane.stepup")
            Spacer(minLength: 8)
            Button("Check passkey") { Task { await lane.confirmStepUp() } }
                .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                .accessibilityIdentifier("lane.stepup.confirm")
        }
        .padding(.horizontal, Tokens.Space.sp4)
        .padding(.vertical, 8)
        .background(Palette.surface)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("lane.stepup.line")
    }
}
