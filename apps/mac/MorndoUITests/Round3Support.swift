// Helpers for the round-03 UI tests: they start the controllable proxy and the clocked stand-in that sit next to the pool
// (apps/mac/scripts/standin-proxy.mjs, standin-clocked.mjs), and stop them when the test ends.

import Foundation
import XCTest

/// A helper process the test started, with the URL it printed.
final class Helper {
    let process = Process()
    let url: URL

    private static var node: String {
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
        process.executableURL = URL(fileURLWithPath: Helper.node)
        process.arguments = [Helper.root.appending(path: "apps/mac/scripts/\(script)").path] + arguments
        let out = Pipe()
        process.standardOutput = out
        process.standardError = FileHandle.nullDevice
        try process.run()
        var line = Data()
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline {
            let byte = out.fileHandleForReading.availableData
            if byte.isEmpty { Thread.sleep(forTimeInterval: 0.05); continue }
            line.append(byte)
            if line.contains(UInt8(ascii: "\n")) { break }
        }
        let body = (try? JSONSerialization.jsonObject(with: line) as? [String: Any]) ?? [:]
        guard let text = body["url"] as? String, let url = URL(string: text) else {
            process.terminate()
            throw StandinError.noURL(String(decoding: line, as: UTF8.self))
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
        _ = try await URLSession.shared.data(for: request)
    }

    func stop() { if process.isRunning { process.terminate() } }
}
