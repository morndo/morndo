// A short walk over the sidebar's glass the way a hand would take it, a screenshot of Morndo's window per step (mac-foundation-glass).
// It runs only with MORNDO_GLASS_DIR set. Backdrops are the test's own windows; no system setting is touched.

import XCTest

final class LookGlassWalkTests: XCTestCase {
    @MainActor func testWalkTheGlass() async throws {
        guard ProcessInfo.processInfo.environment["MORNDO_GLASS_DIR"] != nil else { throw XCTSkip("Set TEST_RUNNER_MORNDO_GLASS_DIR") }
        try skipWhenTheSystemReducesTransparency()
        let backdrop = Backdrop()
        defer { backdrop.close() }
        var lines: [String] = []
        var count = 0
        func step(_ app: XCUIApplication, _ name: String, _ words: String, _ picture: Backdrop.Picture) async throws {
            backdrop.show(picture, covering: app.windows.firstMatch.frame)
            try await Task.sleep(for: .seconds(2.5))
            count += 1
            let attachment = XCTAttachment(data: app.windows.firstMatch.screenshot().pngRepresentation, uniformTypeIdentifier: "public.png")
            attachment.name = String(format: "%02d-%@", count, name)
            attachment.lifetime = .keepAlways
            add(attachment)
            lines.append(String(format: "%02d-%@: %@", count, name, words))
        }
        let hub = try await Pool.fresh("gtm")
        var app = launchApp(gtm: hub)
        waitExists(app.el("shell.sidebar"), timeout: 20)
        try await step(app, "default-bright", "Brief open, Ink at its default Glass, a bright picture behind the window", .bright)
        try await step(app, "default-dark", "the same over a dark picture", .dark)
        app.el("sidebar.settings").click()
        waitExists(app.el("settings.page"))
        let column = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: 0.45))
        for _ in 0..<12 { column.scroll(byDeltaX: 0, deltaY: -230) }
        try await Task.sleep(for: .seconds(1))
        let glass = app.el("settings.glass.slider")
        waitExists(glass)
        glass.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.62)).click()
        try await step(app, "glass-zero", "Glass clicked at the slider's left end: solid frame, the picture does not show", .bright)
        glass.coordinate(withNormalizedOffset: CGVector(dx: 0.99, dy: 0.62)).click()
        try await step(app, "glass-full", "Glass at the right end: the material alone, the picture shows most", .bright)
        glass.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.62)).click()
        try await step(app, "glass-low-dark", "Glass a quarter of the way along, over the dark picture", .dark)
        for _ in 0..<12 { column.scroll(byDeltaX: 0, deltaY: 230) }
        app.el("settings.theme.moss").click()
        try await step(app, "moss", "the moss colour theme at its own default Glass, over the bright picture", .bright)
        backdrop.close()
        app.terminate()
        app = XCUIApplication()
        app.launchArguments = ["--hub-url", hub.absoluteString, "--window-size", "1440x900", "--reset-state", "--defaults-suite", "com.morndo.Morndo.ui-tests", "--reduce-transparency"]
        app.launch()
        waitExists(app.el("shell.sidebar"), timeout: 20)
        try await step(app, "reduce-transparency", "Reduce Transparency on (the debug launch argument): the solid frame over the bright picture", .bright)
        backdrop.close()
        app.terminate()
        let text = XCTAttachment(string: lines.joined(separator: "\n") + "\n")
        text.name = "lines"
        text.lifetime = .keepAlways
        add(text)
    }
}
