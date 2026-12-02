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
    /// The person signed out, and the hub has not heard it yet: it is sent when the hub answers.
    case signedOutUnreached
    /// The Keychain item could not be read (not "no item"): the token may still be there.
    case keychainUnreadable
    /// The Keychain item could not be deleted: it stays signed out for this run, and the next launch tries again.
    case keychainStuck
    /// The other device refused the sign-in with a phone, or typed a wrong code.
    case linkDenied
    /// The sign-in with a phone ran out before anyone approved it.
    case linkExpired
    /// The other device approved without vouching for the hub's identity key.
    case linkNotVouched
    /// The hub does not show the key the other device vouched for.
    case linkNotProven
    /// The hub forgot the new token before this Mac used it.
    case linkLapsed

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
        case .signedOutUnreached: "Signed out on this Mac. \(hub) has not heard it yet. Morndo tells it when the hub answers."
        case .keychainUnreadable: "Morndo could not read its sign-in from this Mac's Keychain. Try again, or sign in."
        case .keychainStuck: "Morndo could not remove its sign-in from this Mac's Keychain. This window stays signed out, and the next launch tries again."
        case .linkDenied: "The other device did not approve that sign-in. Start it again."
        case .linkExpired: "That sign-in ran out before the other device approved it. Start it again."
        case .linkNotVouched: "The other device did not vouch for \(hub)'s identity key, so this Mac did not sign in. Nothing was kept."
        case .linkNotProven: "\(hub) did not show the identity key the other device vouched for, so this Mac did not sign in. Nothing was kept."
        case .linkLapsed: "That sign-in lapsed before this Mac could use it. Sign in again."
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
        /// The hub did not prove the identity key this Mac pinned (S8a, H52): the window stops, the token stays stored and
        /// unsent, and no sheet opens for this origin until the stop is lifted. Both fingerprints, as the core names them.
        case identityMismatch(pinned: String, presented: String)
    }

    private(set) var states: [HubOrigin: State] = [:]
    @ObservationIgnored private var tokens: [HubOrigin: DeviceToken] = [:]
    /// The identity pin each origin's hub is checked against (kept in the pin store beside the token, H51).
    private(set) var pins: [HubOrigin: HubPin] = [:]
    @ObservationIgnored private let pinStore: any PinStore
    /// Origins whose pin item is there and could not be read: no token goes to that hub, and none is used.
    @ObservationIgnored private var pinUnreadable: Set<HubOrigin> = []
    /// Origins whose token was saved with a pin and whose pin is now gone: a stop, never a first use.
    @ObservationIgnored private var pinLost: Set<HubOrigin> = []
    @ObservationIgnored private let store: any TokenStore
    @ObservationIgnored private let sheet: any AuthSheet
    @ObservationIgnored private let deviceName: () -> String
    @ObservationIgnored private let installID: () -> String
    @ObservationIgnored private var steppingUp: [HubOrigin: Task<Void, Error>] = [:]
    /// The latest Keychain delete, which a new sign-in waits for before it keeps its token.
    @ObservationIgnored private var forgetting: Task<Void, Never>?
    /// Where a delete the Keychain refused is noted (the endpoint's id only, no token), for the next launch to retry.
    @ObservationIgnored private let notes: any SettingsStore
    /// The origins whose sign-out the hub has not heard, with the token held only to send it. Each is also kept in the
    /// `pending` store (its own Keychain item), so a quit does not lose it; the token in it is used for nothing else.
    @ObservationIgnored private var unheard: [HubOrigin: DeviceToken] = [:]
    @ObservationIgnored private let pending: any TokenStore
    /// What each hub's sign-in with a phone shows while it waits: the code and the QR address (S8b).
    private(set) var phoneSheets: [HubOrigin: PhoneSheet] = [:]
    /// Why the last sign-in with a phone did not sign this Mac in, said over the window's state (a stop stays a stop).
    private(set) var phoneLines: [HubOrigin: SignInLine] = [:]
    /// The request each origin is waiting on, and which attempt it is, so an ended one never clears a newer one's sheet.
    @ObservationIgnored private var phoneRequests: [HubOrigin: (id: UUID, attempt: any LinkAttempt)] = [:]
    @ObservationIgnored private let phonePoll: Duration

    /// `device` and `install` are read when a sign-in starts: the app's are this Mac's name and this install's id.
    init(store: any TokenStore, sheet: any AuthSheet, device: @autoclosure @escaping () -> String, install: @autoclosure @escaping () -> String,
         notes: any SettingsStore = MemoryStore(), pending: any TokenStore = MemoryTokenStore(), pins: any PinStore = MemoryPinStore(),
         phonePoll: Duration = .seconds(1)) {
        self.phonePoll = phonePoll
        self.store = store
        self.pinStore = pins
        self.pending = pending
        self.sheet = sheet
        self.notes = notes
        deviceName = device
        installID = install
    }

    func state(_ origin: HubOrigin) -> State { states[origin] ?? .unknown }

    /// The token kept for a hub, only for one that may be sent it (https, or this Mac): nothing goes to plain http beyond.
    /// Not while the hub is stopped for another identity key: the token stays stored and is not handed to anything.
    func token(_ origin: HubOrigin) -> DeviceToken? {
        if case .identityMismatch = state(origin) { return nil }
        return origin.isSecure ? tokens[origin] : nil
    }

    /// The identity pin kept for a hub, which goes with its token to the core.
    func pin(_ origin: HubOrigin) -> HubPin? { pins[origin] }

    /// What a hub object that may carry this origin's token is built with: its pin; nothing, for a token from before the
    /// pin existed (it pins at its next start); or no token at all when the pin cannot be read or has been lost.
    enum PinGuard { case pin(HubPin), none, blocked }

    func pinGuard(_ origin: HubOrigin) -> PinGuard {
        if pinUnreadable.contains(origin) || pinLost.contains(origin) { return .blocked }
        return pins[origin].map(PinGuard.pin) ?? .none
    }

    /// Whether this Mac keeps a token for the hub (also while it is stopped).
    func holdsToken(_ origin: HubOrigin) -> Bool { tokens[origin] != nil }

    /// Reads the origin's pin item into memory, and what its absence means.
    private func readPin(_ origin: HubOrigin) async {
        pinUnreadable.remove(origin)
        pinLost.remove(origin)
        do {
            pins[origin] = try await pinStore.load(origin)
        } catch {
            pins[origin] = nil
            pinUnreadable.insert(origin)
            return
        }
        if pins[origin] == nil, pinnedSince.contains(origin.value) { pinLost.insert(origin) }
    }

    private var pinnedSince: Set<String> {
        Set((notes.string(for: .pinnedSignIns) ?? "").split(separator: "\n").map(String.init))
    }

    private func markPinned(_ origin: HubOrigin) {
        var all = pinnedSince
        all.insert(origin.value)
        notes.set(all.sorted().joined(separator: "\n"), for: .pinnedSignIns)
    }

    /// Reads each origin's item from the store (at launch, and when the addresses change). An origin with a token is
    /// signed in. A delete the Keychain refused earlier is tried again first, and an item that cannot be read for any
    /// reason but "no such item" is not "no token": the window says so, and nothing deletes it.
    func load(_ origins: [HubOrigin]) async {
        await forgetting?.value
        // A sign-out the hub never heard, kept from an earlier run: the window is signed out until it is sent.
        for origin in Set(origins) where unheard[origin] == nil && origin.isSecure {
            if let token = try? await pending.load(origin) {
                unheard[origin] = token
                // The pin that guards it goes with it when the hub is told (a missing one is a pre-pin token's).
                await readPin(origin)
                if tokens[origin] == nil, state(origin) == .unknown { states[origin] = .signedOut(.signedOutUnreached) }
            }
        }
        for origin in Set(origins) where tokens[origin] == nil && origin.isSecure && unheard[origin] == nil {
            if owed.contains(origin.value) {
                do {
                    try await store.delete(origin)
                    setOwed(origin, false)
                } catch {
                    states[origin] = .signedOut(.keychainStuck)
                    continue
                }
            }
            do {
                guard let token = try await store.load(origin) else {
                    if state(origin) == .signedOut(.keychainUnreadable) { states[origin] = nil }
                    continue
                }
                // The pin that guards the token is read first: one that cannot be read is not "no pin", and the token is
                // not used without it. A token saved with a pin whose pin is gone is a stop, not a first use.
                await readPin(origin)
                if pinUnreadable.contains(origin) {
                    states[origin] = .signedOut(.keychainUnreadable)
                    continue
                }
                tokens[origin] = token
                states[origin] = pinLost.contains(origin) ? .identityMismatch(pinned: "", presented: "") : .signedIn
            } catch {
                states[origin] = .signedOut(.keychainUnreadable)
            }
        }
    }

    /// The origins whose Keychain delete is still owed.
    private var owed: Set<String> {
        Set((notes.string(for: .keychainDeletesOwed) ?? "").split(separator: "\n").map(String.init))
    }

    private func setOwed(_ origin: HubOrigin, _ isOwed: Bool) {
        var all = owed
        if isOwed { all.insert(origin.value) } else { all.remove(origin.value) }
        notes.set(all.isEmpty ? nil : all.sorted().joined(separator: "\n"), for: .keychainDeletesOwed)
    }

    /// Reads the origin's item again after the person pressed Try again.
    func reread(_ origin: HubOrigin) async {
        if state(origin) == .signedOut(.keychainUnreadable) { states[origin] = nil }
        await load([origin])
    }

    /// The hub proves its key, the sheet is registered with it, the sheet, the state check and the exchange through `hub`
    /// (a hub without a token): true once this Mac is signed in to `origin` and its token (and, the first time, its pin)
    /// is kept. A hub that shows another key than the pin stops it all before anything is sent.
    func signIn(hub: any Hub, address: URL, origin: HubOrigin) async -> Bool {
        guard state(origin) != .signingIn else { return false }
        phoneLines[origin] = nil
        // No sheet for an origin whose hub did not prove its key, until the stop is lifted.
        if case .identityMismatch = state(origin) { return false }
        // The code, the token and every request would cross the network in clear: no sheet, no exchange.
        guard origin.isSecure else { return false }
        states[origin] = .signingIn
        let device = deviceName(), install = installID()
        // The pin this Mac kept for the hub: one that cannot be read is not "no pin" (a first use would replace it), and one
        // that was kept before and is gone is a stop, not a first use.
        await readPin(origin)
        if pinUnreadable.contains(origin) {
            states[origin] = .signedOut(.keychainUnreadable)
            return false
        }
        if pinLost.contains(origin) {
            states[origin] = .identityMismatch(pinned: "", presented: "")
            return false
        }
        let stored = pins[origin]
        // Every sign-in runs the identity check first (H50): against the pin, or, with none, the key it proves is kept
        // only with this sign-in's token.
        let proven: HubPin
        do {
            proven = try await hub.proveIdentity(pin: stored)
        } catch SignInFailure.identityMismatch(let pinned, let presented) {
            states[origin] = .identityMismatch(pinned: pinned, presented: presented)
            return false
        } catch {
            states[origin] = .signedOut(.unreachable)
            return false
        }
        // The registration (H53): the challenge, state, name and install id go to the hub, which answers the page.
        let request = SignInRequest.make(device: device, install: install)
        let page: URL
        do {
            page = try await hub.startSheet(challenge: request.challenge, state: request.state, device: request.device, install: request.install)
        } catch SignInFailure.identityMismatch(let pinned, let presented) {
            states[origin] = .identityMismatch(pinned: pinned, presented: presented)
            return false
        } catch SignInFailure.refused {
            states[origin] = .signedOut(.refused)
            return false
        } catch SignInFailure.offOrigin {
            states[origin] = .signedOut(.noSheet)
            return false
        } catch SignInFailure.unreadable {
            states[origin] = .signedOut(.unreadable)
            return false
        } catch {
            states[origin] = .signedOut(.unreachable)
            return false
        }
        // The sheet opens only the hub's own page, and exactly the one it registered.
        guard HubOrigin(page) == origin else {
            states[origin] = .signedOut(.noSheet)
            return false
        }
        let callback: URL
        do {
            callback = try await sheet.present(page, callbackScheme: AppScheme.name)
        } catch AuthSheetFailure.cancelled {
            states[origin] = .signedOut(.cancelled)
            return false
        } catch {
            states[origin] = .signedOut(.noSheet)
            return false
        }
        if request.isCancel(callback) {
            states[origin] = .signedOut(.cancelled)
            return false
        }
        guard let code = request.code(from: callback) else {
            states[origin] = .signedOut(.notThisRequest)
            return false
        }
        let token: DeviceToken
        do {
            token = try await hub.exchangeSignIn(code: code, verifier: request.verifier, device: request.device, install: install)
        } catch SignInFailure.identityMismatch(let pinned, let presented) {
            states[origin] = .identityMismatch(pinned: pinned, presented: presented)
            return false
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
        // The pin is kept with the token, never alone: the first use keeps the key the hub proved; a pin kept already is
        // never replaced, and takes only a newer statement of the same key.
        let current = hub.hubPin ?? proven
        let keeping: HubPin?
        if let stored {
            keeping = current.fingerprint == stored.fingerprint && current != stored ? current : nil
        } else {
            keeping = current
        }
        if let keeping {
            do {
                try await pinStore.save(keeping, for: origin)
            } catch {
                states[origin] = .signedOut(.notKept)
                return false
            }
        }
        do {
            try await store.save(token, for: origin)
        } catch {
            if stored == nil { try? await pinStore.delete(origin) }
            states[origin] = .signedOut(.notKept)
            return false
        }
        pins[origin] = keeping ?? stored
        pinUnreadable.remove(origin)
        pinLost.remove(origin)
        markPinned(origin)
        // The new sign-in replaces this Mac on the hub by its install id: an old sign-out is not sent any more.
        unheard[origin] = nil
        try? await pending.delete(origin)
        setOwed(origin, false)
        tokens[origin] = token
        states[origin] = .signedIn
        return true
    }

    /// Signs in with a phone (S8b, H23 as H51 amends it): `hub` carries no token and no pin. The request is started, its code
    /// and QR address are shown (`phoneSheets`), and the core polls until a signed-in device approves. The vouched key
    /// replaces the pin and is kept with the new token, never alone; the window's state changes only then (a stop ends, a
    /// signed-out page signs in). Whatever else happens, the old token and the old pin stay as they were. True once signed in.
    /// A new attempt, the sheet's close and the app's quit end the request on the hub.
    func signInWithPhone(hub: any Hub, origin: HubOrigin) async -> Bool {
        // The token and the code would cross the network in clear.
        guard origin.isSecure else { return false }
        // One request per hub: a new attempt ends the old one.
        if let old = phoneRequests[origin] {
            phoneRequests[origin] = nil
            await old.attempt.cancel()
        }
        phoneLines[origin] = nil
        let device = deviceName(), install = installID()
        let attempt: any LinkAttempt
        do {
            attempt = try await hub.startLink(device: device, install: install)
        } catch SignInFailure.unreadable {
            phoneLines[origin] = .unreadable
            return false
        } catch SignInFailure.refused {
            phoneLines[origin] = .refused
            return false
        } catch SignInFailure.offOrigin {
            phoneLines[origin] = .noSheet
            return false
        } catch {
            phoneLines[origin] = .unreachable
            return false
        }
        let mine = UUID()
        // Another attempt began while this one was starting: this request ends at once.
        if let rival = phoneRequests[origin], rival.id != mine {
            phoneRequests[origin] = nil
            await rival.attempt.cancel()
        }
        phoneRequests[origin] = (mine, attempt)
        phoneSheets[origin] = PhoneSheet(code: attempt.code, qrURL: attempt.qrURL, expiresAt: attempt.expiresAt)
        let approval: LinkApproval
        do {
            approval = try await attempt.collect(pollEvery: phonePoll)
        } catch let failure as LinkFailure {
            guard phoneRequests[origin]?.id == mine else { return false }
            phoneRequests[origin] = nil
            phoneSheets[origin] = nil
            switch failure {
            case .cancelled: break
            case .denied: phoneLines[origin] = .linkDenied
            case .expired, .collected: phoneLines[origin] = .linkExpired
            case .notVouched: phoneLines[origin] = .linkNotVouched
            case .identityMismatch: phoneLines[origin] = .linkNotProven
            case .unavailable: phoneLines[origin] = .unreachable
            }
            return false
        } catch {
            guard phoneRequests[origin]?.id == mine else { return false }
            phoneRequests[origin] = nil
            phoneSheets[origin] = nil
            phoneLines[origin] = .unreachable
            return false
        }
        guard phoneRequests[origin]?.id == mine else { return false }
        phoneRequests[origin] = nil
        phoneSheets[origin] = nil
        await forgetting?.value
        await readPin(origin)
        let stored = pins[origin]
        // The vouched key replaces the pin, with the token, in one step: if either is not kept, the old state stays.
        do {
            try await pinStore.save(approval.pin, for: origin)
        } catch {
            phoneLines[origin] = .notKept
            return false
        }
        do {
            try await store.save(approval.token, for: origin)
        } catch {
            if let stored { try? await pinStore.save(stored, for: origin) } else { try? await pinStore.delete(origin) }
            pins[origin] = stored
            phoneLines[origin] = .notKept
            return false
        }
        pins[origin] = approval.pin
        pinUnreadable.remove(origin)
        pinLost.remove(origin)
        markPinned(origin)
        unheard[origin] = nil
        try? await pending.delete(origin)
        setOwed(origin, false)
        tokens[origin] = approval.token
        states[origin] = .signedIn
        return true
    }

    /// Ends the request this hub's sheet waits on, and takes the sheet away: the sheet's close. The core cancels on the hub.
    func closePhoneSheet(_ origin: HubOrigin) async {
        guard let request = phoneRequests.removeValue(forKey: origin) else { return }
        phoneSheets[origin] = nil
        await request.attempt.cancel()
    }

    /// Ends every request still waiting (the app's quit).
    func endPhoneRequests() async {
        for origin in Array(phoneRequests.keys) { await closePhoneSheet(origin) }
    }

    /// The hub did not know the new token at its first request: it lapsed before this Mac used it. Signed out, with the
    /// sentence that says so. The vouched pin stays (it was vouched); the token goes.
    func lapsed(_ origin: HubOrigin) {
        tokens.removeValue(forKey: origin)
        states[origin] = .signedOut(.linkLapsed)
        forget(origin)
    }

    /// A running window found that the hub does not prove the pinned key (a read, a command, the feed or the relay): it
    /// stops, and the token stays stored and unsent. The pin is not replaced: only a vouched key does that (S8b).
    func stopForIdentity(_ origin: HubOrigin, pinned: String, presented: String) {
        states[origin] = .identityMismatch(pinned: pinned, presented: presented)
    }

    /// Try again after a stop: the hub proves its key (`hub` carries no token), against the pin when this Mac keeps one,
    /// and the stop clears only when it does: the pinned key, or, on a first sign-in with no pin, a valid one. A pin that
    /// was lost is not mended by a look: it stays a stop. Signed in as before the stop when a token is kept.
    func retryIdentity(hub: any Hub, origin: HubOrigin) async {
        guard case .identityMismatch = state(origin) else { return }
        phoneLines[origin] = nil
        await readPin(origin)
        if pinUnreadable.contains(origin) {
            tokens[origin] = nil
            states[origin] = .signedOut(.keychainUnreadable)
            return
        }
        if pinLost.contains(origin) {
            states[origin] = .identityMismatch(pinned: "", presented: "")
            return
        }
        let stored = pins[origin]
        do {
            let proven = try await hub.proveIdentity(pin: stored)
            if let stored, proven.fingerprint != stored.fingerprint {
                states[origin] = .identityMismatch(pinned: stored.fingerprint, presented: proven.fingerprint)
                return
            }
            states[origin] = tokens[origin] != nil ? .signedIn : nil
        } catch SignInFailure.identityMismatch(let pinned, let presented) {
            states[origin] = .identityMismatch(pinned: pinned, presented: presented)
        } catch {
            states[origin] = .identityMismatch(pinned: stored?.fingerprint ?? "", presented: "")
        }
    }

    /// A token from before S8 has no pin yet, and a pin may have a newer statement of the same key: the pin this hub
    /// object stands on is kept. Only while signed in with a token, and never another key's.
    func keepPin(from hub: any Hub, origin: HubOrigin) async {
        guard tokens[origin] != nil, state(origin) == .signedIn, let current = hub.hubPin else { return }
        if let kept = pins[origin], current.fingerprint != kept.fingerprint || current == kept { return }
        do {
            try await pinStore.save(current, for: origin)
            pins[origin] = current
            markPinned(origin)
        } catch {
            // Nothing was lost: the next start tries again.
        }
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
        } catch let failure as HubFailure {
            // A hub that does not prove its key: the window stops (the caller), and nothing was done.
            if case .identityMismatch = failure { throw failure }
            throw HubFailure.stepUp(.unreachable)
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
    /// way. When the hub cannot be told, the window says it has not heard it yet, and it is sent later.
    func signOut(hub: any Hub, origin: HubOrigin) async {
        var told = true
        do {
            try await hub.signOut()
        } catch let failure as HubFailure where failure.isSignedOut {
            told = true
        } catch {
            told = false
        }
        // The hub object the window keeps no longer holds the token.
        hub.clearToken()
        // A hub that did not hear it is told later: the token is held for that alone.
        if !told, let token = tokens[origin] {
            unheard[origin] = token
            try? await pending.save(token, for: origin)
        }
        tokens[origin] = nil
        forget(origin)
        await forgetting?.value
        let stuck = owed.contains(origin.value)
        states[origin] = .signedOut(stuck ? .keychainStuck : told ? .signedOutHere : .signedOutUnreached)
    }

    /// The token held to tell the hub of a sign-out it has not heard, if any.
    func unheardToken(_ origin: HubOrigin) -> DeviceToken? { unheard[origin] }

    /// The hub has heard the sign-out (or had ended the session already): the token is let go.
    func heard(_ origin: HubOrigin) async {
        guard unheard.removeValue(forKey: origin) != nil else { return }
        try? await pending.delete(origin)
        if state(origin) == .signedOut(.signedOutUnreached) { states[origin] = .signedOut(.signedOutHere) }
    }

    /// Deletes the origin's item. A delete the Keychain refuses is noted (the origin, never the token) so the next launch
    /// tries it again before it reads, and the window says so; this run stays signed out.
    private func forget(_ origin: HubOrigin) {
        let store = store
        let previous = forgetting
        forgetting = Task {
            await previous?.value
            do {
                try await store.delete(origin)
                setOwed(origin, false)
            } catch {
                setOwed(origin, true)
                if case .signedOut = state(origin) { states[origin] = .signedOut(.keychainStuck) }
            }
        }
    }
}

/// What the sign-in with a phone shows while it waits for the other device: the six digits to type and the address the QR draws.
struct PhoneSheet: Equatable, Sendable {
    let code: String
    let qrURL: String
    let expiresAt: String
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
