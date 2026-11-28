import Foundation

/// Creates a key per press and lets the active session know when a press got no answer.
final class ActionKeys: @unchecked Sendable {
    private let lock = NSLock()
    private var onUnreachable: (@MainActor @Sendable () -> Void)?

    func fresh() -> String { UUID().uuidString }

    func observeUnreachable(_ observer: (@MainActor @Sendable () -> Void)?) {
        lock.withLock { onUnreachable = observer }
    }

    func reportUnreachable() async {
        let observer = lock.withLock { onUnreachable }
        await observer?()
    }
}
