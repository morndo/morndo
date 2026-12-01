// The sidebar's glass on the real window (mac-foundation-glass): at Glass 0 the backdrop does not show, at the default it
// shows softly and more at full Glass; and the text keeps 4.5:1 over a bright backdrop at the default. The test places its
// own backdrop window behind Morndo's and closes it; nothing of the system is changed. Made-up data only.

import XCTest

final class SidebarGlassUITests: XCTestCase {
    override func setUp() { continueAfterFailure = true }

    /// The quiet text's colour on glass, the arithmetic's (SidebarInk.quietOnGlass); its luminance, 0 to 1.
    private static let quietLuminance = Pixels.luminance((red: 185, green: 188, blue: 197))
    /// The same text at full Glass, where the veil is 8% and the text is brightened to hold 4.5:1 (SidebarInk.quiet(over:),
    /// worked out by the same arithmetic for Ink's frame over a bright backdrop: 23% of the way to white, to 5:1 by the model).
    private static let quietFullGlassLuminance = Pixels.luminance((red: 201, green: 203, blue: 210))

    /// The luminance of the sidebar's empty strip (below its last row) over each backdrop at one Glass setting.
    @MainActor private func sidebarSurface(glass: Int?, picture: Backdrop.Picture, standin: Standin, app: XCUIApplication, backdrop: Backdrop) async throws -> Double {
        if let glass {
            try await standin.act(["type": "prefs.set", "theme": ["id": "ink", "glass": glass]])
        } else {
            try await standin.act(["type": "prefs.set", "theme": ["id": "ink", "glass": NSNull()]])
        }
        let window = app.windows.firstMatch
        backdrop.show(picture, covering: window.frame)
        try await Task.sleep(for: .seconds(1.5))
        let side = app.el("shell.sidebar")
        XCTAssertTrue(side.exists)
        let shot = side.screenshot().pngRepresentation
        let scale = (NSBitmapImageRep(data: shot).map { Double($0.pixelsWide) / max(1, side.frame.width) }) ?? 2
        // A strip 8 points wide at the sidebar's left edge, in the lower third where no row stands.
        let x = Int(4 * scale), y = Int(side.frame.height * 0.9 * scale)
        guard let colour = Pixels.average(shot, x: x, y: y, width: Int(8 * scale), height: Int(8 * scale)) else {
            XCTFail("no pixels"); return 0
        }
        return Pixels.luminance(colour)
    }

    @MainActor func testTheBackdropShowsMoreAsGlassGrowsAndTheTextKeepsItsContrast() async throws {
        try skipWhenTheSystemReducesTransparency()
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        let standin = Standin(base: gtm)
        waitExists(app.el("shell.sidebar"), timeout: 20)
        let backdrop = Backdrop()
        defer { backdrop.close() }

        let solid = try await sidebarSurface(glass: 0, picture: .bright, standin: standin, app: app, backdrop: backdrop)
        let solidDark = try await sidebarSurface(glass: 0, picture: .dark, standin: standin, app: app, backdrop: backdrop)
        XCTAssertEqual(solid, solidDark, accuracy: 0.002, "Glass 0 is solid: the backdrop does not show")

        let standard = try await sidebarSurface(glass: nil, picture: .bright, standin: standin, app: app, backdrop: backdrop)
        XCTAssertGreaterThan(standard, solid, "at the default the bright backdrop shows through, softly")
        XCTAssertGreaterThanOrEqual(Pixels.contrast(Self.quietLuminance, standard), 4.5, "the quiet text over a bright backdrop at the default")

        let full = try await sidebarSurface(glass: 100, picture: .bright, standin: standin, app: app, backdrop: backdrop)
        XCTAssertGreaterThan(full, standard, "full Glass lets the most through")
        XCTAssertGreaterThanOrEqual(Pixels.contrast(Self.quietFullGlassLuminance, full), 4.5, "the quiet text over a bright backdrop at full Glass")
    }

    /// Not a check: the sidebar's real pixels at a series of Glass settings over a bright and a dark backdrop, with the
    /// contrast of the quiet text colour against each, written as one attachment (and to MORNDO_GLASS_DIR when it is set).
    @MainActor func testMeasureTheSurfaceAcrossGlass() async throws {
        guard ProcessInfo.processInfo.environment["MORNDO_GLASS_DIR"] != nil else { throw XCTSkip("Set TEST_RUNNER_MORNDO_GLASS_DIR to measure the glass") }
        try skipWhenTheSystemReducesTransparency()
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        let standin = Standin(base: gtm)
        waitExists(app.el("shell.sidebar"), timeout: 20)
        let backdrop = Backdrop()
        defer { backdrop.close() }
        var attachedGeometry = ""
        var lines = ["glass,backdrop,r,g,b,luminance,quietContrast"]
        for picture in [Backdrop.Picture.bright, .dark] {
            for glass in [0, 20, 25, 30, 33, 35, 40, 45, 50, 60, 100] {
                try await standin.act(["type": "prefs.set", "theme": ["id": "ink", "glass": glass]])
                let window = app.windows.firstMatch
                backdrop.show(picture, covering: window.frame)
                try await Task.sleep(for: .seconds(3))
                let side = app.el("shell.sidebar")
                let shot = app.windows.firstMatch.screenshot().pngRepresentation
                let keep = XCTAttachment(data: shot, uniformTypeIdentifier: "public.png")
                keep.name = String(format: "shot-%@-%03d", picture == .bright ? "bright" : "dark", glass)
                keep.lifetime = .keepAlways
                add(keep)
                let scale = (NSBitmapImageRep(data: shot).map { Double($0.pixelsWide) / max(1, window.frame.width) }) ?? 2
                let originX = side.frame.minX - window.frame.minX, originY = side.frame.minY - window.frame.minY
                attachedGeometry = "side \(side.frame) window \(window.frame) scale \(scale)"
                guard let c = Pixels.average(shot, x: Int((originX + 4) * scale), y: Int((originY + side.frame.height * 0.9) * scale), width: Int(8 * scale), height: Int(8 * scale)) else { continue }
                let lum = Pixels.luminance(c)
                lines.append(String(format: "%d,%@,%.1f,%.1f,%.1f,%.4f,%.2f", glass, picture == .bright ? "bright" : "dark", c.red, c.green, c.blue, lum, Pixels.contrast(Self.quietLuminance, lum)))
            }
        }
        let attachment = XCTAttachment(string: lines.joined(separator: "\n"))
        attachment.name = "glass-measure"
        attachment.lifetime = .keepAlways
        add(attachment)
        print(attachedGeometry)

        print(lines.joined(separator: "\n"))
    }
}
