#if DEBUG
import AppKit

/// Debug builds only: with MORNDO_DEBUG_SCRIPT set (a comma list of "brief", "decide", "decision:<id>", "chat",
/// "palette", "type:<text>"), the app walks through those steps and, after each, writes the window's own content to
/// $MORNDO_DEBUG_DIR/<n>.png. It draws the window's view hierarchy itself, so it needs no screen access.
@MainActor
enum DebugSnapshots {
    static func runIfRequested(model: AppModel) {
        let env = ProcessInfo.processInfo.environment
        guard let script = env["MORNDO_DEBUG_SCRIPT"], let dir = env["MORNDO_DEBUG_DIR"] else { return }
        Task { @MainActor in
            try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
            try? await Task.sleep(for: .seconds(3))
            for (index, step) in script.split(separator: ",").map(String.init).enumerated() {
                switch true {
                case step == "brief": model.navigate(to: .brief)
                case step == "decide": model.navigate(to: .decide)
                case step.hasPrefix("decision:"): model.navigate(to: .decision(Cockpit.DecisionId(String(step.dropFirst(9)))))
                case step == "chat": model.toggleChat()
                case step == "palette": model.openPalette()
                case step.hasPrefix("type:"): model.palette.query = String(step.dropFirst(5))
                case step == "close": _ = model.escape()
                case step.hasPrefix("approve:"): await model.brief.approve(Cockpit.DecisionId(String(step.dropFirst(8))))
                default: break
                }
                try? await Task.sleep(for: .seconds(2))
                write(to: "\(dir)/\(index)-\(step.replacingOccurrences(of: ":", with: "-")).png")
            }
            if env["MORNDO_DEBUG_QUIT"] != nil { NSApplication.shared.terminate(nil) }
        }
    }

    private static func write(to path: String) {
        guard let view = NSApplication.shared.windows.first(where: { $0.isVisible })?.contentView?.superview ?? NSApplication.shared.windows.first?.contentView,
              let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return }
        view.cacheDisplay(in: view.bounds, to: rep)
        try? rep.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: path))
    }
}
#endif
