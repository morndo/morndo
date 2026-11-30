// Where this Mac stands with each hub it reaches (sign-in part B): signed in with a token from the Keychain, in the
// sheet, or signed out with the line that says why. The window shows the signed-out state instead of the hub's pages;
// only the person's Sign in opens the sheet.

import Foundation
import MorndoCore
import Observation
import SystemConfiguration

/// What the signed-out state says about how it came to be.
enum SignInLine: Equatable, Sendable {
    /// The hub ended this Mac's session: 401 `unauthorized`, or a socket closed 4401.
    case revoked
    case cancelled
    /// The sheet could not open.
    case noSheet
    /// A callback with another state, or for another place.
    case notThisRequest
    /// A refused or spent code.
    case refused
    case unreachable
    case unreadable
    /// The Keychain did not keep the token.
    case notKept
    /// The person signed out, and the hub ended the session.
    case signedOutHere
    /// The person signed out, and the hub could not be told.
    case signedOutUnreached

    /// The line, with the hub named by its address.
    func words(hub: String) -> String {
        switch self {
        case .revoked: "You were signed out of \(hub)."
        case .cancelled: "Sign-in was cancelled."
        case .noSheet: "The sign-in window could not open. Try again."
        case .notThisRequest: "That sign-in did not come back for this request. Sign in again."
        case .refused: "The hub did not accept that sign-in. It may have taken too long, or been used already. Sign in again."
        case .unreachable: "\(hub) cannot be reached. Sign in again when it answers."
        case .unreadable: "The hub sent something this app cannot read yet. Update Morndo."
        case .notKept: "Morndo could not keep the sign-in in this Mac's Keychain. Sign in again."
        case .signedOutHere: "You signed out of \(hub) on this Mac."
        case .signedOutUnreached: "Signed out on this Mac. \(hub) could not be reached, so it may still list this Mac under Devices."
        }
    }
}

@MainActor @Observable
final class SignInModel {
    enum State: Equatable, Sendable {
        /// No token, and the hub has not refused one yet (a hub without sign-in, such as the stand-in, never does).
        case unknown
        case signedIn
        /// The sheet is open, or its code is being exchanged.
        case signingIn
        case signedOut(SignInLine?)
    }

    private(set) var states: [HubOrigin: State] = [:]
    @ObservationIgnored private var tokens: [HubOrigin: DeviceToken] = [:]
    @ObservationIgnored private let store: any TokenStore
    @ObservationIgnored private let sheet: any AuthSheet
    @ObservationIgnored private let deviceName: () -> String
    @ObservationIgnored private let installID: () -> String
    @ObservationIgnored private var steppingUp: [HubOrigin: Task<Void, Error>] = [:]
    /// The latest Keychain delete, which a new sign-in waits for before it keeps its token.
    @ObservationIgnored private var forgetting: Task<Void, Never>?

    /// `device` and `install` are read when a sign-in starts: the app's are this Mac's name and this install's id.
    init(store: any TokenStore, sheet: any AuthSheet, device: @autoclosure @escaping () -> String, install: @autoclosure @escaping () -> String) {
        self.store = store
        self.sheet = sheet
        deviceName = device
        installID = install
    }

    func state(_ origin: HubOrigin) -> State { states[origin] ?? .unknown }

    /// The token kept for a hub, only for one that may be sent it (https, or this Mac): nothing goes to plain http beyond.
    func token(_ origin: HubOrigin) -> DeviceToken? { origin.isSecure ? tokens[origin] : nil }

    /// Reads each origin's item from the store (at launch, and when the addresses change). An origin with a token is
    /// signed in; one the Keychain cannot read is treated as having none.
    func load(_ origins: [HubOrigin]) async {
        await forgetting?.value
        for origin in Set(origins) where tokens[origin] == nil && origin.isSecure {
            guard let token = try? await store.load(origin) else { continue }
            tokens[origin] = token
            states[origin] = .signedIn
        }
    }

    /// The sheet, the state check and the exchange through `hub` (a hub without a token): true once this Mac is signed
    /// in to `origin` and its token is kept.
    func signIn(hub: any Hub, address: URL, origin: HubOrigin) async -> Bool {
        guard state(origin) != .signingIn else { return false }
        // The code, the token and every request would cross the network in clear: no sheet, no exchange.
        guard origin.isSecure else { return false }
        states[origin] = .signingIn
        let device = deviceName(), install = installID()
        guard let request = SignInRequest.make(hub: address, device: device, install: install) else {
            states[origin] = .signedOut(.unreachable)
            return false
        }
        let callback: URL
        do {
            callback = try await sheet.present(request.url, callbackScheme: AppScheme.name)
        } catch AuthSheetFailure.cancelled {
            states[origin] = .signedOut(.cancelled)
            return false
        } catch {
            states[origin] = .signedOut(.noSheet)
            return false
        }
        guard let code = request.code(from: callback) else {
            states[origin] = .signedOut(.notThisRequest)
            return false
        }
        let token: DeviceToken
        do {
            token = try await hub.exchangeSignIn(code: code, verifier: request.verifier, device: request.device, install: install)
        } catch SignInFailure.refused {
            states[origin] = .signedOut(.refused)
            return false
        } catch SignInFailure.unreadable {
            states[origin] = .signedOut(.unreadable)
            return false
        } catch {
            states[origin] = .signedOut(.unreachable)
            return false
        }
        await forgetting?.value
        do {
            try await store.save(token, for: origin)
        } catch {
            states[origin] = .signedOut(.notKept)
            return false
        }
        tokens[origin] = token
        states[origin] = .signedIn
        return true
    }

    /// The hub ended this Mac's session: the token goes from memory and the Keychain, and the window says so. Nothing
    /// opens the sheet: the person signs in again.
    func ended(_ origin: HubOrigin) {
        if case .signedOut = state(origin) { return }
        let had = tokens.removeValue(forKey: origin) != nil
        // Never signed in here: the address and Sign in, without a line.
        states[origin] = .signedOut(had ? .revoked : nil)
        // An item the launch could not read goes too.
        forget(origin)
    }

    /// A step-up through the sheet at the page the hub answers, its callback checked as a sign-in's is. One at a time per
    /// hub: a second command that needs one waits for the first.
    func stepUp(hub: any Hub, origin: HubOrigin) async throws {
        if let running = steppingUp[origin] { return try await running.value }
        let task = Task { @MainActor in try await self.runStepUp(hub: hub, origin: origin) }
        steppingUp[origin] = task
        defer { steppingUp[origin] = nil }
        try await task.value
    }

    private func runStepUp(hub: any Hub, origin: HubOrigin) async throws {
        let state = generateCallbackState()
        let page: URL
        do {
            page = try await hub.startStepUp(state: state)
        } catch let failure as HubFailure where failure.isSignedOut {
            throw failure
        } catch HubFailure.stepUp(let why) {
            throw HubFailure.stepUp(why)
        } catch {
            throw HubFailure.stepUp(.unreachable)
        }
        // The sheet opens only the hub's own page.
        guard HubOrigin(page) == origin else { throw HubFailure.stepUp(.refused) }
        let callback: URL
        do {
            callback = try await sheet.present(page, callbackScheme: AppScheme.name)
        } catch AuthSheetFailure.cancelled {
            throw HubFailure.stepUp(.cancelled)
        } catch {
            throw HubFailure.stepUp(.failed)
        }
        guard StepUpCallback.accepts(callback, state: state) else { throw HubFailure.stepUp(.refused) }
    }

    /// The person signs this Mac out: the hub is told (it ends the session as a revocation), and the token goes either
    /// way. When the hub cannot be told, the window says it may still list this Mac.
    func signOut(hub: any Hub, origin: HubOrigin) async {
        var told = true
        do {
            try await hub.signOut()
        } catch let failure as HubFailure where failure.isSignedOut {
            told = true
        } catch {
            told = false
        }
        tokens[origin] = nil
        forget(origin)
        await forgetting?.value
        states[origin] = .signedOut(told ? .signedOutHere : .signedOutUnreached)
    }

    private func forget(_ origin: HubOrigin) {
        let store = store
        let previous = forgetting
        forgetting = Task {
            await previous?.value
            try? await store.delete(origin)
        }
    }
}

extension SignInRequest {
    /// The name the page carries, as the exchange repeats it.
    var device: String {
        URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "device" }?.value ?? ""
    }
}

/// This install's id: random, made once and kept with the app's settings. Not a secret: the hub uses it to replace this
/// Mac when it signs in again, instead of listing it twice.
enum InstallID {
    static func current(_ store: any SettingsStore) -> String {
        if let id = store.string(for: .installID), id.wholeMatch(of: /[A-Za-z0-9_-]{1,80}/) != nil { return id }
        let id = UUID().uuidString.lowercased()
        store.set(id, for: .installID)
        return id
    }
}

/// This Mac's name, as System Settings shows it ("Sharing"), for the hub's device list.
enum DeviceName {
    static func current() -> String {
        let name = (SCDynamicStoreCopyComputerName(nil, nil) as String?)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return name.isEmpty ? "Mac" : String(name.prefix(SignInRequest.deviceLimit))
    }
}
