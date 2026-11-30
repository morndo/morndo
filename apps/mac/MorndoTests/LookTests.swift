// The look round's rules (.keryx/runs/mac-foundation/PLAN.md, "Slice mac-foundation-look", round 01): the sidebar's
// glass and frame as docs/design/cockpit/src/shell.html sets them, what a pointed-at lane says, the brief's breadcrumb,
// the line heights CSS gives, and the places the debug script opens.

import AppKit
import SwiftUI
import Testing
@testable import Morndo

@MainActor struct LookTests {
    private func theme(_ id: Cockpit.ThemeId, glass: Int?, effective: Int64) -> Cockpit.Theme {
        Cockpit.Theme(id: id, effectiveGlass: effective, glass: glass, name: "Theme", strength: 55)
    }

    @Test func theVeilIsTheMockupsRule() {
        // --glass:.25; the veil is 100% - glass x 1.52 in Ink (SidebarGlassTests measures why), never under 8%
        #expect(SidebarInk.standard.glass == 0.25)
        #expect(abs(SidebarInk.standard.veil - 0.62) < 1e-9)
        #expect(abs(SidebarInk(glass: 1).veil - 0.08) < 1e-9)
        #expect(SidebarInk(glass: 0).veil == 1)
        #expect(!SidebarInk(glass: 0).isOn, "Glass at 0 is off")
        #expect(SidebarInk(glass: 3).glass == 1, "the setting is held between 0 and 1")
    }

    @Test func theGlassSettingOfTheWorkspaceDrivesIt() {
        #expect(SidebarInk(theme: nil) == .standard, "no workspace yet: the default")
        #expect(SidebarInk(theme: theme(.ink, glass: nil, effective: 25)).glass == 0.25)
        #expect(SidebarInk(theme: theme(.ink, glass: 60, effective: 60)).glass == 0.6)
        #expect(SidebarInk(theme: theme(.ink, glass: 0, effective: 0)).isOn == false)
        // A colour theme starts with its own default, a half, and a person's own Glass counts in every theme.
        #expect(SidebarInk(theme: theme(.ember, glass: nil, effective: 50)).glass == 0.5)
        #expect(SidebarInk(theme: theme(.ember, glass: 40, effective: 40)).glass == 0.4)
    }

    @Test func onGlassTheSurfacesAreLightLaidOverIt() {
        let glass = SidebarInk.standard
        #expect(glass.tile == Color.white.opacity(0.075))
        #expect(glass.tileOn == Color.white.opacity(0.16))
        #expect(glass.rowHover == Color.white.opacity(0.06))
        #expect(glass.rowOn == Color.white.opacity(0.15))
        #expect(glass.muted == Color(SidebarInk.quietOnGlass), "quiet text a step lighter on glass")
        let off = SidebarInk(glass: 0)
        #expect(off.tile == Palette.tile)
        #expect(off.tileOn == Palette.tileOn)
        #expect(off.rowHover == Palette.rowHover)
        #expect(off.rowOn == Palette.rowOn)
        #expect(off.muted == Color(Tokens.Color.cool700))
        // .tile:hover mixes 55% of the tile with 45% of the current one
        #expect(RGBA.mix(RGBA(hex: 0x000000), RGBA(hex: 0x646464), 0.45) == RGBA(red: 45, green: 45, blue: 45))
    }

    @Test func theFrameIsTheMockupsAtTheStandardWidth() {
        // .app pads the window by 8, the page starts 4 after the sidebar: 248 points of frame for a 236-point sidebar.
        #expect(SidebarFrame.inset == 12)
        #expect(SidebarWidth.standard + SidebarFrame.inset == 248)
    }

    @Test func aLanePointedAtSaysWhoLeadsIt() {
        let lane = Cockpit.SidebarLane(id: "outreach-wave-2", fresh: false, leadName: "Sender", state: .warn, stateWord: "Waits for Lea", title: "Outreach, wave 2: retail")
        #expect(SidebarModel.leads(lane) == "Sender leads")
        var mine = lane
        mine.leadName = "You"
        #expect(SidebarModel.leads(mine) == "You lead")
    }

    @Test func theTreesSectionIsNamedByTheKindOfGroup() {
        #expect(SidebarModel.sectionTitle(kindWord: "Topic", module: .gtm) == "Topics")
        #expect(SidebarModel.sectionTitle(kindWord: "Project", module: .dev) == "Projects")
        #expect(SidebarModel.sectionTitle(kindWord: "dev", module: .dev) == "Projects", "a word the app does not know: the module's")
    }

    @Test func theBriefIsNamedByItsDay() async {
        let model = AppModel(
            options: LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001"), hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true),
            store: MemoryStore(), makeHub: { _ in MockHub.gtm() }
        )
        #expect(model.breadcrumb == ["Brief"], "before the brief is read")
        await model.start()
        #expect(model.breadcrumb == ["Brief", "Monday 16 November"])
    }

    @Test func lineHeightsAreWhatCSSGives() {
        // Newsreader's own line height is its size, so a 1.42 line at 16 adds 6.72; CSS's line box is 22.72.
        #expect(abs(Fonts.lineSpacing(size: 16, multiple: 1.42, serif: true) - 6.72) < 0.01)
        #expect(abs(Fonts.lineSpacing(size: 40, multiple: 1.1, serif: true) - 4) < 0.01)
        // The sans adds what its own line height lacks.
        let sans = Fonts.nsFont(Fonts.sansRegular, size: 16, weight: 400, optical: false)
        #expect(abs(Fonts.lineSpacing(size: 16, multiple: 1.75) - (28 - (sans.ascender - sans.descender + sans.leading))) < 0.01)
        let mono = NSFont.monospacedSystemFont(ofSize: 11.5, weight: .regular)
        #expect(abs(Fonts.monoLineSpacing(size: 11.5, multiple: 1.45) - (16.675 - (mono.ascender - mono.descender + mono.leading))) < 0.01)
    }

    @Test func theDebugScriptOpensEveryPlace() {
        #expect(DebugSnapshots.place("lane/outreach-wave-2")?.page == .lane("outreach-wave-2"))
        #expect(DebugSnapshots.place("topic/partnerships")?.page == .topic("partnerships"))
        #expect(DebugSnapshots.place("decision/d1")?.page == .decision("d1"))
        for (text, page) in [("brief", Page.brief), ("decide", .decide), ("manager", .manager), ("settings", .settings), ("skills", .skills), ("drafts", .drafts)] {
            #expect(DebugSnapshots.place(text)?.page == page, "open:\(text)")
            #expect(DebugSnapshots.place(text)?.module == nil)
        }
        let dev = DebugSnapshots.place("dev/decision/d1")
        #expect(dev?.module == .dev)
        #expect(dev?.page == .decision("d1"))
        #expect(DebugSnapshots.place("lane/") == nil)
        #expect(DebugSnapshots.place("nowhere") == nil)
    }
}
