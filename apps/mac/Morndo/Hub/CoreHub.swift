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
        // The core keeps the token in memory and sends it on every cockpit request and on both upgrades. One it refuses
        // to send (not a token's characters) leaves the client without: the hub then answers unauthorized.
        if let token = endpoint.token { try? client.setDeviceToken(token: token.secret) }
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
        try? CoreLaneRelay(client: client, receive: receive)
    }

    func exchangeSignIn(code: String, verifier: String, device: String, install: String) async throws -> DeviceToken {
        do {
            let answer = try await client.exchangeAppTokenForInstall(code: code, codeVerifier: verifier, deviceName: device, installId: install)
            return DeviceToken(answer.token())
        } catch let error as TokenExchangeError {
            switch error {
            case .Refused: throw SignInFailure.refused
            case .Unavailable: throw SignInFailure.unreachable
            case .InvalidResponse: throw SignInFailure.unreadable
            case .IdentityMismatch(let pinned, let presented): throw SignInFailure.identityMismatch(pinned: pinned, presented: presented)
            }
        }
    }

    func startStepUp(state: String) async throws -> URL {
        let page: String
        do {
            page = try await client.startAppStepUp(state: state)
        } catch {
            throw Self.failure(error)
        }
        guard let url = URL(string: page) else { throw HubFailure.stepUp(.refused) }
        return url
    }

    func signOut() async throws {
        do {
            try await client.signOutApp()
        } catch {
            throw Self.failure(error)
        }
    }

    func clearToken() { client.clearDeviceToken() }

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
        let bridge = FeedBridge(onSignal) { [weak client] in client?.feedAuthError() != nil }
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
        case .IdentityMismatch(let pinned, let presented):
            return .identityMismatch(pinned: pinned, presented: presented)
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
    /// Whether the feed stopped because the hub ended this Mac's session.
    private let ended: @Sendable () -> Bool

    init(_ onSignal: @escaping @Sendable (FeedSignal) -> Void, ended: @escaping @Sendable () -> Bool) {
        self.onSignal = onSignal
        self.ended = ended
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
        // The core stops for good after 401 or 4401 and says why: signed out, never a reconnect loop.
        case .offline: onSignal(ended() ? .signedOut : .state(.offline))
        }
    }
}
