import SwiftUI

extension Color {
    init(_ rgba: RGBA) {
        self.init(.sRGB, red: rgba.red / 255, green: rgba.green / 255, blue: rgba.blue / 255, opacity: rgba.alpha)
    }
}

/// The design's colours, named by what they are for. The ones a workspace colour changes (the frame, the surfaces, the lines,
/// the ink of a button, the sun) are read from the theme in force, so a view that reads them in its `body` redraws when the
/// theme changes; the text, the status colours and the glass's white stay the design's own.
enum Palette {
    private static var theme: ThemeColors { ThemeState.shared.colors }
    /// The workspace colour's accent: what a colour theme marks with. Nil in Ink, which has none.
    static var accent: Color? { theme.accent.map { Color($0) } }
    /// A line a step lighter than `line` (`--line-2`).
    static var line2: Color { Color(theme.line2) }
    /// The frame's gradient (`--frame-bg`) in a colour theme.
    static var frameFrom: Color { Color(theme.frameFrom) }
    static var frameTo: Color { Color(theme.frameTo) }
    /// Whether a colour theme is on, for what it adds beyond the surfaces.
    static var isColour: Bool { ThemeState.shared.isColour }
    static var frame: Color { Color(theme.frame) }
    static var bg: Color { Color(theme.bg) }
    static var surface: Color { Color(theme.surface) }
    static var raised: Color { Color(theme.raised) }
    static var field: Color { Color(theme.field) }
    static let fill = Color(Tokens.Color.fill)
    static let fillHover = Color(Tokens.Color.fillHover)
    static var line: Color { Color(theme.line) }
    static var lineSoft: Color { Color(theme.lineSoft) }
    static var edge: Color { Color(theme.edge) }
    static var edge2: Color { Color(theme.edge2) }
    static let rim = Color(Tokens.Color.rim)
    static let hover = Color(Tokens.Color.hover)
    static let selected = Color(Tokens.Color.selected)
    static let textHi = Color(Tokens.Color.textHi)
    static let text = Color(Tokens.Color.text)
    static let text2 = Color(Tokens.Color.text2)
    static let prose = Color(Tokens.Color.prose)
    static let muted = Color(Tokens.Color.muted)
    static let faint = Color(Tokens.Color.faint)
    static var ink: Color { Color(theme.ink) }
    /// A pressed button when Reduce Motion leaves it its size: the tint alone shows the press.
    static var inkPressed: Color { Color(RGBA.mix(theme.ink, RGBA(red: 0, green: 0, blue: 0, alpha: 1), 0.3)) }
    static let fillPressed = Color(RGBA(red: 255, green: 255, blue: 255, alpha: 0.2))
    static var inkHover: Color { Color(theme.inkHover) }
    static var inkFg: Color { Color(theme.inkFg) }
    static let ok = Color(Tokens.Color.ok)
    static let warn = Color(Tokens.Color.warn)
    static let bad = Color(Tokens.Color.bad)
    static let best = Color(Tokens.Color.best)
    static let worst = Color(Tokens.Color.worst)
    static var sun: Color { Color(theme.sun) }
    static let artWait = Color(Tokens.Color.artWait)
    // The sidebar keeps its own cool ink over the frame.
    static let coolText = Color(Tokens.Color.cool900)
    static let coolText2 = Color(Tokens.Color.cool800)
    static let coolMuted = Color(Tokens.Color.cool700)
    static let coolMutedOnGlass = Color(Tokens.Color.cool650)
    static var tile: Color { Color(theme.tile) }
    static var tileOn: Color { Color(theme.tileOn) }
    static var rowHover: Color { Color(theme.rowHover) }
    static var rowOn: Color { Color(theme.rowOn) }
}

/// The sidebar's glass (docs/design/cockpit/src/shell.html, "Glass", and LD1 of the look slice): the frame lets what lies
/// behind the window show through, as Dia's sidebar does with the desktop, under a veil of the frame's own slate. The
/// mock-up drew the day's picture there only because a browser cannot see the desktop. On glass the sidebar's surfaces
/// are light laid over whatever is behind them and its quiet text is a step lighter, so it stays readable.
struct SidebarInk: Equatable, Sendable {
    /// How much comes through, 0 (off) to 1: the workspace's Glass setting.
    var glass: Double

    /// The mock-up's default in Ink, a quarter (`--glass:.25`).
    static let standard = SidebarInk(glass: 0.25)

    /// How much of the frame's slate lies over the material at full Glass: 92% in Ink, 55% in a colour theme, which keeps
    /// its own colour in charge (`--veil`).
    var veilShare: Double = 0.92

    /// The Glass the hub keeps for the workspace: the person's own, else the theme's default (a quarter in Ink, half in a colour).
    init(theme: Cockpit.Theme?) {
        guard let theme else { self = .standard; return }
        let colour = ThemeChoice(theme.id).map { $0 != .ink } ?? false
        self.init(glass: Double(min(100, max(0, theme.effectiveGlass))) / 100, veilShare: colour ? 0.55 : 0.92)
    }

    init(glass: Double, veilShare: Double = 0.92) {
        self.glass = min(1, max(0, glass))
        self.veilShare = veilShare
    }

    /// Glass at 0 is off: the plain frame, its own solid surfaces (`data-glass="off"`).
    var isOn: Bool { glass > 0 }

    /// The share of the frame's slate laid over the material: 100% - glass x 92% in Ink, x 55% in a colour (`--veil`).
    var veil: Double { 1 - glass * veilShare }

    // The surfaces on glass, from the rule `:root:not([data-glass="off"]) .side{...}`: white at these strengths.
    private static let tileGlass = 0.075, tileOnGlass = 0.16, rowHoverGlass = 0.06, rowOnGlass = 0.15

    var tile: Color { isOn ? .white.opacity(Self.tileGlass) : Palette.tile }
    var tileOn: Color { isOn ? .white.opacity(Self.tileOnGlass) : Palette.tileOn }
    /// A pointed-at tile: 55% of the tile and 45% of the current one (`.tile:hover`).
    var tileHover: Color {
        isOn ? .white.opacity(Self.tileGlass * 0.55 + Self.tileOnGlass * 0.45) : Color(RGBA.mix(ThemeState.shared.colors.tile, ThemeState.shared.colors.tileOn, 0.45))
    }
    var rowHover: Color { isOn ? .white.opacity(Self.rowHoverGlass) : Palette.rowHover }
    var rowOn: Color { isOn ? .white.opacity(Self.rowOnGlass) : Palette.rowOn }
    /// Quiet text: cool-650 on glass, cool-700 on the plain frame.
    var muted: Color { isOn ? Palette.coolMutedOnGlass : Palette.coolMuted }
}

extension RGBA {
    /// CSS `color-mix(in srgb, a, b t)` for opaque colours: `t` of `b`, the rest `a`.
    static func mix(_ a: RGBA, _ b: RGBA, _ t: Double) -> RGBA {
        RGBA(red: a.red + (b.red - a.red) * t, green: a.green + (b.green - a.green) * t, blue: a.blue + (b.blue - a.blue) * t, alpha: a.alpha + (b.alpha - a.alpha) * t)
    }
}

extension EnvironmentValues {
    /// The sidebar's ink, set once by the sidebar for everything drawn on it.
    @Entry var sidebarInk = SidebarInk.standard
}

/// The colour of a sidebar mark.
enum StatusColor {
    static func rgba(for mark: SidebarModel.Mark) -> RGBA {
        switch mark {
        case .stuck: Tokens.Color.bad
        case .waiting: Tokens.Color.warn
        case .working: Tokens.Color.ok
        }
    }

    static func color(for mark: SidebarModel.Mark) -> Color { Color(rgba(for: mark)) }

    /// The colour of a health or lane state the hub names ("ok", "warn", "bad").
    static func color(forState state: String) -> Color {
        switch state {
        case "ok": Palette.ok
        case "warn": Palette.warn
        case "bad": Palette.bad
        default: Palette.muted
        }
    }
}

/// A piece of the design's type, with its colour and line height.
struct TextStyle {
    var font: Font
    var color: Color
    var lineSpacing: CGFloat = 0
    var tracking: CGFloat = 0
}

enum Styles {
    private typealias FS = Tokens.FontSize
    private typealias LH = Tokens.LineHeight

    /// Section titles of the brief's cards: serif italic 28.
    static let cardTitle = TextStyle(font: Fonts.serif(FS.fs2xl, italic: true), color: Palette.text, lineSpacing: Fonts.lineSpacing(size: FS.fs2xl, multiple: LH.lhTight, serif: true), tracking: -0.28)
    /// The number in a card's header: serif italic 44 in the sunrise colour.
    static var cardNumber: TextStyle { TextStyle(font: Fonts.serif(FS.fs5xl, italic: true), color: Palette.sun) }
    /// An item's title: 18 semibold white.
    static let itemTitle = TextStyle(font: Fonts.sans(FS.fsTitle, weight: 600), color: Palette.textHi, lineSpacing: Fonts.lineSpacing(size: FS.fsTitle, multiple: LH.lhSnug), tracking: -0.2)
    /// Reading text: 16 at 1.75 in the warm grey.
    static let prose = TextStyle(font: Fonts.sans(FS.fsLg), color: Palette.prose, lineSpacing: Fonts.lineSpacing(size: FS.fsLg, multiple: LH.lhRead))
    static let sub = TextStyle(font: Fonts.sans(FS.fsSm), color: Palette.muted)
    static let meta = TextStyle(font: Fonts.sans(FS.fsSm), color: Palette.muted)
    /// Where an item comes from: serif italic 14.
    static let source = TextStyle(font: Fonts.serif(FS.fsMd, italic: true), color: Palette.text2)
    static let lede = TextStyle(font: Fonts.serif(FS.fsLg, italic: true), color: Palette.prose, lineSpacing: Fonts.lineSpacing(size: FS.fsLg, multiple: 1.42, serif: true))
    /// The picture's caption: mono 11.5 at a line height of 1.45, in the quiet grey (`.credit`).
    static let credit = TextStyle(font: Fonts.mono(FS.fs2xs), color: Palette.muted, lineSpacing: Fonts.monoLineSpacing(size: FS.fs2xs, multiple: 1.45))
    /// A page's title: serif 40.
    static let h1 = TextStyle(font: Fonts.serif(FS.fs4xl), color: Palette.textHi, lineSpacing: Fonts.lineSpacing(size: FS.fs4xl, multiple: 1.1, serif: true), tracking: -0.8)
    /// A section's name on a page: serif italic 21.
    static let label = TextStyle(font: Fonts.serif(FS.fsXl, italic: true), color: Palette.text, tracking: -0.1)
    static let labelNumber = TextStyle(font: Fonts.mono(FS.fsXs), color: Palette.faint, tracking: 0.7)
    static let bar = TextStyle(font: Fonts.sans(FS.fsMd), color: Palette.text2)
    static let ui = TextStyle(font: Fonts.sans(FS.fsUi, weight: 500), color: Palette.text2)
}

extension View {
    func style(_ style: TextStyle) -> some View {
        font(style.font).foregroundStyle(style.color).lineSpacing(style.lineSpacing).tracking(style.tracking)
    }
}
