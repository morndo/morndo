// The Mac app signs in (sign-in part B, H3.1-H3.8): the Keychain store, the sign-in request and its state check, each
// failure's line, signed out by the hub, the step-up and its retry with the command's own key, and signing out.
// Made-up hubs, names, codes and tokens only.

import Foundation
import MorndoCore
import Security
import Testing
@testable import Morndo

// MARK: Test doubles

/// What a test's hubs do and saw: every hub `makeHub` makes for the test shares one.
@MainActor
final class SignInScript {
    /// Reads with no token answer 401 unauthorized, as the real hub does.
    var anonymousIsRefused = true
    /// When set, every read answers this (after the hub has a token too).
    var readFailure: HubFailure?
    /// Commands answer these in order, then succeed.
    var actFailures: [HubFailure] = []
    var exchange: Result<String, SignInFailure> = .success("fixture-token-one")
    var stepUpPage: ((String) -> Result<URL, HubFailure>) = { state in
        .success(URL(string: "https://hub.example.test/step-up/app?flow=fixture-flow&state=\(state)")!)
    }
    var signOut: Result<Void, HubFailure> = .success(())
    /// What the hub proves when this Mac asks for its identity before a sign-in.
    var identity: Result<HubPin, SignInFailure> = .success(SignInFixtures.pin)
    /// The page the hub answers a registration with, from the registered state, when a test scripts one. By default the page
    /// is the hub's own: its origin (the hub address the Mac registered with) and `/pair/app?flow=<id>`, the flow only.
    var sheetPage: ((String) -> Result<URL, SignInFailure>)?
    /// A newer statement the core would hand back with the same key, or the pin it reports when none was handed to it.
    var reported: HubPin?
    /// What starting a link sign-in answers (S8b): a request the test then approves or ends, or a failure.
    var linkStart: Result<Void, SignInFailure> = .success(())
    /// How long starting a link takes (the hub's answer), and an identity check.
    var linkDelay: Duration = .zero
    var identityDelay: Duration = .zero
    /// The link sign-ins this Mac started, in order.
    private(set) var links: [ScriptedLink] = []

    func startedLink(device: String, install: String) throws -> ScriptedLink {
        try linkStart.get()
        let link = ScriptedLink(device: device, install: install, number: links.count + 1)
        links.append(link)
        return link
    }

    private(set) var made: [HubEndpoint] = []
    private(set) var hubs: [SignInHub] = []
    var exchanges: [(code: String, verifier: String, device: String, install: String)] = []
    var stepUps: [String] = []
    var signOuts = 0
    var keys: [String] = []
    /// The pins this Mac handed the hub for each identity check (nil: none kept).
    var identityChecks: [HubPin?] = []
    /// What each registration of a sheet carried.
    var registrations: [(challenge: String, state: String, device: String, install: String)] = []
    /// What the hub was asked, in order: "identity", "sheet", "exchange".
    var steps: [String] = []
    /// Requests that would have carried the token: a read, a command or a feed, answered at all.
    var sentWithToken = 0
    /// The fingerprint the hub shows to a hub object made with a pin: another key than the pin's is the core's mismatch,
    /// and nothing is sent. nil: not scripted (every key passes). A hub object made WITHOUT a pin takes whatever key
    /// answers, as the core does on first use, and counts it in `sentUnpinned`: a token that went out unguarded.
    var hubKey: String?
    var sentUnpinned = 0

    func make(_ endpoint: HubEndpoint) -> any Hub {
        made.append(endpoint)
        let hub = SignInHub(endpoint: endpoint, script: self)
        hubs.append(hub)
        return hub
    }

    var reads: Int { hubs.reduce(0) { $0 + $1.base.reads.count } }
    var listeners: Int { hubs.reduce(0) { $0 + $1.base.listenerCount } }
}

/// A hub that serves the go-to-market fixtures and plays a test's sign-in script.
final class SignInHub: Hub, @unchecked Sendable {
    let base = MockHub.gtm()
    let endpoint: HubEndpoint
    private let script: SignInScript
    let actionKeys = ActionKeys()
    var clockOffset: TimeInterval? { nil }

    init(endpoint: HubEndpoint, script: SignInScript) {
        self.endpoint = endpoint
        self.script = script
    }

    /// What the core does before it sends anything that carries the token (S8a, H50).
    private func guardKey() async throws {
        guard endpoint.token != nil else { return }
        let (key, shown) = await MainActor.run { (endpoint.pin?.fingerprint, script.hubKey) }
        guard let shown else { return }
        if let key {
            if key != shown { throw HubFailure.identityMismatch(pinned: key, presented: shown) }
        } else {
            await MainActor.run { script.sentUnpinned += 1 }
        }
    }

    func get(_ path: String) async throws -> Data {
        try await guardKey()
        let (failure, anonymous) = await MainActor.run { (script.readFailure, script.anonymousIsRefused && endpoint.token == nil) }
        // A hub that did not prove its key gets nothing: the token stays where it is.
        if case .identityMismatch? = failure { throw failure! }
        if anonymous { _ = try? await base.get(path); throw SignInFixtures.unauthorized }
        if let failure { _ = try? await base.get(path); throw failure }
        if endpoint.token != nil { await MainActor.run { script.sentWithToken += 1 } }
        return try await base.get(path)
    }

    func act(_ command: Data, key: String) async throws -> Data {
        try await guardKey()
        let failure = await MainActor.run { () -> HubFailure? in
            script.keys.append(key)
            return script.actFailures.isEmpty ? nil : script.actFailures.removeFirst()
        }
        if let failure { throw failure }
        return try await base.act(command, key: key)
    }

    func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription { base.subscribe(onSignal) }
    func close() { base.close() }
    func emit(_ signal: FeedSignal) { base.emit(signal) }

    func exchangeSignIn(code: String, verifier: String, device: String, install: String) async throws -> DeviceToken {
        let answer = await MainActor.run { () -> Result<String, SignInFailure> in
            script.steps.append("exchange")
            script.exchanges.append((code, verifier, device, install))
            return script.exchange
        }
        return try DeviceToken(answer.get())
    }

    private let heldLock = NSLock()
    private var held: HubPin?

    func proveIdentity(pin: HubPin?) async throws -> HubPin {
        let delay = await MainActor.run { script.identityDelay }
        if delay > .zero { try await Task.sleep(for: delay) }
        let answer = await MainActor.run { () -> Result<HubPin, SignInFailure> in
            script.steps.append("identity")
            script.identityChecks.append(pin)
            return script.identity
        }
        let proven = try answer.get()
        heldLock.withLock { held = proven }
        return proven
    }

    var hubPin: HubPin? {
        // Read by the window, on the main actor.
        let reported = MainActor.assumeIsolated { script.reported }
        return reported ?? heldLock.withLock { held } ?? endpoint.pin
    }

    func startSheet(challenge: String, state: String, device: String, install: String) async throws -> URL {
        let page = await MainActor.run { () -> Result<URL, SignInFailure> in
            script.steps.append("sheet")
            script.registrations.append((challenge, state, device, install))
            if let scripted = script.sheetPage { return scripted(state) }
            let origin = HubOrigin(endpoint.url)?.value ?? endpoint.url.absoluteString
            return .success(URL(string: "\(origin)/pair/app?flow=fixture-flow-\(state)")!)
        }
        return try page.get()
    }

    func startLink(device: String, install: String) async throws -> any LinkAttempt {
        let delay = await MainActor.run { script.linkDelay }
        if delay > .zero { try await Task.sleep(for: delay) }
        return try await MainActor.run { try script.startedLink(device: device, install: install) }
    }

    func startStepUp(state: String) async throws -> URL {
        let page = await MainActor.run { () -> Result<URL, HubFailure> in
            script.stepUps.append(state)
            return script.stepUpPage(state)
        }
        return try page.get()
    }

    private let clearLock = NSLock()
    private var cleared = 0
    /// How often the window had this hub forget its token.
    var clears: Int { clearLock.withLock { cleared } }
    func clearToken() { clearLock.withLock { cleared += 1 } }

    func signOut() async throws {
        try await guardKey()
        let answer = await MainActor.run { () -> Result<Void, HubFailure> in
            script.signOuts += 1
            return script.signOut
        }
        try answer.get()
    }
}

/// A link sign-in as a test plays it (S8b): its code and QR address are shown; the test approves it (with the token and the
/// pin the core would hand over) or ends it as the hub does; closing or replacing it is the core's cancel, counted here.
final class ScriptedLink: LinkAttempt, @unchecked Sendable {
    let device: String
    let install: String
    let code = "135790"
    let qrURL: String
    let expiresAt = "2026-12-02T10:10:00Z"
    private let lock = NSLock()
    private var waiter: CheckedContinuation<LinkApproval, any Error>?
    private var outcome: Result<LinkApproval, LinkFailure>?
    private var asked = 0
    private var cancelled = 0

    init(device: String, install: String, number: Int) {
        self.device = device
        self.install = install
        qrURL = "https://hub.example.test/link#r=fixture-link-\(number)&k=fixture-key"
    }

    /// How often the core was asked to end this request.
    var cancels: Int { lock.withLock { cancelled } }
    /// Whether the app is waiting for the approval now.
    var collecting: Bool { lock.withLock { asked > 0 } }

    func collect(pollEvery: Duration) async throws -> LinkApproval {
        try await withCheckedThrowingContinuation { continuation in
            let ready = lock.withLock { () -> Result<LinkApproval, LinkFailure>? in
                asked += 1
                if outcome == nil { waiter = continuation }
                return outcome
            }
            if let ready { continuation.resume(with: ready.mapError { $0 as any Error }) }
        }
    }

    func cancel() async {
        lock.withLock { cancelled += 1 }
        finish(.failure(.cancelled))
    }

    /// The approving device approved, and the hub proved the key it vouched for.
    func approve(token: String = "fixture-token-phone", pin: HubPin) { finish(.success(LinkApproval(token: DeviceToken(token), pin: pin))) }

    /// The request ended as the hub or the core says.
    func end(_ failure: LinkFailure) { finish(.failure(failure)) }

    private func finish(_ result: Result<LinkApproval, LinkFailure>) {
        let waiting = lock.withLock { () -> CheckedContinuation<LinkApproval, any Error>? in
            guard outcome == nil else { return nil }
            outcome = result
            defer { waiter = nil }
            return waiter
        }
        waiting?.resume(with: result.mapError { $0 as any Error })
    }
}

/// The system sheet as a test plays it: it records each page and answers what the test says.
@MainActor
final class ScriptedSheet: AuthSheet {
    enum Reply { case callback, cancel, fail, otherState, otherHost, pageCancelNoState, pageCancelOurState, pageCancelOtherState, stepUpPageCancel }
    var reply: Reply = .callback
    private(set) var presented: [URL] = []

    func present(_ url: URL, callbackScheme: String) async throws -> URL {
        presented.append(url)
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let stepUp = url.path().hasSuffix("/step-up/app")
        // A sign-in's page carries only the flow, which the scripted hub made from the registered state.
        let flow = items.first { $0.name == "flow" }?.value ?? ""
        let state = stepUp ? (items.first { $0.name == "state" }?.value ?? "") : String(flow.dropFirst("fixture-flow-".count))
        switch reply {
        case .cancel: throw AuthSheetFailure.cancelled
        case .fail: throw AuthSheetFailure.failed
        case .otherState: return URL(string: stepUp ? "morndo://step-up?state=fixture-other" : "morndo://auth?code=fixture-code&state=fixture-other")!
        case .pageCancelNoState: return URL(string: "morndo://auth?error=cancelled")!
        case .pageCancelOurState: return URL(string: "morndo://auth?error=cancelled&state=\(state)")!
        case .pageCancelOtherState: return URL(string: "morndo://auth?error=cancelled&state=fixture-other")!
        case .stepUpPageCancel: return URL(string: "morndo://step-up?error=cancelled&state=\(state)")!
        case .otherHost: return URL(string: "morndo://decision/d1?code=fixture-code&state=\(state)")!
        case .callback:
            return URL(string: stepUp ? "morndo://step-up?state=\(state)" : "morndo://auth?code=fixture-code&state=\(state)")!
        }
    }
}

enum SignInFixtures {
    static let hub = URL(string: "https://hub.example.test")!
    static let origin = HubOrigin(hub)!

    static func problem(_ code: String, _ status: Int) -> Cockpit.ApiError {
        let json = #"{"type":"urn:morndo:cockpit:problem:\#(code)","title":"Refused","status":\#(status),"detail":"Sign in again to open the cockpit.","code":"\#(code)","errors":[]}"#
        return try! JSONDecoder().decode(Cockpit.ApiError.self, from: Data(json.utf8))
    }

    static let unauthorized = HubFailure.http(status: 401, problem: problem("unauthorized", 401))
    static let stepUpRequired = HubFailure.http(status: 403, problem: problem("step_up_required", 403))

    /// A pin as the core hands it out (the key, the statement and both signatures as the hub sent them; made up here).
    static let pin = HubPin(publicKey: "fixture-key-one", fingerprint: String(repeating: "ab12", count: 16),
                            statement: "fixture-statement-one", statementSignature: "fixture-signature-one")
    /// Another hub's key: sixty-four hex digits that are not the pinned ones.
    static let otherFingerprint = String(repeating: "cd34", count: 16)
}

@MainActor
private func signInApp(token: String? = nil, dev: URL? = nil, sheet: ScriptedSheet = ScriptedSheet()) async
    -> (AppModel, SignInScript, MemoryTokenStore, ScriptedSheet, MemoryStore) {
    let script = SignInScript()
    let tokens = MemoryTokenStore()
    if let token { try? await tokens.save(DeviceToken(token), for: SignInFixtures.origin) }
    let settings = MemoryStore()
    let options = LaunchOptions(hubURL: SignInFixtures.hub, hubURLDev: dev, viewer: nil, windowSize: nil, resetState: true)
    let signIn = SignInModel(store: tokens, sheet: sheet, device: "Fixture Mac", install: "fixture-install")
    let model = AppModel(options: options, store: settings, makeHub: { script.make($0) }, signIn: signIn, display: .plain)
    return (model, script, tokens, sheet, settings)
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

// MARK: The Keychain

@Suite(.serialized) struct KeychainStoreTests {
    /// A service of the test's own, so nothing touches the app's items, and two runs never share one.
    private let service = "com.morndo.Morndo.tests.\(UUID().uuidString)"
    private let first = HubOrigin(URL(string: "https://hub.example.test")!)!
    private let second = HubOrigin(URL(string: "http://127.0.0.1:4100")!)!

    @Test func savesLoadsReplacesAndDeletesOneItemPerOrigin() async throws {
        let store = KeychainTokenStore(service: service)
        defer { Task { try? await store.delete(first); try? await store.delete(second) } }
        #expect(try await store.load(first) == nil, "nothing before a sign-in")
        try await store.save(DeviceToken("fixture-keychain-one"), for: first)
        try await store.save(DeviceToken("fixture-keychain-two"), for: second)
        #expect(try await store.load(first) == DeviceToken("fixture-keychain-one"))
        #expect(try await store.load(second) == DeviceToken("fixture-keychain-two"), "one item per hub origin")
        try await store.save(DeviceToken("fixture-keychain-three"), for: first)
        #expect(try await store.load(first) == DeviceToken("fixture-keychain-three"), "a new sign-in replaces the item")
        try await store.delete(first)
        #expect(try await store.load(first) == nil)
        #expect(try await store.load(second) == DeviceToken("fixture-keychain-two"), "deleting one origin leaves the other")
        try await store.delete(first)
        try await store.delete(second)
        #expect(try await store.load(second) == nil)
    }

    @Test func theItemIsAGenericPasswordNamedForTheAppAndTheOriginAndNeverSynchronizable() async throws {
        let store = KeychainTokenStore(service: service)
        try await store.save(DeviceToken("fixture-keychain-attributes"), for: first)
        defer { Task { try? await store.delete(first) } }
        let attributes = try #require(KeychainProbe.attributes(service: service, account: first.value))
        #expect(attributes[kSecAttrService as String] as? String == service)
        #expect(attributes[kSecAttrAccount as String] as? String == "https://hub.example.test")
        #expect((attributes[kSecAttrSynchronizable as String] as? Bool ?? false) == false, "never synchronizable")
        #expect(KeychainProbe.synchronizableCount(service: service) == 0, "no synchronizable copy anywhere")
        #expect(KeychainTokenStore.appService == "com.morndo.Morndo", "the app's own service is named for the app")
    }

    @Test func aTokenNeverPrints() {
        let token = DeviceToken("fixture-secret-never-printed")
        var dumped = ""
        dump(token, to: &dumped)
        for text in ["\(token)", String(describing: token), String(reflecting: token), dumped, "\(HubEndpoint(url: SignInFixtures.hub, viewer: nil, token: token))"] {
            #expect(!text.contains("fixture-secret-never-printed"), "printed: \(text.prefix(80))")
        }
    }
}

/// Reads an item's attributes back, as the test's own check (the same process made the item, so nothing asks).
enum KeychainProbe {
    static func attributes(service: String, account: String) -> [String: Any]? {
        for dataProtection in [true, false] {
            var query: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account,
                kSecReturnAttributes as String: true, kSecMatchLimit as String: kSecMatchLimitOne,
            ]
            if dataProtection { query[kSecUseDataProtectionKeychain as String] = true }
            var out: CFTypeRef?
            if SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess { return out as? [String: Any] }
        }
        return nil
    }

    static func synchronizableCount(service: String) -> Int {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
            kSecAttrSynchronizable as String: true, kSecReturnAttributes as String: true, kSecMatchLimit as String: kSecMatchLimitAll,
        ]
        var out: CFTypeRef?
        return SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess ? ((out as? [Any])?.count ?? 0) : 0
    }
}

// MARK: The sign-in request

@MainActor struct SignInRequestTests {
    @Test func theRegistrationCarriesAFreshStateAnS256ChallengeThisMacsNameAndItsInstall() {
        let request = SignInRequest.make(device: "Fixture Mac", install: "fixture-install")
        let other = SignInRequest.make(device: "Fixture Mac", install: "fixture-install")
        #expect(request.challenge == pkceS256Challenge(verifier: request.verifier), "the challenge is S256 of this request's verifier")
        #expect(request.device == "Fixture Mac")
        #expect(request.install == "fixture-install")
        #expect(request.state.count >= 43 && request.verifier.count >= 43)
        #expect(request.state != other.state && request.verifier != other.verifier, "each sign-in makes its own")
    }

    @Test func aLongNameIsCutAndAnEmptyOneIsMac() {
        let long = SignInRequest.make(device: String(repeating: "N", count: 120), install: "fixture-install")
        #expect(long.device.count == 40, "the hub keeps 40 characters and refuses past 80")
        #expect(SignInRequest.make(device: "  ", install: "fixture-install").device == "Mac")
    }

    @Test func aCallbackWhoseStateIsNotOursIsRefused() throws {
        let request = SignInRequest.make(device: "Fixture Mac", install: "fixture-install")
        let ours = URL(string: "morndo://auth?code=fixture-code&state=\(request.state)")!
        #expect(request.code(from: ours) == "fixture-code")
        #expect(request.code(from: URL(string: "morndo://auth?code=fixture-code&state=fixture-other")!) == nil, "another state")
        #expect(request.code(from: URL(string: "morndo://auth?code=fixture-code")!) == nil, "no state")
        #expect(request.code(from: URL(string: "morndo://auth?state=\(request.state)")!) == nil, "no code")
        #expect(request.code(from: URL(string: "morndo://step-up?code=fixture-code&state=\(request.state)")!) == nil, "the step-up's callback")
        #expect(request.code(from: URL(string: "other://auth?code=fixture-code&state=\(request.state)")!) == nil, "another scheme")
        #expect(StepUpCallback.accepts(URL(string: "morndo://step-up?state=fixture-state")!, state: "fixture-state"))
        #expect(!StepUpCallback.accepts(URL(string: "morndo://step-up?state=fixture-other")!, state: "fixture-state"))
        #expect(!StepUpCallback.accepts(URL(string: "morndo://step-up?error=cancelled&state=fixture-state")!, state: "fixture-state"),
                "the page's Cancel is not a finished step-up")
        #expect(StepUpCallback.isCancel(URL(string: "morndo://step-up?error=cancelled&state=fixture-state")!, state: "fixture-state"))
        #expect(!StepUpCallback.isCancel(URL(string: "morndo://step-up?error=cancelled&state=fixture-other")!, state: "fixture-state"))
        #expect(!StepUpCallback.isCancel(URL(string: "morndo://step-up?state=fixture-state")!, state: "fixture-state"))
        #expect(!StepUpCallback.accepts(URL(string: "morndo://auth?state=fixture-state")!, state: "fixture-state"))
    }

    @Test func originsKeyBySchemeHostAndPort() {
        #expect(HubOrigin(URL(string: "https://Hub.Example.Test/gtm/")!)?.value == "https://hub.example.test")
        #expect(HubOrigin(URL(string: "https://hub.example.test:443/dev")!) == HubOrigin(URL(string: "https://hub.example.test/gtm")!))
        #expect(HubOrigin(URL(string: "http://127.0.0.1:4100/")!)?.value == "http://127.0.0.1:4100")
        #expect(HubOrigin(URL(string: "http://127.0.0.1:4100/")!)?.name == "127.0.0.1:4100")
        #expect(HubOrigin(URL(string: "https://hub.example.test")!)?.name == "hub.example.test")
        #expect(HubOrigin(URL(string: "file:///tmp/x")!) == nil)
    }
}

// MARK: Signing in

@MainActor struct SignInFlowTests {
    @Test func withoutATokenTheHubAsksForSignInAndNothingOpensOnItsOwn() async {
        let (model, script, _, sheet, _) = await signInApp()
        await model.start()
        #expect(model.needsSignIn, "the hub answered unauthorized: the signed-out state")
        #expect(model.signInWords == nil, "never signed in here: no line, the address and Sign in")
        #expect(model.hubName == "hub.example.test")
        #expect(sheet.presented.isEmpty, "the sheet opens only when the person asks")
        #expect(script.listeners == 0, "no feed is opened for a hub that refused this Mac")
        let reads = script.reads
        try? await Task.sleep(for: .milliseconds(300))
        #expect(script.reads == reads, "nothing asks the hub again on its own")
    }

    @Test func signingInSavesTheTokenInTheStoreAndReconnectsWithIt() async throws {
        let (model, script, tokens, sheet, settings) = await signInApp()
        await model.start()
        await model.signIn()
        #expect(sheet.presented.count == 1)
        let page = try #require(sheet.presented.first)
        let query = Dictionary(uniqueKeysWithValues: (URLComponents(url: page, resolvingAgainstBaseURL: false)?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
        #expect(page.host() == "hub.example.test" && page.path() == "/pair/app")
        #expect(Set(query.keys) == ["flow"], "the page carries only the flow the hub registered")
        let registration = try #require(script.registrations.first)
        let exchange = try #require(script.exchanges.first)
        #expect(exchange.code == "fixture-code")
        #expect(pkceS256Challenge(verifier: exchange.verifier) == registration.challenge, "the exchange proves the registered challenge")
        #expect(exchange.device == "Fixture Mac" && exchange.install == "fixture-install")
        #expect(registration.device == "Fixture Mac" && registration.install == "fixture-install")
        #expect(script.made.contains { $0.token == nil }, "the exchange runs on a hub without a token")
        #expect(try await tokens.load(SignInFixtures.origin) == DeviceToken("fixture-token-one"), "kept in the token store")
        #expect(script.made.last?.token == DeviceToken("fixture-token-one"), "the hub is made again with the token")
        #expect(!model.needsSignIn)
        #expect(model.signedIn)
        #expect(model.brief.view != nil, "the window opens on the brief")
        #expect(script.hubs.last?.base.listenerCount == 1, "the feed follows the signed-in hub")
        #expect(!settings.holds("fixture-token-one"), "never in the app's settings")
    }

    @Test func aTokenKeptFromBeforeIsLoadedAtLaunchAndHandedToTheHub() async {
        let (model, script, _, sheet, _) = await signInApp(token: "fixture-token-kept")
        await model.start()
        #expect(script.made.first?.token == DeviceToken("fixture-token-kept"))
        #expect(model.signedIn && !model.needsSignIn)
        #expect(sheet.presented.isEmpty)
    }

    @Test func eachFailureLeavesTheSignedOutStateWithItsOwnLine() async {
        let cases: [(String, (SignInScript, ScriptedSheet) -> Void, String)] = [
            ("cancel", { _, sheet in sheet.reply = .cancel }, "Sign-in was cancelled."),
            ("sheet", { _, sheet in sheet.reply = .fail }, "The sign-in window could not open. Try again."),
            ("state", { _, sheet in sheet.reply = .otherState }, "That sign-in did not come back for this request. Sign in again."),
            ("host", { _, sheet in sheet.reply = .otherHost }, "That sign-in did not come back for this request. Sign in again."),
            ("refused", { script, _ in script.exchange = .failure(.refused) }, "The hub did not accept that sign-in. It may have taken too long, or been used already. Sign in again."),
            ("unreachable", { script, _ in script.exchange = .failure(.unreachable) }, "hub.example.test cannot be reached. Sign in again when it answers."),
            ("unreadable", { script, _ in script.exchange = .failure(.unreadable) }, "The hub sent something this app cannot read yet. Update Morndo."),
        ]
        for (name, arrange, words) in cases {
            let (model, script, tokens, sheet, _) = await signInApp()
            await model.start()
            arrange(script, sheet)
            await model.signIn()
            #expect(model.needsSignIn, "\(name): still signed out")
            #expect(model.signInWords == words, "\(name)")
            #expect(tokens.peek(SignInFixtures.origin) == nil, "\(name): nothing kept")
            if name == "state" || name == "host" || name == "cancel" || name == "sheet" {
                #expect(script.exchanges.isEmpty, "\(name): no exchange without our own callback")
            }
        }
    }

    @Test func bothModulesUseOneTokenWhenTheirHubsShareAnOrigin() async {
        let (model, script, _, sheet, _) = await signInApp(dev: URL(string: "https://hub.example.test/dev/")!)
        await model.start()
        await model.signIn()
        await model.switchModule(to: .dev)
        #expect(model.module == .dev)
        #expect(script.made.last?.url.path() == "/dev/")
        #expect(script.made.last?.token == DeviceToken("fixture-token-one"), "one token for one origin")
        #expect(!model.needsSignIn)
        #expect(sheet.presented.count == 1, "no second sign-in")
    }
}

// MARK: Signed out by the hub

@MainActor struct SignedOutByTheHubTests {
    @Test func unauthorizedFromAnyRequestDeletesTheItemStopsTheFeedAndSaysSo() async throws {
        let (model, script, tokens, sheet, _) = await signInApp(token: "fixture-token-revoked")
        await model.start()
        let hub = try #require(script.hubs.last)
        #expect(hub.base.listenerCount == 1)
        script.readFailure = SignInFixtures.unauthorized
        await model.retry()
        #expect(await settle { model.needsSignIn })
        #expect(model.signInWords == "You were signed out of hub.example.test.")
        #expect(await settle { tokens.peek(SignInFixtures.origin) == nil }, "the origin's item is deleted")
        #expect(hub.base.listenerCount == 0 && hub.base.closed, "the feed for that hub stops")
        #expect(sheet.presented.isEmpty, "never a sheet opened on its own")
        let reads = script.reads
        try? await Task.sleep(for: .milliseconds(300))
        #expect(script.reads == reads, "never a reconnect loop")
    }

    @Test func aSocketClosed4401SignsOutTheSameWay() async throws {
        let (model, script, tokens, sheet, _) = await signInApp(token: "fixture-token-ended")
        await model.start()
        let hub = try #require(script.hubs.last)
        // As the core does: from its delivery thread, which waits until the window has taken the signal.
        await Task.detached { hub.emit(.signedOut) }.value
        #expect(await settle { model.needsSignIn })
        #expect(model.signInWords == "You were signed out of hub.example.test.")
        #expect(await settle { tokens.peek(SignInFixtures.origin) == nil })
        #expect(hub.base.listenerCount == 0)
        #expect(sheet.presented.isEmpty)
    }

    @Test func aCommandAnsweredUnauthorizedSignsOutToo() async throws {
        let (model, script, tokens, _, _) = await signInApp(token: "fixture-token-command")
        await model.start()
        script.actFailures = [SignInFixtures.unauthorized]
        await #expect(throws: HubFailure.self) { try await model.hub.send(.prefsSet(.init(chatMode: .sidebar))) }
        #expect(await settle { model.needsSignIn })
        #expect(model.signInWords == "You were signed out of hub.example.test.")
        #expect(await settle { tokens.peek(SignInFixtures.origin) == nil })
    }
}

// MARK: Step-up

@MainActor struct StepUpTests {
    @Test func aStepUpOpensTheHubsPageAndRetriesTheCommandOnceWithItsOwnKey() async throws {
        let (model, script, _, sheet, _) = await signInApp(token: "fixture-token-step")
        await model.start()
        script.actFailures = [SignInFixtures.stepUpRequired]
        let result = try await model.hub.send(.prefsSet(.init(chatMode: .sidebar)))
        #expect(result != nil, "the retried command's answer")
        #expect(script.stepUps.count == 1, "the app asked the hub for the step-up")
        let page = try #require(sheet.presented.last)
        #expect(page.path() == "/step-up/app")
        #expect(URLComponents(url: page, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "state" }?.value == script.stepUps.first)
        #expect(script.keys.count == 2 && script.keys[0] == script.keys[1], "retried once, with the command's own idempotency key")
        #expect(!model.needsSignIn)
    }

    @Test func cancellingTheStepUpLeavesTheCommandUndoneWithALine() async {
        let (model, script, _, sheet, _) = await signInApp(token: "fixture-token-cancel")
        await model.start()
        script.actFailures = [SignInFixtures.stepUpRequired]
        sheet.reply = .cancel
        do {
            try await model.hub.send(.prefsSet(.init(chatMode: .sidebar)))
            Issue.record("the command went through")
        } catch let failure as HubFailure {
            #expect(failure == .stepUp(.cancelled))
            #expect(failure.words() == "Not done: the passkey check was cancelled.")
        } catch {
            Issue.record("unexpected \(error)")
        }
        #expect(script.keys.count == 1, "not retried")
        #expect(!model.needsSignIn, "still signed in")
    }

    @Test func cancelOnTheStepUpPageLeavesTheCommandUndoneAsCancelled() async {
        let (model, script, _, sheet, _) = await signInApp(token: "fixture-token-page-cancel")
        await model.start()
        script.actFailures = [SignInFixtures.stepUpRequired]
        sheet.reply = .stepUpPageCancel
        do {
            try await model.hub.send(.prefsSet(.init(chatMode: .sidebar)))
            Issue.record("the command went through")
        } catch let failure as HubFailure {
            #expect(failure == .stepUp(.cancelled), "the page's Cancel is a cancel, not a finished step-up")
        } catch {
            Issue.record("unexpected \(error)")
        }
        #expect(script.keys.count == 1, "not retried")
        #expect(!model.needsSignIn, "still signed in")
    }

    @Test func aStepUpCallbackWithAnotherStateIsRefusedAndNothingIsRetried() async {
        let (model, script, _, sheet, _) = await signInApp(token: "fixture-token-state")
        await model.start()
        script.actFailures = [SignInFixtures.stepUpRequired]
        sheet.reply = .otherState
        await #expect(throws: HubFailure.stepUp(.refused)) { try await model.hub.send(.prefsSet(.init(chatMode: .sidebar))) }
        #expect(script.keys.count == 1)
    }

    @Test func aStepUpPageOffTheHubsOriginIsNeverOpened() async {
        let (model, script, _, sheet, _) = await signInApp(token: "fixture-token-origin")
        await model.start()
        script.actFailures = [SignInFixtures.stepUpRequired]
        script.stepUpPage = { state in .success(URL(string: "https://elsewhere.example.test/step-up/app?state=\(state)")!) }
        await #expect(throws: HubFailure.stepUp(.refused)) { try await model.hub.send(.prefsSet(.init(chatMode: .sidebar))) }
        #expect(sheet.presented.isEmpty)
        #expect(script.keys.count == 1)
    }

    @Test func aSessionTheHubEndedWhileAskingForTheStepUpSignsOut() async {
        let (model, script, tokens, sheet, _) = await signInApp(token: "fixture-token-ended-step")
        await model.start()
        script.actFailures = [SignInFixtures.stepUpRequired]
        script.stepUpPage = { _ in .failure(SignInFixtures.unauthorized) }
        await #expect(throws: HubFailure.self) { try await model.hub.send(.prefsSet(.init(chatMode: .sidebar))) }
        #expect(await settle { model.needsSignIn }, "the hub's unauthorized signs this Mac out, even from the step-up")
        #expect(model.signInWords == "You were signed out of hub.example.test.")
        #expect(await settle { tokens.peek(SignInFixtures.origin) == nil })
        #expect(sheet.presented.isEmpty)
        #expect(script.keys.count == 1)
    }

    @Test func aRelayCallRefusedForAStepUpIsSentOnceMoreAfterIt() async throws {
        let (model, _, _, sheet, _) = await signInApp(token: "fixture-token-relay")
        await model.start()
        let relay = StepUpRelay()
        let wrapped = SignedInLaneRelay(base: relay, events: model.authEvents(for: SignInFixtures.origin))
        _ = try await wrapped.call("session.send", params: Data(#"{"sessionId":"s1","text":"go"}"#.utf8))
        #expect(relay.calls == 2, "retried once after the step-up")
        #expect(sheet.presented.count == 1)
    }
}

/// A relay whose first call needs a step-up.
final class StepUpRelay: LaneRelay, @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    var calls: Int { lock.withLock { count } }

    func call(_ method: String, params: Data, key: String?, byPerson: Bool) async throws -> Data {
        let first = lock.withLock { count += 1; return count == 1 }
        if first { throw SessionRelayError.StepUpRequired }
        return Data("{}".utf8)
    }

    func close() {}
}

// MARK: Signing out

@MainActor struct SignOutTests {
    @Test func signOutEndsTheSessionOnTheHubDeletesTheItemAndSaysSo() async throws {
        let (model, script, tokens, _, _) = await signInApp(token: "fixture-token-out")
        await model.start()
        let hub = try #require(script.hubs.last)
        #expect(model.signedIn)
        await model.signOut()
        #expect(script.signOuts == 1)
        #expect(try await tokens.load(SignInFixtures.origin) == nil)
        #expect(model.needsSignIn)
        #expect(model.signInWords == "You signed out of hub.example.test on this Mac.")
        #expect(hub.base.listenerCount == 0, "the feed stops")
    }

    @Test func aHubThatCannotBeReachedStillLosesTheItemAndTheWindowSaysItMayStillListThisMac() async throws {
        let (model, script, tokens, _, _) = await signInApp(token: "fixture-token-away")
        await model.start()
        script.signOut = .failure(.unreachable("fixture offline"))
        await model.signOut()
        #expect(try await tokens.load(SignInFixtures.origin) == nil, "the item goes either way")
        #expect(model.signInWords == "Signed out on this Mac. hub.example.test has not heard it yet. Morndo tells it when the hub answers.")
    }

    @Test func aSessionTheHubEndedBeforeSignsOutQuietly() async throws {
        let (model, script, tokens, _, _) = await signInApp(token: "fixture-token-ended-before")
        await model.start()
        script.signOut = .failure(SignInFixtures.unauthorized)
        await model.signOut()
        #expect(try await tokens.load(SignInFixtures.origin) == nil)
        #expect(model.signInWords == "You signed out of hub.example.test on this Mac.")
    }
}

extension MemoryStore {
    /// Whether any value kept holds this text.
    func holds(_ text: String) -> Bool {
        StoreKey.allCases.contains { string(for: $0)?.contains(text) == true }
    }
}
