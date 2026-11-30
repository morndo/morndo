// The sidebar's glass, round 01 of mac-foundation-glass: the material leads, under a light tint of the frame; the
// text keeps 4.5:1 over a bright and a dark backdrop at the default; Reduce Transparency and Increase Contrast give
// the solid frame, and follow the system while the app runs.

import AppKit
import SwiftUI
import Testing
@testable import Morndo

@MainActor struct SidebarGlassTests {
    /// A bright desktop (a pale paper) and a dark one: made-up pictures, the two ends the arithmetic must hold at.
    private let bright = RGBA(hex: 0xF4F4EE)
    private let dark = RGBA(hex: 0x0A0B0D)

    private func theme(_ id: Cockpit.ThemeId) -> Cockpit.Theme {
        let choice = ThemeChoice(id) ?? .ink
        return Cockpit.Theme(id: id, effectiveGlass: Int64(choice.defaultGlass), glass: nil, name: "Theme", strength: 55)
    }

    /// Every frame the sidebar can stand on: Ink's and each colour's at the default strength.
    private var frames: [(name: String, frame: RGBA)] {
        ThemeChoice.allCases.map { ($0.rawValue, ThemeColors.make($0.themeId, strength: ThemeChoice.defaultStrength).frame) }
    }

    @Test func theDefaultLetsMoreThroughThanBefore() {
        // Before: 77% of the slate over the material in Ink, 72.5% in a colour at its half. Measured on the real window: 36% is the lowest that keeps 4.5:1.
        let ink = SidebarInk(theme: theme(.ink)), moss = SidebarInk(theme: theme(.moss))
        #expect(abs(ink.veil - 0.36) < 1e-9, "Ink at its quarter: \(ink.veil)")
        #expect(abs(moss.veil - 0.36) < 1e-9, "a colour at its half: \(moss.veil)")
        #expect(SidebarInk.standard == ink)
        #expect(SidebarInk(glass: 0).veil == 1, "Glass 0 is solid")
        #expect(SidebarInk(glass: 1).veil < ink.veil, "more Glass lets more through")
        #expect(SidebarInk(glass: 1).veil >= 0.08, "full Glass keeps a floor of tint")
    }

    @Test func theTextKeepsFourAndAHalfOverABrightAndADarkBackdropAtTheDefault() {
        for (name, frame) in frames {
            let ink = SidebarInk(theme: theme(ThemeChoice(rawValue: name)?.themeId ?? .ink))
            for (backdropName, backdrop) in [("bright", bright), ("dark", dark)] {
                let surface = ink.surface(frame: frame, over: backdrop)
                for (textName, text) in [("quiet", ink.mutedRGBA), ("secondary", Tokens.Color.cool800), ("primary", Tokens.Color.cool900)] {
                    let ratio = RGBA.contrast(text, surface)
                    #expect(ratio >= 4.5, "\(name) over \(backdropName): \(textName) text is \(ratio):1")
                }
                // The current row and tile lie a light on top: the primary text stays readable there.
                let lit = RGBA.mix(surface, RGBA(red: 255, green: 255, blue: 255, alpha: 1), 0.16)
                #expect(RGBA.contrast(Tokens.Color.cool900, lit) >= 4.5, "\(name) over \(backdropName): text on the current row")
            }
        }
    }

    /// More Glass than the default thins the veil to 8%: the text brightens as it thins, so every Glass from 0 to 100 keeps 4.5:1 over a bright backdrop.
    @Test(arguments: [0.0, 0.25, 0.5, 0.75, 1.0])
    func theTextKeepsFourAndAHalfOverABrightBackdropAtEveryGlass(_ glass: Double) {
        for choice in [ThemeChoice.ink, .moss] {
            let frame = ThemeColors.make(choice.themeId, strength: ThemeChoice.defaultStrength).frame
            let ink = SidebarInk(glass: glass, standardGlass: choice == .ink ? 0.25 : 0.5)
            let surface = ink.surface(frame: frame, over: bright)
            for (textName, text) in [("quiet", ink.quiet(over: frame)), ("secondary", Tokens.Color.cool800), ("primary", Tokens.Color.cool900)] {
                let ratio = RGBA.contrast(text, surface)
                #expect(ratio >= 4.5, "\(choice.rawValue) at Glass \(Int(glass * 100)): \(textName) text is \(ratio):1")
            }
        }
    }

    @Test func theContrastArithmeticIsWcags() {
        #expect(abs(RGBA.contrast(RGBA(hex: 0xFFFFFF), RGBA(hex: 0x000000)) - 21) < 1e-9)
        #expect(abs(RGBA.contrast(RGBA(hex: 0x777777), RGBA(hex: 0x777777)) - 1) < 1e-9)
        // The dark backdrop barely moves the surface; the bright one moves it by what the veil lets through the material.
        let ink = SidebarInk.standard, frame = Tokens.Color.frame
        let onDark = ink.surface(frame: frame, over: dark), onBright = ink.surface(frame: frame, over: bright)
        #expect(RGBA.contrast(onDark, frame) < 1.1)
        #expect(RGBA.contrast(onBright, frame) > RGBA.contrast(onDark, frame))
        #expect(SidebarInk(glass: 0).surface(frame: frame, over: bright) == frame, "solid: nothing comes through")
    }

    @Test func reduceTransparencyGivesTheSolidFrame() {
        let solid = SidebarInk.standard.applying(DisplayOptions(reduceTransparency: true, increaseContrast: false))
        #expect(!solid.isOn)
        #expect(solid.veil == 1)
        #expect(solid.muted == Color(Tokens.Color.cool700), "the plain frame's own quiet text")
        for (name, frame) in frames {
            #expect(solid.surface(frame: frame, over: bright) == frame, "\(name): no backdrop shows")
            #expect(RGBA.contrast(solid.mutedRGBA, frame) >= 4.5, "\(name): quiet text on the solid frame")
        }
        #expect(SidebarInk.standard.applying(DisplayOptions(reduceTransparency: false, increaseContrast: false)) == .standard)
    }

    @Test func increaseContrastGivesTheSolidFrameWith7To1Text() {
        let high = SidebarInk.standard.applying(DisplayOptions(reduceTransparency: false, increaseContrast: true))
        #expect(!high.isOn)
        for (name, frame) in frames {
            #expect(high.surface(frame: frame, over: bright) == frame)
            for (textName, text) in [("quiet", high.mutedRGBA), ("secondary", Tokens.Color.cool800), ("primary", Tokens.Color.cool900)] {
                #expect(RGBA.contrast(text, frame) >= 7, "\(name): \(textName) text on the frame with Increase Contrast")
            }
        }
    }

    @Test func theWatcherReadsTheSystemAndFollowsAChange() async {
        var options = DisplayOptions(reduceTransparency: false, increaseContrast: false)
        let center = NotificationCenter()
        let watcher = DisplayOptionsWatcher(read: { options }, center: center)
        #expect(watcher.options == options)
        options.reduceTransparency = true
        center.post(name: DisplayOptionsWatcher.changed, object: nil)
        try? await Task.sleep(for: .milliseconds(100))
        #expect(watcher.options.reduceTransparency, "it follows the change while the app runs")
        options = DisplayOptions(reduceTransparency: false, increaseContrast: true)
        center.post(name: DisplayOptionsWatcher.changed, object: nil)
        try? await Task.sleep(for: .milliseconds(100))
        #expect(!watcher.options.reduceTransparency && watcher.options.increaseContrast)
    }

    @Test func theSystemNotificationIsWorkspaces() {
        #expect(DisplayOptionsWatcher.changed == NSWorkspace.accessibilityDisplayOptionsDidChangeNotification)
        #expect(DisplayOptions.system == DisplayOptions(reduceTransparency: NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency, increaseContrast: NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast))
    }

    #if DEBUG
    @Test func aDebugLaunchCanForceReduceTransparency() {
        #expect(LaunchOptions.parse(["--reduce-transparency"]).reduceTransparency)
        #expect(!LaunchOptions.parse([]).reduceTransparency)
        #expect(DisplayOptions.system.forcing(LaunchOptions.parse(["--reduce-transparency"])).reduceTransparency)
    }
    #endif
}
