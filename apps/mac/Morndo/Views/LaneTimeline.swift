import SwiftUI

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

/// How much of a long conversation the chat draws (look round 07): its newest turns, and earlier ones a batch at a time as
/// the reader nears the top, the reading position held. The stack is eager, so every turn it draws is laid out at its exact
/// height (a lazy stack's estimate stopped settling: round 06), and the window keeps that work to what the reader can
/// reach: a conversation of 400 turns opens as fast as one of 12.
enum TimelineWindow {
    /// Turns drawn when the chat opens: more than a screen of the shortest turns.
    static let initial = 24
    /// Turns added each time the reader nears the top.
    static let step = 12
    /// How close to the top, in screens, the reader comes before earlier turns are added.
    static let reach: CGFloat = 1

    /// Where the drawn part starts: at the turn `first` names while it is there, else the newest `initial` turns.
    static func start(_ ids: [String], first: String?, initial: Int = TimelineWindow.initial) -> Int {
        if let first, let index = ids.firstIndex(of: first) { return index }
        return max(0, ids.count - initial)
    }

    /// The turn the drawn part starts at once it takes in `step` earlier turns; nil when it already starts at the oldest.
    static func grown(_ ids: [String], from start: Int, step: Int = TimelineWindow.step) -> String? {
        guard start > 0, start <= ids.count else { return nil }
        return ids[max(0, start - step)]
    }

    /// Whether the reader is near enough the top for the earlier turns.
    static func nearTop(offset: CGFloat, visible: CGFloat) -> Bool {
        offset < max(120, visible * reach)
    }
}

/// The conversation of a lane, in the chat panel (look round 06, LD2a); it follows the newest line until the reader
/// scrolls up. "Answer in the chat" brings it back to its newest.
struct LaneTimeline: View {
    let lane: LaneModel
    let conversation: LaneConversation
    @State private var position = ScrollPosition()
    @State private var followsEnd = true
    @State private var userScrolling = false
    /// The first turn drawn (`TimelineWindow`); nil until the chat has drawn its newest turns.
    @State private var firstShown: String?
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

    private final class ScrollState {
        var viewport = Viewport(height: 0, offset: 0, remaining: 0, visible: 0)
        /// Where the reader was when earlier turns were asked for: their lines stay put once those turns come in.
        var anchor: Viewport?
    }

    var body: some View {
        let ids = conversation.groups.map(\.id)
        let start = TimelineWindow.start(ids, first: firstShown)
        ScrollView {
            // An eager stack: a lazy one estimates the rows it has not drawn, and with a few very tall turns (a long
            // message) beside short ones its estimate never settled once the reader scrolled: its height flipped
            // between two values on every pass and the window stopped answering. Every row's height is exact here, and
            // the window (`TimelineWindow`) keeps the rows to the newest turns and those the reader scrolled up to.
            VStack(alignment: .leading, spacing: 17) {
                if lane.older && start == 0 {
                    Button(lane.paging ? "Loading\u{2026}" : "Show earlier") {
                        followsEnd = false
                        scroll.anchor = scroll.viewport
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
                ForEach(conversation.groups[start...]) { group in
                    ConversationTurn(group: group, lane: lane, folder: lane.folder,
                                     live: group.id == conversation.groups.last?.id && (lane.state == .running || lane.state == .waiting))
                        .equatable()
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
        // The window stays where it starts as the conversation grows at its end.
        .onAppear { if firstShown == nil, start < ids.count { firstShown = ids[start] } }
        .onChange(of: ids.count) { _, _ in if firstShown == nil, start < ids.count { firstShown = ids[start] } }
        .onChange(of: lane.answerNonce) { _, _ in
            followsEnd = true
            Motion.perform(.chatScroll, motion) { position.scrollTo(edge: .bottom) }
        }
        .onScrollPhaseChange { _, phase in
            userScrolling = phase == .interacting || phase == .decelerating
            if userScrolling { follow(scroll.viewport.remaining < 28) }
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
            if userScrolling { follow(next.remaining < 28) }
            let contentChanged = previous.height != next.height
            let uncovered = TimelineFollow.uncoveredByCard(contentChanged: contentChanged,
                                                            previousVisible: previous.visible,
                                                            nextVisible: next.visible,
                                                            remaining: next.remaining)
            if !lane.paging, let anchor = scroll.anchor, contentChanged {
                position.scrollTo(y: max(0, anchor.offset + next.height - anchor.height))
                scroll.anchor = nil
            } else if TimelineFollow.pinToEnd(followsEnd: followsEnd, userScrolling: userScrolling,
                                              contentChanged: contentChanged, uncovered: uncovered) {
                position.scrollTo(edge: .bottom)
            } else if scroll.anchor == nil, next.height > next.visible, TimelineWindow.nearTop(offset: next.offset, visible: next.visible),
                      let earlier = TimelineWindow.grown(ids, from: start) {
                // Near the top: the earlier turns come in above, and the lines the reader is on stay where they are.
                scroll.anchor = next
                firstShown = earlier
            }
        }
        #if DEBUG
        .onChange(of: DebugSweep.shared.nonce) { _, _ in Task { await sweep() } }
        #endif
        .overlay(alignment: .bottom) {
            if !followsEnd {
                Button {
                    followsEnd = true
                    position.scrollTo(edge: .bottom)
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.down").font(.system(size: 11, weight: .semibold)).accessibilityHidden(true)
                        Text("Jump to latest")
                    }
                }
                .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                .background(Capsule().fill(Palette.raised))
                .shadow(color: .black.opacity(0.4), radius: 10, y: 4)
                .padding(12)
                .accessibilityLabel("Jump to latest")
                .accessibilityIdentifier("lane.jump")
            }
        }
    }

    /// Follows the newest line or stops following it; a value it already has draws nothing.
    private func follow(_ follows: Bool) {
        if followsEnd != follows { followsEnd = follows }
    }

    #if DEBUG
    /// The Debug menu's sweep: up a screen a frame to the oldest line (the window taking in the earlier turns on the way),
    /// then down again to the newest (`DebugSweep`).
    private func sweep() async {
        followsEnd = false
        var steps = 0, atTop = 0
        while steps < 20_000, atTop < 20 {
            steps += 1
            atTop = scroll.viewport.offset <= 0.5 && scroll.anchor == nil ? atTop + 1 : 0
            position.scrollTo(y: max(0, scroll.viewport.offset - max(200, scroll.viewport.visible)))
            try? await Task.sleep(for: .milliseconds(16))
        }
        PerfProbe.reached(.sweepTop)
        while steps < 40_000, scroll.viewport.remaining > 0.5 {
            steps += 1
            position.scrollTo(y: scroll.viewport.offset + max(200, scroll.viewport.visible))
            try? await Task.sleep(for: .milliseconds(16))
        }
        followsEnd = true
        PerfProbe.reached(.sweep)
    }
    #endif
}
