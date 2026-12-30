import Foundation
import os

/// Creates a key per press and lets the active session know when a press got no answer.
final class ActionKeys: @unchecked Sendable {
    private let lock = NSLock()
    private var onUnreachable: (@MainActor @Sendable () -> Void)?

    // Commands can outlive a page or a hub switch.
    private let inFlight = OSAllocatedUnfairLock(initialState: 0)

    var hasCommandsInFlight: Bool { inFlight.withLock { $0 > 0 } }

    func beginCommand() { inFlight.withLock { $0 += 1 } }
    func endCommand() { inFlight.withLock { $0 -= 1 } }

    func fresh() -> String { UUID().uuidString }

    func observeUnreachable(_ observer: (@MainActor @Sendable () -> Void)?) {
        lock.withLock { onUnreachable = observer }
    }

    func reportUnreachable() async {
        let observer = lock.withLock { onUnreachable }
        await observer?()
    }
}
