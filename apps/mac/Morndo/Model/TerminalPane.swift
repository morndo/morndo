import Foundation

/// What a terminal lane's box holds (the terminal slice): the terminal while its pane is attached; one line while it is
/// not attached yet; and, once the pane is gone (its shell ended or failed), the terminal's last screen with one line that
/// says so, and Reattach.
enum TerminalPane: Equatable {
    case connecting
    case live
    case ended(String)

    @MainActor init(lane: LaneModel) {
        if !lane.attached {
            self = .connecting
        } else if lane.ending {
            self = .ended(Self.endedWords(state: lane.state, exit: lane.session?.exit))
        } else {
            self = .live
        }
    }

    /// The box's one line of its own, if it says one.
    var line: String? {
        switch self {
        case .connecting: Self.connectingWords
        case .live: nil
        case .ended(let words): words
        }
    }

    static let connectingWords = "Connecting to the terminal\u{2026}"

    /// How the pane went: ended by itself, with a code that says it failed, stopped by a signal, or never ran.
    static func endedWords(state: SessionAPI.SessionState?, exit: SessionAPI.ExitInfo?) -> String {
        if state == .failed { return "The terminal could not run." }
        if let signal = exit?.signal, !signal.isEmpty { return "The terminal was stopped by \(signal)." }
        if let code = exit?.code, code != 0 { return "The terminal has ended with exit code \(code)." }
        return "The terminal has ended."
    }
}
