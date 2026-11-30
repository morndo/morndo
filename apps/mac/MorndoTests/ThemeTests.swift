// Theming (mac-foundation-theming): the workspace colour and its Strength, app-wide. The colours are what Chrome draws for
// the mock-up's formulas (ThemeReference); the commands are the contract's `prefs.set` with a ThemePatch. Made-up names only.

import Foundation
import SwiftUI
import Testing
@testable import Morndo

struct ThemeColorTests {
    private func parts(_ key: String) -> (name: String, strength: Int) {
        let pair = key.split(separator: "@")
        return (String(pair[0]), Int(pair[1])!)
    }

    private func token(_ colors: ThemeColors, _ name: String) -> RGBA {
        switch name {
        case "frame": colors.frame
        case "frame-bg-0": colors.frameFrom
        case "frame-bg-1": colors.frameTo
        case "tile": colors.tile
        case "tile-on": colors.tileOn
        case "row-hover": colors.rowHover
        case "row-on": colors.rowOn
        case "bg": colors.bg
        case "surface": colors.surface
        case "raised": colors.raised
        case "field": colors.field
        case "line": colors.line
        case "line-2": colors.line2
        case "line-soft": colors.lineSoft
        case "edge": colors.edge
        case "edge-2": colors.edge2
        case "accent": colors.accent ?? colors.sun
        case "sun": colors.sun
        case "ink": colors.ink
        case "ink-hover": colors.inkHover
        case "ink-fg": colors.inkFg
        default: fatalError("no token \(name)")
        }
    }

    @Test func everyTokenOfAColourThemeIsWhatChromeDraws() throws {
        #expect(ThemeReference.tokens.count == 6, "two themes at three strengths")
        for (key, expected) in ThemeReference.tokens {
            let (name, strength) = parts(key)
            let choice = try #require(ThemeChoice(rawValue: name))
            let colors = ThemeColors.derive(hue: try #require(choice.hue), strength: strength)
            #expect(expected.count == 21, "every semantic token is checked")
            for (tokenName, rgb) in expected {
                let got = token(colors, tokenName)
                for (channel, want) in zip([got.red, got.green, got.blue], rgb) {
                    #expect(abs(channel - Double(want)) <= 1.0, "\(key) \(tokenName): \(got) against Chrome's \(rgb)")
                }
                #expect(got.alpha == 1)
            }
        }
    }

    @Test func theSwatchAndThePreviewOfEachHueAreWhatChromeDraws() throws {
        for choice in ThemeChoice.allCases where choice != .ink {
            let want = try #require(ThemeReference.fixed[choice.rawValue])
            let hue = try #require(choice.hue)
            let drawn: [String: RGBA] = [
                "swatch0": choice.swatch.from, "swatch1": choice.swatch.to,
                "pv0": ThemePreview(hue: hue).from, "pv1": ThemePreview(hue: hue).to, "pvIn": ThemePreview(hue: hue).page,
                "pvAccent": ThemePreview(hue: hue).accent, "pvLine": ThemePreview(hue: hue).line,
            ]
            #expect(drawn.count == want.count)
            for (name, rgba) in drawn {
                for (channel, rgb) in zip([rgba.red, rgba.green, rgba.blue], try #require(want[name])) {
                    #expect(abs(channel - Double(rgb)) <= 1.0, "\(choice.rawValue) \(name)")
                }
            }
        }
    }

    @Test func inkIsTheDefaultAndStaysTheDesignsOwnColours() {
        let ink = ThemeColors.ink
        #expect(ink.frame == Tokens.Color.frame && ink.tile == Tokens.Color.tile && ink.tileOn == Tokens.Color.tileOn)
        #expect(ink.rowHover == Tokens.Color.rowHover && ink.rowOn == Tokens.Color.rowOn)
        #expect(ink.bg == Tokens.Color.bg && ink.surface == Tokens.Color.surface && ink.raised == Tokens.Color.raised && ink.field == Tokens.Color.field)
        #expect(ink.line == Tokens.Color.line && ink.line2 == Tokens.Color.line2 && ink.lineSoft == Tokens.Color.lineSoft)
        #expect(ink.edge == Tokens.Color.edge && ink.edge2 == Tokens.Color.edge2)
        #expect(ink.ink == Tokens.Color.ink && ink.inkHover == Tokens.Color.inkHover && ink.inkFg == Tokens.Color.inkFg && ink.sun == Tokens.Color.sun)
        #expect(ink.accent == nil, "Ink has no accent: the slider's track falls back to the muted grey")
        #expect(ink.frameFrom == Tokens.Color.frame && ink.frameTo == Tokens.Color.frame, "Ink's frame is one colour, not a gradient")
        #expect(ThemeColors.make(.ink, strength: 90) == .ink, "the strength does nothing in Ink")
        #expect(ThemeColors.make(.unknown("future"), strength: 40) == .ink, "a theme this app does not know is drawn as Ink")
    }

    @Test func aColourThemeKeepsInksLightnessSoContrastStaysWhereInkHasIt() throws {
        // The same lightness steps in another hue: at strength 0 each surface is within a few steps of Ink's grey.
        let moss = ThemeColors.derive(hue: 150, strength: 0)
        func luma(_ c: RGBA) -> Double { 0.2126 * c.red + 0.7152 * c.green + 0.0722 * c.blue }
        for (coloured, grey) in [(moss.bg, ThemeColors.ink.bg), (moss.surface, ThemeColors.ink.surface), (moss.raised, ThemeColors.ink.raised),
                                 (moss.field, ThemeColors.ink.field), (moss.edge, ThemeColors.ink.edge)] {
            #expect(abs(luma(coloured) - luma(grey)) < 6)
        }
        #expect(moss.ink.red > 215 && moss.inkFg.red < 20, "the button's ink stays light and its text dark")
    }

    @Test func theHuesAreTheMockUps() {
        let hues = Dictionary(uniqueKeysWithValues: ThemeChoice.allCases.map { ($0.rawValue, $0.hue) })
        #expect(hues == ["ink": nil, "ember": 48, "sand": 85, "moss": 150, "tide": 200, "sky": 250, "iris": 295, "rose": 5])
        #expect(ThemeChoice.allCases.map(\.name) == ["Ink", "Ember", "Sand", "Moss", "Tide", "Sky", "Iris", "Rose"])
        #expect(ThemeChoice.allCases.map(\.note) == ["Monochrome", "Warm orange", "Dry gold", "Soft green", "Sea teal", "Clear blue", "Violet", "Dusty pink"])
        #expect(ThemeChoice.defaultStrength == 55)
        #expect(ThemeChoice(.unknown("future")) == nil)
        #expect(ThemeChoice(.iris) == .iris)
    }
}

@MainActor struct ThemeStateTests {
    private func theme(_ id: Cockpit.ThemeId, strength: Int64 = 55, glass: Int? = nil) -> Cockpit.Theme {
        Cockpit.Theme(id: id, effectiveGlass: Int64(glass ?? (id == .ink ? 25 : 50)), glass: glass, name: "Theme", strength: strength)
    }

    @Test func theStateStartsInInkAndFollowsTheWorkspacesTheme() {
        let state = ThemeState()
        #expect(state.colors == .ink)
        #expect(!state.isColour)
        state.apply(theme(.moss, strength: 80))
        #expect(state.colors == ThemeColors.derive(hue: 150, strength: 80))
        #expect(state.isColour)
        state.apply(nil)
        #expect(state.colors == .ink, "no workspace yet: Ink")
    }

    @Test func theStateKeepsItsColoursWhenNothingChanged() {
        let state = ThemeState()
        state.apply(theme(.iris))
        let before = state.colors
        state.apply(theme(.iris, glass: 70))
        #expect(state.colors == before, "the glass is not a colour")
    }

    @Test func paletteReadsTheStateItIsGiven() {
        // The palette's themed tokens come from the shared state; the rest are the design's fixed colours.
        let saved = ThemeState.shared.colors
        defer { ThemeState.shared.set(saved) }
        ThemeState.shared.apply(theme(.moss, strength: 100))
        let moss = ThemeColors.derive(hue: 150, strength: 100)
        #expect(Palette.frame == Color(moss.frame))
        #expect(Palette.surface == Color(moss.surface))
        #expect(Palette.ink == Color(moss.ink))
        #expect(Palette.sun == Color(moss.sun))
        #expect(Palette.line2 == Color(moss.line2))
        #expect(Palette.text == Color(Tokens.Color.text), "text does not take the hue")
        #expect(Palette.ok == Color(Tokens.Color.ok), "the status colours do not take the hue")
        #expect(Styles.cardNumber.color == Palette.sun, "a style built from the sun colour follows the theme too")
        ThemeState.shared.apply(theme(.ink))
        #expect(Palette.frame == Color(Tokens.Color.frame))
    }
}

@MainActor struct ThemeGlassTests {
    private func theme(_ id: Cockpit.ThemeId, glass: Int?, effective: Int64) -> Cockpit.Theme {
        Cockpit.Theme(id: id, effectiveGlass: effective, glass: glass, name: "Theme", strength: 55)
    }

    @Test func aColourThemeStartsWithHalfAndBothStartWithTheSameVeil() {
        #expect(SettingsWords.defaultGlass(theme(.ink, glass: nil, effective: 25)) == 25)
        #expect(SettingsWords.defaultGlass(theme(.moss, glass: nil, effective: 50)) == 50)
        // The veil at each theme's default Glass is the standard one (36%, measured), at full Glass the floor (8%)
        let moss = SidebarInk(theme: theme(.moss, glass: nil, effective: 50))
        #expect(moss.glass == 0.5)
        #expect(abs(moss.veil - 0.36) < 1e-9)
        let ink = SidebarInk(theme: theme(.ink, glass: nil, effective: 25))
        #expect(abs(ink.veil - 0.36) < 1e-9)
        #expect(abs(SidebarInk(theme: theme(.sky, glass: 100, effective: 100)).veil - 0.08) < 1e-9)
        #expect(abs(SidebarInk(theme: theme(.ink, glass: 100, effective: 100)).veil - 0.08) < 1e-9)
        #expect(SidebarInk(theme: theme(.rose, glass: 0, effective: 0)).veil == 1)
        #expect(!SidebarInk(theme: theme(.rose, glass: 0, effective: 0)).isOn)
    }
}

@MainActor struct ThemePatchTests {
    private func json(_ patch: Cockpit.ThemePatch) throws -> [String: Any] {
        try JSONSerialization.jsonObject(with: JSONEncoder().encode(patch)) as! [String: Any]
    }

    @Test func aPatchLeavesOutWhatItDoesNotSetAndWritesNullToClear() throws {
        #expect(try json(.init(id: .moss)) as NSDictionary == ["id": "moss"])
        #expect(try json(.init(strength: 40)) as NSDictionary == ["strength": 40])
        #expect(try json(.init(glass: 30)) as NSDictionary == ["glass": 30])
        #expect(try json(.init()).isEmpty, "nothing set, nothing sent")
        let cleared = try json(.init(glass: .some(nil)))
        #expect(cleared.count == 1 && cleared["glass"] is NSNull, "the glass the person chose is cleared with null")
    }
}

@MainActor struct ThemeRuleTests {
    @Test func aSliderSettlesOnItsDefaultWhenItComesClose() {
        #expect(SliderRule.settled(52, standard: 55) == .init(value: 55, atDefault: true))
        #expect(SliderRule.settled(59, standard: 55) == .init(value: 55, atDefault: true))
        #expect(SliderRule.settled(60, standard: 55) == .init(value: 60, atDefault: false))
        #expect(SliderRule.settled(-4, standard: 0) == .init(value: 0, atDefault: true))
        #expect(SliderRule.settled(140, standard: 25) == .init(value: 100, atDefault: false), "held between 0 and 100")
    }

    @Test func aThemeChangeIsAppliedAtOnceAsTheHubWillKeepIt() {
        let ink = Cockpit.Theme(id: .ink, effectiveGlass: 25, glass: nil, name: "Ink", strength: 55)
        let moss = ink.applying(.choose(.moss))
        #expect(moss.id == .moss && moss.name == "Moss" && moss.strength == 55)
        #expect(moss.glass == nil && moss.effectiveGlass == 50, "the theme's own default glass, a half")
        let bolder = moss.applying(.strength(80))
        #expect(bolder.strength == 80 && bolder.id == .moss)
        let own = bolder.applying(.glass(30))
        #expect(own.glass == 30 && own.effectiveGlass == 30)
        let back = own.applying(.choose(.ink))
        #expect(back.glass == 30 && back.effectiveGlass == 30, "the person's own glass goes with them from theme to theme")
        #expect(own.applying(.glass(nil)).glass == nil && own.applying(.glass(nil)).effectiveGlass == 50, "cleared: the theme's default again")
        #expect(own.applying(.strength(500)).strength == 100)
    }

    @Test func theChangeBecomesTheContractsPatch() throws {
        let ink = Cockpit.Theme(id: .ink, effectiveGlass: 25, glass: nil, name: "Ink", strength: 55)
        let moss = Cockpit.Theme(id: .moss, effectiveGlass: 50, glass: nil, name: "Moss", strength: 80)
        func body(_ change: ThemeChange, from theme: Cockpit.Theme) throws -> [String: Any] {
            try JSONSerialization.jsonObject(with: JSONEncoder().encode(change.patch(from: theme))) as! [String: Any]
        }
        #expect(try body(.choose(.moss), from: ink) as NSDictionary == ["id": "moss", "strength": 55], "from Ink a colour starts at the default strength")
        #expect(try body(.choose(.sky), from: moss) as NSDictionary == ["id": "sky", "strength": 80], "from a colour the strength goes with the person")
        #expect(try body(.choose(.ink), from: moss) as NSDictionary == ["id": "ink"])
        #expect(try body(.strength(30), from: moss) as NSDictionary == ["strength": 30])
        #expect(try body(.glass(70), from: moss) as NSDictionary == ["glass": 70])
        #expect((try body(.glass(nil), from: moss))["glass"] is NSNull)
    }
}

@MainActor struct ThemeModelTests {
    private let url = URL(string: "http://127.0.0.1:5001")!

    private func started(theme: String? = nil, display: DisplayOptionsWatcher = .plain) async -> (AppModel, MockHub, ThemeState) {
        let hub = MockHub.gtm()
        if let theme { hub.reply(Path.workspace, fixture: "workspace") { json in
            var workspace = json["workspace"] as! [String: Any]
            workspace["theme"] = ["id": theme, "name": theme.capitalized, "strength": 55, "glass": NSNull(), "effectiveGlass": 50]
            json["workspace"] = workspace
        } }
        let state = ThemeState()
        let options = LaunchOptions(hubURL: url, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, themeState: state, display: display)
        await model.start()
        return (model, hub, state)
    }

    private func theme(_ hub: MockHub) -> [String: Any]? { hub.sent.last?["theme"] as? [String: Any] }

    @Test func theWorkspaceThemeIsDrawnWhenTheHubSaysIt() async {
        let (model, _, state) = await started(theme: "moss")
        #expect(model.theme?.id == .moss)
        #expect(state.colors == ThemeColors.derive(hue: 150, strength: 55))
    }

    @Test func choosingAThemeAppliesAtOnceAndIsSentWithPrefsSet() async {
        let (model, hub, state) = await started()
        #expect(model.theme?.id == .ink)
        hub.actDelay = .milliseconds(300)
        let sending = Task { await model.setTheme(.choose(.moss)) }
        for _ in 0..<100 where model.theme?.id != .moss { try? await Task.sleep(for: .milliseconds(5)) }
        #expect(model.theme?.id == .moss, "applied before the hub has answered")
        #expect(state.colors == ThemeColors.derive(hue: 150, strength: 55), "and drawn at once")
        hub.reply(Path.workspace, fixture: "workspace") { json in
            var workspace = json["workspace"] as! [String: Any]
            workspace["theme"] = ["id": "moss", "name": "Moss", "strength": 55, "glass": NSNull(), "effectiveGlass": 50]
            json["workspace"] = workspace
        }
        await sending.value
        #expect(hub.sent.last?["type"] as? String == "prefs.set")
        #expect(theme(hub) as NSDictionary? == ["id": "moss", "strength": 55])
        #expect(model.theme?.id == .moss, "the hub's answer says the same")
        #expect(model.toast == nil)
    }

    @Test func strengthAndGlassSendOnlyThemselvesAndTheDefaultPointClearsTheGlass() async {
        let (model, hub, _) = await started(theme: "moss")
        await model.setTheme(.strength(80))
        #expect(theme(hub) as NSDictionary? == ["strength": 80])
        // the hub keeps the person's own glass once it has it
        hub.reply(Path.workspace, fixture: "workspace") { json in
            var workspace = json["workspace"] as! [String: Any]
            workspace["theme"] = ["id": "moss", "name": "Moss", "strength": 80, "glass": 70, "effectiveGlass": 70]
            json["workspace"] = workspace
        }
        await model.setTheme(.glass(70))
        #expect(theme(hub) as NSDictionary? == ["glass": 70])
        await model.setTheme(.glass(nil))
        #expect(theme(hub)?.count == 1 && theme(hub)?["glass"] is NSNull, "not 25 or 50: the person's own glass is cleared")
    }

    @Test func aRefusedChangeIsSaidAndTheThemeGoesBackToTheHubs() async {
        let (model, hub, state) = await started()
        hub.failCommands(HubFailure.http(status: 403, problem: nil))
        await model.setTheme(.choose(.rose))
        #expect(model.toast == "You are not allowed to do that.", "the usual words for a failed change")
        #expect(model.theme?.id == .ink, "the hub's theme, not the one that was tried")
        #expect(state.colors == .ink)
    }

    @Test func anUnreachableHubIsSaidAndTheThemeGoesBack() async {
        let (model, hub, state) = await started(theme: "sky")
        hub.failCommands(HubFailure.unreachable("offline"))
        await model.setTheme(.strength(10))
        #expect(model.toast == "The hub cannot be reached.")
        #expect(model.theme?.strength == 55)
        #expect(state.colors == ThemeColors.derive(hue: 250, strength: 55))
    }

    @Test func theSidebarsGlassFollowsADragAndAnAppliedChoiceBeforeTheHubAnswers() async {
        let (model, hub, _) = await started(theme: "moss")
        #expect(model.sidebarInk.glass == 0.5)
        model.previewTheme(.glass(100))
        #expect(model.sidebarInk.glass == 1, "the drag's preview")
        model.previewTheme(nil)
        #expect(model.sidebarInk.glass == 0.5)
        hub.actDelay = .milliseconds(300)
        let sending = Task { await model.setTheme(.glass(70)) }
        for _ in 0..<100 where model.sidebarInk.glass != 0.7 { try? await Task.sleep(for: .milliseconds(5)) }
        #expect(model.sidebarInk.glass == 0.7, "the choice applied before the hub has answered")
        await sending.value
    }

    @Test func theSidebarsGlassIsOffWithReduceTransparencyAndTheThemesWithBothOff() async {
        let (reduced, _, _) = await started(theme: "moss", display: .fixed(reduceTransparency: true, increaseContrast: false))
        #expect(reduced.sidebarInk.glass == 0, "Reduce Transparency turns the glass off")
        let (plain, _, _) = await started(theme: "moss", display: .fixed(reduceTransparency: false, increaseContrast: false))
        #expect(plain.sidebarInk.glass == 0.5, "the theme's own glass with both options off")
    }

    @Test func aChoiceTheHubKeptStaysWhenTheReReadFails() async {
        let (model, hub, state) = await started()
        hub.fail(Path.workspace, HubFailure.unreachable("offline"))
        await model.setTheme(.choose(.rose))
        #expect(model.theme?.id == .rose, "the hub accepted it; only the re-read failed")
        #expect(state.colors != .ink)
        #expect(model.toast == nil)
    }

    @Test func choosingTheThemeInUseSendsNothing() async {
        let (model, hub, _) = await started(theme: "moss")
        let count = hub.sent.count
        await model.setTheme(.choose(.moss))
        await model.setTheme(.strength(55))
        #expect(hub.sent.count == count)
    }
}

struct DockGlowTests {
    @Test func theGlowBreathesFromThirtyToThirteenPercentAndScalesTo84() {
        let start = Motion.Breath.plan(.off, inhaled: false), far = Motion.Breath.plan(.off, inhaled: true)
        #expect(start == Motion.Breath(opacity: 0.3, scaleX: 1, seconds: 5))
        #expect(far == Motion.Breath(opacity: 0.13, scaleX: 0.84, seconds: 5))
    }

    @Test func withReduceMotionItStandsStillAtThirtyPercent() {
        for inhaled in [false, true] {
            #expect(Motion.Breath.plan(.on, inhaled: inhaled) == .resting)
        }
        #expect(Motion.Breath.resting.seconds == nil)
        #expect(Motion.Breath.plan(Motion.Setting(reduced: true, reducedSpinner: .pulse), inhaled: true) == .resting)
    }
}
