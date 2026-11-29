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

/// The conversation of a lane, in the chat panel (look round 06, LD2a); it follows the newest line until the reader
/// scrolls up. "Answer in the chat" brings it back to its newest.
struct LaneTimeline: View {
    let lane: LaneModel
    let conversation: LaneConversation
    @State private var position = ScrollPosition()
    @State private var followsEnd = true
    @State private var userScrolling = false
    @State private var anchor: Viewport?
    @Environment(\.motion) private var motion

    private struct Viewport: Equatable {
        let height: CGFloat
        let offset: CGFloat
        let remaining: CGFloat
        let visible: CGFloat
    }

    @State private var viewport = Viewport(height: 0, offset: 0, remaining: 0, visible: 0)

    var body: some View {
        ScrollView {
            // An eager stack: a lazy one estimates the rows it has not drawn, and with a few very tall turns (a long
            // message) beside short ones its estimate never settled once the reader scrolled: its height flipped
            // between two values on every pass and the window stopped answering. Every row's height is exact here.
            VStack(alignment: .leading, spacing: 17) {
                if lane.older {
                    Button(lane.paging ? "Loading\u{2026}" : "Show earlier") {
                        followsEnd = false
                        anchor = viewport
                        Task {
                            let count = lane.transcript.items.count
                            await lane.history()
                            if lane.transcript.items.count == count { anchor = nil }
                        }
                    }
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                    .disabled(lane.paging)
                    .accessibilityIdentifier("lane.older")
                }
                ForEach(conversation.groups) { group in
                    ConversationTurn(group: group, lane: lane, folder: lane.folder,
                                     live: group.id == conversation.groups.last?.id && (lane.state == .running || lane.state == .waiting))
                }
            }
            // The chat's thread (`.thread`): 17 points between turns, the panel's own sides. A short conversation still
            // fills the visible height, from the top: the first offset is anchored at the bottom, and over content shorter
            // than the view that anchor left the content's clicks and accessibility at another offset than its drawing.
            .padding(.vertical, 2)
            .frame(maxWidth: .infinity, minHeight: viewport.visible, alignment: .topLeading)
            .background(NoBounce())
        }
        .scrollIndicators(.automatic)
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .scrollPosition($position)
        .onChange(of: lane.answerNonce) { _, _ in
            followsEnd = true
            Motion.perform(.chatScroll, motion) { position.scrollTo(edge: .bottom) }
        }
        .onScrollPhaseChange { _, phase in
            userScrolling = phase == .interacting || phase == .decelerating
            if userScrolling { followsEnd = viewport.remaining < 28 }
        }
        .onScrollGeometryChange(for: Viewport.self) { geometry in
            Viewport(height: geometry.contentSize.height,
                     offset: geometry.contentOffset.y + geometry.contentInsets.top,
                     remaining: geometry.contentSize.height - geometry.visibleRect.maxY,
                     visible: geometry.visibleRect.height)
        } action: { previous, next in
            viewport = next
            if userScrolling { followsEnd = next.remaining < 28 }
            let contentChanged = previous.height != next.height
            let uncovered = TimelineFollow.uncoveredByCard(contentChanged: contentChanged,
                                                            previousVisible: previous.visible,
                                                            nextVisible: next.visible,
                                                            remaining: next.remaining)
            if !lane.paging, let anchor, contentChanged {
                position.scrollTo(y: max(0, anchor.offset + next.height - anchor.height))
                self.anchor = nil
            } else if TimelineFollow.pinToEnd(followsEnd: followsEnd, userScrolling: userScrolling,
                                              contentChanged: contentChanged, uncovered: uncovered) {
                position.scrollTo(edge: .bottom)
            }
        }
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
}
