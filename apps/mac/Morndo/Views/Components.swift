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

    func makeBody(configuration: Configuration) -> some View {
        HoverReader { hovering in
            configuration.label
                .font(Fonts.sans(small ? Tokens.FontSize.fsXs : Tokens.FontSize.fsUi, weight: kind == .ink ? 600 : 500))
                .foregroundStyle(kind == .ink ? Palette.inkFg : Palette.text)
                .padding(.horizontal, sides ?? (small ? 11 : 15))
                .frame(height: height ?? (small ? Tokens.Size.hCtlS : Tokens.Size.hCtl))
                .background(Capsule().fill(background(hovering: hovering, pressed: configuration.isPressed)))
                .motionPress(configuration.isPressed)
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
    func makeNSView(context: Context) -> NSView {
        let view = ProbeView()
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {}

    private final class ProbeView: NSView {
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            var parent = superview
            while let current = parent {
                if let scroll = current as? NSScrollView {
                    // The bar's own parts (page buttons) are not controls a person presses; they are not buttons to
                    // assistive tools either, so none shows up as an unnamed button.
                    ScrollBounce.pin(scroll)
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

/// A word the page reads from the hub, shown as one block of reading text.
struct Prose: View {
    let text: String
    var body: some View { Text(text).style(Styles.prose).fixedSize(horizontal: false, vertical: true) }
}

/// "01", "02": a section's number in a faint mono, then its name.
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
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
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

    var body: some View {
        HStack(spacing: 10) {
            Dot(color: Palette.warn)
            Text(words).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2).fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier(id)
            Spacer(minLength: 8)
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
