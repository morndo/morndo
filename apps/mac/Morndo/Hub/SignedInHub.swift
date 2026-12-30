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
    /// The hub did not prove the identity key this Mac pinned (S8a, H52): the pinned fingerprint and what it showed. The
    /// window stops, keeps the token and sends nothing more.
    var identityChanged: @MainActor @Sendable (_ pinned: String, _ presented: String) -> Void = { _, _ in }
    var commandActivity = ActionKeys()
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
        events.commandActivity.beginCommand()
        defer { events.commandActivity.endCommand() }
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
            if case .identityChanged(let pinned, let presented) = signal { Task { @MainActor in events.identityChanged(pinned, presented) } }
            onSignal(signal)
        }
    }

    func openLaneRelay(_ receive: @escaping @MainActor @Sendable (LaneSignal) -> Void) -> (any LaneRelay)? {
        let events = events
        return base.openLaneRelay { signal in
            if case .signedOut = signal { events.signedOut() }
            if case .identityChanged(let pinned, let presented) = signal { events.identityChanged(pinned, presented) }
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

    func proveIdentity(pin: HubPin?) async throws -> HubPin { try await base.proveIdentity(pin: pin) }

    var hubPin: HubPin? { base.hubPin }

    func startSheet(challenge: String, state: String, device: String, install: String) async throws -> URL {
        try await base.startSheet(challenge: challenge, state: state, device: device, install: install)
    }

    func startStepUp(state: String) async throws -> URL { try await watched { try await self.base.startStepUp(state: state) } }

    /// The person's own sign-out: an `unauthorized` answer means the session had ended already, not that the hub ended it.
    func signOut() async throws { try await base.signOut() }

    func clearToken() { base.clearToken() }

    private func watched<T>(_ work: () async throws -> T) async throws -> T {
        do {
            return try await work()
        } catch let failure as HubFailure where failure.isSignedOut {
            await events.signedOut()
            throw failure
        } catch let failure as HubFailure {
            if case .identityMismatch(let pinned, let presented) = failure { await events.identityChanged(pinned, presented) }
            throw failure
        }
    }
}

/// A lane's relay as this Mac is signed in: an ended session signs out, and a call the person made that the hub wants a
/// fresh passkey for is made once more after the step-up (the hub refused it before it reached the session). A call the
/// person did not make (the terminal's size, an attach, a page of history) never opens the sheet: its refusal goes to the
/// lane, which says it waits and offers the check on a button.
struct SignedInLaneRelay: LaneRelay {
    let base: any LaneRelay
    let events: HubAuthEvents

    /// What the person sends or answers or types: the only calls that ask for the passkey on their own.
    static let personMade: Set<String> = [
        "session.send", "session.input", "session.interrupt", "session.answer", "session.setModel", "session.setPermissionMode",
    ]

    /// `byPerson` is false for what the terminal sent by itself on `session.input` (its answers and focus reports).
    func call(_ method: String, params: Data, key: String?, byPerson: Bool) async throws -> Data {
        try await withStepUp(method, byPerson: byPerson) {
            try await base.call(method, params: params, key: key, byPerson: byPerson)
        }
    }

    func sendNewMessage(_ params: SessionAPI.SendParams, key: String) async throws -> Data {
        try await withStepUp("session.send", byPerson: true) {
            try await base.sendNewMessage(params, key: key)
        }
    }

    private func withStepUp(_ method: String, byPerson: Bool, _ work: () async throws -> Data) async throws -> Data {
        let acting = byPerson && Self.personMade.contains(method)
        if acting { events.commandActivity.beginCommand() }
        defer { if acting { events.commandActivity.endCommand() } }
        do {
            return try await watched(work)
        } catch SessionRelayError.StepUpRequired where acting {
            try await events.stepUp()
            return try await watched(work)
        }
    }

    func confirmStepUp() async throws { try await events.stepUp() }

    private func watched(_ work: () async throws -> Data) async throws -> Data {
        do {
            return try await work()
        } catch let error as SessionRelayError {
            if case .Unauthorized = error { await events.signedOut() }
            if case .SessionEnded = error { await events.signedOut() }
            if case .IdentityMismatch(let pinned, let presented) = error { await events.identityChanged(pinned, presented) }
            throw error
        }
    }

    func close() { base.close() }
}
