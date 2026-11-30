// Look captures of the terminal inside a lane, not a check (mac-foundation-terminal): real screenshots of Morndo's own
// window with a terminal lane open and a short colourful run in it, typed through the lane, in go-to-market and in
// development, in Ink and in moss, at 1360 x 860. The mock-up draws no terminal, so the frames go beside the build before
// the terminal slice rather than beside a mock-up. It runs only when the runner is given a folder
// (TEST_RUNNER_MORNDO_LOOK_DIR) and the pool a session runtime (MORNDO_SESSIONS_BIN); without the folder the test skips
// itself. It reaches the terminal only by what the build before the slice has too (`--open`, `lane.terminal`), so one test
// takes the before and the after.
//
// States, as attachments: 91 go-to-market in Ink, 92 in moss, 93 development in Ink, 94 in moss
// (TEST_RUNNER_MORNDO_LOOK_ONLY=92,94 takes only those). The shell is started clean (`zsh -f`) with a plain prompt, so no
// one's own prompt shows; a run that is not the one meant (a line typed wrong on a loaded Mac) is typed again, twice at
// most. Made-up names and text only.

import XCTest

final class LookTerminalCaptureTests: XCTestCase {
    override func setUp() { continueAfterFailure = true }

    @MainActor func testCaptureTheTerminal() async throws {
        guard ProcessInfo.processInfo.environment["MORNDO_LOOK_DIR"]?.isEmpty == false else {
            throw XCTSkip("Set TEST_RUNNER_MORNDO_LOOK_DIR to capture the terminal")
        }
        let only = Set((ProcessInfo.processInfo.environment["MORNDO_LOOK_ONLY"] ?? "").split(separator: ",").compactMap { Int($0) })
        var number = 91
        for module in ["gtm", "dev"] {
            for theme in ["ink", "moss"] {
                if only.isEmpty || only.contains(number) {
                    try await capture(module: module, theme: theme, name: String(format: "%02d-terminal-%@-%@", number, module, theme))
                }
                number += 1
            }
        }
    }

    /// What the capture types. Nothing in it is an Option chord on a German keyboard ([ ] { } \ | @ ~), which the build
    /// before the slice took for Meta: the files' contents travel as base64, the prompt names its folder with `%1d`.
    private static let commands: [String] = {
        let source = "export const total = (prices) => prices.reduce((sum, price) => sum + price, 0)\n"
        let tests = """
        import test from 'node:test'
        import assert from 'node:assert/strict'
        import { total } from '../src/total.mjs'
        test('adds the prices', () => assert.equal(total([12, 30]), 42))
        test('an empty basket is nothing', () => assert.equal(total([]), 0))
        test('keeps the cents', () => assert.equal(total([0.1, 0.2]), 0.3))

        """
        func write(_ text: String, to path: String) -> String {
            "printf %s \(Data(text.utf8).base64EncodedString()) > file.b64; base64 -D -i file.b64 -o \(path); rm file.b64"
        }
        return [
            "exec env -i HOME=\"$HOME\" PATH=\"$PATH\" TERM=\"$TERM\" LANG=en_US.UTF-8 zsh -f",
            "PROMPT='%1d %# '; mkdir -p src tests docs; touch README.md package.json",
            write(source, to: "src/total.mjs"),
            write(tests, to: "tests/total.test.mjs"),
            "clear; ls -G; node --test tests/total.test.mjs",
        ]
    }()

    /// One frame: a fresh stand-in in the module and the workspace colour, a terminal lane filed on it, opened, and the run.
    @MainActor private func capture(module: String, theme: String, name: String) async throws {
        let hub = try await Pool.fresh(module, sessions: true)
        let standin = Standin(base: hub)
        if theme != "ink" { try await standin.act(["type": "prefs.set", "theme": ["id": theme]]) }
        let dev = module == "dev"
        let result = try await standin.act(["type": "lane.file", "text": dev ? "Run the basket tests" : "Check the price list",
                                            "topicId": dev ? "web" : "content", "engine": "pty"])
        guard let laneId = result["laneId"] as? String else { return XCTFail("\(name): no lane filed: \(result)") }
        let app = XCUIApplication()
        app.launchArguments = [dev ? "--hub-url-dev" : "--hub-url", hub.absoluteString, "--window-size", "1360x860", "--reset-state",
                               "--defaults-suite", "com.morndo.Morndo.look", "--open", "lane/\(laneId)"]
        app.launch()
        app.activate()
        let terminal = app.el("lane.terminal")
        guard terminal.waitForExistence(timeout: 25) else {
            app.terminate()
            return XCTFail("\(name): the terminal never showed")
        }
        try await Task.sleep(for: .seconds(1.5))
        terminal.click()
        // A clean shell with a plain prompt, then a few files and a test run with a failure: blue folders, green passes,
        // a red failure and its diff.
        // In short pieces: one long line typed at once can outlast the time XCTest gives an event on a loaded Mac.
        func type(_ text: String) {
            var rest = Substring(text)
            while !rest.isEmpty {
                terminal.typeText(String(rest.prefix(64)))
                rest = rest.dropFirst(64)
            }
        }
        for command in Self.commands {
            type(command + "\r")
            try await Task.sleep(for: .seconds(command.hasPrefix("exec") ? 1.5 : 0.3))
        }
        func shown() -> String { (terminal.value as? String) ?? "" }
        var tries = 0
        while true {
            if tries > 0 {
                // A run typed again clears the screen before it prints its own summary.
                let cleared = Date().addingTimeInterval(8)
                while Date() < cleared, shown().contains("fail 1") { try await Task.sleep(for: .milliseconds(200)) }
            }
            let end = Date().addingTimeInterval(20)
            while Date() < end, !shown().contains("fail 1") { try await Task.sleep(for: .milliseconds(300)) }
            if shown().contains("pass 2") || tries == 2 { break }
            tries += 1
            for command in Self.commands.dropFirst(2) {
                type(command + "\r")
                try await Task.sleep(for: .seconds(0.3))
            }
        }
        try await Task.sleep(for: .seconds(1))
        let png = app.windows.firstMatch.screenshot().pngRepresentation
        let attachment = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        app.terminate()
    }
}
