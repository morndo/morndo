import AppKit

@MainActor
enum FirstResponder {
    /// Take the keyboard once the view is on screen. A sheet assigns focus after it appears, and dismissing it
    /// hands the keyboard back to whatever was focused before, so a claim that did not stick is repeated.
    static func claim(_ view: NSView) {
        guard let window = view.window else { return }
        window.makeFirstResponder(view)
        DispatchQueue.main.async { [weak view] in
            guard let view, let window = view.window, window.firstResponder !== view else { return }
            window.makeFirstResponder(view)
        }
    }
}
