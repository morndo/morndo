#if DEBUG
import Foundation
import Observation

/// Debug builds only: a long conversation for the speed budgets (look round 07, MorndoUITests/ConversationSpeedTests).
///
/// - MORNDO_DEBUG_LONG_LANE=<turns>: every session lane's conversation starts with that many made-up turns before its own.
///   Each is a short message, then the agent's turn: its thinking, three tool calls (a read, a command with its output,
///   an edit with its diff) and an answer with a list and a code block.
/// - The Debug menu (with MORNDO_DEBUG_LONG_LANE or MORNDO_DEBUG_PERF set): "Stream a Long Answer" (Control-Option-Command-L)
///   streams an answer into the open lane, a piece every 30 ms, as the session's events would; "Sweep the Conversation"
///   (Control-Option-Command-W) scrolls the chat's conversation from its newest line to its oldest and back, a screen a
///   frame. Both are steps of `PerfProbe` ("stream", "sweep").
enum DebugConversation {
    static let turns: Int? = ProcessInfo.processInfo.environment["MORNDO_DEBUG_LONG_LANE"].flatMap(Int.init).flatMap { $0 > 0 ? $0 : nil }

    /// Whether the Debug menu is there.
    static var commands: Bool {
        let env = ProcessInfo.processInfo.environment
        return env["MORNDO_DEBUG_LONG_LANE"] != nil || env["MORNDO_DEBUG_PERF"] != nil
    }

    private static let days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]
    private static let fruit = ["plums", "pears", "quinces", "damsons", "apples", "greengages"]

    /// The made-up turns, oldest first.
    static func items(turns: Int) -> [SessionAPI.Item] {
        (1...turns).flatMap(turn)
    }

    private static func turn(_ n: Int) -> [SessionAPI.Item] {
        let day = days[n % days.count], crop = fruit[n % fruit.count], next = fruit[(n + 1) % fruit.count]
        let id = "debug-\(n)"
        let read = "\(id)-read", run = "\(id)-run", edit = "\(id)-edit"
        let old = "## \(day)\n- \(crop): 12 crates\n- \(next): 8 crates\n"
        let new = "## \(day)\n- \(crop): 14 crates\n- \(next): 8 crates\n- Late: 2 orders from the farm shop\n"
        let answer = """
        Turn \(n): the \(day) orders are counted. Two of them came late, so I moved them to the next round and wrote it down.

        - \(crop.capitalized): 14 crates, two more than last week.
        - \(next.capitalized): 8 crates, as planned.

        ```swift
        let crates = ["\(crop)": 14, "\(next)": 8]
        let late = orders.filter { $0.day == "\(day)" && $0.late }
        for order in late {
            order.moveToNextRound()
        }
        print("moved", late.count, "orders")
        ```
        """
        return [
            .user(.init(itemId: "\(id)-ask", text: "Turn \(n): count the \(crop) orders for \(day) and note the late ones.")),
            .thinking(.init(complete: true, itemId: "\(id)-think",
                            text: "The \(day) orders are in notes/orders.md. I will read them, run the check, and add the late ones.")),
            .toolUse(.init(input: .object(["file_path": .string("notes/orders.md")]), itemId: read, toolName: "Read", toolUseId: read)),
            .toolResult(.init(isError: false, itemId: "\(read)-result", text: old, toolUseId: read)),
            .toolUse(.init(input: .object(["command": .string("npm run check-orders -- --day \(day.lowercased())"),
                                           "description": .string("Check the orders")]),
                           itemId: run, toolName: "Bash", toolUseId: run)),
            .toolResult(.init(isError: false, itemId: "\(run)-result", text: "checked 22 orders\n2 late\nno errors", toolUseId: run)),
            .toolUse(.init(input: .object(["file_path": .string("notes/orders.md"), "old_string": .string(old), "new_string": .string(new)]),
                           itemId: edit, toolName: "Edit", toolUseId: edit)),
            .toolResult(.init(isError: false, itemId: "\(edit)-result", text: "The file notes/orders.md was updated.", toolUseId: edit)),
            .assistant(.init(complete: true, itemId: "\(id)-answer", text: answer)),
        ]
    }

    /// Streams a made-up answer into the lane, a piece every 30 ms, then ends the turn: the session's own events.
    @MainActor
    static func stream(into lane: LaneModel, pieces: Int = 200) async {
        guard lane.converses, lane.attached else { return }
        let id = "debug-stream-\(Int(Date().timeIntervalSince1970 * 1000))"
        let words = ["The", "crates", "for", "Thursday", "are", "packed,", "and", "the", "late", "orders", "go", "with", "the", "next", "round."]
        var text = ""
        let clock = ISO8601DateFormatter()
        clock.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        func now() -> SessionAPI.Timestamp { SessionAPI.Timestamp(rawValue: clock.string(from: Date())) }
        PerfProbe.begin(.stream)
        lane.apply(.state(.init(state: .running)), at: now())
        lane.apply(.itemStarted(.init(itemId: id, kind: .assistant)), at: now())
        let start = ContinuousClock.now
        for piece in 0..<pieces {
            var add = (text.isEmpty ? "" : " ") + words[piece % words.count]
            if piece % 30 == 29 { add += "\n\n" }
            text += add
            lane.apply(.itemDelta(.init(itemId: id, text: add)), at: now())
            try? await Task.sleep(until: start + .milliseconds(30 * (piece + 1)), clock: .continuous)
        }
        lane.apply(.itemCompleted(.init(item: .assistant(.init(complete: true, itemId: id, text: text)))), at: now())
        lane.apply(.state(.init(state: .idle)), at: now())
        PerfProbe.reached(.stream)
    }
}

/// The Debug menu's "Sweep the Conversation": the open lane's chat scrolls through all of its conversation once.
@MainActor @Observable
final class DebugSweep {
    static let shared = DebugSweep()
    private(set) var nonce = 0

    func start() {
        PerfProbe.begin(.sweepTop)
        PerfProbe.begin(.sweep)
        nonce += 1
    }
}
#endif
