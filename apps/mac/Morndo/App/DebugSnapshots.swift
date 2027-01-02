#if DEBUG
import AppKit
import SwiftUI

/// Debug builds only: with MORNDO_DEBUG_SCRIPT set (a comma list of steps), the app walks through those steps and,
/// after each, writes the window's own content to $MORNDO_DEBUG_DIR/<n>-<step>.png. It draws the window's view
/// hierarchy itself, so it needs no screen access; a sheet open on the window is drawn in its place. What lies behind
/// the window (the sidebar's glass) is not in the window's own content: the frame's slate stands in for it, and
/// MorndoUITests/LookCaptureTests takes real captures of it.
///
/// Steps: "brief", "decide", "decision:<id>", "chat", "palette", "type:<text>", "close", "approve:<id>",
/// "open:<place>" (any place the app opens: brief, decide, decision/<id>, lane/<id>, topic/<id>, manager, settings,
/// skills, drafts, with gtm/ or dev/ before it for a module), "newlane" (New lane, the palette as the sidebar's row
/// opens it), "change" (Change something on the open decision), "answer" (the lane page's "Answer in the chat") and
/// "dock" (the chat kept as a sidebar, or floating again).
@MainActor
enum DebugSnapshots {
    static let scrollLetterToEnd = Notification.Name("Morndo.Debug.ScrollLetterToEnd")

    /// With MORNDO_DEBUG_PRESS_DIR set, the first press of the mouse starts a burst of the window's own content, written to
    /// that folder as rm-press-<MORNDO_DEBUG_PRESS_MODE>-NN.png, 80 milliseconds apart (the press motion's frames: a UI
    /// test cannot take a screenshot while it holds the mouse down).
    private static var pressMonitor: Any?

    static func recordPressIfRequested() {
        let env = ProcessInfo.processInfo.environment
        guard pressMonitor == nil, let dir = env["MORNDO_DEBUG_PRESS_DIR"] else { return }
        let mode = env["MORNDO_DEBUG_PRESS_MODE"] ?? "off"
        let count = Int(env["MORNDO_DEBUG_PRESS_FRAMES"] ?? "") ?? 14
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        var recording = false
        pressMonitor = NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown) { event in
            if !recording {
                recording = true
                Task { @MainActor in
                    for index in 0..<count {
                        write(to: String(format: "%@/rm-press-%@-%02d.png", dir, mode, index))
                        try? await Task.sleep(for: .milliseconds(80))
                    }
                }
            }
            return event
        }
    }

    static func runIfRequested(model: AppModel) {
        let env = ProcessInfo.processInfo.environment
        guard let script = env["MORNDO_DEBUG_SCRIPT"], let dir = env["MORNDO_DEBUG_DIR"] else { return }
        Task { @MainActor in
            // MORNDO_DEBUG_DIR=- runs the steps without drawing the window after each (a measurement's run).
            let draws = dir != "-"
            if draws { try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true) }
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
                case step.hasPrefix("open:"):
                    if let place = place(String(step.dropFirst(5))) {
                        if let module = place.module, module != model.module { await model.switchModule(to: module) }
                        model.navigate(to: place.page)
                    }
                case step == "newlane": model.openPalette()
                case step == "change":
                    if let decision = model.decision { model.changeSomething(on: decision) }
                case step == "letters-settings" && env["MORNDO_DEBUG_LETTERS"] != nil:
                    model.navigate(to: .settings)
                    model.lettersSettingsOpen = true
                case step == "letter-end" && env["MORNDO_DEBUG_LETTERS"] != nil:
                    NotificationCenter.default.post(name: scrollLetterToEnd, object: nil)
                case step == "letter-hidden" && env["MORNDO_DEBUG_LETTERS"] != nil:
                    model.decision?.inspectsLetter.toggle()
                case step == "letter-sign" && env["MORNDO_DEBUG_LETTERS"] != nil:
                    if let decision = model.decision {
                        Task { await decision.signLetter(with: model.ownerKey) { model.decision === decision } }
                    }
                case step == "answer": model.answerInChat()
                case step == "dock": model.setChatDocked(!model.chatDocked)
                case step == "sweep": DebugSweep.shared.start()
                case step == "stream" || step.hasPrefix("stream:"):
                    // A streamed answer; with words after the colon, typed into the composer a key every 60 ms meanwhile.
                    if let lane = model.conversationLane {
                        Task { await DebugConversation.stream(into: lane) }
                        let words = String(step.dropFirst(7))
                        Task {
                            for character in words {
                                lane.draft.text.append(character)
                                try? await Task.sleep(for: .milliseconds(60))
                            }
                        }
                    }
                case step.hasPrefix("wait:"): try? await Task.sleep(for: .seconds(Double(step.dropFirst(5)) ?? 0))
                default: break
                }
                try? await Task.sleep(for: .seconds(2))
                if draws { write(to: "\(dir)/\(index)-\(step.replacingOccurrences(of: ":", with: "-").replacingOccurrences(of: "/", with: "-")).png") }
            }
            if env["MORNDO_DEBUG_QUIT"] != nil { NSApplication.shared.terminate(nil) }
        }
    }

    /// The place an `open:` step names, and the module it names if any.
    static func place(_ text: String) -> (module: AppModel.Module?, page: Page)? {
        var parts = text.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        var module: AppModel.Module?
        if let first = parts.first, let named = AppModel.Module(rawValue: first) {
            module = named
            parts.removeFirst()
        }
        let page: Page? = switch (parts.first ?? "", parts.count) {
        case ("brief", 1): .brief
        case ("decide", 1): .decide
        case ("manager", 1): .manager
        case ("settings", 1): .settings
        case ("skills", 1): .skills
        case ("drafts", 1): .drafts
        case ("decision", 2) where !parts[1].isEmpty: .decision(Cockpit.DecisionId(parts[1]))
        case ("lane", 2) where !parts[1].isEmpty: .lane(Cockpit.LaneId(parts[1]))
        case ("topic", 2) where !parts[1].isEmpty: .topic(Cockpit.TopicId(parts[1]))
        default: nil
        }
        return page.map { (module, $0) }
    }

    private static func write(to path: String) {
        guard let window = NSApplication.shared.windows.first(where: { $0.isVisible && $0.sheetParent == nil && $0.frame.width >= 400 }),
              let frameView = window.contentView?.superview ?? window.contentView,
              let base = cached(frameView) else { return }
        var layers: [(NSBitmapImageRep, NSPoint)] = [(base, .zero)]
        if let sheet = window.attachedSheet, let sheetView = sheet.contentView?.superview ?? sheet.contentView, let rep = cached(sheetView) {
            layers.append((rep, NSPoint(x: sheet.frame.minX - window.frame.minX, y: sheet.frame.minY - window.frame.minY)))
        }
        let size = frameView.bounds.size
        let scale = window.backingScaleFactor
        guard let out = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: Int(size.width * scale), pixelsHigh: Int(size.height * scale), bitsPerSample: 8,
            samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
        ) else { return }
        out.size = size
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: out)
        NSColor(Palette.frame).setFill()
        NSRect(origin: .zero, size: size).fill()
        for (rep, origin) in layers {
            rep.draw(in: NSRect(origin: origin, size: rep.size), from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
        }
        NSGraphicsContext.restoreGraphicsState()
        try? out.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: path))
    }

    private static func cached(_ view: NSView) -> NSBitmapImageRep? {
        guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return nil }
        view.cacheDisplay(in: view.bounds, to: rep)
        return rep
    }
}
#endif
