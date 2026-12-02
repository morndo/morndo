// The sign-in with a phone after review (S8b round 3): what the sheet says, the stored pin on the asking client, the hub's
// refusals in their own words, a sheet that always closes, an owed sign-out that waits for the new token's first use, stale
// words, one sign-in at a time, a change of hub while the sheet waits, the core wrapper's error mapping, a pin problem that
// reaches the model as the stop it is, and a stop for an identity check that answered an error. Made-up data only.

import AppKit
import Foundation
import MorndoCore
import Testing
@testable import Morndo

// MARK: Test rig

@MainActor
private struct Rig {
    let model: AppModel
    let script: SignInScript
    let tokens: MemoryTokenStore
    let pins: MemoryPinStore
    let auth: SignInModel
}

/// A token store whose first read fails (the Keychain item cannot be read), and reads again after.
private final class FlakyTokens: TokenStore, @unchecked Sendable {
    private let lock = NSLock()
    private var failed = false
    private var token: DeviceToken?
    init(token: DeviceToken?) { self.token = token }
    func load(_ origin: HubOrigin) async throws -> DeviceToken? {
        try lock.withLock {
            if !failed { failed = true; throw KeychainFailure(status: -25308) }
            return token
        }
    }
    func save(_ token: DeviceToken, for origin: HubOrigin) async throws { lock.withLock { self.token = token } }
    func delete(_ origin: HubOrigin) async throws { lock.withLock { token = nil } }
}

@MainActor
private func rig(token: String? = nil, pin: HubPin? = nil, tokens store: (any TokenStore)? = nil, dev: URL? = nil,
                 retries: [Duration] = [.seconds(10)]) async -> Rig {
    let script = SignInScript()
    let tokens = MemoryTokenStore()
    let pins = MemoryPinStore()
    if let token { try? await tokens.save(DeviceToken(token), for: SignInFixtures.origin) }
    if let pin { try? await pins.save(pin, for: SignInFixtures.origin) }
    let options = LaunchOptions(hubURL: SignInFixtures.hub, hubURLDev: dev, viewer: nil, windowSize: nil, resetState: true)
    let pending = MemoryTokenStore()
    let auth = SignInModel(store: store ?? tokens, sheet: ScriptedSheet(), device: "Fixture Mac", install: "fixture-install",
                           notes: MemoryStore(), pending: pending, pins: pins)
    let model = AppModel(options: options, store: MemoryStore(), makeHub: { script.make($0) }, signIn: auth, signOutRetryDelays: retries, display: .plain)
    return Rig(model: model, script: script, tokens: tokens, pins: pins, auth: auth)
}

@MainActor
private func settle(_ condition: () -> Bool, within: Duration = .seconds(3)) async -> Bool {
    let deadline = ContinuousClock.now + within
    while ContinuousClock.now < deadline {
        if condition() { return true }
        try? await Task.sleep(for: .milliseconds(10))
    }
    return condition()
}

@MainActor
private func startPhone(_ app: Rig) async -> (run: Task<Void, Never>, link: ScriptedLink)? {
    let before = app.script.links.count
    let run = Task { @MainActor in await app.model.signInWithPhone() }
    guard await settle({ app.script.links.count > before && app.script.links.last?.collecting == true && app.model.linkSheet != nil }),
          let link = app.script.links.last else { run.cancel(); return nil }
    return (run, link)
}

/// A pin whose statement is the signed bytes of a version, as the hub makes it (base64url JSON).
private func pin(_ fingerprint: String = SignInFixtures.pin.fingerprint, version: Int) -> HubPin {
    let json = #"{"origin":"https://hub.example.test","version":\#(version),"keys":[]}"#
    let statement = Data(json.utf8).base64EncodedString()
        .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    return HubPin(publicKey: "fixture-key-one", fingerprint: fingerprint, statement: statement, statementSignature: "fixture-signature-\(version)")
}

private let changed = HubFailure.identityMismatch(pinned: SignInFixtures.pin.fingerprint, presented: SignInFixtures.otherFingerprint)

@MainActor struct SignInPhoneFixTests {
    // MARK: 1. What the sheet says

    @Test func theSheetSaysWhatIsTrueAboutHowToApprove() {
        let words = PhoneSignInWords.instructions(hub: "hub.example.test").lowercased()
        #expect(words.contains("scan") && words.contains("same six digits") && words.contains("passkey") && words.contains("signed in to morndo"))
        // No second way: the digits alone approve nothing, and the key in the address never travels as text.
        for forbidden in ["type", "link page", "open the hub", "copy", "address", "paste"] {
            #expect(!words.contains(forbidden), "the sheet does not say \"\(forbidden)\": \(words)")
        }
        #expect(PhoneSignInWords.noDevice.contains("passkey sign-in"), "no such device: the passkey sign-in")
    }

    // MARK: 2. The stored pin on the asking client

    @Test func theRequestIsMadeWithTheStoredPinAndNoToken() async throws {
        let app = await rig(token: "fixture-token-kept", pin: SignInFixtures.pin)
        app.script.readFailure = changed
        await app.model.start()
        #expect(await settle { app.model.identityStop != nil })
        app.script.readFailure = nil
        let (run, link) = try #require(await startPhone(app))
        let asking = try #require(app.script.made.last)
        #expect(asking.token == nil, "no token goes to a hub that did not show its key")
        #expect(asking.pin == SignInFixtures.pin, "the pin this Mac keeps, so the core can apply the version rule")
        await app.model.closeLinkSheet()
        link.end(.cancelled)
        await run.value
    }

    @Test func aVouchWithAnOlderStatementOfThePinnedKeyIsRefusedAndTheOldStateStays() async throws {
        let origin = SignInFixtures.origin
        let kept = pin(version: 5)
        let app = await rig(token: "fixture-token-kept", pin: kept)
        app.script.readFailure = changed
        await app.model.start()
        #expect(await settle { app.model.identityStop != nil })
        let stop = try #require(app.model.identityStop)
        app.script.readFailure = nil
        let (run, link) = try #require(await startPhone(app))
        link.approve(token: "fixture-token-new", pin: pin(version: 3))
        await run.value
        #expect(app.pins.peek(origin) == kept, "the old pin stays")
        #expect(app.tokens.peek(origin) == DeviceToken("fixture-token-kept"), "so does the token")
        #expect(app.model.identityStop == stop && app.model.needsSignIn, "and the stop")
        #expect(app.model.signInWords == SignInLine.linkNotProven.words(hub: "hub.example.test"))
        // The same key at a newer version is what a vouch may bring.
        let (again, second) = try #require(await startPhone(app))
        second.approve(token: "fixture-token-new", pin: pin(version: 6))
        await again.value
        #expect(app.pins.peek(origin) == pin(version: 6) && app.model.signedIn)
    }

    // MARK: 3. The hub's refusals in their own words

    @Test func theHubsRefusalsAtTheStartSayWhatHappenedAndWhatToDo() async throws {
        let cases: [(SignInFailure, SignInLine)] = [(.linkFull, .linkFull), (.tooManyTries, .linkTooMany), (.refused, .refused)]
        var seen: Set<String> = []
        for (failure, line) in cases {
            let app = await rig()
            await app.model.start()
            app.script.linkStart = .failure(failure)
            await app.model.signInWithPhone()
            let words = try #require(app.model.signInWords)
            #expect(words == line.words(hub: "hub.example.test"))
            seen.insert(words)
        }
        #expect(seen.count == 3, "three different sentences")
        let full = SignInLine.linkFull.words(hub: "hub.example.test"), many = SignInLine.linkTooMany.words(hub: "hub.example.test")
        #expect(full.contains("three") && full.contains("wait") && !full.contains("taken too long"))
        #expect(many.contains("Too many") && many.contains("Wait") && !many.contains("cannot be reached"))
        #expect(SignInLine.linkCollected.words(hub: "x").contains("already answered"))
        #expect(!SignInLine.linkCollected.words(hub: "x").contains("ran out"))
    }

    // MARK: 4. The sheet can always be closed

    @Test func aSecondAttemptThatCannotStartLeavesASheetThatSaysWhyAndCloses() async throws {
        let app = await rig()
        await app.model.start()
        let first = try #require(await startPhone(app))
        app.script.linkStart = .failure(.linkFull)
        await app.model.signInWithPhone()
        #expect(first.link.cancels == 1, "the old request ended")
        await first.run.value
        let shown = try #require(app.model.linkSheet, "the sheet stays, with the reason")
        #expect(shown.problem == .linkFull && shown.code.isEmpty && shown.qrURL.isEmpty, "no dead code and QR")
        await app.model.closeLinkSheet()
        #expect(app.model.linkSheet == nil, "Cancel and Escape close it")
    }

    // MARK: 5. A sign-out the hub has not heard waits for the new token's first use

    @Test func anOwedSignOutIsDroppedOnlyAfterTheNewTokensFirstRequestSucceeds() async throws {
        for lapses in [false, true] {
            let origin = SignInFixtures.origin
            let app = await rig(token: "fixture-token-old", pin: SignInFixtures.pin)
            await app.model.start()
            #expect(app.model.signedIn)
            app.script.signOut = .failure(.unreachable("down"))
            await app.model.signOut()
            #expect(app.auth.unheardToken(origin) == DeviceToken("fixture-token-old"), "the hub has not heard the sign-out")
            let (run, link) = try #require(await startPhone(app))
            if lapses { app.script.readFailure = SignInFixtures.unauthorized }
            link.approve(token: "fixture-token-new", pin: SignInFixtures.pin)
            await run.value
            if lapses {
                #expect(!app.model.signedIn)
                #expect(app.auth.unheardToken(origin) == DeviceToken("fixture-token-old"), "a lapsed sign-in leaves the old session owed")
            } else {
                #expect(app.model.signedIn)
                #expect(app.auth.unheardToken(origin) == nil, "the first request replaced the old session on the hub")
            }
        }
    }

    // MARK: 6. Stale words

    @Test func aFailedPhoneAttemptsWordsNeverReplaceALaterStatesOwn() async throws {
        let origin = SignInFixtures.origin
        let tokens = FlakyTokens(token: DeviceToken("fixture-token-kept"))
        let app = await rig(tokens: tokens)
        await app.model.start()
        #expect(app.model.keychainUnreadable)
        let (run, link) = try #require(await startPhone(app))
        link.end(.denied)
        await run.value
        #expect(app.model.signInWords == SignInLine.linkDenied.words(hub: "hub.example.test"))
        // Try again reads the token: signed in. Then the hub ends the session: the revocation's own words.
        await app.model.tryReadAgain()
        #expect(app.model.signedIn)
        app.auth.ended(origin)
        #expect(app.model.signInWords == SignInLine.revoked.words(hub: "hub.example.test"), "\(app.model.signInWords ?? "nil")")
    }

    // MARK: 7. One sign-in at a time

    @Test func whileOneSignInStartsOrWaitsTheOtherIsOff() async throws {
        let app = await rig()
        await app.model.start()
        app.script.linkDelay = .milliseconds(400)
        let run = Task { @MainActor in await app.model.signInWithPhone() }
        #expect(await settle { app.model.phoneSigningIn }, "starting already shows progress")
        #expect(app.model.signingIn)
        await app.model.signIn()
        #expect(app.script.registrations.isEmpty && app.script.identityChecks.isEmpty, "no passkey sheet beside the phone")
        #expect(await settle { app.model.linkSheet != nil })
        await app.model.signIn()
        #expect(app.script.registrations.isEmpty, "nor while the sheet waits")
        await app.model.closeLinkSheet()
        await run.value
        #expect(!app.model.phoneSigningIn && !app.model.signingIn)

        // And the other way: the phone does not start while the passkey sheet is open.
        let other = await rig()
        await other.model.start()
        other.script.identityDelay = .milliseconds(400)
        let passkey = Task { @MainActor in await other.model.signIn() }
        #expect(await settle { other.model.signingIn })
        await other.model.signInWithPhone()
        #expect(other.script.links.isEmpty, "no phone request while the passkey sign-in runs")
        await passkey.value
    }

    // MARK: 8. A change of hub while the sheet waits, and the quit

    @Test func changingTheModuleOrTheAddressWhileTheSheetWaitsEndsThatRequest() async throws {
        let dev = URL(string: "https://dev.example.test")!
        for change in ["module", "address"] {
            // The address case starts without launch addresses (they would win over Settings), with the saved one.
            let script = SignInScript()
            let tokens = MemoryTokenStore(), pins = MemoryPinStore(), settings = MemoryStore()
            let options = LaunchOptions(hubURL: change == "module" ? SignInFixtures.hub : nil, hubURLDev: change == "module" ? dev : nil,
                                        viewer: nil, windowSize: nil, resetState: false)
            if change == "address" { settings.set(SignInFixtures.hub.absoluteString, for: .hubURL) }
            let auth = SignInModel(store: tokens, sheet: ScriptedSheet(), device: "Fixture Mac", install: "fixture-install", pins: pins)
            let model = AppModel(options: options, store: settings, makeHub: { script.make($0) }, signIn: auth, display: .plain)
            await model.start()
            let run = Task { @MainActor in await model.signInWithPhone() }
            #expect(await settle { script.links.last?.collecting == true && model.linkSheet != nil })
            let link = try #require(script.links.last)
            if change == "module" {
                await model.switchModule(to: .dev)
            } else {
                await model.setAddresses(gtm: "https://other.example.test", dev: "")
            }
            #expect(link.cancels == 1, "\(change): the request ended on its hub")
            link.end(.cancelled) // only so a failing run does not wait for ever
            await run.value
            // A late approval of it stores nothing.
            link.approve(pin: SignInFixtures.pin)
            #expect(tokens.peek(SignInFixtures.origin) == nil && pins.peek(SignInFixtures.origin) == nil)
            #expect(auth.phoneSheets.isEmpty)
        }
    }

    @Test func quittingEndsTheRequestsOfEveryOriginNotOnlyTheCurrentOne() async throws {
        let dev = URL(string: "https://dev.example.test")!
        let app = await rig(dev: dev)
        await app.model.start()
        let first = try #require(await startPhone(app))
        let devHub = app.script.make(HubEndpoint(url: dev, viewer: nil))
        let devOrigin = try #require(HubOrigin(dev))
        let second = Task { @MainActor in await app.auth.signInWithPhone(hub: devHub, origin: devOrigin) }
        #expect(await settle { app.script.links.count == 2 && app.script.links[1].collecting })
        let center = NotificationCenter()
        let hook = QuitHook(model: app.model, center: center)
        center.post(name: NSApplication.willTerminateNotification, object: nil)
        #expect(app.script.links.map(\.cancels) == [1, 1], "both ended, whatever origin: \(app.script.links.map(\.cancels))")
        _ = await second.value
        await first.run.value
        withExtendedLifetime(hook) {}
    }

    // MARK: 9. The core wrapper's error mapping

    @Test func everyLinkErrorTheCoreCanReturnReachesTheModelAsItsOwnStateAndWords() {
        let table: [(LinkError, LinkFailure, SignInLine?)] = [
            (.Denied, .denied, .linkDenied),
            (.Expired, .expired, .linkExpired),
            (.Cancelled, .cancelled, nil),
            (.Collected, .collected, .linkCollected),
            (.NotVouched, .notVouched, .linkNotVouched),
            (.IdentityMismatch(pinned: "a", presented: "b"), .identityMismatch(pinned: "a", presented: "b"), .linkNotProven),
            (.Unavailable, .unavailable, .unreachable),
        ]
        for (core, failure, _) in table { #expect(CoreHub.linkFailure(core) == failure, "\(core)") }
        let words = Set(table.compactMap(\.2).map { $0.words(hub: "hub.example.test") })
        #expect(words.count == 6, "each says its own thing: \(words)")
    }

    @Test func aLinksStartRefusalIsMappedFromTheHubsStatus() {
        func http(_ status: UInt16) -> SignInFailure { CoreHub.linkStart(MorndoCore.HubError.Http(status: status, problem: Data())) }
        #expect(http(409) == .linkFull)
        #expect(http(429) == .tooManyTries)
        #expect(http(400) == .refused && http(403) == .refused)
        #expect(http(500) == .unreachable && http(503) == .unreachable)
        #expect(CoreHub.linkStart(MorndoCore.HubError.Network(message: "down")) == .unreachable)
        #expect(CoreHub.linkStart(MorndoCore.HubError.InvalidUrl(message: "off")) == .offOrigin)
        #expect(CoreHub.linkStart(MorndoCore.HubError.IdentityMismatch(pinned: "a", presented: "")) == .identityMismatch(pinned: "a", presented: ""))
    }

    // MARK: 10. A pin problem is the stop it is, from every call

    @Test func aRefusedPinEndsEveryCallInTheStopAndNothingIsSent() async throws {
        let bad = HubPin(publicKey: "not-a-key", fingerprint: String(repeating: "ab12", count: 16), statement: "x", statementSignature: "y")
        let hub = try CoreHub(endpoint: HubEndpoint(url: URL(string: "https://hub.example.test")!, viewer: nil, token: DeviceToken("fixture-token"), pin: bad))
        func stops<T>(_ what: String, _ call: () async throws -> T) async {
            do {
                _ = try await call()
                Issue.record("\(what) went through")
            } catch HubFailure.identityMismatch {
            } catch {
                Issue.record("\(what) ended as \(error), not the identity stop")
            }
        }
        await stops("get") { try await hub.get("/brief") }
        await stops("checkLink") { try await hub.checkLink("/brief") }
        await stops("getLane") { try await hub.getLane("lane-1") }
        await stops("act") { try await hub.act(Data("{}".utf8), key: "k") }
        await stops("startStepUp") { try await hub.startStepUp(state: "s") }
        await stops("signOut") { try await hub.signOut() }
    }

    @Test func aSignOutThatFindsAnotherKeyIsNotQueuedForEverAndSaysSo() async throws {
        let origin = SignInFixtures.origin
        let app = await rig(token: "fixture-token-kept", pin: SignInFixtures.pin)
        await app.model.start()
        #expect(app.model.signedIn)
        // The hub shows another key at the moment of the sign-out: nothing is sent, nothing is kept to retry.
        app.script.hubKey = SignInFixtures.otherFingerprint
        await app.model.signOut()
        #expect(app.auth.unheardToken(origin) == nil, "no owed sign-out against a refused pin")
        #expect(app.tokens.peek(origin) == nil, "the token is gone")
        #expect(app.model.signInWords == SignInLine.signedOutUnverified.words(hub: "hub.example.test"))
        #expect(app.script.signOuts == 0, "and nothing reached the hub")
    }

    @Test func anOwedSignOutThatMeetsAnotherKeyOnRetryIsGivenUp() async throws {
        let origin = SignInFixtures.origin
        let app = await rig(token: "fixture-token-kept", pin: SignInFixtures.pin, retries: [.milliseconds(20)])
        await app.model.start()
        app.script.signOut = .failure(.unreachable("down"))
        await app.model.signOut()
        #expect(app.auth.unheardToken(origin) != nil, "queued while the hub is down")
        app.script.hubKey = SignInFixtures.otherFingerprint
        #expect(await settle { app.auth.unheardToken(origin) == nil }, "the retry finds another key and stops for good")
    }

    // MARK: 12. An identity check that answered an error status

    @Test func aStopWithNoKeyShownReadsRightAndNeverShowsAnEmptyFingerprint() async throws {
        let app = await rig(token: "fixture-token-kept", pin: SignInFixtures.pin)
        app.script.readFailure = HubFailure.identityMismatch(pinned: SignInFixtures.pin.fingerprint, presented: "")
        await app.model.start()
        #expect(await settle { app.model.identityStop != nil })
        let stop = try #require(app.model.identityStop)
        #expect(stop.pinned == HubFingerprint.display(SignInFixtures.pin.fingerprint))
        #expect(stop.presented == nil, "no empty fingerprint to show")
        #expect(app.model.identityStopOffers == [.tryAgain, .phone])
        #expect(app.model.signInWords == "hub.example.test did not prove its identity key. Nothing was sent to it, and this Mac stays signed in. Try again, or sign in with your phone.")
        #expect(app.tokens.peek(SignInFixtures.origin) == DeviceToken("fixture-token-kept"), "the token stays")
    }
}
