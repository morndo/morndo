#if DEBUG
import CoreFoundation
import Foundation
import os

/// Debug builds only. With MORNDO_DEBUG_PERF=<file> set, the app measures its main run loop the way Apple's hang reporting
/// does ("the duration between two waiting for events periods of the run loop, also known as the busy portion"; the
/// tools report one from 250 ms: Xcode's "Understanding hangs in your app") and appends what it measures to that file, one
/// JSON object a line:
///   {"kind":"busy","at":<start, seconds since 1970>,"ms":<length>}   a busy portion that ended (every one of 1 ms or more)
///   {"kind":"open","at":<start>,"ms":<length so far>}                a busy portion still going after 250 ms, while it lasts
///   {"kind":"mark","name":"chat-open","at":<start>,"ms":<length>}    a step measured from its start to the end of the busy
///                                                                    portion that drew it ("chat-open", "sweep-top", "sweep",
///                                                                    "stream")
/// The steps are os_signpost intervals too (subsystem com.morndo.Morndo, category Perf: "Chat open", "Sweep", "Stream"),
/// for Instruments and XCTest's XCTOSSignpostMetric, and a busy portion of 250 ms or more is a "Hang" signpost event.
/// MorndoUITests/ConversationSpeedTests reads the file.
enum PerfProbe {
    static let subsystem = "com.morndo.Morndo"
    static let category = "Perf"

    enum Step: String, CaseIterable {
        case chatOpen = "chat-open"
        /// The sweep up to the oldest turn ("sweep-top") and down again ("sweep").
        case sweepTop = "sweep-top"
        case sweep
        case stream
    }

    nonisolated(unsafe) private static var recorder: Recorder?

    static var enabled: Bool { recorder != nil }

    /// Installs the probe on the main run loop when MORNDO_DEBUG_PERF names a file. Call on the main thread, once.
    static func startIfRequested() {
        guard recorder == nil, let path = ProcessInfo.processInfo.environment["MORNDO_DEBUG_PERF"], !path.isEmpty else { return }
        guard let made = Recorder(path: path) else { return }
        recorder = made
        made.install()
    }

    /// A step begins now (on the main thread).
    static func begin(_ step: Step) { recorder?.begin(step) }

    /// The step's result is on screen once the busy portion running now ends (on the main thread).
    static func reached(_ step: Step) { recorder?.reached(step) }

    /// Whether a step has begun and not yet been reached.
    static func pending(_ step: Step) -> Bool { recorder?.pending(step) ?? false }
}

/// The run loop observers, the steps, and a thread that writes what they measure every 50 ms.
private final class Recorder: @unchecked Sendable {
    private struct Open {
        var at: Double
        var state: OSSignpostIntervalState
        var reached = false
    }

    private let signposter = OSSignposter(subsystem: PerfProbe.subsystem, category: PerfProbe.category)
    private let handle: FileHandle
    private let lock = NSLock()
    /// Guarded by `lock`: when the running busy portion began, the lines to write, when an open portion was last written.
    private var busySince: Double?
    private var lines: [String] = []
    private var lastOpenLine = 0.0
    /// Main thread only.
    private var steps: [PerfProbe.Step: Open] = [:]

    init?(path: String) {
        if !FileManager.default.fileExists(atPath: path) {
            guard FileManager.default.createFile(atPath: path, contents: nil) else { return nil }
        }
        guard let handle = FileHandle(forWritingAtPath: path) else { return nil }
        handle.seekToEndOfFile()
        self.handle = handle
    }

    static func now() -> Double { Date().timeIntervalSince1970 }

    func install() {
        busySince = Self.now()
        // The busy portion starts first thing after the run loop wakes, and ends last thing before it sleeps again,
        // after the Core Animation commit that draws what it did.
        let started = CFRunLoopObserverCreateWithHandler(kCFAllocatorDefault, CFRunLoopActivity.afterWaiting.rawValue, true, CFIndex.min) { [self] _, _ in
            lock.lock()
            busySince = Self.now()
            lock.unlock()
        }
        let ended = CFRunLoopObserverCreateWithHandler(kCFAllocatorDefault, CFRunLoopActivity.beforeWaiting.rawValue, true, CFIndex.max) { [self] _, _ in
            endBusy()
        }
        CFRunLoopAddObserver(CFRunLoopGetMain(), started, .commonModes)
        CFRunLoopAddObserver(CFRunLoopGetMain(), ended, .commonModes)
        let thread = Thread { [self] in
            while true {
                Thread.sleep(forTimeInterval: 0.05)
                flush()
            }
        }
        thread.name = "Morndo perf probe"
        thread.qualityOfService = .utility
        thread.start()
    }

    private func endBusy() {
        let now = Self.now()
        lock.lock()
        let since = busySince
        busySince = nil
        if let since {
            let ms = (now - since) * 1000
            if ms >= 1 { lines.append(Self.line(kind: "busy", at: since, ms: ms)) }
            if ms >= 250 { signposter.emitEvent("Hang", "\(ms, format: .fixed(precision: 0)) ms") }
        }
        lock.unlock()
        // Steps drawn in this busy portion end with it.
        for (step, open) in steps where open.reached {
            end(step, open, at: now)
        }
    }

    func begin(_ step: PerfProbe.Step) {
        if let open = steps[step] { signpostEnd(step, open.state) }
        steps[step] = Open(at: Self.now(), state: signpostBegin(step))
    }

    func reached(_ step: PerfProbe.Step) {
        steps[step]?.reached = true
    }

    func pending(_ step: PerfProbe.Step) -> Bool {
        steps[step].map { !$0.reached } ?? false
    }

    private func end(_ step: PerfProbe.Step, _ open: Open, at now: Double) {
        steps[step] = nil
        signpostEnd(step, open.state)
        lock.lock()
        lines.append(Self.line(kind: "mark", at: open.at, ms: (now - open.at) * 1000, name: step.rawValue))
        lock.unlock()
    }

    private func signpostBegin(_ step: PerfProbe.Step) -> OSSignpostIntervalState {
        let id = signposter.makeSignpostID()
        switch step {
        case .chatOpen: return signposter.beginInterval("Chat open", id: id)
        case .sweepTop: return signposter.beginInterval("Sweep up", id: id)
        case .sweep: return signposter.beginInterval("Sweep", id: id)
        case .stream: return signposter.beginInterval("Stream", id: id)
        }
    }

    private func signpostEnd(_ step: PerfProbe.Step, _ state: OSSignpostIntervalState) {
        switch step {
        case .chatOpen: signposter.endInterval("Chat open", state)
        case .sweepTop: signposter.endInterval("Sweep up", state)
        case .sweep: signposter.endInterval("Sweep", state)
        case .stream: signposter.endInterval("Stream", state)
        }
    }

    private func flush() {
        let now = Self.now()
        lock.lock()
        if let since = busySince, now - since >= 0.25, now - lastOpenLine >= 0.1 {
            lines.append(Self.line(kind: "open", at: since, ms: (now - since) * 1000))
            lastOpenLine = now
        }
        let out = lines
        lines.removeAll(keepingCapacity: true)
        lock.unlock()
        guard !out.isEmpty else { return }
        handle.write(Data((out.joined(separator: "\n") + "\n").utf8))
    }

    private static func line(kind: String, at: Double, ms: Double, name: String? = nil) -> String {
        let named = name.map { ",\"name\":\"\($0)\"" } ?? ""
        return String(format: "{\"kind\":\"%@\"%@,\"at\":%.4f,\"ms\":%.1f}", kind, named, at, ms)
    }
}
#endif
