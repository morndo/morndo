// The sidebar's glass on the real window (mac-foundation-glass): at Glass 0 the backdrop does not show, at the default it
// shows softly and more at full Glass; and the text keeps 4.5:1 over a bright backdrop at the default. The test places its
// own backdrop window behind Morndo's and closes it; nothing of the system is changed. Made-up data only.

import XCTest

final class SidebarGlassUITests: XCTestCase {
    override func setUp() { continueAfterFailure = true }

    /// The quiet text's colour on glass, the arithmetic's (SidebarInk.quietOnGlass); its luminance, 0 to 1.
    private static let quietLuminance = Pixels.luminance((red: 185, green: 188, blue: 197))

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
    }
}
