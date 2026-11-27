// Generated from docs/design/cockpit/src/shell.html by apps/mac/scripts/tokens.ts. Do not edit.

/// A colour as the design states it: 0 to 255 for red, green and blue, 0 to 1 for alpha.
struct RGBA: Hashable, Sendable {
    var red: Double
    var green: Double
    var blue: Double
    var alpha: Double

    init(red: Double, green: Double, blue: Double, alpha: Double = 1) {
        self.red = red
        self.green = green
        self.blue = blue
        self.alpha = alpha
    }

    init(hex: UInt32) {
        self.init(red: Double((hex >> 16) & 0xFF), green: Double((hex >> 8) & 0xFF), blue: Double(hex & 0xFF))
    }
}

/// One layer of a shadow.
struct ShadowLayer: Hashable, Sendable {
    var x: Double
    var y: Double
    var blur: Double
    var color: RGBA
}

/// A cubic Bezier easing curve, as CSS writes it.
struct CubicBezier: Hashable, Sendable {
    var x1: Double
    var y1: Double
    var x2: Double
    var y2: Double

    init(_ x1: Double, _ y1: Double, _ x2: Double, _ y2: Double) {
        self.x1 = x1
        self.y1 = y1
        self.x2 = x2
        self.y2 = y2
    }
}

/// The design's tokens (docs/design/cockpit/README.md, "Design tokens"). Lengths are in points; the mockups' pixels.
enum Tokens {
    enum Color {
        static let grey100 = RGBA(hex: 0x111111)
        static let grey150 = RGBA(hex: 0x171717)
        static let grey200 = RGBA(hex: 0x1D1D1D)
        static let grey250 = RGBA(hex: 0x242424)
        static let grey300 = RGBA(hex: 0x2A2A2A)
        static let grey350 = RGBA(hex: 0x333333)
        static let grey400 = RGBA(hex: 0x3A3A3A)
        static let grey500 = RGBA(hex: 0x4A4A4A)
        static let grey600 = RGBA(hex: 0x555555)
        static let grey700 = RGBA(hex: 0x9A9A9A)
        static let grey800 = RGBA(hex: 0xC4C4C4)
        static let grey900 = RGBA(hex: 0xECECEC)
        static let white = RGBA(hex: 0xFFFFFF)
        static let paperGrey = RGBA(hex: 0xA39E95)
        static let artWait = RGBA(hex: 0x1E2B29)
        static let teal = RGBA(hex: 0x3DC8B5)
        static let apricot = RGBA(hex: 0xFFD1A9)
        static let coral = RGBA(hex: 0xF46974)
        static let coralDeep = RGBA(hex: 0x361618)
        static let blue = RGBA(hex: 0x3987E5)
        static let rust = RGBA(hex: 0xD95926)
        static let sunrise = RGBA(hex: 0xF2DC8A)
        static let slate100 = RGBA(hex: 0x1C1F26)
        static let slate150 = RGBA(hex: 0x262931)
        static let slate200 = RGBA(hex: 0x272A32)
        static let slate250 = RGBA(hex: 0x2C2F38)
        static let slate300 = RGBA(hex: 0x343741)
        static let cool700 = RGBA(hex: 0x9B9EA7)
        static let cool650 = RGBA(hex: 0xA9ACB5)
        static let cool800 = RGBA(hex: 0xCDD0D8)
        static let cool900 = RGBA(hex: 0xE7E9EF)
        static let frame = slate100
        static let tile = slate200
        static let tileOn = slate300
        static let rowHover = slate150
        static let rowOn = slate250
        static let bg = grey100
        static let surface = grey200
        static let raised = RGBA(hex: 0x262626)
        static let field = RGBA(hex: 0x2B2B2B)
        static let fill = RGBA(red: 255, green: 255, blue: 255, alpha: 0.075)
        static let fillHover = RGBA(red: 255, green: 255, blue: 255, alpha: 0.12)
        static let line = grey250
        static let line2 = RGBA(hex: 0x2E2E2E)
        static let lineSoft = RGBA(hex: 0x1E1E1E)
        static let edge = grey400
        static let edge2 = grey500
        static let rim = RGBA(red: 255, green: 255, blue: 255, alpha: 0.08)
        static let hover = RGBA(red: 255, green: 255, blue: 255, alpha: 0.06)
        static let selected = RGBA(red: 255, green: 255, blue: 255, alpha: 0.1)
        static let textHi = white
        static let text = grey900
        static let text2 = grey800
        static let prose = paperGrey
        static let muted = grey700
        static let faint = grey600
        static let ink = RGBA(hex: 0xF5F5F5)
        static let inkHover = RGBA(hex: 0xDCDCDC)
        static let inkFg = grey100
        static let ok = teal
        static let warn = apricot
        static let bad = coral
        static let badBg = coralDeep
        static let best = blue
        static let worst = rust
        static let sun = sunrise
    }

    enum FontSize {
        static let fs3xs: Double = 10
        static let fs2xs: Double = 11.5
        static let fsXs: Double = 12
        static let fsSm: Double = 12.5
        static let fsUi: Double = 13
        static let fsMd: Double = 14
        static let fsLg: Double = 16
        static let fsTitle: Double = 18
        static let fsXl: Double = 21
        static let fs2xl: Double = 28
        static let fs3xl: Double = 34
        static let fs4xl: Double = 40
        static let fs5xl: Double = 44
        static let fs6xl: Double = 64
    }

    enum LineHeight {
        static let lhTight: Double = 1.15
        static let lhSnug: Double = 1.3
        static let lhUi: Double = 1.45
        static let lhBody: Double = 1.55
        static let lhRead: Double = 1.75
    }

    enum Space {
        static let sp1: Double = 4
        static let sp2: Double = 8
        static let sp3: Double = 12
        static let sp4: Double = 16
        static let sp5: Double = 20
        static let sp6: Double = 24
        static let sp7: Double = 32
        static let sp8: Double = 40
        static let sp9: Double = 56
        static let sp10: Double = 72
    }

    enum Radius {
        static let rXs: Double = 4
        static let rSm: Double = 8
        static let rMd: Double = 10
        static let rLg: Double = 12
        static let rXl: Double = 16
        static let r2xl: Double = 20
        static let rPill: Double = 999
    }

    enum Size {
        static let hBar: Double = 48
        static let hRow: Double = 32
        static let hCtl: Double = 32
        static let hCtlS: Double = 28
        static let hCtlL: Double = 38
        static let wRead: Double = 680
    }

    enum Shadow {
        static let shPop = [ShadowLayer(x: 0, y: 20, blur: 56, color: RGBA(red: 0, green: 0, blue: 0, alpha: 0.5))]
        static let shFloat = [ShadowLayer(x: 0, y: 28, blur: 80, color: RGBA(red: 0, green: 0, blue: 0, alpha: 0.62)), ShadowLayer(x: 0, y: 2, blur: 12, color: RGBA(red: 0, green: 0, blue: 0, alpha: 0.4))]
    }

    enum Duration {
        static let tFast: Double = 0.15
        static let tMove: Double = 0.28
    }

    enum Easing {
        static let ease = CubicBezier(0.2, 0.8, 0.2, 1)
        static let easePop = CubicBezier(0.2, 0.9, 0.3, 1.1)
    }

    enum Family {
        static let serif = "Newsreader"
        static let sans = "Schibsted Grotesk"
        static let mono = "ui-monospace"
    }
}
