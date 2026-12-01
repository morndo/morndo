// Helpers for the round-03 UI tests: they start the controllable proxy and the clocked stand-in that sit next to the pool
// (apps/mac/scripts/standin-proxy.mjs, standin-clocked.mjs), and stop them when the test ends.

import Foundation
import XCTest

/// A helper process the test started, with the URL it printed.
final class Helper {
    let process = Process()
    let url: URL

    private static var node: String {
        // The node ui-test.sh runs the pool on (TEST_RUNNER_MORNDO_NODE), so a machine with an older one elsewhere
        // (a CI runner's Homebrew) cannot change what the helpers run on; the fixed places only stand in without it.
        if let given = ProcessInfo.processInfo.environment["MORNDO_NODE"], FileManager.default.isExecutableFile(atPath: given) { return given }
        for candidate in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"] where FileManager.default.isExecutableFile(atPath: candidate) { return candidate }
        let shell = Process()
        shell.executableURL = URL(fileURLWithPath: "/bin/zsh")
        shell.arguments = ["-lc", "command -v node"]
        let pipe = Pipe()
        shell.standardOutput = pipe
        try? shell.run()
        shell.waitUntilExit()
        return String(decoding: pipe.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static var root: URL {
        // .../apps/mac/MorndoUITests/Round3Support.swift -> the repository root
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    }

    init(script: String, arguments: [String]) throws {
        let node = Helper.node
        process.executableURL = URL(fileURLWithPath: node)
        process.arguments = [Helper.root.appending(path: "apps/mac/scripts/\(script)").path] + arguments
        // A clean environment: the test runner's own carries DYLD_* variables that inject the test framework into every
        // process it starts, and node is not a test host.
        process.environment = ["PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", "HOME": NSHomeDirectory()]
        let out = Pipe()
        let err = Pipe()
        process.standardOutput = out
        process.standardError = err
        try process.run()
        // The first stdout line that is JSON (the stand-in also prints a "listening" line of its own).
        var text = ""
        let deadline = Date().addingTimeInterval(20)
        var found: URL?
        while Date() < deadline, found == nil {
            let data = out.fileHandleForReading.availableData
            if data.isEmpty {
                if !process.isRunning { break }
                Thread.sleep(forTimeInterval: 0.05)
                continue
            }
            text += String(decoding: data, as: UTF8.self)
            for line in text.split(separator: "\n") where line.hasPrefix("{") {
                if let body = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any], let value = body["url"] as? String, let url = URL(string: value) { found = url }
            }
        }
        guard let url = found else {
            let why = String(decoding: err.fileHandleForReading.availableData, as: UTF8.self)
            process.terminate()
            throw StandinError.noURL("node=\(node) script=\(script) stdout=\(text.prefix(200)) stderr=\(why.prefix(300))")
        }
        self.url = url
    }

    /// A proxy in front of a fresh stand-in.
    static func proxy(for standin: URL) throws -> Helper { try Helper(script: "standin-proxy.mjs", arguments: [standin.absoluteString]) }

    /// A stand-in whose demo clock reads `at` now.
    static func clocked(at: String, module: String = "gtm") throws -> Helper {
        try Helper(script: "standin-clocked.mjs", arguments: [root.appending(path: "apps/cockpit-standin/src/main.ts").path, "--module", module, "--at", at])
    }

    /// One of the proxy's controls: pause, resume, down, up, feedoff, feedon.
    func control(_ name: String) async throws {
        var request = URLRequest(url: url.appending(path: "__ctl/\(name)"))
        request.httpMethod = "POST"
        // `down` ends the connections, this one too, once it has been answered: that is not a failure.
        _ = try? await URLSession.shared.data(for: request)
    }

    func stop() { if process.isRunning { process.terminate() } }
}
