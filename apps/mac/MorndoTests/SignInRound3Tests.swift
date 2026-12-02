// Sign-in round 3: no token over plain http beyond this Mac, links to the other module on a signed-in hub, a sign-in
// that survives a module switch, a hub that was down at launch, and the passkey sheet only for what the person did.
// Made-up hubs, names, codes and tokens only.

import Foundation
import MorndoCore
import Testing
@testable import Morndo

private let insecureWords = "This hub's address is not secure. Use its https address."

@MainActor
private func app(hub: String, dev: String? = nil, token: String? = nil, sheet: ScriptedSheet = ScriptedSheet(), open: String? = nil)
    async -> (AppModel, SignInScript, MemoryTokenStore, ScriptedSheet) {
    let script = SignInScript()
    let tokens = MemoryTokenStore()
    let url = URL(string: hub)!
    if let token { try? await tokens.save(DeviceToken(token), for: HubOrigin(url)!) }
    let options = LaunchOptions(hubURL: url, hubURLDev: dev.flatMap(URL.init(string:)), viewer: nil, windowSize: nil, resetState: true, open: open)
    let signIn = SignInModel(store: tokens, sheet: sheet, device: "Fixture Mac", install: "fixture-install")
    let model = AppModel(options: options, store: MemoryStore(), makeHub: { script.make($0) }, signIn: signIn, display: .plain)
    return (model, script, tokens, sheet)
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

// MARK: 1. Plain http beyond this Mac

@MainActor struct PlainHttpTests {
    @Test func onlyHttpsOrThisMacCarriesATokenAndSignIn() {
        func secure(_ text: String) -> Bool? { HubOrigin(URL(string: text)!)?.isSecure }
        #expect(secure("https://hub.example.test") == true)
        #expect(secure("http://localhost:4100") == true)
        #expect(secure("http://127.0.0.1:4100") == true)
        #expect(secure("http://127.8.9.10") == true)
        #expect(secure("http://[::1]:4100") == true)
        #expect(secure("http://hub.example.test") == false)
        #expect(secure("http://10.0.0.5:4100") == false)
        #expect(secure("http://127.0.0.1.example.test") == false, "a name that only starts like an address")
        #expect(secure("http://localhost.example.test") == false)
        #expect(secure("http://128.0.0.1") == false)
    }

    @Test func theAddressSaysWhyWhereItIsEntered() {
        #expect(HubAddressWarning.words(for: "http://hub.example.test") == insecureWords)
        #expect(HubAddressWarning.words(for: " http://hub.example.test:8080/gtm ") == insecureWords)
        #expect(HubAddressWarning.words(for: "https://hub.example.test") == nil)
        #expect(HubAddressWarning.words(for: "http://127.0.0.1:4100") == nil)
        #expect(HubAddressWarning.words(for: "http://localhost") == nil)
        #expect(HubAddressWarning.words(for: "") == nil)
        #expect(HubAddressWarning.words(for: "hub.example.test") == nil, "not an address yet")
    }

    @Test func aTokenKeptForAPlainHttpHubIsNeverHandedToIt() async {
        let (model, script, _, sheet) = await app(hub: "http://hub.example.test", token: "fixture-token-plain")
        await model.start()
        #expect(script.made.allSatisfy { $0.token == nil }, "no hub of this address was made with a token")
        #expect(model.needsSignIn, "the hub asked for a sign-in")
        #expect(model.signInWords == insecureWords, "and the page says why it cannot")
        await model.signIn()
        #expect(sheet.presented.isEmpty, "no sheet opens for a hub that is not secure")
        #expect(script.exchanges.isEmpty)
        #expect(script.made.allSatisfy { $0.token == nil })
    }

    @Test func aHubOnThisMacOverPlainHttpSignsInAsBefore() async {
        let (model, script, _, sheet) = await app(hub: "http://127.0.0.1:4100")
        await model.start()
        await model.signIn()
        #expect(sheet.presented.count == 1)
        #expect(script.made.last?.token == DeviceToken("fixture-token-one"))
        #expect(model.signedIn)
    }
}

// MARK: 2. Links to the other module on a signed-in hub

@MainActor struct LinkProbeTests {
    @Test func theProbeOfTheOtherModulesHubCarriesThatOriginsToken() async {
        let (model, script, _, _) = await app(hub: "https://hub.example.test", dev: "https://hub.example.test/dev/", token: "fixture-token-probe")
        await model.start()
        let before = script.made.count
        await model.open(place: LinkPlace(module: .dev, page: .decision("d1")))
        #expect(script.made.dropFirst(before).first?.token == DeviceToken("fixture-token-probe"), "the probe is a signed-in hub")
        #expect(model.linkCheckNotice == nil, "the 401 never came, so the link is not given up")
        #expect(model.module == .dev && model.page == .decision("d1"))
    }
}

// MARK: 3. A sign-in survives a module switch

/// A sheet that stays open until the test lets it answer.
@MainActor
final class GateSheet: AuthSheet {
    private var waiting: CheckedContinuation<URL, Error>?
    private var state = ""
    private(set) var presented: [URL] = []

    func present(_ url: URL, callbackScheme: String) async throws -> URL {
        presented.append(url)
        // The page carries only the flow, which the scripted hub made from the registered state.
        let flow = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "flow" }?.value ?? ""
        state = String(flow.dropFirst("fixture-flow-".count))
        return try await withCheckedThrowingContinuation { waiting = $0 }
    }

    func answer() { waiting?.resume(returning: URL(string: "morndo://auth?code=fixture-code&state=\(state)")!); waiting = nil }
}

@MainActor struct SignInAcrossModulesTests {
    @Test func aSignInFinishedAfterAModuleSwitchStartsThatModulesHubWithTheToken() async throws {
        let gate = GateSheet()
        let script = SignInScript()
        let tokens = MemoryTokenStore()
        let options = LaunchOptions(hubURL: URL(string: "https://hub.example.test"), hubURLDev: URL(string: "https://hub.example.test/dev/"),
                                    viewer: nil, windowSize: nil, resetState: true)
        let signIn = SignInModel(store: tokens, sheet: gate, device: "Fixture Mac", install: "fixture-install")
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { script.make($0) }, signIn: signIn, display: .plain)
        await model.start()
        let signing = Task { await model.signIn() }
        #expect(await settle { gate.presented.count == 1 })
        await model.switchModule(to: .dev)
        gate.answer()
        await signing.value
        #expect(model.module == .dev)
        #expect(script.made.last?.url.path() == "/dev/" && script.made.last?.token == DeviceToken("fixture-token-one"),
                "the dev hub is made again with the token the sheet brought")
        #expect(!model.needsSignIn && model.signedIn)
        #expect(await settle { model.brief.view != nil }, "its first read answered")
        try? await Task.sleep(for: .milliseconds(200))
        #expect(tokens.peek(SignInFixtures.origin) == DeviceToken("fixture-token-one"), "the token just saved is still kept")
        #expect(model.signInWords == nil)
    }

    @Test func aRequestMadeWithoutATokenNeverDeletesOneOrEndsASignIn() async throws {
        let gate = GateSheet()
        let script = SignInScript()
        let tokens = MemoryTokenStore()
        let options = LaunchOptions(hubURL: URL(string: "https://hub.example.test"), hubURLDev: URL(string: "https://hub.example.test/dev/"),
                                    viewer: nil, windowSize: nil, resetState: true)
        let signIn = SignInModel(store: tokens, sheet: gate, device: "Fixture Mac", install: "fixture-install")
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { script.make($0) }, signIn: signIn, display: .plain)
        await model.start()
        let signing = Task { await model.signIn() }
        #expect(await settle { gate.presented.count == 1 })
        await model.switchModule(to: .dev)
        // The dev hub of this moment has no token: its 401 says nothing about the sign-in that is under way.
        model.authEvents(for: SignInFixtures.origin).signedOut()
        #expect(model.signingIn, "still signing in")
        gate.answer()
        await signing.value
        #expect(model.signedIn)
        #expect(tokens.peek(SignInFixtures.origin) == DeviceToken("fixture-token-one"))
    }
}

// MARK: 4. No token, and the hub down at launch

@MainActor struct HubDownAtLaunchTests {
    @Test func aFeedRefusedUnauthorizedAfterTheHubComesBackShowsTheSignInPage() async throws {
        let (model, script, _, sheet) = await app(hub: "https://hub.example.test")
        script.anonymousIsRefused = false
        script.readFailure = HubFailure.unreachable("no route")
        await model.start()
        #expect(!model.needsSignIn, "the hub is only unreachable so far")
        let hub = try #require(script.hubs.last)
        #expect(hub.base.listenerCount == 1, "the feed waits for the hub")
        // The hub is back and answers the token-less feed 401: the core reports it as signed out.
        await Task.detached { hub.emit(.signedOut) }.value
        #expect(await settle { model.needsSignIn })
        #expect(model.signInWords == nil, "never signed in here: the address and Sign in")
        #expect(sheet.presented.isEmpty)
        #expect(hub.base.listenerCount == 0)
    }
}

// MARK: 5. The sheet opens only for what the person did

/// A relay that refuses every call for a step-up until one has happened.
final class RefusingRelay: LaneRelay, @unchecked Sendable {
    /// The methods it refuses: all of them, or the ones the hub's relay asks a passkey for.
    static let acting: Set<String> = ["session.send", "session.input", "session.interrupt", "session.answer", "session.setModel", "session.resize"]
    private let refusing: Set<String>?
    init(refusing: Set<String>? = nil) { self.refusing = refusing }
    private let lock = NSLock()
    private var calls: [String] = []
    private var steppedUp = false
    var methods: [String] { lock.withLock { calls } }
    func stepUpDone() { lock.withLock { steppedUp = true } }

    func call(_ method: String, params: Data, key: String?, byPerson: Bool) async throws -> Data {
        let refused = lock.withLock { () -> Bool in calls.append(method); return !steppedUp && (refusing?.contains(method) ?? true) }
        if refused { throw SessionRelayError.StepUpRequired }
        return Data("{}".utf8)
    }
    func close() {}
}

@MainActor struct AutomaticCallTests {
    @Test func anAutomaticCallRefusedForAStepUpOpensNoSheet() async throws {
        let (model, _, _, sheet) = await app(hub: "https://hub.example.test", token: "fixture-token-auto")
        await model.start()
        let relay = RefusingRelay()
        let wrapped = SignedInLaneRelay(base: relay, events: model.authEvents(for: SignInFixtures.origin))
        for method in ["session.resize", "session.subscribe", "session.history", "session.item", "session.action"] {
            await #expect(throws: SessionRelayError.self) { _ = try await wrapped.call(method, params: Data("{}".utf8)) }
        }
        #expect(sheet.presented.isEmpty, "nothing the person did: no sheet")
        #expect(relay.methods.count == 5, "and none was sent again")
    }

    @Test func whatThePersonSentStillOpensTheSheetAndGoesOnce() async throws {
        let (model, _, _, sheet) = await app(hub: "https://hub.example.test", token: "fixture-token-sent")
        await model.start()
        for method in ["session.send", "session.input", "session.interrupt", "session.answer", "session.setModel"] {
            let relay = RefusingRelay()
            let wrapped = SignedInLaneRelay(base: relay, events: model.authEvents(for: SignInFixtures.origin))
            relay.stepUpDone()
            _ = try await wrapped.call(method, params: Data("{}".utf8))
            #expect(relay.methods == [method])
        }
        let relay = RefusingRelay()
        let wrapped = SignedInLaneRelay(base: relay, events: model.authEvents(for: SignInFixtures.origin))
        await #expect(throws: (any Error).self) { _ = try await wrapped.call("session.send", params: Data("{}".utf8)) }
        #expect(sheet.presented.count == 1, "a message the person sent asks for the passkey, as before")
        #expect(relay.methods == ["session.send", "session.send"])
    }

    @Test func theLaneWaitsWithOneLineAndAButtonAndConfirmingOpensTheSheetThenSendsTheSizeAgain() async throws {
        let (model, script, _, sheet) = await app(hub: "https://hub.example.test", token: "fixture-token-lane")
        await model.start()
        let hub = try #require(script.hubs.last?.base)
        hub.reply("/lanes/lane-orchard-call", "lane-session")
        let relay = RefusingRelay(refusing: RefusingRelay.acting)
        hub.laneRelay = SignedInLaneRelay(base: relay, events: model.authEvents(for: SignInFixtures.origin))
        let lane = LaneModel(hub: hub, id: "lane-orchard-call")
        await lane.load()
        let receiver = try #require(hub.laneReceiver)
        receiver(.state(.connected))
        await lane.load()
        let snapshot = Data(#"""
        {"items":[],"pendingActions":[],"session":{"createdAt":"2026-11-16T08:12:00.000Z","cwd":"/tmp/orchard-lane","engine":"claude","lastSeq":1,"pendingActions":0,"sessionId":"session-orchard","state":"running","title":"Orchard call"}}
        """#.utf8)
        let decoded = try JSONDecoder().decode(SessionAPI.SessionSnapshot.self, from: snapshot)
        receiver(.snapshot("session-orchard", decoded))
        #expect(lane.attached)
        await lane.resizeTerminal(cols: 80, rows: 24)
        #expect(lane.stepUpWaiting, "the lane says it waits for the passkey")
        #expect(sheet.presented.isEmpty, "and opened nothing")
        sheet.reply = .cancel
        await lane.confirmStepUp()
        #expect(lane.stepUpWaiting, "a cancel leaves the line")
        #expect(sheet.presented.count == 1)
        sheet.reply = .callback
        relay.stepUpDone()
        await lane.confirmStepUp()
        #expect(sheet.presented.count == 2)
        #expect(!lane.stepUpWaiting)
        #expect(relay.methods.filter { $0 == "session.resize" }.count == 2, "the size goes again once the hub allows it: refused, then sent")
    }
}
