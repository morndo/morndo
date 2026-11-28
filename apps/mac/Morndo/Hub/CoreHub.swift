// The hub as the Rust core serves it (crates/morndo-core, through UniFFI).

import Foundation
import MorndoCore

final class CoreHub: Hub, @unchecked Sendable {
    private let client: HubClient
    private let endpoint: HubEndpoint

    init(endpoint: HubEndpoint) throws {
        self.endpoint = endpoint
        do {
            client = try HubClient(baseUrl: endpoint.url.absoluteString, viewer: endpoint.viewer)
        } catch {
            throw HubFailure.unreachable("\(endpoint.url.absoluteString) is not a hub address")
        }
    }

    /// The factory the app uses; a bad address gives a hub that says so.
    static func make(_ endpoint: HubEndpoint) -> any Hub {
        (try? CoreHub(endpoint: endpoint)) ?? OfflineHub()
    }

    func get(_ path: String) async throws -> Data {
        do {
            return try await client.get(path: "/api/cockpit" + path)
        } catch {
            throw Self.failure(error)
        }
    }

    func checkLink(_ path: String) async throws {
        do {
            _ = try await client.getWithTimeout(path: "/api/cockpit" + path, timeoutMillis: 4_000)
        } catch {
            throw Self.failure(error)
        }
    }

    func getLane(_ id: Cockpit.LaneId) async throws -> Data {
        do {
            return try await client.getWithTimeout(path: "/api/cockpit/lanes/\(id)", timeoutMillis: 4_000)
        } catch {
            throw Self.failure(error)
        }
    }

    func openLaneRelay(_ receive: @escaping @MainActor @Sendable (LaneSignal) -> Void) -> (any LaneRelay)? {
        try? CoreLaneRelay(endpoint: endpoint, receive: receive)
    }

    var feedUpgradeStatus: Int? { client.feedUpgradeStatus().map(Int.init) }

    let actionKeys = ActionKeys()

    func act(_ command: Data, key: String) async throws -> Data {
        do {
            return try await client.actKeyed(commandJson: command, idempotencyKey: key)
        } catch {
            throw Self.failure(error)
        }
    }

    func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription {
        let bridge = FeedBridge(onSignal)
        client.subscribe(listener: bridge)
        return CoreSubscription(client: client)
    }

    func close() {
        client.close()
    }

    var clockOffset: TimeInterval? {
        client.clockOffsetMillis().map { Double($0) / 1000 }
    }

    private static func failure(_ error: any Error) -> HubFailure {
        guard let error = error as? MorndoCore.HubError else { return .unreachable("\(error)") }
        switch error {
        case .Http(let status, let problem):
            return .http(status: Int(status), problem: try? JSONDecoder().decode(Cockpit.ApiError.self, from: problem))
        case .Network(let message):
            return .unreachable(message)
        case .InvalidUrl(let message):
            return .unreachable(message)
        }
    }
}

private struct CoreSubscription: FeedSubscription {
    let client: HubClient
    func cancel() { client.close() }
}

/// Turns what the core's listener hears into the app's signals.
private final class FeedBridge: FeedListener, @unchecked Sendable {
    private let onSignal: @Sendable (FeedSignal) -> Void

    init(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) {
        self.onSignal = onSignal
    }

    func onFrame(frame: Data) {
        if let decoded = try? JSONDecoder().decode(Cockpit.FeedFrame.self, from: frame) {
            onSignal(.frame(decoded))
        } else {
            onSignal(.unreadable)
        }
    }

    func onState(state: ConnectionState) {
        switch state {
        case .connected: onSignal(.state(.connected))
        case .reconnecting: onSignal(.state(.reconnecting))
        case .offline: onSignal(.state(.offline))
        }
    }
}
