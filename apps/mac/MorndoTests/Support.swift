// Test support: a scripted hub, the fixtures (made-up data captured from the cockpit stand-in), JSON helpers.

import Foundation
@testable import Morndo

enum Fixture {
    static func data(_ name: String) -> Data {
        let bundle = Bundle(for: MockHub.self)
        guard let url = bundle.url(forResource: name, withExtension: "json", subdirectory: "Fixtures") ?? bundle.url(forResource: name, withExtension: "json") else {
            fatalError("missing fixture \(name).json")
        }
        return try! Data(contentsOf: url)
    }

    static func decode<T: Decodable>(_ type: T.Type, _ name: String) -> T {
        try! JSONDecoder().decode(T.self, from: data(name))
    }

    static func json(_ name: String) -> [String: Any] {
        try! JSONSerialization.jsonObject(with: data(name)) as! [String: Any]
    }
}

/// A hub that plays what a test scripts: per path a queue of replies (the last repeats), a reply for every command,
/// and a way to push feed signals. It records every read and every command.
final class MockHub: Hub, @unchecked Sendable {
    private let lock = NSLock()
    private var replies: [String: [Result<Data, Error>]] = [:]
    private var actReplies: [Result<Data, Error>] = [.success(Fixture.data("result-approve-d2"))]
    private var listeners: [Int: @Sendable (FeedSignal) -> Void] = [:]
    private var nextListener = 0
    private(set) var reads: [String] = []
    private(set) var commands: [Data] = []
    private(set) var closed = false
    /// How long each read and each command takes, for tests about work in flight.
    var readDelay: Duration?
    var actDelay: Duration?
    private var inFlight: [String: Int] = [:]
    private(set) var maxInFlight: [String: Int] = [:]
    private(set) var sentKeys: [String] = []
    let actionKeys = ActionKeys()
    var retries: Bool { true }
    /// What the hub's clock reads against the device's; nil until set.
    var clockOffset: TimeInterval?

    init(_ paths: [String: String] = [:]) {
        for (path, fixture) in paths { replies[path] = [.success(Fixture.data(fixture))] }
    }

    /// The replies for a path, in order; after the last, it repeats.
    func reply(_ path: String, _ fixtures: String...) {
        lock.withLock { replies[path] = fixtures.map { .success(Fixture.data($0)) } }
    }

    func fail(_ path: String, _ error: Error) {
        lock.withLock { replies[path] = [.failure(error)] }
    }

    func replyToCommands(_ fixtures: String...) {
        lock.withLock { actReplies = fixtures.map { .success(Fixture.data($0)) } }
    }

    /// Replies to commands, in order, from JSON a test builds.
    func scriptCommands(_ bodies: [[String: Any]]) {
        let encoded = bodies.map { body in Result<Data, Error>.success(try! JSONSerialization.data(withJSONObject: body)) }
        lock.withLock { actReplies = encoded }
    }

    func bytes(_ path: String, _ data: Data) {
        lock.withLock { replies[path] = [.success(data)] }
    }

    func scriptGet(_ path: String, _ body: [String: Any]) {
        let data = try! JSONSerialization.data(withJSONObject: body)
        lock.withLock { replies[path] = [.success(data)] }
    }

    func failCommands(_ error: Error) {
        lock.withLock { actReplies = [.failure(error)] }
    }

    func get(_ path: String) async throws -> Data {
        let delay = lock.withLock { () -> Duration? in
            reads.append(path)
            inFlight[path, default: 0] += 1
            maxInFlight[path] = max(maxInFlight[path] ?? 0, inFlight[path] ?? 0)
            return readDelay
        }
        if let delay { try? await Task.sleep(for: delay) }
        return try lock.withLock {
            inFlight[path, default: 1] -= 1
            guard var queue = replies[path], let first = queue.first else { throw HubFailure.http(status: 404, problem: nil) }
            if queue.count > 1 { queue.removeFirst(); replies[path] = queue }
            return try first.get()
        }
    }

    /// A command with the idempotency key its action carries.
    func act(_ command: Data, key: String) async throws -> Data {
        let delay = lock.withLock { () -> Duration? in
            commands.append(command)
            sentKeys.append(key)
            return actDelay
        }
        if let delay { try? await Task.sleep(for: delay) }
        return try lock.withLock {
            let first = actReplies[0]
            if actReplies.count > 1 { actReplies.removeFirst() }
            return try first.get()
        }
    }

    /// A reply for a path made from a fixture's JSON with a change applied.
    func reply(_ path: String, fixture: String, change: (inout [String: Any]) -> Void) {
        var object = Fixture.json(fixture)
        change(&object)
        let data = try! JSONSerialization.data(withJSONObject: object)
        lock.withLock { replies[path] = [.success(data)] }
    }

    func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription {
        let id = lock.withLock { () -> Int in
            nextListener += 1
            listeners[nextListener] = onSignal
            return nextListener
        }
        return MockSubscription { [weak self] in self?.lock.withLock { self?.listeners[id] = nil } }
    }

    func close() { lock.withLock { closed = true } }

    /// The relay a lane opens on this hub, when a test plays one; it also keeps the lane's receiver.
    nonisolated(unsafe) var laneRelay: (any LaneRelay)?
    nonisolated(unsafe) private(set) var laneReceiver: (@MainActor @Sendable (LaneSignal) -> Void)?

    func openLaneRelay(_ receive: @escaping @MainActor @Sendable (LaneSignal) -> Void) -> (any LaneRelay)? {
        laneReceiver = receive
        return laneRelay
    }

    func emit(_ signal: FeedSignal) {
        let current = lock.withLock { Array(listeners.values) }
        for listener in current { listener(signal) }
    }

    var listenerCount: Int { lock.withLock { listeners.count } }

    /// The commands sent so far, as JSON objects.
    var sent: [[String: Any]] {
        lock.withLock { commands.map { try! JSONSerialization.jsonObject(with: $0) as! [String: Any] } }
    }
}

final class MockSubscription: FeedSubscription, @unchecked Sendable {
    private let onCancel: @Sendable () -> Void
    init(_ onCancel: @escaping @Sendable () -> Void) { self.onCancel = onCancel }
    func cancel() { onCancel() }
}

/// The paths the app reads, as the hub serves them.
enum Path {
    static let sidebar = "/sidebar"
    static let brief = "/brief"
    static let decisions = "/decisions"
    static let skills = "/skills"
    static let models = "/models"
    static let workspace = "/workspace"
    static func decision(_ id: String) -> String { "/decisions/\(id)" }
    static func thread(_ id: String) -> String { "/threads/\(id)" }
}

extension MockHub {
    /// A hub that serves the go-to-market fixtures for every view the shell reads.
    static func gtm() -> MockHub {
        let hub = MockHub([
            Path.sidebar: "sidebar", Path.brief: "brief", Path.decisions: "decisions", Path.skills: "skills",
            Path.models: "models", Path.workspace: "workspace", Path.decision("d1"): "decision-d1",
            Path.thread("general"): "thread-general", Path.thread("decision:d1"): "thread-decision-d1",
        ])
        return hub
    }
}
