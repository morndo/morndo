import Foundation
import Observation

// The workspace colour (mac-foundation-theming): docs/design/cockpit/src/shell.html, "Workspace colour". Ink is the monochrome
// default and is the design's own tokens. A named theme re-derives the same lightness steps in its own hue, in OKLCH, with
// `--k` (0 subtle to 1 bold) setting how much colour the steps carry. This file is the one place the formulas live; every
// view reads the result through `Palette`.

/// OKLCH to the display's sRGB, as the browser converts it: OKLab, then the linear sRGB of Björn Ottosson's matrices, then the
/// transfer curve, and a colour outside the gamut is clipped (what Chrome paints for `oklch()` on an sRGB display).
enum OKLCH {
    /// `oklch(lightness chroma hue)` as 0 to 255 for red, green and blue. Lightness and chroma are CSS's (0 to 1, about 0 to .4).
    static func rgba(_ lightness: Double, _ chroma: Double, _ hue: Double) -> RGBA {
        let radians = hue * Double.pi / 180
        let a = chroma * cos(radians), b = chroma * sin(radians)
        let l = pow(lightness + 0.3963377773761749 * a + 0.2158037573099136 * b, 3)
        let m = pow(lightness - 0.1055613458156586 * a - 0.0638541728258133 * b, 3)
        let s = pow(lightness - 0.0894841775298119 * a - 1.2914855480194092 * b, 3)
        let linear = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
                      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
                      -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s]
        let encoded = linear.map { value -> Double in
            let clipped = min(1, max(0, value))
            return (clipped <= 0.0031308 ? 12.92 * clipped : 1.055 * pow(clipped, 1 / 2.4) - 0.055) * 255
        }
        return RGBA(red: encoded[0], green: encoded[1], blue: encoded[2])
    }
}

/// Every colour a workspace colour changes, by the name the design's CSS gives it.
struct ThemeColors: Equatable, Sendable {
    var frame: RGBA
    /// The window frame's gradient (`--frame-bg`: 168 degrees, from `frameFrom` to `frameTo` at 70%); Ink's frame is one colour.
    var frameFrom: RGBA
    var frameTo: RGBA
    var tile: RGBA
    var tileOn: RGBA
    var rowHover: RGBA
    var rowOn: RGBA
    var bg: RGBA
    var surface: RGBA
    var raised: RGBA
    var field: RGBA
    var line: RGBA
    var line2: RGBA
    var lineSoft: RGBA
    var edge: RGBA
    var edge2: RGBA
    /// What a colour theme marks with: nil in Ink, which has none (`--accent` is unset there).
    var accent: RGBA?
    var sun: RGBA
    var ink: RGBA
    var inkHover: RGBA
    var inkFg: RGBA

    /// Ink: the design's own tokens, unchanged.
    static let ink = ThemeColors(
        frame: Tokens.Color.frame, frameFrom: Tokens.Color.frame, frameTo: Tokens.Color.frame,
        tile: Tokens.Color.tile, tileOn: Tokens.Color.tileOn, rowHover: Tokens.Color.rowHover, rowOn: Tokens.Color.rowOn,
        bg: Tokens.Color.bg, surface: Tokens.Color.surface, raised: Tokens.Color.raised, field: Tokens.Color.field,
        line: Tokens.Color.line, line2: Tokens.Color.line2, lineSoft: Tokens.Color.lineSoft, edge: Tokens.Color.edge, edge2: Tokens.Color.edge2,
        accent: nil, sun: Tokens.Color.sun, ink: Tokens.Color.ink, inkHover: Tokens.Color.inkHover, inkFg: Tokens.Color.inkFg)

    /// A theme by its id and strength (0 to 100); one this app does not know is drawn as Ink.
    static func make(_ id: Cockpit.ThemeId, strength: Int) -> ThemeColors {
        guard let hue = ThemeChoice(id)?.hue else { return .ink }
        return derive(hue: hue, strength: strength)
    }

    /// The mock-up's `:root[data-theme]` block, with `--h` the hue and `--k` the strength over 100.
    static func derive(hue h: Double, strength: Int) -> ThemeColors {
        let k = Double(min(100, max(0, strength))) / 100
        let cf = 0.018 + 0.045 * k, cp = 0.012 + 0.014 * k
        let accent = OKLCH.rgba(0.87, 0.07 + 0.07 * k, h)
        return ThemeColors(
            frame: OKLCH.rgba(0.239, cf, h),
            frameFrom: OKLCH.rgba(0.262, cf * 1.2, h), frameTo: OKLCH.rgba(0.228, cf, h + 14),
            tile: OKLCH.rgba(0.305, cf, h), tileOn: OKLCH.rgba(0.365, cf * 1.15, h),
            rowHover: OKLCH.rgba(0.3, cf, h), rowOn: OKLCH.rgba(0.33, cf * 1.1, h),
            bg: OKLCH.rgba(0.178, cp, h), surface: OKLCH.rgba(0.231, cp, h), raised: OKLCH.rgba(0.269, cp, h), field: OKLCH.rgba(0.293, cp, h),
            line: OKLCH.rgba(0.26, cp, h), line2: OKLCH.rgba(0.301, cp, h), lineSoft: OKLCH.rgba(0.234, cp, h),
            edge: OKLCH.rgba(0.348, cp, h), edge2: OKLCH.rgba(0.409, cp, h),
            accent: accent, sun: accent,
            ink: OKLCH.rgba(0.93, 0.015 + 0.04 * k, h), inkHover: OKLCH.rgba(0.875, 0.02 + 0.045 * k, h), inkFg: OKLCH.rgba(0.17, 0.02, h))
    }
}

/// The eight workspace colours the design offers: Ink and seven named hues.
enum ThemeChoice: String, CaseIterable, Sendable {
    case ink, ember, sand, moss, tide, sky, iris, rose

    /// What Strength starts at (`K_DEFAULT`).
    static let defaultStrength = 55

    init?(_ id: Cockpit.ThemeId) {
        switch id {
        case .ink: self = .ink
        case .ember: self = .ember
        case .sand: self = .sand
        case .moss: self = .moss
        case .tide: self = .tide
        case .sky: self = .sky
        case .iris: self = .iris
        case .rose: self = .rose
        case .unknown: return nil
        }
    }

    /// `--h` of the theme; nil for Ink.
    var hue: Double? {
        switch self {
        case .ink: nil
        case .ember: 48
        case .sand: 85
        case .moss: 150
        case .tide: 200
        case .sky: 250
        case .iris: 295
        case .rose: 5
        }
    }

    var name: String { rawValue.prefix(1).uppercased() + rawValue.dropFirst() }

    /// The words under the theme's name on the Settings page.
    var note: String {
        switch self {
        case .ink: "Monochrome"
        case .ember: "Warm orange"
        case .sand: "Dry gold"
        case .moss: "Soft green"
        case .tide: "Sea teal"
        case .sky: "Clear blue"
        case .iris: "Violet"
        case .rose: "Dusty pink"
        }
    }

    var themeId: Cockpit.ThemeId {
        switch self {
        case .ink: .ink
        case .ember: .ember
        case .sand: .sand
        case .moss: .moss
        case .tide: .tide
        case .sky: .sky
        case .iris: .iris
        case .rose: .rose
        }
    }

    var known: Cockpit.KnownThemeId {
        switch self {
        case .ink: .ink
        case .ember: .ember
        case .sand: .sand
        case .moss: .moss
        case .tide: .tide
        case .sky: .sky
        case .iris: .iris
        case .rose: .rose
        }
    }

    /// A quarter of the picture in Ink, half in a colour (`glassDefault`).
    var defaultGlass: Int { self == .ink ? 25 : 50 }

    /// The round swatch of the quick picker (`.dotc`): 135 degrees from the light end to the dark one.
    var swatch: (from: RGBA, to: RGBA) {
        guard let hue else { return (Tokens.Color.grey900, Tokens.Color.grey400) }
        return (OKLCH.rgba(0.87, 0.12, hue), OKLCH.rgba(0.44, 0.09, hue))
    }
}

/// The colours of a theme's small preview on the Settings page (`.pv`), in the theme's hue.
struct ThemePreview: Equatable, Sendable {
    /// The frame's gradient, 168 degrees from `from` to `to`.
    var from: RGBA
    var to: RGBA
    /// The page set into it.
    var page: RGBA
    /// The sidebar's bars and the button's: the accent.
    var accent: RGBA
    /// The two quiet bars under the accent one.
    var line: RGBA

    init(hue: Double) {
        from = OKLCH.rgba(0.27, 0.06, hue)
        to = OKLCH.rgba(0.225, 0.05, hue + 14)
        page = OKLCH.rgba(0.17, 0.022, hue)
        accent = OKLCH.rgba(0.87, 0.13, hue)
        line = OKLCH.rgba(0.42, 0.05, hue)
    }

    /// Ink's own preview: the slate frame, the grey page and the grey bars.
    static let ink = ThemePreview(from: Tokens.Color.slate100, to: Tokens.Color.slate100, page: Tokens.Color.grey100, accent: Tokens.Color.grey900, line: Tokens.Color.slate300)

    private init(from: RGBA, to: RGBA, page: RGBA, accent: RGBA, line: RGBA) {
        self.from = from
        self.to = to
        self.page = page
        self.accent = accent
        self.line = line
    }
}

/// The colours the window is drawn in now: the workspace's theme. Views read them through `Palette` inside their `body`, which
/// is what makes them redraw when the theme changes, at once and without an animation.
@Observable
final class ThemeState: @unchecked Sendable {
    /// The one state the app draws from.
    static let shared = ThemeState()

    private(set) var colors: ThemeColors = .ink

    /// Whether a colour theme is on (Ink is not one).
    var isColour: Bool { colors.accent != nil }

    /// Takes the theme the hub reports; the glass is not a colour, so a change of glass alone redraws nothing here.
    func apply(_ theme: Cockpit.Theme?) {
        guard let theme else { set(.ink); return }
        set(ThemeColors.make(theme.id, strength: Int(theme.strength)))
    }

    func set(_ next: ThemeColors) {
        if colors != next { colors = next }
    }
}
