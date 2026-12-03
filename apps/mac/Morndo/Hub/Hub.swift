// What the app asks of a hub. The real one is the Rust core (CoreHub); the tests play a scripted one.

import Foundation
import MorndoCore

/// Where the live feed's connection stands.
enum HubConnection: Sendable, Equatable {
    case connected
    case reconnecting
    case offline
}

/// What the feed brings: a frame of the contract, or a change of the connection.
enum FeedSignal: Sendable {
    case frame(Cockpit.FeedFrame)
    /// A frame this reader could not read at all: whatever it was, read everything again.
    case unreadable
    case state(HubConnection)
    /// The hub ended this Mac's session: the feed was refused `unauthorized`, or closed 4401. It does not reconnect.
    case signedOut
    /// The hub did not prove the identity key this Mac pinned, on a reconnect: the feed ended as on 4401, and nothing
    /// carrying the token was sent (S8a, H52). Both fingerprints, as the core names them.
    case identityChanged(pinned: String, presented: String)
}

protocol FeedSubscription: Sendable {
    func cancel()
}

/// Why a step-up did not happen, so the command it was for was not done.
enum StepUpFailure: Equatable, Sendable {
    /// The person closed the sheet.
    case cancelled
    /// The page or its callback was not this hub's, or not this request's.
    case refused
    /// The sheet could not open.
    case failed
    case unreachable
}

/// A call to the hub that did not give an answer.
enum HubFailure: Error, Equatable, Sendable {
    case http(status: Int, problem: Cockpit.ApiError?)
    case unreachable(String)
    case undecodable(String)
    /// A command needed a fresh passkey, and the step-up did not happen: the command was not done.
    case stepUp(StepUpFailure)
    /// The hub did not prove the identity key this Mac pinned (S8a, H52): nothing carrying the token was sent. Both
    /// fingerprints are as the core names them: the pinned one, and what the hub showed (empty when it named none).
    case identityMismatch(pinned: String, presented: String)

    var isNotFound: Bool {
        if case .http(status: 404, problem: _) = self { return true }
        return false
    }

    /// The hub's 401 `unauthorized`: signed out, revoked or expired.
    var isSignedOut: Bool {
        if case .http(status: 401, let problem) = self { return problem?.code == .unauthorized }
        return false
    }

    /// The hub's 403 `step_up_required`: this command needs a fresh passkey.
    var needsStepUp: Bool {
        if case .http(status: 403, let problem) = self { return problem?.code == .stepUpRequired }
        return false
    }

    /// The runtime account to sign in, when this is the hub's 409 `signInNeeded` with its target.
    var signInTarget: Cockpit.SignInTarget? {
        if case .http(status: 409, let problem) = self, problem?.code == .signInNeeded { return problem?.signIn }
        return nil
    }

    /// What to tell the person, in plain words. `record` names what was asked for ("decision", "page").
    func words(record: String = "page") -> String {
        switch self {
        case .unreachable:
            return "The hub cannot be reached."
        case .identityMismatch:
            return "The hub did not show the identity key this Mac keeps for it. Nothing was sent."
        case .undecodable:
            return "The hub sent something this app cannot read yet. Update Morndo."
        case .stepUp(let why):
            switch why {
            case .cancelled: return "Not done: the passkey check was cancelled."
            case .refused: return "Not done: the passkey check did not come back from this hub. Try again."
            case .failed: return "Not done: the passkey check could not open. Try again."
            case .unreachable: return "Not done: the hub cannot be reached for the passkey check."
            }
        case .http(let status, let problem):
            if needsStepUp { return "That needs a fresh passkey check. Try again." }
            if isSignedOut { return "This Mac is signed out of the hub." }
            switch status {
            case 403: return "You are not allowed to do that."
            case 404: return "That \(record) is not there any more."
            case 400, 409, 422:
                if let detail = problem?.detail, !detail.isEmpty { return detail }
                return status == 409 ? "That can no longer be changed. Reload to see where it stands." : "The hub did not accept that."
            case 429: return "Too many requests. Wait a moment and try again."
            default: return problem?.detail.isEmpty == false ? problem!.detail : "The hub could not do that."
            }
        }
    }
}

/// What a link sign-in that was approved hands over: the device token, and the hub identity the approving device vouched
/// for, which the core has seen the hub prove. They are kept together.
struct LinkApproval: Sendable, Equatable {
    let token: DeviceToken
    let pin: HubPin
}

/// Why a link sign-in ended without a token this Mac may keep (S8b).
enum LinkFailure: Error, Equatable, Sendable {
    /// The other device refused, or typed a wrong code.
    case denied
    /// The request ran out, or the hub no longer knows it.
    case expired
    /// This Mac ended it (the sheet closed, a new attempt, the app's quit).
    case cancelled
    /// The answer was given once already.
    case collected
    /// The approving device did not vouch for the hub's identity key.
    case notVouched
    /// The hub does not prove the key the approving device vouched for; `pinned` is the vouched key's fingerprint.
    case identityMismatch(pinned: String, presented: String)
    case unavailable
}

/// A link sign-in this Mac started: the code and the QR address to show, and the wait for the approval. The core polls;
/// ending it (the sheet's close, a new attempt, the app's quit) frees the hub's link place.
protocol LinkAttempt: Sendable {
    /// Six digits the person types on the approving device.
    var code: String { get }
    /// The address the QR draws: the hub's approve page with this request's id and this Mac's key in its fragment.
    var qrURL: String { get }
    var expiresAt: String { get }
    /// Waits, asking the hub every `pollEvery`, until the request is answered.
    func collect(pollEvery: Duration) async throws -> LinkApproval
    /// Ends the request on the hub and stops the polling. Safe to call twice, or after the request ended.
    func cancel() async
}

protocol Hub: Sendable {
    /// Reads a view. `path` is relative to the cockpit API ("/brief", "/decisions/d1").
    func get(_ path: String) async throws -> Data
    /// Sends a command as JSON with the idempotency key its action carries, and returns the hub's reply.
    func act(_ command: Data, key: String) async throws -> Data
    /// Follows the feed until cancelled. A dedicated delivery thread calls the listener one signal at a time.
    func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription
    func close()
    /// The hub's clock minus this device's, in seconds, from the Date header of its latest answer; nil before one came.
    /// Undo windows and due times are judged by the hub's clock, never by the device's alone.
    var clockOffset: TimeInterval? { get }
    /// The last HTTP response to a feed upgrade, when one arrived.
    var feedUpgradeStatus: Int? { get }
    /// Reads the place a link names within the link check's per-attempt timeout.
    func checkLink(_ path: String) async throws
    func getLane(_ id: Cockpit.LaneId) async throws -> Data
    func openLaneRelay(_ receive: @escaping @MainActor @Sendable (LaneSignal) -> Void) -> (any LaneRelay)?
    /// Makes a fresh key for a press and reports when its reply was lost.
    var actionKeys: ActionKeys { get }
    /// Whether something retries this hub by itself (its feed reconnects); false for the stand-in of a missing address.
    var retries: Bool { get }
    /// Trades a sign-in sheet's one-time code for this Mac's device token (`POST /auth/token`, without a token).
    func exchangeSignIn(code: String, verifier: String, device: String, install: String) async throws -> DeviceToken
    /// Asks the hub for a step-up of this Mac's session (`POST /auth/step-up`); answers the page the sheet opens.
    func startStepUp(state: String) async throws -> URL
    /// The hub proves its identity key now (`GET /identity`), against `pin` when the app kept one and against itself when
    /// not (first use). Answers the pin to keep. Every sign-in runs it before the sheet is registered (S8a, H50).
    func proveIdentity(pin: HubPin?) async throws -> HubPin
    /// The pin as this hub object stands: the one it was given with any newer statement the hub proved since, or the first
    /// key a check proved when it had none. The app keeps it with the token.
    var hubPin: HubPin? { get }
    /// Registers a sign-in before its sheet opens (`POST /auth/sheet`, no token): the PKCE challenge, the state, this Mac's
    /// name and install id go in the body, and the answer is the page the sheet opens, which carries only the flow.
    func startSheet(challenge: String, state: String, device: String, install: String) async throws -> URL
    /// Starts a link sign-in (`POST /auth/link`, no token): a client that carries no token and no pin makes it, and the
    /// answer is what the sheet shows. A page that is not on the hub's origin is refused.
    func startLink(device: String, install: String) async throws -> any LinkAttempt
    /// Ends this Mac's session on the hub (`POST /auth/sign-out`).
    func signOut() async throws
    /// Takes this Mac's device token out of the hub object: nothing it makes is sent with it from now on.
    func clearToken()
}

extension Hub {
    /// The hub's time now, when an answer has told us how its clock runs.
    var hubNow: Date? { clockOffset.map { Date().addingTimeInterval($0) } }

    /// The hub's time when this device's clock reads `device`.
    func now(at device: Date) -> Date? { clockOffset.map { device.addingTimeInterval($0) } }

    var retries: Bool { true }
    var feedUpgradeStatus: Int? { nil }

    func checkLink(_ path: String) async throws { _ = try await get(path) }

    func getLane(_ id: Cockpit.LaneId) async throws -> Data { try await get("/lanes/\(id)") }

    func openLaneRelay(_ receive: @escaping @MainActor @Sendable (LaneSignal) -> Void) -> (any LaneRelay)? { nil }

    func exchangeSignIn(code: String, verifier: String, device: String, install: String) async throws -> DeviceToken {
        throw SignInFailure.unreachable
    }

    func startStepUp(state: String) async throws -> URL { throw HubFailure.unreachable("this hub has no sign-in") }

    func proveIdentity(pin: HubPin?) async throws -> HubPin { throw SignInFailure.unreachable }

    var hubPin: HubPin? { nil }

    func startSheet(challenge: String, state: String, device: String, install: String) async throws -> URL { throw SignInFailure.unreachable }

    func startLink(device: String, install: String) async throws -> any LinkAttempt { throw SignInFailure.unreachable }

    func signOut() async throws { throw HubFailure.unreachable("this hub has no sign-in") }

    func clearToken() {}

    func read<T: Decodable & Sendable>(_ type: T.Type, _ path: String) async throws -> T {
        let data = try await get(path)
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw HubFailure.undecodable("\(path): \(error)")
        }
    }

    /// Sends a command. The reply is nil when the hub accepted the command but sent something this reader cannot read
    /// (a newer hub): the command was done either way, so that is not an error. A press whose reply was lost is sent again
    /// with the key it had (`key`), so the hub does it once; without one, each press takes a fresh key.
    @discardableResult
    func send(_ command: Cockpit.Command, key: String? = nil) async throws -> Cockpit.CommandResult? {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = try encoder.encode(command)
        let key = key ?? actionKeys.fresh()
        let reply: Data
        do {
            reply = try await act(data, key: key)
        } catch HubFailure.unreachable(let why) {
            await actionKeys.reportUnreachable()
            throw HubFailure.unreachable(why)
        }
        return try? JSONDecoder().decode(Cockpit.CommandResult.self, from: reply)
    }
}

/// A hub's address, the person it answers as, this Mac's device token for it (never printed: `DeviceToken`) and the
/// identity pin kept with it (S8a): the core checks the hub against the pin before anything carries the token.
struct HubEndpoint: Equatable, Sendable {
    var url: URL
    var viewer: String?
    var token: DeviceToken? = nil
    var pin: HubPin? = nil
}

/// What stands in for a hub when none is set: every call fails as unreachable.
struct OfflineHub: Hub {
    func get(_ path: String) async throws -> Data { throw HubFailure.unreachable("no hub address") }
    func act(_ command: Data, key: String) async throws -> Data { throw HubFailure.unreachable("no hub address") }
    func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription { NoSubscription() }
    func close() {}
    var clockOffset: TimeInterval? { nil }
    var actionKeys: ActionKeys { ActionKeys() }
    var retries: Bool { false }
}

struct NoSubscription: FeedSubscription {
    func cancel() {}
}
