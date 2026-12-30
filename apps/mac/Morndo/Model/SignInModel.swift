// Where this Mac stands with each hub it reaches (sign-in part B): signed in with a token from the Keychain, in the
// sheet, or signed out with the line that says why. The window shows the signed-out state instead of the hub's pages;
// only the person's Sign in opens the sheet.

import Foundation
import MorndoCore
import Observation
#if os(macOS)
import SystemConfiguration
#endif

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
    /// The hub holds three sign-ins already (409 on the start).
    case linkFull
    /// Too many tries (429 on the start).
    case linkTooMany
    /// The request was answered once already, here or elsewhere.
    case linkCollected
    /// The person signed out while the hub did not show the key this Mac pinned: nothing was sent, so the hub has not heard it.
    case signedOutUnverified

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
        case .linkFull: "\(hub) already holds three sign-ins that wait. Close the ones you do not need, or wait a few minutes, then try again."
        case .linkTooMany: "Too many sign-in tries in a short time. Wait a minute, then try again."
        case .linkCollected: "That sign-in was already answered once. Start it again."
        case .signedOutUnverified: "Signed out on this Mac. \(hub) did not show its identity key, so nothing was sent to it and it has not heard it."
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
    @ObservationIgnored private var phoneNotes: [HubOrigin: (line: SignInLine, state: State)] = [:]
    /// Notes change what the window says, so reading one is an observation of this counter.
    private var phoneNoteTick = 0
    /// How many sign-ins with a phone are starting or waiting for each hub: while any is, the passkey sign-in is off.
    private(set) var phoneActive: [HubOrigin: Int] = [:]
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

    var hasActiveSignIn: Bool {
        states.values.contains(.signingIn) || !steppingUp.isEmpty || !phoneSheets.isEmpty
            || phoneActive.values.contains { $0 > 0 }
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
        // One sign-in at a time: not while one with a phone starts or waits.
        guard phoneActive[origin, default: 0] == 0 else { return false }
        clearPhoneNote(origin)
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

    /// Why the last sign-in with a phone did not sign this Mac in, while the window is still in the state it left it in. Any
    /// later change of state (a revocation, a stop, a Keychain read that signs in) makes it stale: the state's own words say.
    func phoneLine(_ origin: HubOrigin) -> SignInLine? {
        _ = phoneNoteTick
        guard let note = phoneNotes[origin], note.state == state(origin) else { return nil }
        return note.line
    }

    private func noteForPhone(_ line: SignInLine, _ origin: HubOrigin) {
        phoneNotes[origin] = (line, state(origin))
        phoneNoteTick += 1
    }

    private func clearPhoneNote(_ origin: HubOrigin) {
        if phoneNotes.removeValue(forKey: origin) != nil { phoneNoteTick += 1 }
    }

    /// Signs in with a phone (S8b, H23 as H51 amends it): `hub` carries no token (and the pin this Mac keeps, which the core
    /// checks the vouched statement against). The request is started, its code and QR address are shown (`phoneSheets`), and
    /// the core polls until a signed-in device approves. The vouched key replaces the pin and is kept with the new token,
    /// never alone; the window's state changes only then (a stop ends, a signed-out page signs in). Whatever else happens, the
    /// old token and the old pin stay as they were. True once signed in. A new attempt, the sheet's close, a change of hub
    /// and the app's quit end the request on the hub.
    func signInWithPhone(hub: any Hub, origin: HubOrigin) async -> Bool {
        // The token and the code would cross the network in clear.
        guard origin.isSecure else { return false }
        // One sign-in at a time: not beside the passkey sheet.
        guard state(origin) != .signingIn else { return false }
        phoneActive[origin, default: 0] += 1
        defer {
            phoneActive[origin, default: 1] -= 1
            if phoneActive[origin] == 0 { phoneActive[origin] = nil }
        }
        // One request per hub: a new attempt ends the old one.
        let hadSheet = phoneSheets[origin] != nil
        if let old = phoneRequests[origin] {
            phoneRequests[origin] = nil
            await old.attempt.cancel()
        }
        clearPhoneNote(origin)
        // What stopped the start is said on the sheet when one showed (it can always be closed), else on the page.
        func failedToStart(_ line: SignInLine) {
            if hadSheet {
                phoneSheets[origin] = PhoneSheet(code: "", qrURL: "", expiresAt: "", problem: line)
            } else {
                noteForPhone(line, origin)
            }
        }
        let device = deviceName(), install = installID()
        let attempt: any LinkAttempt
        do {
            attempt = try await hub.startLink(device: device, install: install)
        } catch SignInFailure.unreadable {
            failedToStart(.unreadable); return false
        } catch SignInFailure.refused {
            failedToStart(.refused); return false
        } catch SignInFailure.offOrigin {
            failedToStart(.noSheet); return false
        } catch SignInFailure.linkFull {
            failedToStart(.linkFull); return false
        } catch SignInFailure.tooManyTries {
            failedToStart(.linkTooMany); return false
        } catch {
            failedToStart(.unreachable); return false
        }
        let mine = UUID()
        // Another attempt began while this one was starting: this request ends at once.
        if let rival = phoneRequests[origin], rival.id != mine {
            phoneRequests[origin] = nil
            await rival.attempt.cancel()
        }
        phoneRequests[origin] = (mine, attempt)
        phoneSheets[origin] = PhoneSheet(code: attempt.code, qrURL: attempt.qrURL, expiresAt: attempt.expiresAt)
        func ended(_ line: SignInLine?) {
            phoneRequests[origin] = nil
            phoneSheets[origin] = nil
            if let line { noteForPhone(line, origin) }
        }
        let approval: LinkApproval
        do {
            approval = try await attempt.collect(pollEvery: phonePoll)
        } catch let failure as LinkFailure {
            // Closed, replaced or ended by a change of hub: the request is not this one's any more, and nothing is said.
            guard phoneRequests[origin]?.id == mine else { return false }
            switch failure {
            case .cancelled: ended(nil)
            case .denied: ended(.linkDenied)
            case .expired: ended(.linkExpired)
            case .collected: ended(.linkCollected)
            case .notVouched: ended(.linkNotVouched)
            case .identityMismatch: ended(.linkNotProven)
            case .unavailable: ended(.unreachable)
            }
            return false
        } catch {
            guard phoneRequests[origin]?.id == mine else { return false }
            ended(.unreachable)
            return false
        }
        guard phoneRequests[origin]?.id == mine else { return false }
        ended(nil)
        await forgetting?.value
        await readPin(origin)
        let stored = pins[origin]
        // H52: a statement of the pinned key that is older than the pinned one stays out, as the core refuses it on a client
        // that carries the pin; the old pin, the token and the stop stay.
        if let stored, stored.fingerprint == approval.pin.fingerprint,
           let kept = stored.statementVersion, let offered = approval.pin.statementVersion, offered < kept {
            noteForPhone(.linkNotProven, origin)
            return false
        }
        // The vouched key replaces the pin, with the token, in one step: if either is not kept, the old state stays.
        do {
            try await pinStore.save(approval.pin, for: origin)
        } catch {
            noteForPhone(.notKept, origin)
            return false
        }
        do {
            try await store.save(approval.token, for: origin)
        } catch {
            if let stored { try? await pinStore.save(stored, for: origin) } else { try? await pinStore.delete(origin) }
            pins[origin] = stored
            noteForPhone(.notKept, origin)
            return false
        }
        pins[origin] = approval.pin
        pinUnreadable.remove(origin)
        pinLost.remove(origin)
        markPinned(origin)
        // A sign-out the hub has not heard stays owed until the new token has been used: the hub replaces this install's old
        // session only at the new token's first request (`newSignInUsed`).
        setOwed(origin, false)
        tokens[origin] = approval.token
        states[origin] = .signedIn
        return true
    }

    /// The new token's first request succeeded: the hub has replaced this install's old session, so a sign-out it never heard
    /// is moot.
    func newSignInUsed(_ origin: HubOrigin) async {
        guard unheard.removeValue(forKey: origin) != nil else { return }
        try? await pending.delete(origin)
    }

    /// The new token lapsed before its first request: signed out, with the sentence that says so. The vouched pin stays (it was
    /// vouched); the token goes; a sign-out the hub has not heard is still owed.
    func lapsed(_ origin: HubOrigin) {
        tokens.removeValue(forKey: origin)
        states[origin] = .signedOut(.linkLapsed)
        forget(origin)
    }

    /// Ends the request this hub's sheet waits on, and takes the sheet away: the sheet's close, whatever the sheet shows
    /// (a failure has no request). The core cancels on the hub.
    func closePhoneSheet(_ origin: HubOrigin) async {
        phoneSheets[origin] = nil
        guard let request = phoneRequests.removeValue(forKey: origin) else { return }
        await request.attempt.cancel()
    }

    /// Ends the requests of every hub but `kept` (a change of hub address or module while a sheet waits).
    func endPhoneRequests(except kept: HubOrigin? = nil) async {
        for origin in Array(phoneRequests.keys) where origin != kept { await closePhoneSheet(origin) }
        for origin in Array(phoneSheets.keys) where origin != kept { phoneSheets[origin] = nil }
    }

    /// Hands over every request still waiting, whatever hub it is for, and takes their sheets away: the app's quit ends them
    /// without needing this model any more.
    func takePhoneRequests() -> [any LinkAttempt] {
        let all = phoneRequests.values.map(\.attempt)
        phoneRequests.removeAll()
        phoneSheets.removeAll()
        return all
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
        clearPhoneNote(origin)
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
        // The page's Cancel is the person's no, as closing the sheet is: the command stays undone and is not retried.
        if StepUpCallback.isCancel(callback, state: state) { throw HubFailure.stepUp(.cancelled) }
        guard StepUpCallback.accepts(callback, state: state) else { throw HubFailure.stepUp(.refused) }
    }

    /// The person signs this Mac out: the hub is told (it ends the session as a revocation), and the token goes either
    /// way. When the hub cannot be told, the window says it has not heard it yet, and it is sent later.
    func signOut(hub: any Hub, origin: HubOrigin) async {
        var told = true
        // A hub that does not show the key this Mac pinned cannot be told: nothing is sent, and the sign-out is not kept to be
        // retried for ever against the same refusal.
        var unverified = false
        do {
            try await hub.signOut()
        } catch let failure as HubFailure where failure.isSignedOut {
            told = true
        } catch HubFailure.identityMismatch {
            told = false
            unverified = true
        } catch {
            told = false
        }
        // The hub object the window keeps no longer holds the token.
        hub.clearToken()
        // A hub that did not hear it is told later: the token is held for that alone.
        if !told, !unverified, let token = tokens[origin] {
            unheard[origin] = token
            try? await pending.save(token, for: origin)
        }
        tokens[origin] = nil
        forget(origin)
        await forgetting?.value
        let stuck = owed.contains(origin.value)
        states[origin] = .signedOut(stuck ? .keychainStuck : unverified ? .signedOutUnverified : told ? .signedOutHere : .signedOutUnreached)
    }

    /// The token held to tell the hub of a sign-out it has not heard, if any.
    func unheardToken(_ origin: HubOrigin) -> DeviceToken? { unheard[origin] }

    /// A sign-out that was kept to be sent can never be: the hub does not show the key this Mac pinned. It is given up (never
    /// retried for ever), and the token is let go.
    func abandoned(_ origin: HubOrigin) async {
        guard unheard.removeValue(forKey: origin) != nil else { return }
        try? await pending.delete(origin)
        if state(origin) == .signedOut(.signedOutUnreached) { states[origin] = .signedOut(.signedOutUnverified) }
    }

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
    /// Set when a new attempt could not start: the sheet then says why instead of a code, and only closes.
    var problem: SignInLine? = nil
}

extension HubPin {
    /// The version in the pin's statement (`TlsKeyStatement.version`, in the signed bytes, base64url), when it reads.
    var statementVersion: Int? {
        var text = statement.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while text.count % 4 != 0 { text += "=" }
        guard let data = Data(base64Encoded: text),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return object["version"] as? Int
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
    static var fallback: String {
        #if os(macOS)
        "Mac"
        #else
        "iPhone"
        #endif
    }

    static func current() -> String {
        #if os(macOS)
        let name = (SCDynamicStoreCopyComputerName(nil, nil) as String?)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return name.isEmpty ? fallback : String(name.prefix(SignInRequest.deviceLimit))
        #else
        return fallback
        #endif
    }
}
