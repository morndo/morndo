import SwiftUI

/// A terminal lane's page (the terminal slice): the lane's header where a coding-agent lane's page has it (the same
/// column, sides and top, and the narrow page's rules), then the terminal in that column down to the page's foot, as the
/// mock-up's log box sits in a page.
struct TerminalLanePage: View {
    let lane: LaneModel
    let topic: String?
    let closeLane: () -> Void
    @State private var width: CGFloat = 0

    var body: some View {
        let metrics = OverviewMetrics(width: width)
        VStack(alignment: .leading, spacing: 28) {
            LaneHeader(lane: lane, topic: topic, narrow: metrics.narrow, closeLane: closeLane)
            TerminalBox(lane: lane)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .padding(.horizontal, metrics.sides).padding(.top, metrics.top).padding(.bottom, metrics.bottom)
        .frame(maxWidth: OverviewMetrics.column + 2 * metrics.sides, maxHeight: .infinity, alignment: .topLeading)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }
}

/// The terminal as the mock-up's log box (`.logbox`): the page's deepest background, a 1-point line border, the medium
/// radius, the text inset 12 by 14, all in the workspace's terminal colours. While its pane is not attached yet it says so
/// in one line; once the pane is gone it keeps the last screen and says so in one line, with Reattach. Scrolled up, a
/// "Jump to bottom" button as the chat's; the bell lights the border; holding the keyboard, the design's focus ring.
struct TerminalBox: View {
    let lane: LaneModel
    @State private var status = TerminalStatus()

    var body: some View {
        let colors = TerminalColors(theme: ThemeState.shared.colors)
        let shape = RoundedRectangle(cornerRadius: TerminalMetrics.radius)
        let pane = TerminalPane(lane: lane)
        VStack(spacing: 0) {
            if pane == .connecting {
                note(TerminalPane.connectingWords)
                    .padding(.horizontal, TerminalMetrics.insetX).padding(.vertical, TerminalMetrics.insetY)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            } else {
                LaneTerminal(lane: lane, colors: colors, status: status)
                    .padding(.horizontal, TerminalMetrics.insetX).padding(.vertical, TerminalMetrics.insetY)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .overlay(alignment: .bottom) {
                        if status.scrolledUp {
                            JumpButton(title: "Jump to bottom", id: "lane.terminal.jump") { status.jumpToBottom() }
                        }
                    }
                if case .ended(let words) = pane {
                    ended(words, line: colors.border)
                }
            }
        }
        .background(shape.fill(Color(colors.background)))
        .overlay(shape.strokeBorder(Color(colors.border), lineWidth: TerminalMetrics.border))
        .motionBell(status.bells, in: shape, color: Color(colors.bell))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("lane.terminal.box")
        .overlay {
            // The design's focus ring (`:focus-visible`): 2 points of the text colour, 2 points out from the box. It is
            // drawn outside the box's element, so the box's frame is the box's.
            if status.focused {
                shape.inset(by: -4).strokeBorder(Palette.text, lineWidth: 2)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
        }
    }

    /// The box's one line of its own, in the log box's quiet grey.
    private func note(_ words: String) -> some View {
        Text(words)
            .font(Fonts.mono(TerminalMetrics.size)).foregroundStyle(Palette.muted)
            .lineLimit(1)
            .accessibilityIdentifier("lane.terminal.note")
    }

    /// Under the last screen of a pane that is gone: what happened, and Reattach.
    private func ended(_ words: String, line: RGBA) -> some View {
        HStack(spacing: 12) {
            note(words)
            Spacer(minLength: 8)
            Button(lane.lifecyclePending ? "Reattaching\u{2026}" : "Reattach") { Task { await Self.reattach(lane) } }
                .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                .disabled(lane.lifecyclePending || lane.isOffline)
                .help("Start the lane's shell again and attach to it")
                .accessibilityIdentifier("lane.terminal.reattach")
        }
        .padding(.horizontal, TerminalMetrics.insetX).padding(.vertical, 8)
        .overlay(alignment: .top) { Rectangle().fill(Color(line)).frame(height: TerminalMetrics.border) }
    }

    /// Reattach: the lane starts its pane again (the hub's Restart), in the same session and folder.
    static func reattach(_ lane: LaneModel) async {
        await lane.changeLife("restart")
    }
}

/// What a lane's terminal box shows of its terminal: Jump to bottom while the person has scrolled up, the bell's flash,
/// and the focus ring while the terminal holds the keyboard. The terminal's delegate (`LaneTerminal.Coordinator`) and
/// view tell it.
@MainActor @Observable
final class TerminalStatus {
    private(set) var scrolledUp = false
    private(set) var bells = 0
    private(set) var focused = false
    /// The terminal this is the box of.
    @ObservationIgnored weak var screen: LaneTerminal.ScreenView?

    /// Back to the newest line; the button goes.
    func jumpToBottom() {
        screen?.scroll(toPosition: 1)
        if scrolledUp { scrolledUp = false }
    }

    /// Where the terminal is scrolled: up from the bottom only while it has scroll-back.
    func noteScroll(canScroll: Bool, position: Double) {
        let up = canScroll && position < 1
        if scrolledUp != up { scrolledUp = up }
    }

    /// The screen drawn afresh from the pane's snapshot: at its bottom.
    func noteReset() {
        if scrolledUp { scrolledUp = false }
    }

    func ring() { bells += 1 }

    func noteFocus(_ focused: Bool) {
        if self.focused != focused { self.focused = focused }
    }
}
