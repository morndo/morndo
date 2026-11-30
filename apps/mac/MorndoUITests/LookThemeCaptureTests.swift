// Look captures of the workspace colour, not a check (mac-foundation-theming): real screenshots of Morndo's own window with a
// theme on, to put beside the mock-up rendered with the same theme and Strength. It runs only when the runner is given a
// folder (TEST_RUNNER_MORNDO_LOOK_DIR, set by apps/mac/scripts/look-capture.sh); without it the test skips itself.
//
// States, as attachments: 80 Settings in moss at the default strength and 81 scrolled to the colours; 82 and 83 in ember;
// 84 and 85 in iris; 86 and 87 the colours in moss at strength 0 and at 100; 88 the topic Partnerships in moss; 89 the
// workspace menu's quick picker in moss; 90 the brief in moss. The themes are chosen the way a person chooses them, from
// the grid. Made-up names and text only.

import XCTest

final class LookThemeCaptureTests: XCTestCase {
    override func setUp() { continueAfterFailure = true }

    private static let numbers = [
        "settings-moss": 80, "settings-moss-colour": 81, "settings-ember": 82, "settings-ember-colour": 83, "settings-iris": 84,
        "settings-iris-colour": 85, "settings-moss0-colour": 86, "settings-moss100-colour": 87, "moss-topic": 88, "moss-pop": 89, "moss-brief": 90,
    ]

    @MainActor func testCaptureTheThemes() async throws {
        guard let folder = ProcessInfo.processInfo.environment["MORNDO_LOOK_DIR"], !folder.isEmpty else {
            throw XCTSkip("Set TEST_RUNNER_MORNDO_LOOK_DIR to capture the workspace colour")
        }
        let out = URL(fileURLWithPath: folder)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let hub = try await Pool.fresh("gtm")
        let app = XCUIApplication()
        app.launchArguments = ["--hub-url", hub.absoluteString, "--window-size", "1360x860", "--reset-state", "--defaults-suite", "com.morndo.Morndo.look"]
        app.launch()
        app.activate()
        let settings = app.el("sidebar.settings")
        guard settings.waitForExistence(timeout: 20) else { app.terminate(); return }
        try await Task.sleep(for: .seconds(1.5))
        settings.click()
        let window = app.windows.firstMatch
        let column = window.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: 0.45))

        func top() { for _ in 0..<16 { column.scroll(byDeltaX: 0, deltaY: 230) } }
        func toColours() {
            top()
            let heading = app.el("settings.colour")
            var steps = 0
            while steps < 80, heading.exists, heading.frame.minY - window.frame.minY > 195 + 12 {
                column.scroll(byDeltaX: 0, deltaY: -40)
                steps += 1
            }
        }
        func take(_ name: String) async throws {
            window.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: 0.028)).hover()
            try await Task.sleep(for: .seconds(1.2))
            let png = window.screenshot().pngRepresentation
            let label = String(format: "%02d-%@", Self.numbers[name] ?? 99, name)
            try? png.write(to: out.appending(path: label + ".png"))
            let attachment = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
            attachment.name = label
            attachment.lifetime = .keepAlways
            add(attachment)
        }
        func strength(at x: CGFloat) async throws {
            app.el("settings.strength.slider").coordinate(withNormalizedOffset: CGVector(dx: x, dy: 0.62)).click()
            try await Task.sleep(for: .seconds(1))
        }

        try await Task.sleep(for: .seconds(2))
        for theme in ["moss", "ember", "iris"] {
            toColours()
            app.el("settings.theme.\(theme)").click()
            try await Task.sleep(for: .seconds(1))
            try await take("settings-\(theme)-colour")
            top()
            try await take("settings-\(theme)")
        }
        toColours()
        app.el("settings.theme.moss").click()
        try await Task.sleep(for: .seconds(1))
        try await strength(at: 0)
        try await take("settings-moss0-colour")
        try await strength(at: 1)
        try await take("settings-moss100-colour")
        // back to the default: the point is at 55 of the track
        let slider = app.el("settings.strength.slider")
        let width = slider.frame.width
        try await strength(at: (9 + (width - 18) * 0.55) / width)

        if let row = Optional(app.el("sidebar.group.partnerships")), row.waitForExistence(timeout: 8) {
            row.rightClick()
            let open = app.menuItems["Open Partnerships"]
            if open.waitForExistence(timeout: 4) {
                open.click()
                try await Task.sleep(for: .seconds(2))
                try await take("moss-topic")
                app.el("toolbar.workspace").click()
                try await Task.sleep(for: .seconds(0.8))
                try await take("moss-pop")
                app.typeKey(.escape, modifierFlags: [])
            }
        }
        let brief = app.el("sidebar.pin.t-brief")
        if brief.exists {
            brief.click()
            try await Task.sleep(for: .seconds(2))
            try await take("moss-brief")
        }
        app.terminate()
    }
}
