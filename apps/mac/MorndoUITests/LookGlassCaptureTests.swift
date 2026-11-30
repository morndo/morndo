// Glass captures, not a check (mac-foundation-glass): Morndo's own window over a bright and a dark backdrop that the test
// draws and places behind it, in Ink and in moss, and with Reduce Transparency (the debug launch argument, never the system
// setting). It runs only when MORNDO_GLASS_DIR names a folder (TEST_RUNNER_MORNDO_GLASS_DIR); frames are written there as
// <theme>-<picture>.png and kept as attachments. Screenshots of Morndo's window only. Made-up data only.

import XCTest

final class LookGlassCaptureTests: XCTestCase {
    @MainActor func testCaptureTheGlass() async throws {
        guard let folder = ProcessInfo.processInfo.environment["MORNDO_GLASS_DIR"], !folder.isEmpty else {
            throw XCTSkip("Set TEST_RUNNER_MORNDO_GLASS_DIR to capture the glass")
        }
        try skipWhenTheSystemReducesTransparency()
        let out = URL(fileURLWithPath: folder)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let backdrop = Backdrop()
        defer { backdrop.close() }
        func take(_ app: XCUIApplication, _ name: String) async throws {
            backdrop.show(name.hasSuffix("dark") ? .dark : .bright, covering: app.windows.firstMatch.frame)
            app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: 0.028)).hover()
            try await Task.sleep(for: .seconds(1.5))
            let png = app.windows.firstMatch.screenshot().pngRepresentation
            try? png.write(to: out.appending(path: name + ".png"))
            let attachment = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
            attachment.name = name
            attachment.lifetime = .keepAlways
            add(attachment)
        }
        for (theme, extra) in [("ink", [String]()), ("moss", []), ("ink-reduce", ["--reduce-transparency"])] {
            let hub = try await Pool.fresh("gtm")
            let app = XCUIApplication()
            app.launchArguments = ["--hub-url", hub.absoluteString, "--window-size", "1360x860", "--reset-state", "--defaults-suite", "com.morndo.Morndo.look"] + extra
            app.launch()
            app.activate()
            waitExists(app.el("shell.sidebar"), timeout: 20)
            if theme == "moss" { try await Standin(base: hub).act(["type": "prefs.set", "theme": ["id": "moss"]]) }
            try await Task.sleep(for: .seconds(2))
            try await take(app, "\(theme)-bright")
            if extra.isEmpty { try await take(app, "\(theme)-dark") }
            backdrop.close()
            app.terminate()
        }
    }
}
