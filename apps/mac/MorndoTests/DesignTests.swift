// The design's tokens reach the app, and its fonts and icons are bundled.

import AppKit
import Testing
@testable import Morndo

struct DesignTests {
    @Test func theTokensCarryTheDesignsValues() {
        #expect(Tokens.Color.bg == RGBA(hex: 0x111111))
        #expect(Tokens.Color.surface == RGBA(hex: 0x1D1D1D))
        #expect(Tokens.Color.raised == RGBA(hex: 0x262626))
        #expect(Tokens.Color.prose == RGBA(hex: 0xA39E95))
        #expect(Tokens.Size.hBar == 48)
        #expect(Tokens.Size.hRow == 32)
        #expect(Tokens.Space.sp9 == 56)
        #expect(Tokens.Radius.rLg == 12)
        #expect(Tokens.FontSize.fs2xl == 28)
        #expect(Tokens.LineHeight.lhRead == 1.75)
    }

    @Test func theBundledFontsLoad() {
        Fonts.register()
        #expect(NSFont(name: "Newsreader", size: 16) != nil || NSFont(name: "Newsreader-Regular", size: 16) != nil)
        #expect(NSFont(name: "SchibstedGrotesk-Regular", size: 14) != nil || NSFont(name: "Schibsted Grotesk", size: 14) != nil)
    }

    @Test func everyIconThePagesNeedIsInTheCatalogue() {
        for name in ["brief", "decide", "drafts", "check", "close", "chat", "plus", "search", "sun", "moon", "flame", "mail", "go"] {
            #expect(Icon.image(named: name) != nil, "icon \(name)")
        }
    }

    @Test func theColourOfAStatusIsTheDesigns() {
        #expect(StatusColor.rgba(for: .stuck) == Tokens.Color.bad)
        #expect(StatusColor.rgba(for: .waiting) == Tokens.Color.warn)
        #expect(StatusColor.rgba(for: .working) == Tokens.Color.ok)
    }
}
