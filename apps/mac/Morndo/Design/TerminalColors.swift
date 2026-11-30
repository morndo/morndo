import AppKit

// The terminal inside a lane (mac-foundation-terminal; the owner, 2026-11-30: "the shell in morndo needs a better design
// based on our current design"). The mock-up draws no terminal; its nearest language is the log box
// (docs/design/cockpit/src/shell.html, `.logbox`): the page's deepest background, a 1 px line border, the medium radius,
// the mono type at the small size with a line height of 1.65, the second text colour. This file is the one place the
// terminal's colours and type come from. The colours follow the workspace colour (`ThemeColors`), so a coloured workspace
// has a coloured terminal: its ground, border, greys, cursor and selection take the theme's hue, while red, green,
// yellow and blue stay the design's own marks (the coral, the teal, the sunrise, the blue), as its status colours do in
// every theme. Every colour keeps at least 4.5:1 against the ground (WCAG 2's AA for text).

/// The terminal's colours in a workspace colour.
struct TerminalColors: Equatable, Sendable {
    /// The ground: the page's deepest background (`--bg`), the log box's.
    var background: RGBA
    /// What a program prints without a colour: the second text colour (`--text-2`), the log box's.
    var foreground: RGBA
    /// The box's border (`--line`).
    var border: RGBA
    /// The sixteen ANSI colours: black, red, green, yellow, blue, magenta, cyan and white, then their bright forms.
    var ansi: [RGBA]
    /// The cursor, and a letter under a block cursor.
    var cursor: RGBA
    var cursorText: RGBA
    /// The selection's ground, and the text on it.
    var selection: RGBA
    var selectionText: RGBA
    /// What the bell lights the border with.
    var bell: RGBA

    /// Ink's terminal: the design's own tokens.
    static let ink = TerminalColors(theme: .ink)

    /// The least contrast every colour keeps against the ground, and SwiftTerm keeps for a program's own colours.
    static let leastContrast = 4.5

    /// How much of the accent's chroma the greys carry in a colour theme: enough to lean to the hue, not to read as a colour.
    private static let greyTint = 0.2

    init(theme: ThemeColors) {
        let ground = theme.bg
        background = ground
        foreground = Self.readable(Tokens.Color.text2, on: ground)
        border = theme.line
        // A colour theme's hue and strength, from its accent; Ink has no accent and keeps its greys grey.
        let tint = theme.accent.map(OKLCH.components)
        func grey(_ lightness: Double) -> RGBA {
            guard let tint else { return OKLCH.rgba(lightness, 0, 0) }
            return OKLCH.rgba(lightness, tint.chroma * Self.greyTint, tint.hue)
        }
        // The quiet grey (`--muted`) is bright black; black is a step under it, dim and still readable on the ground.
        let quiet = OKLCH.components(Tokens.Color.muted).lightness
        let colours = [Tokens.Color.bad, Tokens.Color.ok, Tokens.Color.sunrise, Tokens.Color.best, Self.magenta, Self.cyan]
        let normal = [grey(quiet - 0.08)] + colours + [Tokens.Color.text2]
        let bright = [grey(quiet)] + colours.map(Self.brighter) + [Tokens.Color.text]
        ansi = (normal + bright).map { Self.readable($0, on: ground) }
        let mark = theme.accent ?? theme.ink
        cursor = Self.readable(mark, on: ground)
        cursorText = ground
        selectionText = Tokens.Color.textHi
        selection = Self.selectionGround(ground, mark: mark, text: Tokens.Color.textHi)
        bell = theme.accent ?? Tokens.Color.text2
    }

    /// Magenta and cyan, which the design has no mark for, at the lightness of its coral and its teal: a magenta clear of
    /// the coral, a cyan between the teal and the blue.
    private static let magenta = OKLCH.rgba(0.72, 0.15, 340)
    private static let cyan = OKLCH.rgba(0.8, 0.1, 222)

    /// A colour's bright form, as terminals draw their bright eight: a step lighter, a little less saturated.
    private static func brighter(_ colour: RGBA) -> RGBA {
        let c = OKLCH.components(colour)
        return OKLCH.rgba(min(0.97, c.lightness + 0.08), c.chroma * 0.85, c.hue)
    }

    /// The colour, made lighter in its own hue just enough to keep `leastContrast` against `ground`. The design's colours
    /// keep it already; this holds it for every theme at every Strength.
    static func readable(_ colour: RGBA, on ground: RGBA) -> RGBA {
        guard RGBA.contrast(colour, ground) < leastContrast else { return colour }
        let start = OKLCH.components(colour)
        var lightness = start.lightness
        while lightness < 1 {
            lightness = min(1, lightness + 0.005)
            let lighter = OKLCH.rgba(lightness, start.chroma, start.hue)
            if RGBA.contrast(lighter, ground) >= leastContrast { return lighter }
        }
        return Tokens.Color.white
    }

    /// The selection: the cursor's colour laid over the ground, as much of it as leaves `text` readable on it.
    private static func selectionGround(_ ground: RGBA, mark: RGBA, text: RGBA) -> RGBA {
        var share = 0.3
        var tint = RGBA.mix(ground, mark, share)
        while share > 0.06, RGBA.contrast(text, tint) < leastContrast {
            share -= 0.02
            tint = RGBA.mix(ground, mark, share)
        }
        return tint
    }
}

/// The terminal's type and box: the log box's (`.logbox{padding:12px 14px;border-radius:var(--r-md);border:1px solid
/// var(--line);font:var(--fs-xs)/1.65 var(--mono)}`).
enum TerminalMetrics {
    /// The mono type at the small size (`--fs-xs`).
    static let size = CGFloat(Tokens.FontSize.fsXs)
    /// The log box's line height, as a multiple of the size.
    static let lineHeight: CGFloat = 1.65
    /// The text's inset in the box: 12 above and below, 14 at the sides.
    static let insetY: CGFloat = 12
    static let insetX: CGFloat = 14
    /// The medium radius, and the 1-point line around it.
    static let radius = CGFloat(Tokens.Radius.rMd)
    static let border: CGFloat = 1

    /// The app's mono face (`Fonts.mono`, the system's monospaced one) at the size.
    static var font: NSFont { .monospacedSystemFont(ofSize: size, weight: .regular) }

    /// SwiftTerm's line spacing for the line height: its cell is the face's own line (ascent, descent and leading) times
    /// this.
    static var lineSpacing: CGFloat {
        let face = font
        return size * lineHeight / (face.ascender - face.descender + face.leading)
    }
}

extension OKLCH {
    /// A colour's OKLCH lightness, chroma and hue in degrees: the inverse of `rgba`, by Björn Ottosson's matrices.
    static func components(_ colour: RGBA) -> (lightness: Double, chroma: Double, hue: Double) {
        func linear(_ value: Double) -> Double {
            let c = min(1, max(0, value / 255))
            return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
        }
        let r = linear(colour.red), g = linear(colour.green), b = linear(colour.blue)
        let l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
        let m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
        let s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
        let lightness = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
        let a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
        let yb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
        let hue = atan2(yb, a) * 180 / Double.pi
        return (lightness, (a * a + yb * yb).squareRoot(), hue < 0 ? hue + 360 : hue)
    }
}

extension RGBA {
    /// WCAG 2's relative luminance of an opaque colour.
    var luminance: Double {
        func channel(_ value: Double) -> Double {
            let c = value / 255
            return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue)
    }

    /// WCAG 2's contrast ratio of two opaque colours, from 1 to 21.
    static func contrast(_ a: RGBA, _ b: RGBA) -> Double {
        let (x, y) = (a.luminance, b.luminance)
        return (max(x, y) + 0.05) / (min(x, y) + 0.05)
    }
}

extension NSColor {
    /// A design colour as AppKit draws it, in sRGB.
    convenience init(_ rgba: RGBA) {
        self.init(srgbRed: rgba.red / 255, green: rgba.green / 255, blue: rgba.blue / 255, alpha: rgba.alpha)
    }
}
