import AppKit
import SwiftUI

/// Words that come back into a field (a draft kept, a send that failed) have the caret at their end and nothing selected, so
/// the next key adds to them instead of replacing them. A field the keyboard is given selects all it holds; this undoes
/// that, and only that: a selection the person made is left alone.
@MainActor
enum CaretAtEnd {
    /// Puts the caret at the end when the whole text is selected.
    static func settle(_ view: NSTextView) {
        let length = (view.string as NSString).length
        let selected = view.selectedRange()
        guard length > 0, selected.location == 0, selected.length == length else { return }
        view.setSelectedRange(NSRange(location: length, length: 0))
    }

    /// The field the keyboard is in, once the focus has settled: the system selects after it gives the focus, so this looks
    /// again a moment later.
    static func soon() {
        for delay in [0.0, 0.05, 0.2] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                if let text = NSApp.keyWindow?.firstResponder as? NSTextView, text.isEditable { settle(text) }
            }
        }
    }
}

extension View {
    /// A text field whose words come back with the caret at their end: when it takes the keyboard, and when its words are
    /// put back from outside.
    func caretAtEnd(focused: Bool, text: String) -> some View {
        onChange(of: focused) { _, now in if now { CaretAtEnd.soon() } }
            .onChange(of: text) { _, _ in if focused { CaretAtEnd.soon() } }
    }
}
