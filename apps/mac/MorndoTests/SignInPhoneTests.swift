// The Mac signs in with a phone (S8b, H23 as H51 amends it; H52's recovery): a code and a QR while it waits, a request that
// ends when the sheet closes, and a vouched key that replaces the pin together with the token. Made-up hubs, keys, names
// and tokens only.

import Foundation
import MorndoCore
import Testing
@testable import Morndo

@MainActor
private struct Rig {
    let model: AppModel
    let script: SignInScript
    let tokens: MemoryTokenStore
    let pins: MemoryPinStore
    let auth: SignInModel
}

@MainActor
private func rig(token: String? = nil, pin: HubPin? = nil, tokens store: (any TokenStore)? = nil, pins pinStore: (any PinStore)? = nil) async -> Rig {
    let script = SignInScript()
    let tokens = MemoryTokenStore()
    let pins = MemoryPinStore()
    if let token { try? await tokens.save(DeviceToken(token), for: SignInFixtures.origin) }
    if let pin { try? await pins.save(pin, for: SignInFixtures.origin) }
    let options = LaunchOptions(hubURL: SignInFixtures.hub, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
    let auth = SignInModel(store: store ?? tokens, sheet: ScriptedSheet(), device: "Fixture Mac", install: "fixture-install", pins: pinStore ?? pins)
    let model = AppModel(options: options, store: MemoryStore(), makeHub: { script.make($0) }, signIn: auth, display: .plain)
    return Rig(model: model, script: script, tokens: tokens, pins: pins, auth: auth)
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

private let newPin = HubPin(publicKey: "fixture-key-two", fingerprint: String(repeating: "cd34", count: 16),
                            statement: "fixture-statement-two", statementSignature: "fixture-signature-two")

/// Starts the sign-in with a phone and waits until the sheet shows its code.
@MainActor
private func startPhoneSignIn(_ app: Rig) async -> (run: Task<Void, Never>, link: ScriptedLink)? {
    let run = Task { @MainActor in await app.model.signInWithPhone() }
    guard await settle({ app.script.links.last?.collecting == true && app.model.linkSheet != nil }), let link = app.script.links.last else {
        run.cancel()
        return nil
    }
    return (run, link)
}

@MainActor struct SignInPhoneTests {
    @Test func theSheetShowsTheCodeAndTheQRAddressAndAskedWithoutATokenOrAPin() async throws {
        let app = await rig()
        await app.model.start()
        let (run, link) = try #require(await startPhoneSignIn(app))
        let sheet = try #require(app.model.linkSheet)
        #expect(sheet.code == "135790" && sheet.qrURL == link.qrURL && sheet.expiresAt == link.expiresAt)
        #expect(link.device == "Fixture Mac" && link.install == "fixture-install")
        // The request is made on a client that carries no token and no pin (H52's recovery starts there).
        #expect(app.script.made.last?.token == nil && app.script.made.last?.pin == nil)
        #expect(app.model.needsSignIn)
        await app.model.closeLinkSheet()
        await run.value
    }

    @Test func closingTheSheetEndsTheRequestAndKeepsNothing() async throws {
        let app = await rig()
        await app.model.start()
        let (run, link) = try #require(await startPhoneSignIn(app))
        #expect(link.cancels == 0)
        await app.model.closeLinkSheet()
        await run.value
        #expect(link.cancels == 1, "closing the sheet is the core's cancel: no link place stays held")
        #expect(app.model.linkSheet == nil)
        #expect(app.tokens.peek(SignInFixtures.origin) == nil && app.pins.peek(SignInFixtures.origin) == nil)
        #expect(!app.model.signedIn)
        #expect(app.model.signInWords == nil, "closing is not a failure")
    }

    @Test func aNewSignInAttemptEndsTheOldRequestAndQuittingEndsTheCurrentOne() async throws {
        let app = await rig()
        await app.model.start()
        let first = try #require(await startPhoneSignIn(app))
        let second = Task { @MainActor in await app.model.signInWithPhone() }
        #expect(await settle { app.script.links.count == 2 && app.script.links[1].collecting })
        #expect(first.link.cancels == 1, "the new attempt ended the old request")
        await first.run.value
        #expect(app.script.links[1].cancels == 0)
        #expect(app.model.linkSheet?.qrURL == app.script.links[1].qrURL, "the sheet shows the new request")
        // The first request's end does not clear what the second is showing, and signs nothing in.
        #expect(!app.model.signedIn && app.tokens.peek(SignInFixtures.origin) == nil)
        // The app's quit ends the request still open.
        await app.model.endLinkRequests()
        await second.value
        #expect(app.script.links[1].cancels == 1)
        #expect(app.model.linkSheet == nil)
    }

    @Test func anApprovedRequestKeepsTheTokenAndTheVouchedPinTogetherAndMakesTheFirstRequestAtOnce() async throws {
        let app = await rig()
        await app.model.start()
        let (run, link) = try #require(await startPhoneSignIn(app))
        link.approve(pin: SignInFixtures.pin)
        await run.value
        let origin = SignInFixtures.origin
        #expect(app.tokens.peek(origin) == DeviceToken("fixture-token-phone"))
        #expect(app.pins.peek(origin) == SignInFixtures.pin, "the token and the vouched pin are kept together")
        #expect(app.model.signedIn && app.model.linkSheet == nil && !app.model.needsSignIn)
        #expect(link.cancels == 0, "a completed request needs no cancel")
        // The first authenticated request went out on a client made with that token and that pin, before the window's own.
        let first = try #require(app.script.made.dropFirst().first { $0.token != nil })
        #expect(first.token == DeviceToken("fixture-token-phone") && first.pin == SignInFixtures.pin)
        #expect(app.script.sentWithToken > 0)
    }

    @Test func aTokenThatLapsedBeforeItsFirstRequestShowsTheSignInAgainWithAPlainSentence() async throws {
        let app = await rig()
        await app.model.start()
        let (run, link) = try #require(await startPhoneSignIn(app))
        app.script.readFailure = SignInFixtures.unauthorized
        link.approve(pin: SignInFixtures.pin)
        await run.value
        let origin = SignInFixtures.origin
        #expect(app.model.needsSignIn && !app.model.signedIn)
        #expect(app.model.signInWords == "That sign-in lapsed before this Mac could use it. Sign in again.")
        #expect(app.tokens.peek(origin) == nil, "a token the hub no longer knows is not kept")
        #expect(app.model.identityStop == nil)
    }

    @Test func aVouchedPinReplacesAMismatchedOneAndEndsTheStop() async throws {
        let origin = SignInFixtures.origin
        let app = await rig(token: "fixture-token-kept", pin: SignInFixtures.pin)
        app.script.readFailure = HubFailure.identityMismatch(pinned: SignInFixtures.pin.fingerprint, presented: newPin.fingerprint)
        await app.model.start()
        #expect(await settle { app.model.identityStop != nil })
        #expect(app.model.identityStopOffers.contains(.phone))
        app.script.readFailure = nil
        let (run, link) = try #require(await startPhoneSignIn(app))
        // The stop stays while the sheet waits: nothing was vouched yet.
        #expect(app.model.identityStop != nil && app.pins.peek(origin) == SignInFixtures.pin)
        link.approve(token: "fixture-token-new", pin: newPin)
        await run.value
        #expect(app.pins.peek(origin) == newPin, "the vouched key replaces the pin")
        #expect(app.tokens.peek(origin) == DeviceToken("fixture-token-new"), "the new token with it")
        #expect(app.model.identityStop == nil && app.model.signedIn && !app.model.needsSignIn)
        #expect(app.model.pinDisplay == HubFingerprint.display(newPin.fingerprint))
        // The window goes on with a fresh client that carries both, never the old one.
        let last = try #require(app.script.made.last)
        #expect(last.token == DeviceToken("fixture-token-new") && last.pin == newPin)
    }

    @Test func aVouchTheCoreRefusesKeepsTheOldPinTheTokenAndTheStop() async throws {
        let origin = SignInFixtures.origin
        let app = await rig(token: "fixture-token-kept", pin: SignInFixtures.pin)
        app.script.readFailure = HubFailure.identityMismatch(pinned: SignInFixtures.pin.fingerprint, presented: newPin.fingerprint)
        await app.model.start()
        #expect(await settle { app.model.identityStop != nil })
        let stop = try #require(app.model.identityStop)
        app.script.readFailure = nil
        for refusal in [LinkFailure.notVouched, .identityMismatch(pinned: newPin.fingerprint, presented: SignInFixtures.otherFingerprint)] {
            let (run, link) = try #require(await startPhoneSignIn(app))
            link.end(refusal)
            await run.value
            #expect(app.pins.peek(origin) == SignInFixtures.pin, "the old pin stays")
            #expect(app.tokens.peek(origin) == DeviceToken("fixture-token-kept"), "so does the token, unsent")
            #expect(app.model.identityStop == stop, "the stop stays, with the same two keys")
            #expect(app.model.needsSignIn && app.model.linkSheet == nil)
            #expect(app.model.signInWords?.contains("did not") == true)
        }
        #expect(app.script.sentWithToken == 0, "nothing carried the token")
    }

    @Test func aRequestThatEndsWithoutAnApprovalSaysWhyAndKeepsNothing() async throws {
        let cases: [(LinkFailure, SignInLine)] = [(.denied, .linkDenied), (.expired, .linkExpired), (.unavailable, .unreachable)]
        for (failure, line) in cases {
            let app = await rig()
            await app.model.start()
            let (run, link) = try #require(await startPhoneSignIn(app))
            link.end(failure)
            await run.value
            #expect(app.model.signInWords == line.words(hub: "hub.example.test"))
            #expect(app.model.linkSheet == nil && !app.model.signedIn)
            #expect(app.tokens.peek(SignInFixtures.origin) == nil && app.pins.peek(SignInFixtures.origin) == nil)
        }
        // A hub that cannot start the request shows no sheet.
        let down = await rig()
        down.script.linkStart = .failure(.unreachable)
        await down.model.start()
        await down.model.signInWithPhone()
        #expect(down.model.linkSheet == nil && down.model.signInWords == SignInLine.unreachable.words(hub: "hub.example.test"))
    }

    @Test func aTokenTheKeychainDoesNotKeepLeavesTheOldPinAndTheStop() async throws {
        struct Refusing: TokenStore {
            func load(_ origin: HubOrigin) async throws -> DeviceToken? { nil }
            func save(_ token: DeviceToken, for origin: HubOrigin) async throws { throw KeychainFailure(status: -25293) }
            func delete(_ origin: HubOrigin) async throws {}
        }
        let origin = SignInFixtures.origin
        let app = await rig(pin: SignInFixtures.pin, tokens: Refusing())
        await app.model.start()
        let (run, link) = try #require(await startPhoneSignIn(app))
        link.approve(pin: newPin)
        await run.value
        #expect(app.pins.peek(origin) == SignInFixtures.pin, "a pin without its token is not kept: the old one is back")
        #expect(app.model.signInWords == SignInLine.notKept.words(hub: "hub.example.test"))
        #expect(!app.model.signedIn)
    }
}
