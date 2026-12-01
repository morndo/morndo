import AppKit
import SwiftUI

/// The handle on the sidebar's edge: drag it between 224 and 380 points, double-click to reset, and with it focused the
/// arrow keys move it (docs/design/cockpit/README.md, "The window").
struct SidebarEdge: NSViewRepresentable {
    let width: Double
    let onResize: (Double) -> Void
    let onReset: () -> Void
    let onNudge: (Double) -> Void

    func makeNSView(context: Context) -> EdgeView {
        let view = EdgeView()
        view.setAccessibilityIdentifier("shell.sidebar.edge")
        view.setAccessibilityRole(.splitter)
        view.setAccessibilityLabel("Sidebar width")
        return view
    }

    func updateNSView(_ view: EdgeView, context: Context) {
        view.width = width
        view.onResize = onResize
        view.onReset = onReset
        view.onNudge = onNudge
        view.setAccessibilityValue("\(Int(width)) points")
    }

    final class EdgeView: NSView {
        var width = 0.0
        var onResize: (Double) -> Void = { _ in }
        var onReset: () -> Void = {}
        var onNudge: (Double) -> Void = { _ in }
        private var dragStart: (x: CGFloat, width: Double)?

        override var acceptsFirstResponder: Bool { true }
        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
        override var mouseDownCanMoveWindow: Bool { false }
        override func isAccessibilityElement() -> Bool { true }

        override func resetCursorRects() {
            addCursorRect(bounds, cursor: .resizeLeftRight)
        }

        override func mouseDown(with event: NSEvent) {
            window?.makeFirstResponder(self)
            if event.clickCount >= 2 {
                onReset()
                return
            }
            dragStart = (event.locationInWindow.x, width)
        }

        override func mouseDragged(with event: NSEvent) {
            guard let dragStart else { return }
            onResize(dragStart.width + Double(event.locationInWindow.x - dragStart.x))
        }

        override func mouseUp(with event: NSEvent) {
            dragStart = nil
        }

        override func keyDown(with event: NSEvent) {
            switch event.keyCode {
            case 123: onNudge(-1)  // left arrow
            case 124: onNudge(1)  // right arrow
            default: super.keyDown(with: event)
            }
        }

        override func drawFocusRingMask() {
            NSBezierPath(rect: bounds).fill()
        }

        override var focusRingMaskBounds: NSRect { bounds }
    }
}
