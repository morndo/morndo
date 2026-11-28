import Foundation

/// The idempotency keys of a hub's actions. A key belongs to an action, not to a request: while the hub has not answered
/// an action (it could not be reached, or timed out), the same command sent again is the same action and carries the
/// same key, so the hub runs it once; once the hub has answered, the next press is a new action with a new key.
final class ActionKeys: @unchecked Sendable {
    private let lock = NSLock()
    private var pending: [Data: String] = [:]

    func key(for command: Data) -> String {
        lock.withLock {
            if let existing = pending[command] { return existing }
            let fresh = UUID().uuidString
            pending[command] = fresh
            return fresh
        }
    }

    func finish(_ command: Data) {
        lock.withLock { pending[command] = nil }
    }
}
