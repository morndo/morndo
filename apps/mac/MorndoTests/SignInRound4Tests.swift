// Sign-in round 4: a terminal's own replies never open the passkey sheet, a Keychain that cannot be read is not "no token",
// Sign out ends the token's use at once, a failed Keychain delete is said, and a sign-out the hub could not hear is sent
// later. Made-up hubs, names, codes and tokens only.

import Foundation
import MorndoCore
import Testing
@testable import Morndo

// MARK: Doubles

/// A token store that can fail a read or a delete, and counts both.
final class FlakyStore: TokenStore, @unchecked Sendable {
    let inner = MemoryTokenStore()
    private let lock = NSLock()
    private var failLoad = false
    private var failDelete = false
    private var loadCount = 0
    private var deleteCount = 0

    var loadFails: Bool {
        get { lock.withLock { failLoad } }
        set { lock.withLock { failLoad = newValue } }
    }
    var deleteFails: Bool {
        get { lock.withLock { failDelete } }
        set { lock.withLock { failDelete = newValue } }
    }
    var loads: Int { lock.withLock { loadCount } }
    var deletes: Int { lock.withLock { deleteCount } }

    func load(_ origin: HubOrigin) async throws -> DeviceToken? {
        let fails = lock.withLock { () -> Bool in loadCount += 1; return failLoad }
        if fails { throw KeychainFailure(status: -25293) }
        return inner.peek(origin)
    }

    func save(_ token: DeviceToken, for origin: HubOrigin) async throws { try await inner.save(token, for: origin) }

    func delete(_ origin: HubOrigin) async throws {
        let fails = lock.withLock { () -> Bool in deleteCount += 1; return failDelete }
        if fails { throw KeychainFailure(status: -25244) }
        try await inner.delete(origin)
    }
}

/// A relay that records whether the person made each `session.input` call, and refuses it for a step-up until one happened.
final class InputRelay: LaneRelay, @unchecked Sendable {
    private let lock = NSLock()
    private var byPerson: [Bool] = []
    var inputs: [Bool] { lock.withLock { byPerson } }

    func call(_ method: String, params: Data) async throws -> Data { try await call(method, params: params, byPerson: true) }

    func call(_ method: String, params: Data, byPerson person: Bool) async throws -> Data {
        if method == "session.input" { lock.withLock { byPerson.append(person) } }
        return Data("{}".utf8)
    }

    func close() {}
}

private let snapshotJSON = #"""
{"items":[],"pendingActions":[],"session":{"createdAt":"2026-11-16T08:12:00.000Z","cwd":"/tmp/orchard-lane","engine":"pty","lastSeq":1,"pendingActions":0,"sessionId":"session-orchard","state":"running","title":"Orchard call"}}
"""#

@MainActor
private func app(token: String? = nil, store: (any TokenStore)? = nil, notes: MemoryStore = MemoryStore(), sheet: ScriptedSheet = ScriptedSheet(),
                 pending: any TokenStore = MemoryTokenStore())
    async -> (AppModel, SignInScript, any TokenStore, ScriptedSheet, MemoryStore) {
    let script = SignInScript()
    let tokens = store ?? MemoryTokenStore()
    if let token { try? await tokens.save(DeviceToken(token), for: SignInFixtures.origin) }
    let options = LaunchOptions(hubURL: SignInFixtures.hub, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
    let signIn = SignInModel(store: tokens, sheet: sheet, device: "Fixture Mac", install: "fixture-install", notes: notes, pending: pending)
    let model = AppModel(options: options, store: MemoryStore(), makeHub: { script.make($0) }, signIn: signIn,
                         signOutRetryDelays: [.milliseconds(20)], display: .plain)
    return (model, script, tokens, sheet, notes)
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

/// A lane attached to a terminal session through `relay`.
@MainActor
private func terminalLane(_ model: AppModel, _ script: SignInScript, relay: any LaneRelay) async throws -> LaneModel {
    let hub = try #require(script.hubs.last?.base)
    hub.reply("/lanes/lane-orchard-call", "lane-session")
    hub.laneRelay = relay
    let lane = LaneModel(hub: hub, id: "lane-orchard-call")
    await lane.load()
    let receiver = try #require(hub.laneReceiver)
    receiver(.state(.connected))
    await lane.load()
    receiver(.snapshot("session-orchard", try JSONDecoder().decode(SessionAPI.SessionSnapshot.self, from: Data(snapshotJSON.utf8))))
    #expect(lane.attached)
    return lane
}

// MARK: 1. A terminal's own replies

@MainActor struct TerminalRepliesTests {
    @Test func aReplyRefusedForAStepUpOpensNoSheetAndTheLaneWaitsWhileTypedBytesStillAsk() async throws {
        let (model, script, _, sheet, _) = await app(token: "fixture-token-reply")
        await model.start()
        let relay = RefusingRelay(refusing: ["session.input"])
        let wrapped = SignedInLaneRelay(base: relay, events: model.authEvents(for: SignInFixtures.origin))
        let lane = try await terminalLane(model, script, relay: wrapped)
        // A focus report the terminal made on its own.
        lane.typeTerminal(Data("\u{1b}[I".utf8), typed: false)
        #expect(await settle { lane.stepUpWaiting }, "the lane waits behind its passkey line")
        #expect(sheet.presented.isEmpty, "and nothing opened")
        #expect(relay.methods.filter { $0 == "session.input" }.count == 1, "the reply was not sent again")
        #expect(lane.failure == nil)
        // A key the person pressed.
        lane.typeTerminal(Data("a".utf8), typed: true)
        #expect(await settle { sheet.presented.count == 1 }, "typed bytes still ask for the passkey")
    }

    @Test func theTerminalViewTellsItsOwnRepliesFromTypedBytes() async throws {
        let (model, script, _, _, _) = await app(token: "fixture-token-view")
        await model.start()
        let relay = InputRelay()
        let lane = try await terminalLane(model, script, relay: relay)
        let screen = LaneTerminal.ScreenView(frame: CGRect(x: 0, y: 0, width: 640, height: 400), font: .monospacedSystemFont(ofSize: 13, weight: .regular))
        let coordinator = LaneTerminal(lane: lane, status: TerminalStatus()).makeCoordinator()
        screen.terminalDelegate = coordinator
        coordinator.attach(screen)
        // A status query: the terminal answers it by itself.
        screen.feed(text: "\u{1b}[5n")
        #expect(await settle { relay.inputs.count == 1 })
        #expect(relay.inputs == [false], "the answer to a query is not typed")
        screen.send(data: Array("a".utf8)[...])
        #expect(await settle { relay.inputs.count == 2 })
        #expect(relay.inputs.last == true, "a key press is")
        withExtendedLifetime(coordinator) {}
    }
}

// MARK: 2. A Keychain that cannot be read

@MainActor struct UnreadableKeychainTests {
    @Test func aReadThatFailsIsNotNoTokenAndNothingDeletesTheItem() async throws {
        let store = FlakyStore()
        let (model, script, _, sheet, _) = await app(token: "fixture-token-locked", store: store)
        store.loadFails = true
        await model.start()
        #expect(model.needsSignIn && model.keychainUnreadable)
        #expect(model.signInWords == "Morndo could not read its sign-in from this Mac's Keychain. Try again, or sign in.")
        #expect(script.made.allSatisfy { $0.token == nil })
        // A request made without a token is refused: that says nothing about the item.
        model.authEvents(for: SignInFixtures.origin).signedOut()
        try? await Task.sleep(for: .milliseconds(200))
        #expect(store.deletes == 0, "an item the app could not read is never deleted")
        #expect(store.inner.peek(SignInFixtures.origin) == DeviceToken("fixture-token-locked"))
        #expect(sheet.presented.isEmpty)
    }

    @Test func tryAgainReadsItAndSignsInWithTheTokenKept() async throws {
        let store = FlakyStore()
        let (model, script, _, _, _) = await app(token: "fixture-token-later", store: store)
        store.loadFails = true
        await model.start()
        #expect(model.keychainUnreadable)
        store.loadFails = false
        await model.tryReadAgain()
        #expect(model.signedIn && !model.needsSignIn && !model.keychainUnreadable)
        #expect(script.made.last?.token == DeviceToken("fixture-token-later"))
        #expect(store.deletes == 0)
    }
}

// MARK: 3. Sign out ends the token's use

@MainActor struct SignOutEndsTheTokenTests {
    @Test func theCoreForgetsTheTokenAndNothingNeedingTheHubOpensWhileSignedOut() async throws {
        let (model, script, _, _, _) = await app(token: "fixture-token-gone")
        await model.start()
        let hub = try #require(script.hubs.last)
        model.openPalette()
        #expect(model.paletteOpen)
        await model.signOut()
        #expect(hub.clears == 1, "the hub object the window kept no longer holds the token")
        #expect(!model.paletteOpen, "the palette closes with the hub")
        model.togglePalette()
        model.openPalette()
        #expect(!model.paletteOpen, "and does not open over the sign-in page")
        model.toggleChat()
        #expect(!model.chatOpen)
        #expect(model.needsSignIn)
    }
}

// MARK: 4. A delete that fails is said

@MainActor struct KeychainDeleteTests {
    private let stuck = "Morndo could not remove its sign-in from this Mac's Keychain. This window stays signed out, and the next launch tries again."

    @Test func aSignOutWhoseDeleteFailsSaysSoAndStaysSignedOutForThisRun() async throws {
        let store = FlakyStore()
        let (model, script, _, _, _) = await app(token: "fixture-token-stuck", store: store)
        await model.start()
        store.deleteFails = true
        await model.signOut()
        #expect(model.needsSignIn && !model.signedIn)
        #expect(model.signInWords == stuck)
        #expect(script.signOuts == 1)
        // Reading again in this run does not sign it in again.
        await model.start()
        #expect(model.needsSignIn)
        #expect(model.signInWords == stuck)
    }

    @Test func aRevocationWhoseDeleteFailsSaysSoToo() async throws {
        let store = FlakyStore()
        let (model, script, _, _, _) = await app(token: "fixture-token-revoked-stuck", store: store)
        await model.start()
        store.deleteFails = true
        script.readFailure = SignInFixtures.unauthorized
        await model.retry()
        #expect(await settle { model.signInWords == stuck })
        #expect(model.needsSignIn)
    }

    @Test func theNextLaunchTriesTheDeleteAgainBeforeItReads() async throws {
        let store = FlakyStore()
        let notes = MemoryStore()
        let (first, _, _, _, _) = await app(token: "fixture-token-next", store: store, notes: notes)
        await first.start()
        store.deleteFails = true
        await first.signOut()
        #expect(store.inner.peek(SignInFixtures.origin) != nil, "the item is still there")

        // A launch while the Keychain still refuses: it stays signed out and never reads the item.
        let readsBefore = store.loads
        let (stillStuck, script, _, _, _) = await app(store: store, notes: notes)
        await stillStuck.start()
        #expect(stillStuck.needsSignIn && stillStuck.signInWords == stuck)
        #expect(store.loads == readsBefore, "no read while the delete is owed")
        #expect(script.made.allSatisfy { $0.token == nil })

        // A launch when it works: the delete goes first, so nothing is read back.
        store.deleteFails = false
        let (later, laterScript, _, _, _) = await app(store: store, notes: notes)
        await later.start()
        #expect(store.inner.peek(SignInFixtures.origin) == nil)
        #expect(later.needsSignIn && !later.signedIn)
        #expect(laterScript.made.allSatisfy { $0.token == nil })
        // And the owed delete is done: a sign-in kept afterwards is read at the launch after.
        try await store.save(DeviceToken("fixture-token-fresh"), for: SignInFixtures.origin)
        let (after, afterScript, _, _, _) = await app(store: store, notes: notes)
        await after.start()
        #expect(after.signedIn)
        #expect(afterScript.made.first?.token == DeviceToken("fixture-token-fresh"))
    }
}

// MARK: 5. A sign-out the hub could not hear

@MainActor struct UnheardSignOutTests {
    @Test func itIsSentOnceTheHubAnswersWithTheTokenHeldOnlyForThat() async throws {
        let (model, script, tokens, _, _) = await app(token: "fixture-token-away")
        await model.start()
        script.signOut = .failure(.unreachable("fixture offline"))
        await model.signOut()
        #expect(model.signInWords == "Signed out on this Mac. hub.example.test has not heard it yet. Morndo tells it when the hub answers.")
        #expect(try await tokens.load(SignInFixtures.origin) == nil, "the item is gone from the Keychain")
        #expect(await settle { script.signOuts >= 3 }, "it is tried again while the hub does not answer")
        script.signOut = .success(())
        let sent = script.signOuts
        #expect(await settle { script.signOuts > sent && model.signInWords == "You signed out of hub.example.test on this Mac." })
        #expect(script.made.last?.token == DeviceToken("fixture-token-away"), "sent with the token it was kept for")
        let done = script.signOuts
        try? await Task.sleep(for: .milliseconds(150))
        #expect(script.signOuts == done, "once heard, never again")
    }

    @Test func aSessionTheHubEndedMeanwhileCountsAsHeard() async throws {
        let (model, script, _, _, _) = await app(token: "fixture-token-ended-meanwhile")
        await model.start()
        script.signOut = .failure(.unreachable("fixture offline"))
        await model.signOut()
        script.signOut = .failure(SignInFixtures.unauthorized)
        #expect(await settle { model.signInWords == "You signed out of hub.example.test on this Mac." })
    }
}

// MARK: 5b. An unheard sign-out survives a quit

@MainActor struct PendingSignOutTests {
    @Test func theTokenIsKeptInItsOwnItemOnlyUntilTheHubHearsTheSignOut() async throws {
        let pending = MemoryTokenStore()
        let (model, script, tokens, _, _) = await app(token: "fixture-token-kept-away", pending: pending)
        await model.start()
        script.signOut = .failure(.unreachable("fixture offline"))
        await model.signOut()
        #expect(pending.peek(SignInFixtures.origin) == DeviceToken("fixture-token-kept-away"), "its own item holds the token")
        #expect(try await tokens.load(SignInFixtures.origin) == nil, "the sign-in's item is gone")
        script.signOut = .success(())
        #expect(await settle { pending.peek(SignInFixtures.origin) == nil }, "heard: the item goes")
    }

    @Test func aLaunchSendsEveryPendingSignOutBeforeAnythingElseAndDeletesTheItem() async throws {
        let pending = MemoryTokenStore()
        try await pending.save(DeviceToken("fixture-token-owed"), for: SignInFixtures.origin)
        let (model, script, _, _, _) = await app(pending: pending)
        await model.start()
        #expect(script.signOuts == 1)
        #expect(script.made.first?.token == DeviceToken("fixture-token-owed"), "the first hub made is the one that sends it")
        #expect(pending.peek(SignInFixtures.origin) == nil)
        #expect(script.reads == 0, "the token is used for nothing else")
        #expect(script.made.dropFirst().allSatisfy { $0.token == nil })
    }

    @Test func aHubThatHasEndedTheSessionCountsAsHeard() async throws {
        let pending = MemoryTokenStore()
        try await pending.save(DeviceToken("fixture-token-owed-ended"), for: SignInFixtures.origin)
        let (model, script, _, _, _) = await app(pending: pending)
        script.signOut = .failure(SignInFixtures.unauthorized)
        await model.start()
        #expect(pending.peek(SignInFixtures.origin) == nil)
        #expect(script.reads == 0)
    }

    @Test func aHubThatStaysSilentKeepsTheItemAndIsTriedAgain() async throws {
        let pending = MemoryTokenStore()
        try await pending.save(DeviceToken("fixture-token-owed-silent"), for: SignInFixtures.origin)
        let (model, script, _, _, _) = await app(pending: pending)
        script.signOut = .failure(.unreachable("fixture offline"))
        await model.start()
        #expect(pending.peek(SignInFixtures.origin) != nil)
        #expect(await settle { script.signOuts >= 3 })
        script.signOut = .success(())
        #expect(await settle { pending.peek(SignInFixtures.origin) == nil })
    }
}
