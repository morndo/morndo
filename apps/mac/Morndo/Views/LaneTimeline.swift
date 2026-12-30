import SwiftUI

/// The button that brings a scrolled-up view back to its end, at the view's foot: the chat's "Jump to latest" and a
/// terminal's "Jump to bottom" are one button (a quiet small pill on the raised surface, with its shadow, 12 from the
/// edge).
struct JumpButton: View {
    let title: String
    let id: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.down").font(.system(size: 11, weight: .semibold)).accessibilityHidden(true)
                Text(title)
            }
        }
        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
        .background(Capsule().fill(Palette.raised))
        .shadow(color: .black.opacity(0.4), radius: 10, y: 4)
        .padding(12)
        .accessibilityLabel(title)
        .accessibilityIdentifier(id)
    }
}

enum TimelineFollow {
    /// Pin the end when new lines arrive, and when a card below the timeline covers the end the reader was following.
    static func pinToEnd(followsEnd: Bool, userScrolling: Bool, contentChanged: Bool, uncovered: Bool) -> Bool {
        followsEnd && !userScrolling && (contentChanged || uncovered)
    }

    /// A card under the timeline shrinks the visible area by more than a scroll animation's point or two.
    static func uncoveredByCard(contentChanged: Bool, previousVisible: CGFloat, nextVisible: CGFloat, remaining: CGFloat) -> Bool {
        !contentChanged && previousVisible - nextVisible > 20 && remaining > 28
    }
}

/// How much of a long conversation the chat draws (look round 07): its newest turns when it opens, then a stretch that
/// moves with the reader, a dozen turns at a time, kept to `most`: earlier turns come in at the top as the reader nears
/// it, and the latest, out of sight below, let go; and back down again. The stack is eager, so every turn it draws
/// is laid out at its exact height (a lazy stack's estimate stopped settling: round 06), and the bound keeps that work the
/// same however long the conversation is: a turn taken in costs what it costs at 12 turns or at 400.
enum TimelineWindow {
    /// Turns drawn when the chat opens: more than a screen of the shortest turns.
    static let initial = 24
    /// Turns taken in each time the reader nears an end of the drawn stretch.
    static let step = 12
    /// The most turns drawn at once.
    static let most = 48
    /// How close to an end, in screens, the reader comes before the next turns come in.
    static let reach: CGFloat = 1

    /// The drawn stretch: turn indices from `start` up to (not including) `end`.
    struct Span: Equatable {
        var start: Int
        var end: Int
        var count: Int { end - start }
    }

    /// The stretch from the turn `first` names (else the newest `initial`) to the one `last` names (else the newest).
    static func span(_ ids: [String], first: String?, last: String?, initial: Int = TimelineWindow.initial) -> Span {
        let end = last.flatMap { ids.firstIndex(of: $0) }.map { $0 + 1 } ?? ids.count
        let start = first.flatMap { ids.firstIndex(of: $0) }.flatMap { $0 < end ? $0 : nil } ?? max(0, end - initial)
        return Span(start: start, end: end)
    }

    /// The stretch once it takes in `step` earlier turns; nil at the oldest.
    static func up(_ span: Span, step: Int = TimelineWindow.step) -> Span? {
        guard span.start > 0 else { return nil }
        return Span(start: max(0, span.start - step), end: span.end)
    }

    /// The stretch once it takes in `step` later turns; nil at the newest.
    static func down(_ span: Span, count: Int, step: Int = TimelineWindow.step) -> Span? {
        guard span.end < count else { return nil }
        return Span(start: span.start, end: min(count, span.end + step))
    }

    /// The stretch once the turns past `most` let go: the earliest (`fromStart`) or the latest; nil within `most`. Taking
    /// in and letting go are separate moves, so each changes the drawn height and the reader's lines can be held by it.
    static func trimmed(_ span: Span, fromStart: Bool, most: Int = TimelineWindow.most) -> Span? {
        guard span.count > most else { return nil }
        return fromStart ? Span(start: span.end - most, end: span.end) : Span(start: span.start, end: span.start + most)
    }

    /// Whether the reader is near enough an end (`distance` from it) for the next turns.
    static func near(_ distance: CGFloat, visible: CGFloat) -> Bool {
        distance < max(120, visible * reach)
    }
}

/// The conversation of a lane, in the chat panel (look round 06, LD2a); it follows the newest line until the reader
/// scrolls up. "Answer in the chat" brings it back to its newest.
struct LaneTimeline: View {
    let lane: LaneModel
    let conversation: LaneConversation
    var managerChat: ChatModel? = nil
    @State private var position = ScrollPosition()
    @State private var followsEnd = true
    @State private var userScrolling = false
    /// The first turn drawn (`TimelineWindow`); nil until the chat has drawn its newest turns.
    @State private var firstShown: String?
    /// The last turn drawn; nil while the stretch reaches the newest.
    @State private var lastShown: String?
    /// The visible height, the one part of the scroll geometry the body draws with (a short conversation fills it).
    @State private var visible: CGFloat = 0
    /// The rest of the scroll geometry, kept where a change draws nothing: read on every scroll, it would have the whole
    /// conversation compared again on every frame of a scroll.
    @State private var scroll = ScrollState()
    @Environment(\.motion) private var motion

    private struct Viewport: Equatable {
        let height: CGFloat
        let offset: CGFloat
        let remaining: CGFloat
        let visible: CGFloat
    }

    /// Where the reader was when the drawn stretch changed, and what left it: their lines stay put once it is drawn.
    private struct Anchor {
        enum Shift {
            /// Earlier turns came in above (or older history); turns this high let go below in the same move (none
            /// does today: letting go is a move of its own).
            case up(belowRemoved: CGFloat)
            /// Turns this high let go above, and later turns came in below.
            case down(aboveRemoved: CGFloat)
        }

        var viewport: Viewport
        var shift: Shift

        /// The offset that keeps the reader's lines where they were, in the content as it is drawn now.
        func target(in next: Viewport) -> CGFloat {
            switch shift {
            case .up(let below): max(0, viewport.offset + next.height - viewport.height + below)
            case .down(let above): max(0, viewport.offset - above)
            }
        }
    }

    private final class ScrollState {
        var viewport = Viewport(height: 0, offset: 0, remaining: 0, visible: 0)
        var anchor: Anchor? { didSet { anchorWait = 0 } }
        /// Scroll changes seen since the anchor was set without the content's height changing: the turns that came in
        /// may, rarely, be exactly as high as those that let go, and the anchor must not hold the stretch still forever.
        var anchorWait = 0
        /// Each drawn turn's height, to know what a turn that lets go took up.
        var heights: [String: CGFloat] = [:]
        /// A move of the drawn stretch is asked for and not yet made.
        var moving = false
        /// Where the reader's lines were put back to, until the scroll view stands there (or a few changes have passed).
        var holding: CGFloat?
        var holdingWait = 0
    }

    private func scrollToSend(_ id: String?, in ids: [String]) {
        guard let id else { return }
        toNewest(ids)
        Motion.perform(.sentScroll, motion) { position.scrollTo(id: id, anchor: .bottom) }
    }

    var body: some View {
        let ids = conversation.groups.map(\.id)
        let newestOwn = managerChat != nil ? conversation.newestOwnMessage : nil
        let span = TimelineWindow.span(ids, first: firstShown, last: lastShown)
        let start = span.start
        let sentId = managerChat?.sentMessage?.rawValue
        let shownSend = sentId.flatMap { ids.contains($0) ? $0 : nil }
        ScrollView {
            // An eager stack: a lazy one estimates the rows it has not drawn, and with a few very tall turns (a long
            // message) beside short ones its estimate never settled once the reader scrolled: its height flipped
            // between two values on every pass and the window stopped answering. Every row's height is exact here, and
            // the window (`TimelineWindow`) keeps the rows to the newest turns and those the reader scrolled up to.
            VStack(alignment: .leading, spacing: 17) {
                if lane.older && start == 0 {
                    Button(lane.paging ? "Loading\u{2026}" : "Show earlier") {
                        followsEnd = false
                        scroll.anchor = Anchor(viewport: scroll.viewport, shift: .up(belowRemoved: 0))
                        Task {
                            let count = lane.transcript.items.count
                            await lane.history()
                            if lane.transcript.items.count == count { scroll.anchor = nil }
                        }
                    }
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                    .disabled(lane.paging)
                    .accessibilityIdentifier("lane.older")
                }
                ForEach(conversation.groups[span.start..<span.end]) { group in
                    ConversationTurn(group: group, lane: lane, folder: lane.folder,
                                     live: group.id == conversation.groups.last?.id && (lane.state == .running || lane.state == .waiting),
                                     managerChat: managerChat,
                                     newestOwn: group.blocks.contains { $0.id == newestOwn } ? newestOwn : nil)
                        .equatable()
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { scroll.heights[group.id] = $0 }
                }
            }
            // The chat's thread (`.thread`): 17 points between turns, the panel's own sides. A short conversation still
            // fills the visible height, from the top: the first offset is anchored at the bottom, and over content shorter
            // than the view that anchor left the content's clicks and accessibility at another offset than its drawing.
            .padding(.vertical, 2)
            .frame(maxWidth: .infinity, minHeight: visible, alignment: .topLeading)
            .background(NoBounce())
        }
        .scrollIndicators(.automatic)
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .scrollPosition($position)
        // The stretch stays where it starts as the conversation grows at its end; followed to its end, it keeps to the
        // newest turns.
        .onAppear { if firstShown == nil, start < ids.count { firstShown = ids[start] } }
        .onChange(of: ids.count) { _, _ in
            if firstShown == nil, start < ids.count { firstShown = ids[start] }
            if followsEnd, lastShown == nil, ids.count - start > TimelineWindow.most { firstShown = ids[max(0, ids.count - TimelineWindow.initial)] }
        }
        .onChange(of: shownSend) { _, id in scrollToSend(id, in: ids) }
        .onChange(of: lane.answerNonce) { _, _ in
            toNewest(ids)
            Motion.perform(.askScroll, motion) { position.scrollTo(edge: .bottom) }
        }
        .onScrollPhaseChange { _, phase in
            userScrolling = phase == .interacting || phase == .decelerating
            if userScrolling { follow(scroll.viewport.remaining < 28 && lastShown == nil) }
        }
        .onScrollGeometryChange(for: Viewport.self) { geometry in
            Viewport(height: geometry.contentSize.height,
                     offset: geometry.contentOffset.y + geometry.contentInsets.top,
                     remaining: geometry.contentSize.height - geometry.visibleRect.maxY,
                     visible: geometry.visibleRect.height)
        } action: { previous, next in
            scroll.viewport = next
            if visible != next.visible { visible = next.visible }
            #if DEBUG
            if PerfProbe.pending(.chatOpen), next.height > 0, next.visible > 0, next.remaining <= 2 { PerfProbe.reached(.chatOpen) }
            #endif
            if userScrolling { follow(next.remaining < 28 && lastShown == nil) }
            let contentChanged = previous.height != next.height
            let uncovered = TimelineFollow.uncoveredByCard(contentChanged: contentChanged,
                                                            previousVisible: previous.visible,
                                                            nextVisible: next.visible,
                                                            remaining: next.remaining)
            if scroll.anchor != nil, !contentChanged {
                scroll.anchorWait += 1
                if scroll.anchorWait > 30 { scroll.anchor = nil }
            }
            if let holding = scroll.holding {
                scroll.holdingWait += 1
                if abs(next.offset - holding) < 1 || scroll.holdingWait > 8 { scroll.holding = nil }
            }
            if !lane.paging, let anchor = scroll.anchor, contentChanged {
                let target = anchor.target(in: next)
                position.scrollTo(y: target)
                scroll.anchor = nil
                scroll.holding = abs(target - next.offset) < 1 ? nil : target
                scroll.holdingWait = 0
            } else if TimelineFollow.pinToEnd(followsEnd: followsEnd, userScrolling: userScrolling,
                                              contentChanged: contentChanged, uncovered: uncovered) {
                position.scrollTo(edge: .bottom)
            } else if scroll.anchor == nil, !scroll.moving, next.height > next.visible {
                // After this pass, not inside it: changing what is drawn from within a geometry change left the scroll
                // view without further geometry changes when two came in one frame.
                scroll.moving = true
                DispatchQueue.main.async {
                    scroll.moving = false
                    move(ids, near: scroll.viewport)
                }
            }
        }
        #if DEBUG
        .onChange(of: DebugSweep.shared.nonce) { _, _ in Task { await sweep() } }
        #endif
        .overlay(alignment: .bottom) {
            if !followsEnd {
                JumpButton(title: "Jump to latest", id: "lane.jump") {
                    toNewest(ids)
                    position.scrollTo(edge: .bottom)
                }
            }
        }
    }

    /// Follows the newest line or stops following it; a value it already has draws nothing.
    private func follow(_ follows: Bool) {
        if followsEnd != follows { followsEnd = follows }
    }

    /// Back to the newest turns, followed.
    private func toNewest(_ ids: [String]) {
        followsEnd = true
        lastShown = nil
        if !ids.isEmpty { firstShown = ids[max(0, ids.count - TimelineWindow.initial)] }
    }

    /// Near an end of the drawn stretch the next turns come in; past `most`, the turns farthest from the reader, out of
    /// sight, let go. The lines the reader is on stay where they are (`Anchor`); a turn not yet measured never lets go.
    private func move(_ ids: [String], near next: Viewport) {
        guard scroll.anchor == nil, next.height > next.visible else { return }
        let span = TimelineWindow.span(ids, first: firstShown, last: lastShown)
        func height(_ range: Range<Int>) -> CGFloat? {
            var total: CGFloat = 0
            for index in range {
                guard let height = scroll.heights[ids[index]] else { return nil }
                total += height + 17
            }
            return total
        }
        if TimelineWindow.near(next.offset, visible: next.visible), let earlier = TimelineWindow.up(span) {
            scroll.anchor = Anchor(viewport: next, shift: .up(belowRemoved: 0))
            firstShown = ids[earlier.start]
        } else if lastShown != nil, TimelineWindow.near(next.remaining, visible: next.visible),
                  let later = TimelineWindow.down(span, count: ids.count) {
            lastShown = later.end < ids.count ? ids[later.end - 1] : nil
        } else if next.offset > next.remaining, let kept = TimelineWindow.trimmed(span, fromStart: true),
                  let above = height(span.start..<min(kept.start, span.start + TimelineWindow.step)),
                  above < next.offset - 50, above < next.remaining - 50 {
            // The earliest let go, a dozen at a time, only while as much lies below the reader as goes above: the
            // scroll view never has to clamp its offset, and the reader's lines are put back by the height that went.
            scroll.anchor = Anchor(viewport: next, shift: .down(aboveRemoved: above))
            firstShown = ids[min(kept.start, span.start + TimelineWindow.step)]
        } else if next.offset <= next.remaining, let kept = TimelineWindow.trimmed(span, fromStart: false),
                  let below = height(kept.end..<span.end), below < next.remaining - 50 {
            lastShown = ids[kept.end - 1]
        }
    }

    #if DEBUG
    /// The Debug menu's sweep: up a screen a frame to the oldest line (the window taking in the earlier turns on the way),
    /// then down again to the newest (`DebugSweep`).
    private func sweep() async {
        followsEnd = false
        let ids = conversation.groups.map(\.id)
        var steps = 0, atTop = 0, waited = 0
        while steps < 20_000, atTop < 20 {
            steps += 1
            // A reader waits for turns coming in to be drawn: so does the sweep.
            if scroll.anchor != nil || scroll.moving || scroll.holding != nil {
                waited += 1
                // Half a second without the move landing: let it go, as a reader's next scroll would.
                if waited > 30 { scroll.holding = nil; scroll.anchor = nil; waited = 0 }
                try? await Task.sleep(for: .milliseconds(16))
                continue
            }
            waited = 0
            let top = TimelineWindow.span(ids, first: firstShown, last: lastShown).start == 0
            atTop = top && scroll.viewport.offset <= 0.5 ? atTop + 1 : 0
            position.scrollTo(y: max(0, scroll.viewport.offset - max(200, scroll.viewport.visible)))
            try? await Task.sleep(for: .milliseconds(16))
        }
        PerfProbe.reached(.sweepTop)
        var atEnd = 0
        while steps < 40_000, atEnd < 20 {
            steps += 1
            if scroll.anchor != nil || scroll.moving || scroll.holding != nil {
                waited += 1
                // Half a second without the move landing: let it go, as a reader's next scroll would.
                if waited > 30 { scroll.holding = nil; scroll.anchor = nil; waited = 0 }
                try? await Task.sleep(for: .milliseconds(16))
                continue
            }
            waited = 0
            atEnd = lastShown == nil && scroll.viewport.remaining <= 0.5 ? atEnd + 1 : 0
            position.scrollTo(y: scroll.viewport.offset + max(200, scroll.viewport.visible))
            try? await Task.sleep(for: .milliseconds(16))
        }
        followsEnd = true
        PerfProbe.reached(.sweep)
    }
    #endif
}
