// The Mac keeps the hub's identity key as a pin (S8a, H50-H53): where it is kept and when, that the sheet opens only the
// address the hub registered, and that a hub which shows another key stops everything before the token goes out.
// Made-up hubs, keys, names and tokens only.

import Foundation
import MorndoCore
import Testing
@testable import Morndo

// MARK: Test doubles

/// A pin store whose reads fail: the Keychain item is there and cannot be read (not "no item").
private struct UnreadablePins: PinStore {
    func load(_ origin: HubOrigin) async throws -> HubPin? { throw KeychainFailure(status: -25308) }
    func save(_ pin: HubPin, for origin: HubOrigin) async throws {}
    func delete(_ origin: HubOrigin) async throws {}
}

/// A token store that keeps nothing: the Keychain refused the token.
private struct RefusingTokens: TokenStore {
    func load(_ origin: HubOrigin) async throws -> DeviceToken? { nil }
    func save(_ token: DeviceToken, for origin: HubOrigin) async throws { throw KeychainFailure(status: -25293) }
    func delete(_ origin: HubOrigin) async throws {}
}

/// A relay whose every call finds another key on the hub.
private struct ChangedKeyRelay: LaneRelay {
    func call(_ method: String, params: Data, key: String?, byPerson: Bool) async throws -> Data {
        throw SessionRelayError.IdentityMismatch(pinned: SignInFixtures.pin.fingerprint, presented: SignInFixtures.otherFingerprint)
    }
    func close() {}
}

/// What a window was told, from whichever thread.
private final class Told: @unchecked Sendable {
    private let lock = NSLock()
    private var told: [(String, String)] = []
    func add(_ pinned: String, _ presented: String) { lock.withLock { told.append((pinned, presented)) } }
    var all: [(String, String)] { lock.withLock { told } }
}

@MainActor
private struct Rig {
    let model: AppModel
    let script: SignInScript
    let tokens: MemoryTokenStore
    let pins: MemoryPinStore
    let sheet: ScriptedSheet
}

@MainActor
private func rig(token: String? = nil, pin: HubPin? = nil, store: (any TokenStore)? = nil, pins pinStore: (any PinStore)? = nil) async -> Rig {
    let script = SignInScript()
    let tokens = MemoryTokenStore()
    let pins = MemoryPinStore()
    let sheet = ScriptedSheet()
    if let token { try? await tokens.save(DeviceToken(token), for: SignInFixtures.origin) }
    if let pin { try? await pins.save(pin, for: SignInFixtures.origin) }
    let options = LaunchOptions(hubURL: SignInFixtures.hub, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
    let signIn = SignInModel(store: store ?? tokens, sheet: sheet, device: "Fixture Mac", install: "fixture-install", pins: pinStore ?? pins)
    let model = AppModel(options: options, store: MemoryStore(), makeHub: { script.make($0) }, signIn: signIn, display: .plain)
    return Rig(model: model, script: script, tokens: tokens, pins: pins, sheet: sheet)
}

@MainActor
private func settle(_ condition: () -> Bool, within: Duration = .seconds(2)) async -> Bool {
    let deadline = ContinuousClock.now + within
    while ContinuousClock.now < deadline {
        if condition() { return true }
        try? await Task.sleep(for: .milliseconds(10))
    }
    return condition()
}

// MARK: Where the pin is kept

@MainActor struct SignInPinTests {
    @Test func firstSheetSignInKeepsThePinWithTheTokenAndSignOutKeepsThePin() async throws {
        let pin = SignInFixtures.pin
        let origin = SignInFixtures.origin
        // The pin is saved only with a token: a sign-in that ends before the token is kept leaves none.
        let cancelled = await rig()
        await cancelled.model.start()
        cancelled.sheet.reply = .cancel
        await cancelled.model.signIn()
        #expect(cancelled.pins.peek(origin) == nil, "a cancelled sheet pins nothing")
        let refused = await rig()
        await refused.model.start()
        refused.script.exchange = .failure(.refused)
        await refused.model.signIn()
        #expect(refused.pins.peek(origin) == nil, "a refused code pins nothing")
        let unkept = await rig(store: RefusingTokens())
        await unkept.model.start()
        await unkept.model.signIn()
        #expect(unkept.model.signInWords == SignInLine.notKept.words(hub: "hub.example.test"))
        #expect(unkept.pins.peek(origin) == nil, "a token the Keychain did not keep leaves no pin either")

        // The first sheet sign-in to an origin keeps the key the hub proved, with the token.
        let app = await rig()
        await app.model.start()
        #expect(app.model.pinDisplay == nil, "nothing pinned yet: Settings shows nothing")
        await app.model.signIn()
        #expect(app.script.identityChecks.count == 1 && app.script.identityChecks[0] == nil, "the first sign-in hands the hub no pin")
        #expect(app.pins.peek(origin) == pin, "the key the hub proved is kept")
        #expect(try await app.tokens.load(origin) == DeviceToken("fixture-token-one"))
        #expect(app.model.signedIn)
        // Settings shows its display form: the console's, sixty-four hex digits in groups of four.
        let shown = try #require(app.model.pinDisplay)
        #expect(shown == Array(repeating: ["ab12"], count: 16).flatMap { $0 }.joined(separator: " "))
        #expect(shown.split(separator: " ").count == 16 && shown.split(separator: " ").allSatisfy { $0.count == 4 })

        // Sign out deletes the token, not the pin.
        await app.model.signOut()
        #expect(app.tokens.peek(origin) == nil, "the token goes")
        #expect(app.pins.peek(origin) == pin, "the pin stays")
        #expect(app.model.pinDisplay == shown)

        // The next sign-in hands the pin to the hub and keeps it; a newer statement of the same key replaces the old one.
        let newer = HubPin(publicKey: pin.publicKey, fingerprint: pin.fingerprint, statement: "fixture-statement-two", statementSignature: "fixture-signature-two")
        app.script.identity = .success(newer)
        await app.model.signIn()
        #expect(app.script.identityChecks.count == 2 && app.script.identityChecks[1] == pin, "the pin goes to the hub")
        #expect(app.pins.peek(origin) == newer, "the same key's newer statement is kept")
        #expect(app.pins.peek(origin)?.fingerprint == pin.fingerprint, "the key itself is never replaced")
        #expect(app.model.signedIn)
    }

    @Test func aTokenFromBeforeS8PinsAtItsNextStart() async {
        let app = await rig(token: "fixture-token-kept")
        app.script.reported = SignInFixtures.pin
        await app.model.start()
        #expect(app.model.signedIn)
        #expect(app.pins.peek(SignInFixtures.origin) == SignInFixtures.pin, "the key the core proved on the first read is kept")
        #expect(app.script.made.first?.pin == nil, "no pin was kept before, so none went to the hub")
    }

    @Test func aKeptPinGoesToEveryHubMadeWithTheToken() async {
        let app = await rig(token: "fixture-token-kept", pin: SignInFixtures.pin)
        await app.model.start()
        #expect(app.script.made.first?.pin == SignInFixtures.pin)
        #expect(app.script.made.first?.token == DeviceToken("fixture-token-kept"))
        #expect(app.model.pinDisplay != nil)
    }

    @Test func aPinTheKeychainCannotReadIsNotNoPin() async {
        let app = await rig(token: "fixture-token-kept", pins: UnreadablePins())
        await app.model.start()
        #expect(app.model.keychainUnreadable, "the window says the Keychain could not be read")
        #expect(app.script.made.allSatisfy { $0.token == nil }, "the token is not sent without the pin that guards it")
        await app.model.signIn()
        #expect(app.sheet.presented.isEmpty && app.script.registrations.isEmpty, "and no sign-in starts on a key it cannot check")
    }

    @Test func theDisplayFormIsTheConsolesAndShowsWhateverElseTheCoreNames() {
        #expect(HubFingerprint.display(String(repeating: "AB12", count: 16)) == Array(repeating: "ab12", count: 16).joined(separator: " "))
        #expect(HubFingerprint.display("") == "none shown", "an answer that named no key")
        // A TLS key the statement does not list comes back as its SPKI hash in base64url: shown as it is.
        #expect(HubFingerprint.display("q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJq8A") == "q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJq8A")
    }
}

// MARK: The sheet

@MainActor struct SignInSheetTests {
    @Test func theSheetOpensOnlyTheAddressTheHubRegistered() async throws {
        let app = await rig()
        await app.model.start()
        await app.model.signIn()
        let registration = try #require(app.script.registrations.first)
        #expect(app.script.registrations.count == 1)
        // The hub's answer, as the scripted hub makes it from the registered state: the flow and nothing else.
        let registered = try #require(URL(string: "https://hub.example.test/pair/app?flow=fixture-flow-\(registration.state)"))
        #expect(app.sheet.presented == [registered], "the sheet presents exactly the registration's url")
        #expect(registration.state.count >= 43)
        #expect(registration.device == "Fixture Mac" && registration.install == "fixture-install")
        // The exchange sends the verifier of the registered challenge.
        let exchange = try #require(app.script.exchanges.first)
        #expect(pkceS256Challenge(verifier: exchange.verifier) == registration.challenge)
        #expect(exchange.code == "fixture-code")
        // The hub proved its key before it was asked to register, and nothing went out with a token.
        #expect(app.script.steps == ["identity", "sheet", "exchange"])
        #expect(app.script.made.dropLast().allSatisfy { $0.token == nil }, "the registration and the exchange run on a hub without a token: only the hub made after the sign-in has one")
    }

    @Test func aHubOnThisMacOverPlainHttpIsRegisteredWithAndItsOwnPageOpens() async throws {
        // H50, A-S8-5: a hub on this Mac over plain http signs in as before. Its page is on its own origin, which the
        // sheet opens; the rule that a page off the hub's origin opens nothing is the same one.
        let hub = try #require(URL(string: "http://127.0.0.1:4100"))
        let script = SignInScript()
        let sheet = ScriptedSheet()
        let options = LaunchOptions(hubURL: hub, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let signIn = SignInModel(store: MemoryTokenStore(), sheet: sheet, device: "Fixture Mac", install: "fixture-install")
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { script.make($0) }, signIn: signIn, display: .plain)
        await model.start()
        await model.signIn()
        let registration = try #require(script.registrations.first)
        let page = try #require(sheet.presented.first)
        #expect(sheet.presented.count == 1)
        #expect(page.scheme == "http" && page.host() == "127.0.0.1" && page.port == 4100 && page.path() == "/pair/app")
        #expect(page.absoluteString == "http://127.0.0.1:4100/pair/app?flow=fixture-flow-\(registration.state)")
        #expect(script.steps == ["identity", "sheet", "exchange"])
        #expect(model.signedIn)
    }

    @Test func aUrlOffTheHubsOriginOpensNothing() async {
        let off: [(String, URL)] = [
            ("another host", URL(string: "https://evil.example.test/pair/app?flow=fixture-flow")!),
            ("another scheme", URL(string: "http://hub.example.test/pair/app?flow=fixture-flow")!),
            ("another port", URL(string: "https://hub.example.test:8443/pair/app?flow=fixture-flow")!),
        ]
        for (name, url) in off {
            let app = await rig()
            await app.model.start()
            app.script.sheetPage = { _ in .success(url) }
            await app.model.signIn()
            #expect(app.sheet.presented.isEmpty, "\(name): the sheet opens nothing")
            #expect(app.script.exchanges.isEmpty, "\(name): nothing is exchanged")
            #expect(app.model.signInWords == SignInLine.noSheet.words(hub: "hub.example.test"), "\(name)")
            #expect(app.pins.peek(SignInFixtures.origin) == nil && app.tokens.peek(SignInFixtures.origin) == nil, "\(name): nothing kept")
        }
    }

    @Test func cancelOnThePageIsACancelWhetherOrNotTheHubHadAnsweredYet() async {
        // Cancel before the hub answered carries no state; after, the registered one. Another state is not ours.
        let cases: [(String, ScriptedSheet.Reply, SignInLine)] = [
            ("no state", .pageCancelNoState, .cancelled),
            ("our state", .pageCancelOurState, .cancelled),
            ("another state", .pageCancelOtherState, .notThisRequest),
        ]
        for (name, reply, line) in cases {
            let app = await rig()
            await app.model.start()
            app.sheet.reply = reply
            await app.model.signIn()
            #expect(app.model.signInWords == line.words(hub: "hub.example.test"), "\(name)")
            #expect(app.script.exchanges.isEmpty && app.tokens.peek(SignInFixtures.origin) == nil && app.pins.peek(SignInFixtures.origin) == nil, "\(name): nothing exchanged or kept")
        }
    }

    @Test func aRegistrationTheHubRefusesOpensNoSheet() async {
        let app = await rig()
        await app.model.start()
        app.script.sheetPage = { _ in .failure(.refused) }
        await app.model.signIn()
        #expect(app.sheet.presented.isEmpty)
        #expect(app.model.signInWords == SignInLine.refused.words(hub: "hub.example.test"))
        app.script.sheetPage = { _ in .failure(.unreachable) }
        await app.model.signIn()
        #expect(app.model.signInWords == SignInLine.unreachable.words(hub: "hub.example.test"))
        #expect(app.sheet.presented.isEmpty)
    }
}

// MARK: A hub that is not the one this Mac pinned

@MainActor struct IdentityMismatchTests {
    private let changed = HubFailure.identityMismatch(pinned: SignInFixtures.pin.fingerprint, presented: SignInFixtures.otherFingerprint)

    @Test func anIdentityMismatchStopsKeepsTheTokenUnsentAndOffersOnlyThePhone() async throws {
        // The stop offers Try again and Sign in with your phone (S8b): a link sign-in that vouches for the new key replaces
        // the pin and ends the stop (H52).
        let origin = SignInFixtures.origin
        let app = await rig(token: "fixture-token-kept", pin: SignInFixtures.pin)
        app.script.readFailure = changed
        await app.model.start()
        #expect(await settle { app.model.identityStop != nil })
        // The stop names both fingerprints, in the console's form.
        let stop = try #require(app.model.identityStop)
        #expect(stop.pinned == HubFingerprint.display(SignInFixtures.pin.fingerprint))
        #expect(stop.presented == HubFingerprint.display(SignInFixtures.otherFingerprint))
        #expect(stop.pinned != stop.presented)
        #expect(app.model.needsSignIn, "the window shows the stop instead of the hub's pages")
        #expect(app.model.signInWords?.contains("hub.example.test") == true)
        #expect(app.model.identityStopOffers == [.tryAgain, .phone], "Try again, and Sign in with your phone: no sheet, no trust anyway")
        // No read, feed or command went out with the token.
        #expect(app.script.sentWithToken == 0)
        #expect(app.script.reads == 0)
        #expect(app.script.listeners == 0, "no feed for a hub that did not prove its key")
        // The token stays stored, and so does the pin.
        #expect(app.tokens.peek(origin) == DeviceToken("fixture-token-kept"), "the stop does not sign this Mac out")
        #expect(app.pins.peek(origin) == SignInFixtures.pin, "and the pin is not replaced")
        try? await Task.sleep(for: .milliseconds(300))
        #expect(app.script.reads == 0 && app.script.sentWithToken == 0, "nothing asks again on its own")
        // Sign in opens no sheet for that origin, and does not even ask the hub for its key.
        let checks = app.script.identityChecks.count
        await app.model.signIn()
        #expect(app.sheet.presented.isEmpty && app.script.registrations.isEmpty, "no sheet, no registration")
        #expect(app.script.identityChecks.count == checks)
        #expect(app.model.identityStop != nil)
        // Try again with the same hub: still stopped, still nothing sent.
        await app.model.tryAgain()
        #expect(await settle { app.model.identityStop != nil })
        #expect(app.script.sentWithToken == 0 && app.script.listeners == 0)
        #expect(app.tokens.peek(origin) == DeviceToken("fixture-token-kept"))
        // The hub shows the pinned key again: Try again goes on with the token.
        app.script.readFailure = nil
        await app.model.tryAgain()
        #expect(app.model.signedIn && app.model.identityStop == nil && !app.model.needsSignIn)
        #expect(app.script.sentWithToken > 0)
        #expect(app.pins.peek(origin) == SignInFixtures.pin)

        // The hub changes its key again, and this time the person signs in with the phone: the key a signed-in device
        // vouched for replaces the pin together with the new token, and the stop ends.
        let hub = try #require(app.script.hubs.last)
        await Task.detached { hub.emit(.identityChanged(pinned: SignInFixtures.pin.fingerprint, presented: SignInFixtures.otherFingerprint)) }.value
        #expect(await settle { app.model.identityStop != nil })
        #expect(app.model.identityStopOffers.contains(.phone))
        let vouched = HubPin(publicKey: "fixture-key-two", fingerprint: SignInFixtures.otherFingerprint,
                             statement: "fixture-statement-two", statementSignature: "fixture-signature-two")
        let run = Task { @MainActor in await app.model.signInWithPhone() }
        #expect(await settle { app.script.links.last?.collecting == true })
        #expect(app.model.identityStop != nil, "the stop stays while the sheet waits")
        app.script.links[0].approve(token: "fixture-token-phone", pin: vouched)
        await run.value
        #expect(app.pins.peek(origin) == vouched, "a link sign-in vouching for the new key replaces the pin")
        #expect(app.tokens.peek(origin) == DeviceToken("fixture-token-phone"))
        #expect(app.model.identityStop == nil && app.model.signedIn)
        #expect(app.script.made.last?.pin == vouched && app.script.made.last?.token == DeviceToken("fixture-token-phone"))
    }

    @Test func aFeedThatFindsAnotherKeyStopsTheWindowToo() async throws {
        let app = await rig(token: "fixture-token-kept", pin: SignInFixtures.pin)
        await app.model.start()
        let hub = try #require(app.script.hubs.last)
        #expect(hub.base.listenerCount == 1)
        // As the core does after a drop: from its delivery thread, with both fingerprints.
        await Task.detached { hub.emit(.identityChanged(pinned: SignInFixtures.pin.fingerprint, presented: SignInFixtures.otherFingerprint)) }.value
        #expect(await settle { app.model.identityStop != nil })
        #expect(await settle { hub.base.listenerCount == 0 }, "the feed ends, as on 4401")
        #expect(app.tokens.peek(SignInFixtures.origin) == DeviceToken("fixture-token-kept"), "the token stays")
        #expect(app.model.identityStop?.presented == HubFingerprint.display(SignInFixtures.otherFingerprint))
    }

    @Test func aRelayThatFindsAnotherKeyStopsTheWindowToo() async {
        let told = Told()
        let events = HubAuthEvents(signedOut: {}, stepUp: {}, identityChanged: { told.add($0, $1) })
        let relay = SignedInLaneRelay(base: ChangedKeyRelay(), events: events)
        await #expect(throws: SessionRelayError.self) { _ = try await relay.call("session.send", params: Data(), key: nil, byPerson: true) }
        #expect(told.all.count == 1 && told.all.first?.0 == SignInFixtures.pin.fingerprint && told.all.first?.1 == SignInFixtures.otherFingerprint)
    }

    @Test func aSignInToAHubWithAnotherKeyStopsBeforeTheSheet() async {
        let origin = SignInFixtures.origin
        let app = await rig(pin: SignInFixtures.pin)
        await app.model.start()
        app.script.identity = .failure(.identityMismatch(pinned: SignInFixtures.pin.fingerprint, presented: SignInFixtures.otherFingerprint))
        await app.model.signIn()
        #expect(app.model.identityStop?.presented == HubFingerprint.display(SignInFixtures.otherFingerprint))
        #expect(app.sheet.presented.isEmpty && app.script.registrations.isEmpty && app.script.exchanges.isEmpty, "no registration, no sheet, no code")
        #expect(app.pins.peek(origin) == SignInFixtures.pin, "the pin stays what it was")
        #expect(app.tokens.peek(origin) == nil)
        // And no sheet for that origin until the stop is lifted: a second press does nothing.
        let checks = app.script.identityChecks.count
        await app.model.signIn()
        #expect(app.script.identityChecks.count == checks && app.sheet.presented.isEmpty)
    }
}

// MARK: The Keychain's pin item

@Suite(.serialized) struct KeychainPinStoreTests {
    private let service = "com.morndo.Morndo.tests.pin.\(UUID().uuidString)"
    private let first = HubOrigin(URL(string: "https://hub.example.test")!)!
    private let second = HubOrigin(URL(string: "http://127.0.0.1:4100")!)!

    @Test func oneItemPerOriginInItsOwnServiceThatOutlivesTheToken() async throws {
        #expect(KeychainPinStore.appService == "com.morndo.Morndo.pin")
        let store = KeychainPinStore(service: service)
        defer { Task { try? await store.delete(first); try? await store.delete(second) } }
        #expect(try await store.load(first) == nil)
        try await store.save(SignInFixtures.pin, for: first)
        let other = HubPin(publicKey: "fixture-key-two", fingerprint: SignInFixtures.otherFingerprint, statement: "fixture-statement-x", statementSignature: "fixture-signature-x")
        try await store.save(other, for: second)
        #expect(try await store.load(first) == SignInFixtures.pin)
        #expect(try await store.load(second) == other, "one item per hub origin")
        let newer = HubPin(publicKey: SignInFixtures.pin.publicKey, fingerprint: SignInFixtures.pin.fingerprint, statement: "fixture-statement-two", statementSignature: "fixture-signature-two")
        try await store.save(newer, for: first)
        #expect(try await store.load(first) == newer, "a newer statement replaces the item")
        // It is its own item: a token's delete (sign-out) leaves it.
        let tokens = KeychainTokenStore(service: service + ".token")
        try await tokens.save(DeviceToken("fixture-keychain-token"), for: first)
        try await tokens.delete(first)
        #expect(try await store.load(first) == newer, "deleting a token never deletes the pin")
        let attributes = try #require(KeychainProbe.attributes(service: service, account: first.value))
        #expect(attributes[kSecAttrService as String] as? String == service)
        #expect(attributes[kSecAttrAccount as String] as? String == "https://hub.example.test")
        #expect((attributes[kSecAttrSynchronizable as String] as? Bool ?? false) == false, "never synchronizable")
        try await store.delete(first)
        #expect(try await store.load(first) == nil)
        #expect(try await store.load(second) == other)
    }
}
