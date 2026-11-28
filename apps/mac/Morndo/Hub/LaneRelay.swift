import Foundation
import MorndoCore

enum LaneSignal: Sendable {
    case state(HubConnection)
    case snapshot(String, SessionAPI.SessionSnapshot)
    case event(SessionAPI.EventEnvelope)
    case removed(sessionID: String, reason: String)
    case unreadable
}

protocol LaneRelay: Sendable {
    func call(_ method: String, params: Data) async throws -> Data
    func close()
}

extension LaneRelay {
    func call(_ method: String, _ params: some Encodable & Sendable) async throws -> Data {
        try await call(method, params: JSONEncoder().encode(params))
    }
}

struct CoreLaneRelay: LaneRelay {
    private let relay: SessionRelay

    init(endpoint: HubEndpoint, receive: @escaping @MainActor @Sendable (LaneSignal) -> Void) throws {
        relay = try SessionRelay(baseUrl: endpoint.url.absoluteString, viewer: endpoint.viewer, listener: Bridge(receive))
    }

    func call(_ method: String, params: Data) async throws -> Data {
        try await relay.call(method: method, params: params)
    }

    func close() { relay.close() }

    private final class Bridge: SessionRelayListener {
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
            case .offline: deliver(.state(.offline))
            }
        }
    }
}
