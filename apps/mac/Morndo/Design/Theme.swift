import AppKit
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
    static var tile: Color { Color(theme.tile) }
    static var tileOn: Color { Color(theme.tileOn) }
    static var rowHover: Color { Color(theme.rowHover) }
    static var rowOn: Color { Color(theme.rowOn) }
}

/// The sidebar's glass (docs/design/cockpit/src/shell.html, "Glass", and LD1 of the look slice): the frame lets what lies
/// behind the window show through, as Dia's sidebar does with the desktop. The system's sidebar material leads (an
/// `NSVisualEffectView`, `.sidebar`, behind the window: Apple's page for it says to use such a view "as background views
/// for your app's content"), and a light tint of the frame's own colour lies over it. It is the standard material, not
/// Liquid Glass: Apple's Materials page puts Liquid Glass in "a distinct functional layer for controls and navigation
/// elements" that floats above the content, while this sidebar is the window's frame, and glass would add the refraction
/// and bright edges the owner does not want. On glass the sidebar's surfaces are light laid over whatever is behind them
/// and its quiet text is a step lighter, so it stays readable.
struct SidebarInk: Equatable, Sendable {
    /// How much comes through, 0 (off) to 1: the workspace's Glass setting.
    var glass: Double

    /// The Glass the hub starts with in Ink, a quarter. The number is the hub's contract (a colour starts at a half); what
    /// the default lets through is set by the veil below, which the contrast arithmetic of SidebarGlassTests bounds.
    static let standard = SidebarInk(glass: 0.25)

    /// The Glass at which the veil is the standard one: the theme's default, a quarter in Ink and a half in a colour.
    var standardGlass: Double = 0.25

    /// The tint over the material at the default Glass: 36%, the lowest that kept the quiet text at 4.5:1 over a bright
    /// backdrop when measured on the real window (a bright backdrop: 4.49:1 at 31.6%, 5.01:1 at 46.8%).
    static let standardVeil = 0.36

    /// The least tint kept at full Glass.
    static let veilFloor = 0.08

    /// How much of a backdrop's colour reaches the surface behind the text through the dark sidebar material: fitted to
    /// pixels sampled on the real window over a bright backdrop (the model is within 0.1:1 of the four samples).
    static let materialPass = 0.25

    /// Quiet text on glass: between cool-650 and cool-800, so it keeps 4.5:1 over a bright backdrop at the default.
    static let quietOnGlass = RGBA(hex: 0xB9BCC5)

    /// Reduce Transparency or Increase Contrast is on: the solid frame, and with Increase Contrast a quiet text for 7:1.
    var highContrast = false

    /// The Glass the hub keeps for the workspace: the person's own, else the theme's default (a quarter in Ink, half in a colour).
    init(theme: Cockpit.Theme?) {
        guard let theme else { self = .standard; return }
        let colour = ThemeChoice(theme.id).map { $0 != .ink } ?? false
        self.init(glass: Double(min(100, max(0, theme.effectiveGlass))) / 100, standardGlass: colour ? 0.5 : 0.25)
    }

    init(glass: Double, standardGlass: Double = 0.25) {
        self.glass = min(1, max(0, glass))
        self.standardGlass = standardGlass
    }

    /// The same sidebar under the system's display options: both of them give the solid frame, and Increase Contrast also
    /// lifts the quiet text (Apple: "don't use semitransparent backgrounds" with Reduce Transparency, "present a
    /// high-contrast UI" with Increase Contrast).
    func applying(_ options: DisplayOptions) -> SidebarInk {
        guard options.reduceTransparency || options.increaseContrast else { return self }
        var solid = self
        solid.glass = 0
        solid.highContrast = options.increaseContrast
        return solid
    }

    /// Glass at 0 is off: the plain frame, its own solid surfaces (`data-glass="off"`).
    var isOn: Bool { glass > 0 }

    /// The share of the frame's tint laid over the material: 100% at Glass 0, the standard veil at the default Glass, the
    /// floor at full Glass, in straight lines between.
    var veil: Double {
        guard isOn else { return 1 }
        if glass <= standardGlass { return 1 - (1 - Self.standardVeil) * glass / standardGlass }
        return Self.standardVeil - (Self.standardVeil - Self.veilFloor) * (glass - standardGlass) / (1 - standardGlass)
    }

    /// What lies behind the text: the frame alone when off, else the frame's tint with what comes through the material.
    func surface(frame: RGBA, over backdrop: RGBA) -> RGBA {
        isOn ? RGBA.mix(frame, backdrop, (1 - veil) * Self.materialPass) : frame
    }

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
    /// Quiet text: a step lighter on glass, cool-700 on the plain frame, cool-800 (over 7:1) with Increase Contrast.
    var mutedRGBA: RGBA { quiet(over: ThemeState.shared.colors.frame) }
    var muted: Color { Color(mutedRGBA) }

    /// The bright backdrop the text is held against (a pale paper, the worst a desktop gives).
    static let brightBackdrop = RGBA(hex: 0xF4F4EE)
    /// The least contrast the text is fitted to by the model: 5:1, because the real window is brighter than the model (at full Glass the real surface measured 4.36:1 against text the model held at 4.6:1).
    static let fittedContrast = 5.0

    /// Quiet text over a frame: as `mutedRGBA` says it, and on glass brightened toward white as the veil thins, just
    /// enough to keep 4.5:1 over a bright backdrop at any Glass.
    func quiet(over frame: RGBA) -> RGBA {
        if highContrast { return Tokens.Color.cool800 }
        guard isOn else { return Tokens.Color.cool700 }
        return brightened(Self.quietOnGlass, over: frame)
    }

    private func brightened(_ text: RGBA, over frame: RGBA) -> RGBA {
        let surface = self.surface(frame: frame, over: Self.brightBackdrop)
        var share = 0.0
        var lit = text
        while share < 1, RGBA.contrast(lit, surface) < Self.fittedContrast {
            share += 0.01
            lit = RGBA.mix(text, Tokens.Color.white, share)
        }
        return lit
    }
}

/// What the system's accessibility display settings ask of the window.
struct DisplayOptions: Equatable, Sendable {
    var reduceTransparency: Bool
    var increaseContrast: Bool

    /// Read from the system (`NSWorkspace`).
    @MainActor static var system: DisplayOptions {
        DisplayOptions(reduceTransparency: NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency,
                       increaseContrast: NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast)
    }

    #if DEBUG
    /// Debug builds only: `--reduce-transparency` turns Reduce Transparency on for this run, without touching the system setting.
    func forcing(_ launch: LaunchOptions) -> DisplayOptions {
        var next = self
        if launch.reduceTransparency { next.reduceTransparency = true }
        return next
    }
    #endif
}

/// The display options in force, following the system while the app runs (the notification NSWorkspace posts when the
/// person changes them).
@MainActor @Observable
final class DisplayOptionsWatcher {
    static let changed = NSWorkspace.accessibilityDisplayOptionsDidChangeNotification

    private(set) var options: DisplayOptions
    @ObservationIgnored nonisolated(unsafe) private var token: (any NSObjectProtocol)?

    /// `read` asks the system (a test gives its own); `center` is the workspace's own by default.
    init(read: @escaping @MainActor () -> DisplayOptions = { DisplayOptions.system }, center: NotificationCenter = NSWorkspace.shared.notificationCenter) {
        options = read()
        token = center.addObserver(forName: Self.changed, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.options = read() }
        }
    }

    deinit {
        if let token { NSWorkspace.shared.notificationCenter.removeObserver(token) }
    }
}

extension RGBA {
    /// The relative luminance WCAG 2 defines (sRGB's 0.04045 knee), of the colour's red, green and blue in 0 to 255.
    /// The one helper for every contrast check in the app: the sidebar's glass and the terminal's colours.
    var luminance: Double {
        func linear(_ value: Double) -> Double {
            let c = min(1, max(0, value / 255))
            return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
    }

    /// WCAG's contrast ratio of two opaque colours, 1 to 21.
    static func contrast(_ a: RGBA, _ b: RGBA) -> Double {
        let (hi, lo) = (max(a.luminance, b.luminance), min(a.luminance, b.luminance))
        return (hi + 0.05) / (lo + 0.05)
    }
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
