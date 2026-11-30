import Foundation
import MorndoCore

enum LaneSignal: Sendable {
    case state(HubConnection)
    case snapshot(String, SessionAPI.SessionSnapshot)
    case event(SessionAPI.EventEnvelope)
    case removed(sessionID: String, reason: String)
    case unreadable
    /// The hub ended this Mac's session: the relay was refused `unauthorized`, or closed 4401. It does not reconnect.
    case signedOut
}

protocol LaneRelay: Sendable {
    func call(_ method: String, params: Data) async throws -> Data
    /// A call with whether the person made it: one the terminal made by itself (its answer to a query, a focus report)
    /// never opens the passkey sheet.
    func call(_ method: String, params: Data, byPerson: Bool) async throws -> Data
    /// The passkey check through the system sheet, which a lane that waits for one asks for when the person presses its
    /// button. Throws `HubFailure.stepUp` when it did not happen.
    func confirmStepUp() async throws
    func close()
}

extension LaneRelay {
    func confirmStepUp() async throws { throw HubFailure.stepUp(.failed) }

    func call(_ method: String, params: Data, byPerson: Bool) async throws -> Data { try await call(method, params: params) }
}

extension LaneRelay {
    func call(_ method: String, _ params: some Encodable & Sendable) async throws -> Data {
        try await call(method, params: JSONEncoder().encode(params))
    }

    func call(_ method: String, _ params: some Encodable & Sendable, byPerson: Bool) async throws -> Data {
        try await call(method, params: JSONEncoder().encode(params), byPerson: byPerson)
    }
}

struct CoreLaneRelay: LaneRelay {
    private let relay: SessionRelay

    /// The relay of the hub `client` reaches, with its device token on the upgrade.
    init(client: HubClient, receive: @escaping @MainActor @Sendable (LaneSignal) -> Void) throws {
        let bridge = Bridge(receive)
        relay = try client.openSessionRelay(listener: bridge)
        bridge.relay = relay
    }

    func call(_ method: String, params: Data) async throws -> Data {
        try await relay.call(method: method, params: params)
    }

    func close() { relay.close() }

    // Its one mutable part, the relay it watches, is behind the lock.
    private final class Bridge: SessionRelayListener, @unchecked Sendable {
        private struct Notice: Decodable {
            let method: String
        }

        private struct Envelope<Params: Decodable>: Decodable {
            let params: Params
        }

        private struct Unsubscribed: Decodable {
            let sessionId: String
            let reason: String
        }

        private let receive: @MainActor @Sendable (LaneSignal) -> Void
        /// The relay this bridge listens to, to read why it went offline.
        private let lock = NSLock()
        private weak var watched: SessionRelay?
        var relay: SessionRelay? {
            get { lock.withLock { watched } }
            set { lock.withLock { watched = newValue } }
        }

        init(_ receive: @escaping @MainActor @Sendable (LaneSignal) -> Void) { self.receive = receive }

        private func deliver(_ signal: LaneSignal) {
            // The core's delivery thread waits for each update so its bounded queue retains ordering and backpressure.
            let handled = DispatchSemaphore(value: 0)
            Task { @MainActor in
                receive(signal)
                handled.signal()
            }
            handled.wait()
        }

        func onNotification(frame: Data) {
            let decoder = JSONDecoder()
            switch (try? decoder.decode(Notice.self, from: frame))?.method {
            case "session.event":
                if let event = try? decoder.decode(Envelope<SessionAPI.EventEnvelope>.self, from: frame) {
                    deliver(.event(event.params))
                } else { deliver(.unreadable) }
            case "session.unsubscribed":
                if let notice = try? decoder.decode(Envelope<Unsubscribed>.self, from: frame) {
                    deliver(.removed(sessionID: notice.params.sessionId, reason: notice.params.reason))
                }
            default: break
            }
        }

        func onReset(sessionId: String, resultJson: Data) {
            if let snapshot = (try? JSONDecoder().decode(SessionAPI.SubscribeResult.self, from: resultJson))?.snapshot {
                deliver(.snapshot(sessionId, snapshot))
            } else { deliver(.unreadable) }
        }

        func onState(state: ConnectionState) {
            switch state {
            case .connected: deliver(.state(.connected))
            case .reconnecting: deliver(.state(.reconnecting))
            case .offline:
                deliver(.state(.offline))
                // Offline for good when the hub ended the session: the core does not reconnect after 401 or 4401.
                if relay?.authError() != nil { deliver(.signedOut) }
            }
        }
    }
}
