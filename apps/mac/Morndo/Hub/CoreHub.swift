// The hub as the Rust core serves it (crates/morndo-core, through UniFFI).

import Foundation
import MorndoCore

final class CoreHub: Hub, @unchecked Sendable {
    private let client: HubClient
    private let endpoint: HubEndpoint
    /// Why a pin this Mac kept is not usable (it does not check as the hub's own signature, fingerprint and origin): every
    /// call fails with it before anything is sent, so the token never goes to a hub this Mac cannot check.
    private let pinProblem: HubFailure?

    init(endpoint: HubEndpoint) throws {
        self.endpoint = endpoint
        do {
            client = try HubClient(baseUrl: endpoint.url.absoluteString, viewer: endpoint.viewer)
        } catch {
            throw HubFailure.unreachable("\(endpoint.url.absoluteString) is not a hub address")
        }
        // The pin goes in first: the core checks the hub against it before the first request that carries the token.
        var problem: HubFailure?
        if let pin = endpoint.pin {
            do {
                try client.setHubPin(pin: pin)
            } catch {
                problem = Self.failure(error)
            }
        }
        pinProblem = problem
        // The core keeps the token in memory and sends it on every cockpit request and on both upgrades. One it refuses
        // to send (not a token's characters) leaves the client without: the hub then answers unauthorized.
        if problem == nil, let token = endpoint.token { try? client.setDeviceToken(token: token.secret) }
    }

    /// The factory the app uses; a bad address gives a hub that says so.
    static func make(_ endpoint: HubEndpoint) -> any Hub {
        (try? CoreHub(endpoint: endpoint)) ?? OfflineHub()
    }

    func get(_ path: String) async throws -> Data {
        do {
            try gate()
            return try await client.get(path: "/api/cockpit" + path)
        } catch {
            throw Self.failure(error)
        }
    }

    func checkLink(_ path: String) async throws {
        do {
            try gate()
            _ = try await client.getWithTimeout(path: "/api/cockpit" + path, timeoutMillis: 4_000)
        } catch {
            throw Self.failure(error)
        }
    }

    func getLane(_ id: Cockpit.LaneId) async throws -> Data {
        do {
            try gate()
            return try await client.getWithTimeout(path: "/api/cockpit/lanes/\(id)", timeoutMillis: 4_000)
        } catch {
            throw Self.failure(error)
        }
    }

    func openLaneRelay(_ receive: @escaping @MainActor @Sendable (LaneSignal) -> Void) -> (any LaneRelay)? {
        guard pinProblem == nil else { return nil }
        return try? CoreLaneRelay(client: client, receive: receive)
    }

    func exchangeSignIn(code: String, verifier: String, device: String, install: String) async throws -> DeviceToken {
        do {
            try gate()
            let answer = try await client.exchangeAppTokenForInstall(code: code, codeVerifier: verifier, deviceName: device, installId: install)
            return DeviceToken(answer.token())
        } catch let failure as HubFailure {
            if case .identityMismatch(let pinned, let presented) = failure { throw SignInFailure.identityMismatch(pinned: pinned, presented: presented) }
            throw SignInFailure.unreachable
        } catch let error as TokenExchangeError {
            switch error {
            case .Refused: throw SignInFailure.refused
            case .Unavailable: throw SignInFailure.unreachable
            case .InvalidResponse: throw SignInFailure.unreadable
            case .IdentityMismatch(let pinned, let presented): throw SignInFailure.identityMismatch(pinned: pinned, presented: presented)
            }
        }
    }

    func proveIdentity(pin: HubPin?) async throws -> HubPin {
        do {
            try gate()
            if let pin { try client.setHubPin(pin: pin) }
            return try await client.checkHubIdentity()
        } catch {
            throw Self.signIn(error)
        }
    }

    var hubPin: HubPin? { client.hubPin() }

    func startSheet(challenge: String, state: String, device: String, install: String) async throws -> URL {
        let page: SheetPage
        do {
            try gate()
            page = try await client.startSheet(codeChallenge: challenge, state: state, deviceName: device, installId: install.isEmpty ? nil : install)
        } catch {
            throw Self.signIn(error)
        }
        guard let url = URL(string: page.url) else { throw SignInFailure.offOrigin }
        return url
    }

    func startLink(device: String, install: String) async throws -> any LinkAttempt {
        // No gate: the core starts, collects and cancels a link over the platform's TLS check alone, so a pin this Mac cannot
        // check (the very thing a sign-in with a phone recovers from) does not block it.
        do {
            return CoreLink(try await client.startLink(deviceName: device, installId: install.isEmpty ? nil : install))
        } catch {
            throw Self.linkStart(error)
        }
    }

    func startStepUp(state: String) async throws -> URL {
        let page: String
        do {
            try gate()
            page = try await client.startAppStepUp(state: state)
        } catch {
            throw Self.failure(error)
        }
        guard let url = URL(string: page) else { throw HubFailure.stepUp(.refused) }
        return url
    }

    func signOut() async throws {
        do {
            try gate()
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
            try gate()
            return try await client.actKeyed(commandJson: command, idempotencyKey: key)
        } catch {
            throw Self.failure(error)
        }
    }

    func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription {
        if case .identityMismatch(let pinned, let presented)? = pinProblem {
            // From a thread of its own, as the core delivers: the listener waits for the window, which called this.
            DispatchQueue.global().async { onSignal(.identityChanged(pinned: pinned, presented: presented)) }
            return NoSubscription()
        }
        let bridge = FeedBridge(onSignal) { [weak client] in client?.feedAuthError() }
        client.subscribe(listener: bridge)
        return CoreSubscription(client: client)
    }

    func close() {
        client.close()
    }

    var clockOffset: TimeInterval? {
        client.clockOffsetMillis().map { Double($0) / 1000 }
    }

    /// Fails with the pin's own problem before anything is sent.
    private func gate() throws {
        if let pinProblem { throw pinProblem }
    }

    /// What stopped a sign-in's identity check or registration, for the model's line. A refusal of the registration (the
    /// device cap, a bad request) is the hub saying no; a page off the hub's origin is not opened.
    static func signIn(_ error: any Error) -> SignInFailure {
        if let failure = error as? HubFailure {
            if case .identityMismatch(let pinned, let presented) = failure { return .identityMismatch(pinned: pinned, presented: presented) }
            return .unreachable
        }
        guard let error = error as? MorndoCore.HubError else { return .unreachable }
        switch error {
        case .IdentityMismatch(let pinned, let presented): return .identityMismatch(pinned: pinned, presented: presented)
        case .Http(let status, _): return [400, 403, 409].contains(Int(status)) ? .refused : .unreachable
        case .InvalidUrl: return .offOrigin
        case .Network: return .unreachable
        }
    }

    /// What stopped a link's start: the hub's own refusals in their own words (three waiting already, too many tries), else as a
    /// registration's.
    static func linkStart(_ error: any Error) -> SignInFailure {
        if let error = error as? MorndoCore.HubError, case .Http(let status, _) = error {
            if status == 409 { return .linkFull }
            if status == 429 { return .tooManyTries }
        }
        return signIn(error)
    }

    /// How the core's link errors read to the model.
    static func linkFailure(_ error: LinkError) -> LinkFailure {
        switch error {
        case .Denied: .denied
        case .Expired: .expired
        case .Cancelled: .cancelled
        case .Collected: .collected
        case .NotVouched: .notVouched
        case .IdentityMismatch(let pinned, let presented): .identityMismatch(pinned: pinned, presented: presented)
        case .Unavailable: .unavailable
        }
    }

    /// A call's failure as the model reads it. A pin problem the gate found is already an identity stop and stays one, from every call.
    static func failure(_ error: any Error) -> HubFailure {
        if let failure = error as? HubFailure { return failure }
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

/// A link sign-in the core runs: it polls on its own runtime, and dropping or cancelling it ends the request on the hub.
private final class CoreLink: LinkAttempt, @unchecked Sendable {
    private let link: LinkSignIn

    init(_ link: LinkSignIn) { self.link = link }

    var code: String { link.code() }
    var qrURL: String { link.qrUrl() }
    var expiresAt: String { link.expiresAt() }

    func collect(pollEvery: Duration) async throws -> LinkApproval {
        let parts = pollEvery.components
        let millis = max(100, UInt64(max(0, parts.seconds)) * 1000 + UInt64(max(0, parts.attoseconds / 1_000_000_000_000_000)))
        do {
            let signedIn = try await link.collectUntilApproved(pollMillis: millis)
            return LinkApproval(token: DeviceToken(signedIn.exchange().token()), pin: signedIn.pin())
        } catch let error as LinkError {
            throw CoreHub.linkFailure(error)
        } catch is CancellationError {
            throw LinkFailure.cancelled
        } catch {
            throw LinkFailure.unavailable
        }
    }

    func cancel() async { try? await link.cancel() }
}

private struct CoreSubscription: FeedSubscription {
    let client: HubClient
    func cancel() { client.close() }
}

/// Turns what the core's listener hears into the app's signals.
private final class FeedBridge: FeedListener, @unchecked Sendable {
    private let onSignal: @Sendable (FeedSignal) -> Void
    /// Why the feed stopped for good, when it did: the hub ended this Mac's session, or did not prove its key.
    private let ended: @Sendable () -> HubAuthError?

    init(_ onSignal: @escaping @Sendable (FeedSignal) -> Void, ended: @escaping @Sendable () -> HubAuthError?) {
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
        case .offline:
            switch ended() {
            case .IdentityMismatch(let pinned, let presented)?: onSignal(.identityChanged(pinned: pinned, presented: presented))
            case nil: onSignal(.state(.offline))
            default: onSignal(.signedOut)
            }
        }
    }
}
