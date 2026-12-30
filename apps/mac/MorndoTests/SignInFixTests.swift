// Round 02 of S8a's Mac half, from the fresh review: every hub that may carry the token is built with its origin's pin, a
// Keychain write never loses the item it replaces, a token whose pin is gone is a stop and not a first use, the stop says
// what is true while a sign-in is under way, and Try again asks the hub for its key before it clears the stop.
// Made-up hubs, keys, names and tokens only.

import Foundation
import MorndoCore
import Security
import Testing
@testable import Morndo

// MARK: Test doubles

/// A Keychain in memory that can be told to fail a write, and says every call it got.
final class FlakyKeychain: KeychainBackend, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String: Data] = [:]
    private var log: [String] = []
    private var updateFails = false
    private var addFails = false

    var failUpdates: Bool {
        get { lock.withLock { updateFails } }
        set { lock.withLock { updateFails = newValue } }
    }
    var failAdds: Bool {
        get { lock.withLock { addFails } }
        set { lock.withLock { addFails = newValue } }
    }

    private func key(_ service: String, _ account: String) -> String { "\(service)|\(account)" }

    func copy(service: String, account: String) throws -> Data? { lock.withLock { log.append("copy"); return items[key(service, account)] } }

    func update(service: String, account: String, data: Data) throws -> Bool {
        try lock.withLock {
            log.append("update")
            if updateFails { throw KeychainFailure(status: -25299) }
            guard items[key(service, account)] != nil else { return false }
            items[key(service, account)] = data
            return true
        }
    }

    func add(service: String, account: String, data: Data, label: String) throws {
        try lock.withLock {
            log.append("add")
            if addFails { throw KeychainFailure(status: -25299) }
            items[key(service, account)] = data
        }
    }

    func delete(service: String, account: String) throws {
        lock.withLock { log.append("delete"); items[key(service, account)] = nil }
    }

    var calls: [String] { lock.withLock { log } }
    func clearLog() { lock.withLock { log = [] } }
}

/// A pin store whose reads fail: the item is there and cannot be read.
private struct UnreadablePins: PinStore {
    func load(_ origin: HubOrigin) async throws -> HubPin? { throw KeychainFailure(status: -25308) }
    func save(_ pin: HubPin, for origin: HubOrigin) async throws {}
    func delete(_ origin: HubOrigin) async throws {}
}

private let devHub = URL(string: "https://dev.example.test")!
private let devOrigin = HubOrigin(devHub)!
private let devPin = HubPin(publicKey: "fixture-key-dev", fingerprint: String(repeating: "ef56", count: 16),
                            statement: "fixture-statement-dev", statementSignature: "fixture-signature-dev")

/// What a launch keeps on this Mac between runs: the Keychain items and the notes.
@MainActor
private final class Disk {
    let tokens = MemoryTokenStore()
    let pins = MemoryPinStore()
    let pending = MemoryTokenStore()
    let notes = MemoryStore()
}

/// One launch of the app on a disk, with a hub script of its own.
@MainActor
private func launch(_ disk: Disk, dev: URL? = nil, pins: (any PinStore)? = nil, sheet: ScriptedSheet = ScriptedSheet()) -> (AppModel, SignInScript, ScriptedSheet) {
    let script = SignInScript()
    let options = LaunchOptions(hubURL: SignInFixtures.hub, hubURLDev: dev, viewer: nil, windowSize: nil, resetState: true)
    let signIn = SignInModel(store: disk.tokens, sheet: sheet, device: "Fixture Mac", install: "fixture-install",
                             notes: disk.notes, pending: disk.pending, pins: pins ?? disk.pins)
    let model = AppModel(options: options, store: MemoryStore(), makeHub: { script.make($0) }, signIn: signIn, display: .plain)
    return (model, script, sheet)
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

// MARK: 1. No hub that may carry the token is built without its pin

@MainActor struct PinTravelsWithEveryTokenTests {
    @Test func aLinkIntoTheOtherModulesHubCarriesThatOriginsPin() async {
        let disk = Disk()
        try? await disk.tokens.save(DeviceToken("fixture-token-main"), for: SignInFixtures.origin)
        try? await disk.tokens.save(DeviceToken("fixture-token-dev"), for: devOrigin)
        try? await disk.pins.save(SignInFixtures.pin, for: SignInFixtures.origin)
        try? await disk.pins.save(devPin, for: devOrigin)
        let (model, script, _) = launch(disk, dev: devHub)
        // A hub that shows another key than the dev hub's pin: a probe made without the pin would send the token.
        script.hubKey = SignInFixtures.pin.fingerprint
        await model.start()
        let before = script.made.count
        await model.open(place: LinkPlace(module: .dev, page: .decision("d1")))
        let probes = script.made.dropFirst(before).filter { $0.token != nil }
        #expect(!probes.isEmpty, "the other module's hub was probed with its token")
        #expect(probes.allSatisfy { $0.pin == devPin }, "and with that origin's pin")
        #expect(script.sentUnpinned == 0, "no token went out to a hub that was not checked")
    }

    @Test func everyHubMadeWithATokenHasItsOriginsPin() async {
        let disk = Disk()
        try? await disk.tokens.save(DeviceToken("fixture-token-main"), for: SignInFixtures.origin)
        try? await disk.pins.save(SignInFixtures.pin, for: SignInFixtures.origin)
        let (model, script, _) = launch(disk)
        await model.start()
        await model.signOut()
        let withToken = script.made.filter { $0.token != nil }
        #expect(!withToken.isEmpty)
        #expect(withToken.allSatisfy { $0.pin == SignInFixtures.pin })
    }

    @Test func theRetryOfASignOutTheHubHasNotHeardCarriesThePinToo() async {
        let disk = Disk()
        try? await disk.tokens.save(DeviceToken("fixture-token-main"), for: SignInFixtures.origin)
        try? await disk.pins.save(SignInFixtures.pin, for: SignInFixtures.origin)
        // First launch: the person signs out while the hub is down. The token is held to tell it later.
        let (first, firstScript, _) = launch(disk)
        await first.start()
        firstScript.signOut = .failure(.unreachable("down"))
        await first.signOut()
        #expect(disk.pending.peek(SignInFixtures.origin) != nil, "the sign-out is owed")
        // Second launch: the pin is loaded for the owed token too, and the hub is told with it.
        let (second, secondScript, _) = launch(disk)
        secondScript.hubKey = SignInFixtures.pin.fingerprint
        await second.start()
        let told = secondScript.made.filter { $0.token != nil }
        #expect(!told.isEmpty, "the retry was made")
        #expect(told.allSatisfy { $0.pin == SignInFixtures.pin })
        #expect(secondScript.sentUnpinned == 0)
        #expect(secondScript.signOuts == 1, "the hub heard it")
    }

    @Test func aTokenWhosePinCannotBeReadIsNotSentOnTheRetryEither() async {
        let disk = Disk()
        try? await disk.pending.save(DeviceToken("fixture-token-owed"), for: SignInFixtures.origin)
        try? await disk.pins.save(SignInFixtures.pin, for: SignInFixtures.origin)
        let (model, script, _) = launch(disk, pins: UnreadablePins())
        script.hubKey = SignInFixtures.otherFingerprint
        await model.start()
        #expect(script.made.allSatisfy { $0.token == nil }, "no hub is made with the owed token")
        #expect(script.signOuts == 0 && script.sentUnpinned == 0)
        #expect(disk.pending.peek(SignInFixtures.origin) != nil, "it is still owed")
    }
}

// MARK: 2. A write never loses the item it replaces; a lost pin is a stop

@MainActor struct KeychainWriteTests {
    private let account = SignInFixtures.origin

    @Test func aFailedUpdateKeepsTheOldPinAndSaysSo() async throws {
        let keychain = FlakyKeychain()
        let store = KeychainPinStore(service: "fixture.pin", backend: keychain)
        try await store.save(SignInFixtures.pin, for: account)
        let newer = HubPin(publicKey: SignInFixtures.pin.publicKey, fingerprint: SignInFixtures.pin.fingerprint, statement: "fixture-statement-two", statementSignature: "fixture-signature-two")
        keychain.failUpdates = true
        keychain.clearLog()
        await #expect(throws: KeychainFailure.self) { try await store.save(newer, for: account) }
        #expect(try await store.load(account) == SignInFixtures.pin, "the old pin is still there")
        #expect(!keychain.calls.contains("delete"), "nothing was deleted before the write")
    }

    @Test func aFailedAddLeavesNothingAndSaysSo() async throws {
        let keychain = FlakyKeychain()
        let store = KeychainTokenStore(service: "fixture.token", backend: keychain)
        keychain.failAdds = true
        await #expect(throws: KeychainFailure.self) { try await store.save(DeviceToken("fixture-token-x"), for: account) }
        #expect(try await store.load(account) == nil)
        #expect(!keychain.calls.contains("delete"))
    }

    @Test func aSaveUpdatesInPlaceWhenTheItemIsThereAndAddsWhenItIsNot() async throws {
        let keychain = FlakyKeychain()
        let store = KeychainPinStore(service: "fixture.pin", backend: keychain)
        try await store.save(SignInFixtures.pin, for: account)
        #expect(keychain.calls.filter { $0 != "copy" } == ["update", "add"], "no item: the update finds none, the add makes it")
        keychain.clearLog()
        let newer = HubPin(publicKey: SignInFixtures.pin.publicKey, fingerprint: SignInFixtures.pin.fingerprint, statement: "fixture-statement-two", statementSignature: "fixture-signature-two")
        try await store.save(newer, for: account)
        #expect(keychain.calls.filter { $0 != "copy" } == ["update"], "an item there: updated in place, never deleted")
        #expect(try await store.load(account) == newer)
    }

    @Test func aTokenSavedSinceThePinExistedWhosePinIsGoneIsAStopNotAFirstUse() async {
        let disk = Disk()
        let (first, _, _) = launch(disk)
        await first.start()
        await first.signIn()
        #expect(first.signedIn && disk.pins.peek(SignInFixtures.origin) != nil)
        // The pin item is lost (a failed write elsewhere, a deleted item): the token is still there.
        try? await disk.pins.delete(SignInFixtures.origin)
        let (second, script, sheet) = launch(disk)
        script.reported = SignInFixtures.pin
        await second.start()
        #expect(second.identityStop != nil, "a stop, not a pin of whatever key answers")
        #expect(second.identityStop?.pinned == nil)
        #expect(script.made.allSatisfy { $0.token == nil } && script.sentWithToken == 0, "the token was not sent")
        #expect(disk.pins.peek(SignInFixtures.origin) == nil, "and no pin was made")
        #expect(disk.tokens.peek(SignInFixtures.origin) != nil, "the token stays stored")
        await second.signIn()
        #expect(sheet.presented.isEmpty && script.registrations.isEmpty, "no sheet either")
        await second.tryAgain()
        #expect(second.identityStop != nil && disk.pins.peek(SignInFixtures.origin) == nil, "Try again cannot make a pin from nothing")
    }

    @Test func aTokenFromBeforeThePinExistedStillPinsAtItsNextStart() async {
        let disk = Disk()
        try? await disk.tokens.save(DeviceToken("fixture-token-old"), for: SignInFixtures.origin)
        let (model, script, _) = launch(disk)
        script.reported = SignInFixtures.pin
        await model.start()
        #expect(model.signedIn && model.identityStop == nil)
        #expect(disk.pins.peek(SignInFixtures.origin) == SignInFixtures.pin, "first use, as H51 says for tokens from before S8")
    }
}

// MARK: 3. A stop during sign-in says what is true

@MainActor struct StopDuringSignInTests {
    @Test func aFirstSignInThatCannotConfirmTheHubsKeyDoesNotClaimWhatIsNotSo() async {
        let disk = Disk()
        let (model, script, sheet) = launch(disk)
        await model.start()
        script.identity = .failure(.identityMismatch(pinned: "", presented: ""))
        await model.signIn()
        let stop = model.identityStop
        #expect(stop != nil)
        #expect(stop?.pinned == nil, "there is no pin: no \"this Mac keeps this key\" line")
        let words = model.signInWords ?? ""
        #expect(words.contains("could not confirm"), "\(words)")
        #expect(words.contains("Nothing was sent"))
        #expect(!words.contains("stays signed in"), "this Mac was not signed in")
        #expect(model.identityStopOffers == [.tryAgain, .phone])
        #expect(sheet.presented.isEmpty && script.registrations.isEmpty)
    }

    @Test func aSignedInStopStillSaysTheTokenStays() async {
        let disk = Disk()
        try? await disk.tokens.save(DeviceToken("fixture-token-main"), for: SignInFixtures.origin)
        try? await disk.pins.save(SignInFixtures.pin, for: SignInFixtures.origin)
        let (model, script, _) = launch(disk)
        script.readFailure = .identityMismatch(pinned: SignInFixtures.pin.fingerprint, presented: SignInFixtures.otherFingerprint)
        await model.start()
        let words = model.signInWords ?? ""
        #expect(words.contains("stays signed in") && words.contains("Nothing was sent"), "\(words)")
        #expect(model.identityStop?.pinned == HubFingerprint.display(SignInFixtures.pin.fingerprint))
    }
}

// MARK: 4. Try again checks before it clears

@MainActor struct TryAgainChecksTests {
    @Test func withNoTokenTryAgainAsksTheHubForItsKeyAndTheStopStaysUntilItProvesIt() async {
        let disk = Disk()
        try? await disk.pins.save(SignInFixtures.pin, for: SignInFixtures.origin)
        let (model, script, sheet) = launch(disk)
        await model.start()
        script.identity = .failure(.identityMismatch(pinned: SignInFixtures.pin.fingerprint, presented: SignInFixtures.otherFingerprint))
        await model.signIn()
        #expect(model.identityStop != nil)
        let reads = script.reads
        let checks = script.identityChecks.count
        // The hub still shows another key: Try again asks, and the window does not read it anonymously.
        await model.tryAgain()
        #expect(script.identityChecks.count == checks + 1, "Try again ran the identity check")
        #expect(script.identityChecks.last == SignInFixtures.pin, "against the pin")
        #expect(model.identityStop != nil, "the stop stays")
        #expect(script.reads == reads, "and nothing was read from that hub")
        // The hub proves the pinned key: the stop clears, and the window goes on as signed out.
        script.identity = .success(SignInFixtures.pin)
        await model.tryAgain()
        #expect(model.identityStop == nil)
        #expect(script.identityChecks.count == checks + 2)
        #expect(sheet.presented.isEmpty, "Try again never opens a sheet")
    }

    @Test func aFirstSignInsStopClearsOnAValidKeyWithNoPin() async {
        let disk = Disk()
        let (model, script, _) = launch(disk)
        await model.start()
        script.identity = .failure(.identityMismatch(pinned: "", presented: ""))
        await model.signIn()
        #expect(model.identityStop != nil)
        await model.tryAgain()
        #expect(model.identityStop != nil, "an invalid answer again: still stopped")
        script.identity = .success(SignInFixtures.pin)
        await model.tryAgain()
        #expect(model.identityStop == nil, "a valid key on a first sign-in")
        #expect(disk.pins.peek(SignInFixtures.origin) == nil, "no pin without a token")
    }

    @Test func withATokenTryAgainChecksFirstAndSendsNothingUntilTheKeyIsProved() async {
        let disk = Disk()
        try? await disk.tokens.save(DeviceToken("fixture-token-main"), for: SignInFixtures.origin)
        try? await disk.pins.save(SignInFixtures.pin, for: SignInFixtures.origin)
        let (model, script, _) = launch(disk)
        script.readFailure = .identityMismatch(pinned: SignInFixtures.pin.fingerprint, presented: SignInFixtures.otherFingerprint)
        script.identity = .failure(.identityMismatch(pinned: SignInFixtures.pin.fingerprint, presented: SignInFixtures.otherFingerprint))
        await model.start()
        #expect(model.identityStop != nil)
        let made = script.made.count
        await model.tryAgain()
        #expect(script.identityChecks.last == SignInFixtures.pin)
        #expect(model.identityStop != nil)
        #expect(script.made.dropFirst(made).allSatisfy { $0.token == nil }, "no hub with the token was made while the key is not proved")
        #expect(script.sentWithToken == 0)
    }
}

// MARK: 5. The runs leave nothing in the Keychain

@Suite(.serialized) struct ForgetTests {
    @Test func theDebugForgetRemovesTheTokenThePendingSignOutAndThePinOfEachOrigin() async throws {
        #if DEBUG
        let service = "com.morndo.Morndo.tests.forget.\(UUID().uuidString)"
        let tokens = KeychainTokenStore(service: service)
        let pending = KeychainTokenStore(service: service + ".pending-sign-out")
        let pins = KeychainPinStore(service: service + ".pin")
        for origin in [SignInFixtures.origin, devOrigin] {
            try await tokens.save(DeviceToken("fixture-token-forget"), for: origin)
            try await pending.save(DeviceToken("fixture-token-owed"), for: origin)
            try await pins.save(SignInFixtures.pin, for: origin)
        }
        await DebugForget.run(service: service, origins: [SignInFixtures.origin, devOrigin])
        for origin in [SignInFixtures.origin, devOrigin] {
            #expect(try await tokens.load(origin) == nil)
            #expect(try await pending.load(origin) == nil)
            #expect(try await pins.load(origin) == nil)
        }
        #endif
    }
}
