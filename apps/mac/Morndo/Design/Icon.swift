import AppKit
import SwiftUI

/// The design's icons (docs/design/cockpit/src/shell.html, the sprite), as template vectors in the asset catalogue:
/// one line weight, one solid part, drawn in whatever colour the text around them has.
enum Icon {
    static func image(named name: String) -> NSImage? {
        NSImage(named: NSImage.Name("icon-" + name))
    }
}

struct IconView: View {
    let name: String
    var size: CGFloat = 16

    var body: some View {
        Image("icon-" + name)
            .renderingMode(.template)
            .resizable()
            .interpolation(.high)
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}
