import Foundation

enum LaneQueue {
    /// A person message sent into a turn that is already going, until Claude continues after it.
    static func showsNote(items: [LaneTranscript.Entry], state: SessionAPI.SessionState?) -> Bool {
        guard state == .running || state == .waiting else { return false }
        guard let sent = items.lastIndex(where: { $0.kind == .user && $0.by != nil }) else { return false }
        let earlier = items[..<sent].contains(where: isClaude)
        let later = items[(sent + 1)...].contains(where: isClaude)
        return earlier && !later
    }

    /// Claude's own lines. A notice, including a turn's closing line, does not count.
    private static func isClaude(_ entry: LaneTranscript.Entry) -> Bool {
        switch entry.kind {
        case .assistant, .thinking, .tool, .result: true
        case .user, .notice, .compaction: false
        }
    }
}
