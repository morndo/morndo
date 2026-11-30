// The hub as this Mac is signed in to it (sign-in part B, H3.6-H3.8). Every request the window makes goes through here:
// a 401 `unauthorized` from any of them, and a socket closed 4401, sign the Mac out of that hub; a command (or a relay
// call that acts) refused `step_up_required` gets the person's fresh passkey and is sent once more, with its own key.

import Foundation
import MorndoCore

/// What a hub tells the window about this Mac's sign-in. Bound to one session of the window: a hub it has let go says
/// nothing any more.
struct HubAuthEvents: Sendable {
    /// The hub said this Mac is signed out of it.
    let signedOut: @MainActor @Sendable () -> Void
    /// The hub wants a fresh passkey: the step-up through the sheet. Throws when it did not happen (`HubFailure.stepUp`).
    let stepUp: @MainActor @Sendable () async throws -> Void
}

final class SignedInHub: Hub, @unchecked Sendable {
    let base: any Hub
    private let events: HubAuthEvents

    init(base: any Hub, events: HubAuthEvents) {
        self.base = base
        self.events = events
    }

    func get(_ path: String) async throws -> Data { try await watched { try await self.base.get(path) } }

    func checkLink(_ path: String) async throws { try await watched { try await self.base.checkLink(path) } }

    func getLane(_ id: Cockpit.LaneId) async throws -> Data { try await watched { try await self.base.getLane(id) } }

    func act(_ command: Data, key: String) async throws -> Data {
        do {
            return try await watched { try await self.base.act(command, key: key) }
        } catch let failure as HubFailure where failure.needsStepUp {
            try await events.stepUp()
            // Once, with the command's own idempotency key: the hub did not run the refused one.
            return try await watched { try await self.base.act(command, key: key) }
        }
    }

    func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription {
        let events = events
        return base.subscribe { signal in
            if case .signedOut = signal { Task { @MainActor in events.signedOut() } }
            onSignal(signal)
        }
    }

    func openLaneRelay(_ receive: @escaping @MainActor @Sendable (LaneSignal) -> Void) -> (any LaneRelay)? {
        let events = events
        return base.openLaneRelay { signal in
            if case .signedOut = signal { events.signedOut() }
            receive(signal)
        }.map { SignedInLaneRelay(base: $0, events: events) }
    }

    func close() { base.close() }
    var clockOffset: TimeInterval? { base.clockOffset }
    var feedUpgradeStatus: Int? { base.feedUpgradeStatus }
    var actionKeys: ActionKeys { base.actionKeys }
    var retries: Bool { base.retries }

    func exchangeSignIn(code: String, verifier: String, device: String, install: String) async throws -> DeviceToken {
        try await base.exchangeSignIn(code: code, verifier: verifier, device: device, install: install)
    }

    func startStepUp(state: String) async throws -> URL { try await watched { try await self.base.startStepUp(state: state) } }

    /// The person's own sign-out: an `unauthorized` answer means the session had ended already, not that the hub ended it.
    func signOut() async throws { try await base.signOut() }

    private func watched<T>(_ work: () async throws -> T) async throws -> T {
        do {
            return try await work()
        } catch let failure as HubFailure where failure.isSignedOut {
            await events.signedOut()
            throw failure
        }
    }
}

/// A lane's relay as this Mac is signed in: an ended session signs out, and a call the hub wants a fresh passkey for is
/// made once more after the step-up (the hub refused it before it reached the session).
struct SignedInLaneRelay: LaneRelay {
    let base: any LaneRelay
    let events: HubAuthEvents

    func call(_ method: String, params: Data) async throws -> Data {
        do {
            return try await watched { try await base.call(method, params: params) }
        } catch SessionRelayError.StepUpRequired {
            try await events.stepUp()
            return try await watched { try await base.call(method, params: params) }
        }
    }

    func close() { base.close() }

    private func watched(_ work: () async throws -> Data) async throws -> Data {
        do {
            return try await work()
        } catch let error as SessionRelayError {
            if case .Unauthorized = error { await events.signedOut() }
            if case .SessionEnded = error { await events.signedOut() }
            throw error
        }
    }
}
