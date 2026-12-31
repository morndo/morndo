#if os(macOS)
import AppKit
typealias MorndoPlatformFont = NSFont
#elseif os(iOS)
import UIKit
typealias MorndoPlatformFont = UIFont
#endif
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

    static func nsFont(_ name: String, size: CGFloat, weight: CGFloat, optical: Bool) -> MorndoPlatformFont {
        register()
        var font = CTFontCreateWithName(name as CFString, size, nil)
        var descriptor = CTFontCopyFontDescriptor(font)
        descriptor = CTFontDescriptorCreateCopyWithVariation(descriptor, weightAxis as CFNumber, weight)
        if optical { descriptor = CTFontDescriptorCreateCopyWithVariation(descriptor, opticalAxis as CFNumber, min(72, max(6, size))) }
        font = CTFontCreateWithFontDescriptor(descriptor, size, nil)
        return font as MorndoPlatformFont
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

    /// The extra space between lines of the system's monospaced face (`mono`) for a line height of `multiple` times the
    /// size, from the face's own line height.
    static func monoLineSpacing(size: CGFloat, multiple: CGFloat) -> CGFloat {
        natural(MorndoPlatformFont.monospacedSystemFont(ofSize: size, weight: .regular), lineHeight: size * multiple)
    }

    /// The extra space between lines that gives a line height of `multiple` times the size, as CSS sets it: the face's
    /// own line height (Newsreader's is its size, Schibsted Grotesk's about 1.23 times it) plus what is missing.
    static func lineSpacing(size: CGFloat, multiple: CGFloat, serif: Bool = false) -> CGFloat {
        natural(nsFont(serif ? serifRegular : sansRegular, size: size, weight: 400, optical: serif), lineHeight: size * multiple)
    }

    private static func natural(_ font: MorndoPlatformFont, lineHeight: CGFloat) -> CGFloat {
        max(0, lineHeight - (font.ascender - font.descender + font.leading))
    }
}
