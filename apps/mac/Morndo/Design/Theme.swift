import SwiftUI

extension Color {
    init(_ rgba: RGBA) {
        self.init(.sRGB, red: rgba.red / 255, green: rgba.green / 255, blue: rgba.blue / 255, opacity: rgba.alpha)
    }
}

/// The design's colours, named by what they are for.
enum Palette {
    static let frame = Color(Tokens.Color.frame)
    static let bg = Color(Tokens.Color.bg)
    static let surface = Color(Tokens.Color.surface)
    static let raised = Color(Tokens.Color.raised)
    static let field = Color(Tokens.Color.field)
    static let fill = Color(Tokens.Color.fill)
    static let fillHover = Color(Tokens.Color.fillHover)
    static let line = Color(Tokens.Color.line)
    static let lineSoft = Color(Tokens.Color.lineSoft)
    static let edge = Color(Tokens.Color.edge)
    static let rim = Color(Tokens.Color.rim)
    static let hover = Color(Tokens.Color.hover)
    static let selected = Color(Tokens.Color.selected)
    static let textHi = Color(Tokens.Color.textHi)
    static let text = Color(Tokens.Color.text)
    static let text2 = Color(Tokens.Color.text2)
    static let prose = Color(Tokens.Color.prose)
    static let muted = Color(Tokens.Color.muted)
    static let faint = Color(Tokens.Color.faint)
    static let ink = Color(Tokens.Color.ink)
    static let inkHover = Color(Tokens.Color.inkHover)
    static let inkFg = Color(Tokens.Color.inkFg)
    static let ok = Color(Tokens.Color.ok)
    static let warn = Color(Tokens.Color.warn)
    static let bad = Color(Tokens.Color.bad)
    static let best = Color(Tokens.Color.best)
    static let worst = Color(Tokens.Color.worst)
    static let sun = Color(Tokens.Color.sun)
    static let artWait = Color(Tokens.Color.artWait)
    // The sidebar keeps its own cool ink over the frame.
    static let coolText = Color(Tokens.Color.cool900)
    static let coolText2 = Color(Tokens.Color.cool800)
    static let coolMuted = Color(Tokens.Color.cool700)
    static let tile = Color(Tokens.Color.tile)
    static let tileOn = Color(Tokens.Color.tileOn)
    static let rowHover = Color(Tokens.Color.rowHover)
    static let rowOn = Color(Tokens.Color.rowOn)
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
    static let cardNumber = TextStyle(font: Fonts.serif(FS.fs5xl, italic: true), color: Palette.sun)
    /// An item's title: 18 semibold white.
    static let itemTitle = TextStyle(font: Fonts.sans(FS.fsTitle, weight: 600), color: Palette.textHi, lineSpacing: Fonts.lineSpacing(size: FS.fsTitle, multiple: LH.lhSnug), tracking: -0.2)
    /// Reading text: 16 at 1.75 in the warm grey.
    static let prose = TextStyle(font: Fonts.sans(FS.fsLg), color: Palette.prose, lineSpacing: Fonts.lineSpacing(size: FS.fsLg, multiple: LH.lhRead))
    static let sub = TextStyle(font: Fonts.sans(FS.fsSm), color: Palette.muted)
    static let meta = TextStyle(font: Fonts.sans(FS.fsSm), color: Palette.muted)
    /// Where an item comes from: serif italic 14.
    static let source = TextStyle(font: Fonts.serif(FS.fsMd, italic: true), color: Palette.text2)
    static let lede = TextStyle(font: Fonts.serif(FS.fsLg, italic: true), color: Palette.prose, lineSpacing: Fonts.lineSpacing(size: FS.fsLg, multiple: 1.42, serif: true))
    static let credit = TextStyle(font: Fonts.mono(FS.fs2xs), color: Palette.muted)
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
