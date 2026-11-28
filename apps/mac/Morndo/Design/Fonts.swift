import AppKit
import CoreText
import os
import SwiftUI

/// Newsreader (serif) and Schibsted Grotesk (sans), bundled from docs/design/cockpit/src/fonts. Both are variable
/// fonts: the weight (and Newsreader's optical size) is set per use.
enum Fonts {
    private static let registered = OSAllocatedUnfairLock(initialState: false)
    private static let cache = OSAllocatedUnfairLock(initialState: [String: Font]())

    static let serifRegular = "Newsreader16pt-Regular"
    static let serifItalic = "Newsreader16pt-Italic"
    static let sansRegular = "SchibstedGrotesk-Regular"

    /// Registers the bundled fonts for this process. Safe to call again.
    static func register() {
        let first = registered.withLock { done -> Bool in
            defer { done = true }
            return !done
        }
        guard first else { return }
        for file in ["Newsreader", "Newsreader-Italic", "SchibstedGrotesk"] {
            guard let url = Bundle.main.url(forResource: file, withExtension: "ttf", subdirectory: "Fonts") ?? Bundle.main.url(forResource: file, withExtension: "ttf") else { continue }
            CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
        }
    }

    private static let weightAxis = 0x7767_6874 as Int  // 'wght'
    private static let opticalAxis = 0x6F70_737A as Int  // 'opsz'

    static func nsFont(_ name: String, size: CGFloat, weight: CGFloat, optical: Bool) -> NSFont {
        register()
        var font = CTFontCreateWithName(name as CFString, size, nil)
        var descriptor = CTFontCopyFontDescriptor(font)
        descriptor = CTFontDescriptorCreateCopyWithVariation(descriptor, weightAxis as CFNumber, weight)
        if optical { descriptor = CTFontDescriptorCreateCopyWithVariation(descriptor, opticalAxis as CFNumber, min(72, max(6, size))) }
        font = CTFontCreateWithFontDescriptor(descriptor, size, nil)
        return font as NSFont
    }

    private static func font(_ name: String, size: CGFloat, weight: CGFloat, optical: Bool) -> Font {
        let key = "\(name)|\(size)|\(weight)|\(optical)"
        if let found = cache.withLock({ $0[key] }) { return found }
        let made = Font(nsFont(name, size: size, weight: weight, optical: optical))
        cache.withLock { $0[key] = made }
        return made
    }

    static func serif(_ size: CGFloat, weight: CGFloat = 400, italic: Bool = false) -> Font {
        font(italic ? serifItalic : serifRegular, size: size, weight: weight, optical: true)
    }

    static func sans(_ size: CGFloat, weight: CGFloat = 400) -> Font {
        font(sansRegular, size: size, weight: weight, optical: false)
    }

    static func mono(_ size: CGFloat) -> Font {
        .system(size: size, design: .monospaced)
    }

    /// The extra space between lines that gives a line height of `multiple` times the size.
    static func lineSpacing(size: CGFloat, multiple: CGFloat, serif: Bool = false) -> CGFloat {
        let natural = serif ? size * 1.28 : size * 1.25
        return max(0, size * multiple - natural)
    }
}
