import AppKit
import ObjectiveC
import SwiftUI
import Testing
@testable import Morndo

@MainActor
@Suite(.serialized)
struct LaneChatSettlesTests {
    enum Placement: CaseIterable {
        case floating, docked

        var width: CGFloat {
            switch self {
            case .floating: ChatWidth.floating(lane: true, page: 1400)
            case .docked: ChatWidth.docked(lane: true, workspace: DecisionLayout.chatWidth, room: 1400)
            }
        }

        var topInset: CGFloat { self == .docked ? 8 : 14 }
    }

    struct Viewport: Sendable, CustomStringConvertible {
        let height: Int
        let style: NSScroller.Style

        static let cases = [480, 1000].flatMap { height in
            [NSScroller.Style.overlay, .legacy].map { Viewport(height: height, style: $0) }
        }

        var description: String { "\(height) pt, \(style == .overlay ? "overlay" : "legacy")" }
    }

    @Test(arguments: Placement.allCases, Viewport.cases)
    func streamedAnswerSettles(placement: Placement, viewport: Viewport) async throws {
        try await checkRecording(placement: placement, viewport: viewport, delivery: .streamed)
    }

    @Test func finishedSnapshotSettlesOnOpen() async throws {
        try await checkRecording(placement: .floating, viewport: .init(height: 720, style: .legacy), delivery: .snapshot)
    }

    @Test func answerAndIdleInOneTurnSettle() async throws {
        try await checkRecording(placement: .docked, viewport: .init(height: 600, style: .legacy), delivery: .sameTurn)
    }

    @Test func shortConversationSettlesAcrossFitHeight() async throws {
        let items: [SessionAPI.Item] = [
            .user(.init(by: "owner", itemId: "question-pear", text: "What grows in the sample garden?")),
            .assistant(.init(complete: true, itemId: "answer-pear", text: """
            Four beds are ready for spring.

            - The first bed has peas and carrots.
            - The second bed has sage and thyme.
            - The third bed has beets and spinach.
            - The fourth bed has basil and mint.

            The pear tree shades the path beside the gate.
            """)),
        ]
        let (model, lane) = try await attachedLane(items: items)
        defer { lane.close() }
        let placement = Placement.docked
        let calibration = try await ChatWindow(model, lane, placement, .init(height: 200, style: .legacy))
        let geometry = calibration.sample(at: 0)
        try #require(geometry.documentHeight > geometry.clip.height + 30, "Calibration needs overflow. \(geometry)")
        let fitHeight = Int((200 + geometry.documentHeight - geometry.clip.height).rounded())

        // Share the observation window across this sweep. Batching bounds the number of hidden windows.
        let heights = Array((fitHeight - 30)...(fitHeight + 30))
        for start in stride(from: 0, to: heights.count, by: 16) {
            var chats: [ChatWindow] = []
            for height in heights[start..<min(start + 16, heights.count)] {
                chats.append(try await ChatWindow(model, lane, placement, .init(height: height, style: .legacy)))
            }
            let traces = try await observeUntilSettled(chats)
            for (chat, trace) in zip(chats, traces) {
                try assertSettled(trace, in: chat)
            }
        }
    }

    @Test func settlingRequiresConsecutiveQuietSamples() {
        func sample(_ seconds: Double, layouts: Int = 7, height: CGFloat = 600) -> Sample {
            Sample(seconds: seconds, documentHeight: height, clip: CGRect(x: 0, y: 200, width: 400, height: 400),
                   dockHeight: 80, remaining: 0, endVisible: true, layouts: layouts, style: .legacy)
        }

        let stall = [sample(1, layouts: 4), sample(1.336), sample(1.601), sample(1.960)]
        #expect(!hasSettled(stall))
        let quiet = stall + (1...28).map { sample(1.960 + Double($0) / 60) }
        #expect(!hasSettled(Array(quiet.dropLast())))
        #expect(hasSettled(quiet))

        var loop: [Sample] = []
        var jumping: [Sample] = []
        for frame in 0...120 {
            let seconds = 0.5 + Double(frame) / 60
            loop.append(sample(seconds, layouts: frame))
            jumping.append(sample(seconds, height: frame.isMultiple(of: 10) ? 601 : 600))
            #expect(!hasSettled(loop))
            #expect(!hasSettled(jumping))
        }
    }

    private enum Delivery { case streamed, snapshot, sameTurn }

    private func checkRecording(placement: Placement, viewport: Viewport, delivery: Delivery) async throws {
        let recording = Fixture.decode([RecordedEvent].self, "lane-chat-burst")
        let answer = try #require(recording.compactMap { event -> SessionAPI.ItemAssistant? in
            guard case .itemCompleted(let completion) = event.event, case .assistant(let item) = completion.item else { return nil }
            return item
        }.last)
        let (model, lane) = try await attachedLane(items: delivery == .snapshot ? recording.compactMap(\.completedItem) : [])
        defer { lane.close() }
        let chat = try await ChatWindow(model, lane, placement, viewport)

        if delivery != .snapshot { try await replay(recording, answer: answer, into: lane, in: chat, delivery: delivery) }

        let trace = try await observeUntilSettled([chat])[0]
        let details = diagnostic(trace, in: chat)
        #expect(lane.state == .idle, details)
        #expect(lane.transcript.items.last?.id == answer.itemId, details)
        #expect(lane.transcript.items.last?.text == answer.text, details)
        try assertSettled(trace, in: chat)

        let before = try #require(trace.last, details)
        let expected = chat.scrollUp(from: before.clip.origin, by: 300)
        #expect(abs(abs(expected.y - before.clip.origin.y) - 300) <= 0.5, "Fixture must allow a full 300 pt scroll. \(details)")
        let scrolled = try await observe([chat], for: .milliseconds(300))[0]
        let scrollDetails = diagnostic(scrolled, in: chat)
        #expect(scrolled.allSatisfy {
            abs($0.clip.origin.x - expected.x) <= 0.5 && abs($0.clip.origin.y - expected.y) <= 0.5
        }, "Scroll to \(expected) did not hold. \(scrollDetails)")
    }

    private func replay(_ recording: [RecordedEvent], answer: SessionAPI.ItemAssistant, into lane: LaneModel,
                        in chat: ChatWindow, delivery: Delivery) async throws {
        let pieces = recording.indices.filter { index in
            guard case .itemDelta(let delta) = recording[index].event else { return false }
            return delta.itemId == answer.itemId
        }
        let first = try #require(pieces.first)
        let last = try #require(pieces.last)
        try #require(pieces.count == 157)
        try #require(recording[last].ms - recording[first].ms == 42)
        let idle = try #require(recording.indices[(last + 1)...].first { index in
            guard case .state(let state) = recording[index].event else { return false }
            return state.state == .idle
        })

        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let epoch = Date(timeIntervalSince1970: 1_767_225_600)
        let timestamps = recording.map {
            SessionAPI.Timestamp(rawValue: formatter.string(from: epoch.addingTimeInterval(Double($0.ms) / 1000)))
        }
        let clock = ContinuousClock()
        var burstStart = clock.now
        var nextLayout = clock.now
        for index in 0...idle {
            let frame = recording[index]
            if index < first {
                // A main-queue hop between earlier events gives SwiftUI a chance to process them without the log's pauses.
                await withCheckedContinuation { continuation in
                    DispatchQueue.main.async { continuation.resume() }
                }
            } else if index == first {
                burstStart = clock.now
            } else if frame.ms != recording[index - 1].ms && (delivery != .sameTurn || index <= last) {
                // Absolute deadlines avoid adding scheduler latency to every delta. Same-ms events stay together.
                try await clock.sleep(until: burstStart + .milliseconds(frame.ms - recording[first].ms), tolerance: .zero)
            }
            lane.apply(frame.event, at: timestamps[index], sessionId: "session-orchard")
            // A hidden window has no display refresh. Let a pending pass run at frame cadence during replay, too.
            if index < last, frame.ms != recording[index + 1].ms, clock.now >= nextLayout {
                chat.layoutIfNeeded()
                nextLayout = clock.now + .microseconds(16_667)
            }
        }
    }

    private func attachedLane(items: [SessionAPI.Item]) async throws -> (AppModel, LaneModel) {
        let hub = MockHub(["/lanes/lane-orchard-call": "lane-session"])
        hub.laneRelay = RecordingRelay()
        let model = AppModel(
            options: LaunchOptions(hubURL: nil, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: false),
            store: MemoryStore(), makeHub: { _ in hub }, display: .plain
        )
        let lane = LaneModel(hub: hub, id: "lane-orchard-call")
        await lane.load()
        let receive = try #require(hub.laneReceiver)
        receive(.state(.connected))
        var snapshot = try JSONDecoder().decode(SessionAPI.SessionSnapshot.self, from: Data("""
        {"items":[],"pendingActions":[],"session":{"createdAt":"2026-01-01T00:00:00.000Z","cwd":"/example/orchard","engine":"claude","lastSeq":1,"pendingActions":0,"sessionId":"session-orchard","state":"idle","title":"Orchard notes"}}
        """.utf8))
        snapshot.items = items
        receive(.snapshot("session-orchard", snapshot))
        try #require(lane.attached)
        return (model, lane)
    }

    // Thirty frame intervals at 60 Hz need 31 samples. A stalled host can skip
    // deadlines, so elapsed time alone cannot establish half a second of quiet.
    private func hasSettled(_ trace: [Sample]) -> Bool {
        let requiredSamples = 31
        let window = trace.suffix(requiredSamples)
        guard window.count == requiredSamples, let first = window.first, first.seconds >= 0.5,
              window.allSatisfy({ $0.layouts == first.layouts }) else { return false }
        return first.geometry.indices.allSatisfy { index in
            let values = window.map { $0.geometry[index] }
            return values.max()! - values.min()! <= 0.5
        }
    }

    private func observeUntilSettled(_ chats: [ChatWindow]) async throws -> [[Sample]] {
        try await observe(chats, for: .seconds(10)) { traces in
            // Watch for two seconds even when it settles at once: a change can start late.
            traces.allSatisfy { $0.last!.seconds >= 2 && hasSettled($0) }
        }
    }

    private func observe(_ chats: [ChatWindow], for duration: Duration,
                         until done: ([[Sample]]) -> Bool = { _ in false }) async throws -> [[Sample]] {
        let clock = ContinuousClock()
        let start = clock.now
        var next = start
        var traces = chats.map { _ in [Sample]() }
        while true {
            for (index, chat) in chats.enumerated() {
                let elapsed = (clock.now - start).components
                let seconds = Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
                traces[index].append(chat.sample(at: seconds))
            }
            if done(traces) || next == start + duration { return traces }
            // Sample at 60 Hz. Skip elapsed deadlines if a pass takes longer than one frame.
            repeat { next += .microseconds(16_667) } while next < clock.now
            next = min(next, start + duration)
            try await clock.sleep(until: next, tolerance: .zero)
        }
    }

    private func assertSettled(_ trace: [Sample], in chat: ChatWindow) throws {
        let details = diagnostic(trace, in: chat)
        let settled = trace.filter { $0.seconds >= 0.5 }
        let last = try #require(settled.last, details)
        try #require(settled.count > 1, details)
        #expect(last.clip.height > 0 && last.documentHeight > 0 && last.dockHeight > 0, details)
        #expect(settled.allSatisfy { $0.style == chat.viewport.style }, "Wrong scroller style. \(details)")
        let geometry = ["document height", "clip x", "clip y", "clip width", "clip height", "dock height"]
        for (index, name) in geometry.enumerated() {
            let values = settled.map { $0.geometry[index] }
            #expect(values.max()! - values.min()! <= 0.5, "\(name) kept changing. \(details)")
        }
        let quiet = hasSettled(trace)
        #expect(quiet, "Timeline did not settle within 10 s. \(details)")
        // The last answer is the last rendered item, followed only by the timeline's bottom padding.
        #expect(settled.allSatisfy { $0.endVisible }, "End of the conversation is out of view. \(details)")
    }

    private func diagnostic(_ trace: [Sample], in chat: ChatWindow) -> Comment {
        Comment(rawValue: "\(chat.placement), \(chat.viewport)\n" + trace.suffix(12).map(\.description).joined(separator: "\n"))
    }

    private struct Sample: CustomStringConvertible {
        let seconds: Double
        let documentHeight: CGFloat
        let clip: CGRect
        let dockHeight: CGFloat
        let remaining: CGFloat
        let endVisible: Bool
        let layouts: Int
        let style: NSScroller.Style

        var geometry: [CGFloat] { [documentHeight, clip.minX, clip.minY, clip.width, clip.height, dockHeight] }

        var description: String {
            String(format: "%.3fs doc=%.2f clip=(%.2f,%.2f %.2f×%.2f) dock=%.2f remaining=%.2f layouts=%ld %@",
                   seconds, documentHeight, clip.minX, clip.minY, clip.width, clip.height, dockHeight, remaining,
                   layouts, style == .overlay ? "overlay" : "legacy")
        }
    }

    @MainActor private final class ChatWindow {
        let placement: Placement
        let viewport: Viewport
        private let window: NSWindow
        private let host: NSHostingView<AnyView>
        private let timeline: NSScrollView
        private let counter = TimelineLayouts()

        init(_ model: AppModel, _ lane: LaneModel, _ placement: Placement, _ viewport: Viewport) async throws {
            self.placement = placement
            self.viewport = viewport
            let rect = NSRect(x: 0, y: 0, width: placement.width, height: CGFloat(viewport.height))
            let window = NSWindow(contentRect: rect, styleMask: .borderless, backing: .buffered, defer: true)
            window.isReleasedWhenClosed = false
            let host = NSHostingView(rootView: AnyView(
                LaneChat(model: model, lane: lane, docked: placement == .docked)
                    .padding(.top, placement.topInset)
                    .padding(.horizontal, ChatWidth.panelSides)
                    .padding(.bottom, 16)
            ))
            host.frame = rect
            host.sizingOptions = []
            window.contentView = host
            self.window = window
            self.host = host

            // Let the view mount before looking for the outermost scroll view (the composer has its own).
            var scroll: NSScrollView?
            for _ in 0..<12 {
                host.layoutSubtreeIfNeeded()
                scroll = Self.timeline(in: host)
                if scroll?.documentView != nil { break }
                try await Task.sleep(for: .microseconds(16_667))
            }
            timeline = try #require(scroll, "Missing timeline in \(placement), \(viewport)")
            let document = try #require(timeline.documentView)
            counter.observe(timeline)
            counter.observe(timeline.contentView)
            counter.observe(document)
            timeline.scrollerStyle = viewport.style
            // Verify that the counter sees a real pass before using an unchanged count as evidence of quiescence.
            document.needsLayout = true
            document.layoutSubtreeIfNeeded()
            try #require(counter.count > 0, "Timeline layout probe did not register a pass.")
        }

        private static func timeline(in view: NSView) -> NSScrollView? {
            // This conversation has no approval card. Its only other scroll view hosts the composer's NSTextView.
            if let scroll = view as? NSScrollView {
                guard let document = scroll.documentView, !(document is NSTextView) else { return nil }
                return scroll
            }
            return view.subviews.lazy.compactMap { timeline(in: $0) }.first
        }

        func layoutIfNeeded() {
            // Service pending layout only. Forcing a fresh pass here would keep a settled view laying out.
            // Seen on a hosted runner: the first window went back to the Mac's own scroller style after it had mounted.
            // Hold the style under test. If the view itself kept changing it, the layout count would keep rising.
            if timeline.scrollerStyle != viewport.style { timeline.scrollerStyle = viewport.style }
            counter.observe(timeline.contentView)
            if let document = timeline.documentView { counter.observe(document) }
            host.layoutSubtreeIfNeeded()
        }

        func sample(at seconds: Double) -> Sample {
            layoutIfNeeded()
            let clip = timeline.contentView
            let bounds = clip.bounds
            let document = timeline.documentView.map { clip.convert($0.bounds, from: $0) } ?? .zero
            let timelineFrame = timeline.convert(timeline.bounds, to: host)
            let spaceBelow = host.isFlipped ? host.bounds.maxY - timelineFrame.maxY : timelineFrame.minY - host.bounds.minY
            // LaneChat's 12 pt stack spacing and the panel's 16 pt bottom inset sit below the timeline with the dock.
            let dockHeight = spaceBelow - 12 - 16
            let end = clip.isFlipped ? document.maxY : document.minY
            let remaining = clip.isFlipped ? end - bounds.maxY : bounds.minY - end
            return Sample(seconds: seconds, documentHeight: document.height, clip: bounds, dockHeight: dockHeight,
                          remaining: remaining, endVisible: end >= bounds.minY - 0.5 && end <= bounds.maxY + 0.5,
                          layouts: counter.count, style: timeline.scrollerStyle)
        }

        func scrollUp(from origin: CGPoint, by points: CGFloat) -> CGPoint {
            let clip = timeline.contentView
            var proposed = clip.bounds
            proposed.origin = origin
            proposed.origin.y += clip.isFlipped ? -points : points
            let expected = clip.constrainBoundsRect(proposed).origin
            clip.scroll(to: expected)
            timeline.reflectScrolledClipView(clip)
            return expected
        }
    }

    /// Count AppKit layout passes on the real scroll view, clip and document, including passes with unchanged frames.
    /// The subclass is installed only on the instances hosted by this test and forwards to their original methods.
    @MainActor private final class TimelineLayouts: NSObject {
        private static var association: UInt8 = 0
        private static var subclasses: [ObjectIdentifier: AnyClass] = [:]
        private(set) var count = 0

        func observe(_ view: NSView) {
            if objc_getAssociatedObject(view, &Self.association) as? TimelineLayouts === self { return }
            guard let original: AnyClass = object_getClass(view) else { return }
            let key = ObjectIdentifier(original)
            let subclass: AnyClass
            if let existing = Self.subclasses[key] {
                subclass = existing
            } else {
                let name = "LaneChatTestLayout_\(Self.subclasses.count)"
                guard let created = objc_allocateClassPair(original, name, 0) else {
                    Issue.record("Could not instrument timeline layout for \(original)")
                    return
                }
                let selector = #selector(NSView.layout)
                let method = class_getInstanceMethod(original, selector)!
                let forward = unsafeBitCast(method_getImplementation(method), to: (@convention(c) (NSView, Selector) -> Void).self)
                let layout: @convention(block) (NSView) -> Void = { view in
                    if let counter = objc_getAssociatedObject(view, &TimelineLayouts.association) as? TimelineLayouts {
                        counter.count += 1
                    }
                    forward(view, selector)
                }
                class_addMethod(created, selector, imp_implementationWithBlock(layout), method_getTypeEncoding(method))
                objc_registerClassPair(created)
                Self.subclasses[key] = created
                subclass = created
            }
            objc_setAssociatedObject(view, &Self.association, self, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
            object_setClass(view, subclass)
        }
    }

    private struct RecordingRelay: LaneRelay {
        func call(_ method: String, params: Data, key: String?, byPerson: Bool) async throws -> Data { Data("{}".utf8) }
        func close() {}
    }

    private struct RecordedEvent: Decodable {
        let ms: Int
        let event: SessionAPI.Event

        var completedItem: SessionAPI.Item? {
            if case .itemCompleted(let value) = event { return value.item }
            return nil
        }

        private enum Keys: String, CodingKey { case ms, event }
        private enum TurnKeys: String, CodingKey { case type, durationMs, isError, numTurns, result }

        init(from decoder: any Decoder) throws {
            let frame = try decoder.container(keyedBy: Keys.self)
            ms = try frame.decode(Int.self, forKey: .ms)
            let payload = try frame.superDecoder(forKey: .event)
            let fields = try payload.container(keyedBy: TurnKeys.self)
            if try fields.decode(String.self, forKey: .type) == "turn.completed" {
                // The recording omitted billing and usage fields, which are required on the wire.
                event = .turnCompleted(.init(costUsd: 0, denials: [],
                    durationMs: try fields.decode(UInt64.self, forKey: .durationMs),
                    isError: try fields.decode(Bool.self, forKey: .isError),
                    numTurns: try fields.decode(UInt32.self, forKey: .numTurns),
                    result: try fields.decodeIfPresent(String.self, forKey: .result),
                    subtype: "success", usage: .object([:])))
            } else {
                event = try SessionAPI.Event(from: payload)
            }
        }
    }
}
