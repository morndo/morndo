// What the sidebar-glass tests share: a backdrop window the test places behind Morndo's window and closes after, and a
// reader of pixels from a screenshot. The backdrop is a picture the test draws itself (a bright one and a dark one);
// the owner's wallpaper, appearance and system settings are never touched.

import AppKit
import XCTest

/// Glass is measured on real pixels, and a machine with Reduce Transparency or Increase Contrast on draws the sidebar
/// solid, so there is nothing to measure. Decided from the system's own options when the test runs; never passes silently.
@MainActor func skipWhenTheSystemReducesTransparency() throws {
    let workspace = NSWorkspace.shared
    if workspace.accessibilityDisplayShouldReduceTransparency || workspace.accessibilityDisplayShouldIncreaseContrast {
        throw XCTSkip("This machine has Reduce Transparency or Increase Contrast on, so the sidebar is drawn solid and its glass cannot be measured on real pixels.")
    }
}

/// A borderless window of a drawn picture, behind every other window, under Morndo's.
@MainActor
final class Backdrop {
    enum Picture { case bright, dark }

    private var window: NSWindow?

    /// Covers `frame` (in XCUI's screen coordinates, the top left being the origin) and a margin around it.
    func show(_ picture: Picture, covering frame: CGRect) {
        close()
        let screenHeight = NSScreen.screens.first?.frame.height ?? 0
        let area = NSRect(x: frame.minX - 40, y: screenHeight - frame.maxY - 40, width: frame.width + 80, height: frame.height + 80)
        let window = NSWindow(contentRect: area, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.level = .normal
        window.hasShadow = false
        window.ignoresMouseEvents = true
        window.collectionBehavior = [.ignoresCycle]
        window.contentView = PictureView(frame: NSRect(origin: .zero, size: area.size), picture: picture)
        // Directly under Morndo's window, above every other app's: what Morndo's material blends is then this picture.
        let morndo = ((CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? [])
            .first { ($0[kCGWindowOwnerName as String] as? String) == "Morndo" && ($0[kCGWindowLayer as String] as? Int) == 0 }
        if let number = morndo?[kCGWindowNumber as String] as? Int {
            window.order(.below, relativeTo: number)
        } else {
            window.orderBack(nil)
        }
        self.window = window
    }

    /// For a log: the windows on screen in front-to-back order, by owner and level (names and numbers only).
    static func stacking() -> String {
        let list = (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]) ?? []
        return list.filter { ($0[kCGWindowLayer as String] as? Int ?? 99) <= 0 }.prefix(14).map { w in
            let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
            return "\(w[kCGWindowOwnerName as String] ?? "?") layer \(w[kCGWindowLayer as String] ?? "?") at \(b["X"] ?? "?"),\(b["Y"] ?? "?") size \(b["Width"] ?? "?")x\(b["Height"] ?? "?")"
        }.joined(separator: " | ")
    }

    func close() {
        window?.orderOut(nil)
        window?.close()
        window = nil
    }

    /// The colours that stand for a bright and a dark picture on the desktop: pale paper with soft blocks, and near black with dim ones.
    private final class PictureView: NSView {
        let picture: Picture
        init(frame: NSRect, picture: Picture) {
            self.picture = picture
            super.init(frame: frame)
        }
        required init?(coder: NSCoder) { fatalError() }

        override func draw(_ dirtyRect: NSRect) {
            let (base, block): (NSColor, NSColor) = picture == .bright
                ? (NSColor(srgbRed: 0.957, green: 0.957, blue: 0.933, alpha: 1), NSColor(srgbRed: 0.98, green: 0.86, blue: 0.62, alpha: 1))
                : (NSColor(srgbRed: 0.039, green: 0.043, blue: 0.051, alpha: 1), NSColor(srgbRed: 0.12, green: 0.2, blue: 0.3, alpha: 1))
            base.setFill()
            bounds.fill()
            block.setFill()
            for index in 0..<5 {
                NSRect(x: 30 + CGFloat(index) * 90, y: 60 + CGFloat(index % 3) * 150, width: 120, height: 220).fill()
            }
        }
    }
}

enum Pixels {
    /// The average sRGB colour (0 to 255) of a region of a screenshot, the region in the screenshot's own pixels.
    static func average(_ png: Data, x: Int, y: Int, width: Int, height: Int) -> (red: Double, green: Double, blue: Double)? {
        guard let rep = NSBitmapImageRep(data: png) else { return nil }
        var sum = (0.0, 0.0, 0.0), count = 0.0
        for row in y..<min(y + height, rep.pixelsHigh) {
            for column in x..<min(x + width, rep.pixelsWide) {
                guard let color = rep.colorAt(x: column, y: row)?.usingColorSpace(.sRGB) else { continue }
                sum.0 += color.redComponent * 255; sum.1 += color.greenComponent * 255; sum.2 += color.blueComponent * 255
                count += 1
            }
        }
        return count == 0 ? nil : (sum.0 / count, sum.1 / count, sum.2 / count)
    }

    static func luminance(_ c: (red: Double, green: Double, blue: Double)) -> Double {
        func lin(_ v: Double) -> Double { let x = v / 255; return x <= 0.03928 ? x / 12.92 : pow((x + 0.055) / 1.055, 2.4) }
        return 0.2126 * lin(c.red) + 0.7152 * lin(c.green) + 0.0722 * lin(c.blue)
    }

    static func contrast(_ a: Double, _ b: Double) -> Double { (max(a, b) + 0.05) / (min(a, b) + 0.05) }
}
