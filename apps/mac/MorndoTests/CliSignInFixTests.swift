import Foundation
import Testing
@testable import Morndo

/// The B2 review's fixes (slice cli-signin-detect-app): Cancel while start is in flight, a failed read retried, a cancel
/// after the flow ended on an error, a session change or a closed sheet that cancels, a refused code's words, an unknown
/// phase followed to its expiry, only an https link opened, a code of a sane size, the runtime's display word. All made-up
/// data; no real waits.

private let theTarget = Cockpit.SignInTarget(account: "main", node: "node-1", runtime: "claude")
private let theId: Cockpit.SignInId = "si-test-1"
private let thePath = "/signins/si-test-1"
private let theWords = "Claude isn't signed in on node-1."
private let theRecipient = "age1j8uwpqey7v6u54uyrehfkrl5uqd77c75zw74hewsq46tyqzme37qkxuy33"
private let refusedWords = "The sign-in page's code was not accepted."

private func refusal(_ status: UInt16, _ code: Cockpit.ErrorCode, _ detail: String, target: Cockpit.SignInTarget?) -> HubFailure {
    .http(status: Int(status), problem: Cockpit.ApiError(
        type: "about:blank", code: code, detail: detail, errors: [], signIn: target, status: status, title: "Refused"))
}

@MainActor private func settle(_ condition: () -> Bool, within: Duration = .seconds(2)) async -> Bool {
    let deadline = ContinuousClock.now + within
    while ContinuousClock.now < deadline {
        if condition() { return true }
        try? await Task.sleep(for: .milliseconds(10))
    }
    return condition()
}

/// What the sleeper was asked for, and the clock it moves.
private final class Sleeps: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    private var instant: Date
    private let step: TimeInterval
    init(clock start: Date = Date(timeIntervalSince1970: 1_700_000_000), step: TimeInterval = 0) { instant = start; self.step = step }
    var sleeps: Int { lock.withLock { count } }
    var now: Date { lock.withLock { instant } }
    func slept() { lock.withLock { count += 1; instant = instant.addingTimeInterval(step) } }
}

@MainActor private final class Opened {
    var links: [URL] = []
}

/// Holds the start command until the test lets it go, as a slow hub does.
private final class GatedStart: Hub, @unchecked Sendable {
    let base: MockHub
    private let lock = NSLock()
    private var gate: CheckedContinuation<Void, Never>?
    private var released = false
    private var entered = false
    init(_ base: MockHub) { self.base = base }
    var startEntered: Bool { lock.withLock { entered } }
    func release() {
        let waiting = lock.withLock { () -> CheckedContinuation<Void, Never>? in
            released = true
            defer { gate = nil }
            return gate
        }
        waiting?.resume()
    }
    func get(_ path: String) async throws -> Data { try await base.get(path) }
    func act(_ command: Data, key: String) async throws -> Data {
        let type = (try? JSONSerialization.jsonObject(with: command) as? [String: Any])?["type"] as? String
        if type == "account.signIn.start" {
            lock.withLock { entered = true }
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                let open = lock.withLock { () -> Bool in
                    if released { return true }
                    gate = continuation
                    return false
                }
                if open { continuation.resume() }
            }
        }
        return try await base.act(command, key: key)
    }
    func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription { base.subscribe(onSignal) }
    func close() { base.close() }
    var clockOffset: TimeInterval? { nil }
    var actionKeys: ActionKeys { base.actionKeys }
}

/// Fails the first reads of the sign-in with `error`, then reads from the mock.
private final class FailsReads: Hub, @unchecked Sendable {
    let base: MockHub
    private let lock = NSLock()
    private var left: Int
    private let error: HubFailure
    init(_ base: MockHub, failing: Int, with error: HubFailure) { self.base = base; left = failing; self.error = error }
    func get(_ path: String) async throws -> Data {
        let fails = lock.withLock { () -> Bool in
            guard path == thePath, left > 0 else { return false }
            left -= 1
            return true
        }
        if fails { throw error }
        return try await base.get(path)
    }
    func act(_ command: Data, key: String) async throws -> Data { try await base.act(command, key: key) }
    func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription { base.subscribe(onSignal) }
    func close() { base.close() }
    var clockOffset: TimeInterval? { nil }
    var actionKeys: ActionKeys { base.actionKeys }
}

private func commands(_ hub: MockHub, _ type: String) -> [[String: Any]] { hub.sent.filter { $0["type"] as? String == type } }

@MainActor struct CliSignInFixTests {
    private func flow(
        _ hub: any Hub, sleeps: Sleeps = Sleeps(), opened: Opened = Opened(),
        sleep: (@Sendable (Duration) async throws -> Void)? = nil
    ) -> CliSignInFlow {
        let sleeper: @Sendable (Duration) async throws -> Void = sleep ?? { _ in sleeps.slept() }
        return CliSignInFlow(hub: hub, target: theTarget, openLink: { opened.links.append($0) }, sleep: sleeper, now: { sleeps.now })
    }

    private func started() -> MockHub {
        let hub = MockHub()
        hub.replyToCommands("signin-start-result", "signin-cancel-result")
        return hub
    }

    // MARK: 2a. Cancel while start is in flight

    @Test func cancelWhileStartIsInFlightSendsTheCancelAsSoonAsStartAnswersAndEndsTheFlow() async throws {
        let mock = started()
        let gated = GatedStart(mock)
        let flow = flow(gated)
        let starting = Task { await flow.start() }
        let settled = await settle { gated.startEntered }
        #expect(settled)

        await flow.cancel()
        #expect(flow.finished, "the sheet can close at once")
        #expect(commands(mock, "account.signIn.cancel").isEmpty, "nothing to cancel until the hub says which sign-in")

        gated.release()
        await starting.value
        let sent = try #require(commands(mock, "account.signIn.cancel").last)
        #expect(sent["signInId"] as? String == theId.rawValue)
        #expect(commands(mock, "account.signIn.cancel").count == 1)
        #expect(flow.finished)
        #expect(flow.link == nil, "the abandoned sign-in is not shown")
    }

    // MARK: 2b. A failed read is retried

    @Test func twoFailedReadsInARowAreRetriedAfterASleepEach() async throws {
        let mock = started()
        mock.reply(thePath, "signin-state-done")
        let sleeps = Sleeps()
        let flow = flow(FailsReads(mock, failing: 2, with: .unreachable("down")), sleeps: sleeps)
        await flow.start()
        await flow.follow()
        #expect(flow.words == "Signed in. Send it again.")
        #expect(sleeps.sleeps == 2, "a sleep after each failed read")
    }

    @Test func threeFailedReadsInARowEndTheFlowWithTheHubCannotBeReachedWords() async throws {
        let mock = started()
        mock.reply(thePath, "signin-state-done")
        let sleeps = Sleeps()
        let flow = flow(FailsReads(mock, failing: 9, with: .unreachable("down")), sleeps: sleeps)
        await flow.start()
        await flow.follow()
        #expect(flow.finished)
        #expect(flow.words == "The hub cannot be reached.")
        #expect(sleeps.sleeps == 2, "slept between the three reads, not after the last")
    }

    @Test func aNotFoundReadEndsTheFlowAtOnceWithTheHubsWords() async throws {
        let mock = started()
        let sleeps = Sleeps()
        let flow = flow(FailsReads(mock, failing: 9, with: .http(status: 404, problem: nil)), sleeps: sleeps)
        await flow.start()
        await flow.follow()
        #expect(flow.finished)
        #expect(flow.words == "That sign-in is not there any more.")
        #expect(sleeps.sleeps == 0)
    }

    // MARK: 2c. Done after the flow ended on an error still cancels

    @Test func doneAfterTheFlowEndedOnAFailedReadStillSendsTheCancelOnce() async throws {
        let mock = started()
        let flow = flow(FailsReads(mock, failing: 9, with: .unreachable("down")))
        await flow.start()
        await flow.follow()
        #expect(flow.finished)
        #expect(commands(mock, "account.signIn.cancel").isEmpty)
        await flow.cancel()
        let sent = try #require(commands(mock, "account.signIn.cancel").last)
        #expect(sent["signInId"] as? String == theId.rawValue)
        await flow.cancel()
        #expect(commands(mock, "account.signIn.cancel").count == 1, "once")
    }

    @Test func doneAfterAFinalPhaseSendsNoCancel() async throws {
        let mock = started()
        mock.reply(thePath, "signin-state-done")
        let flow = flow(mock)
        await flow.start()
        await flow.follow()
        #expect(flow.finished)
        await flow.cancel()
        #expect(commands(mock, "account.signIn.cancel").isEmpty)
    }

    // MARK: 2d. A session change, or the model closing the sheet, cancels without waiting

    private func twoHubModel() async -> (AppModel, MockHub, MockHub) {
        let gtm = MockHub.gtm()
        gtm.failCommands(refusal(409, .signInNeeded, theWords, target: theTarget))
        let dev = MockHub.gtm()
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: URL(string: "http://127.0.0.1:5002")!, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { $0.url.port == 5002 ? dev : gtm }, display: .plain)
        await model.start()
        await model.chat.loadEngines()
        model.directionDraft = "Draft the webinar recap"
        await model.fileDirection()
        #expect(model.directionSignIn == theTarget)
        gtm.replyToCommands("signin-start-result", "signin-cancel-result")
        return (model, gtm, dev)
    }

    @Test func closingTheSheetFromTheModelWhileASignInIsLiveSendsTheCancel() async throws {
        let (model, gtm, _) = await twoHubModel()
        model.beginCliSignIn(openLink: { _ in }, sleep: { _ in })
        let flow = try #require(model.cliSignIn)
        await flow.start()
        model.endCliSignIn()
        #expect(model.cliSignIn == nil)
        let settled = await settle { !commands(gtm, "account.signIn.cancel").isEmpty }
        #expect(settled)
        let sent = try #require(commands(gtm, "account.signIn.cancel").last)
        #expect(sent["signInId"] as? String == theId.rawValue)
    }

    @Test func aSessionChangeCancelsTheLiveSignInAndAStaleFlowNeverTouchesTheNewSession() async throws {
        let (model, gtm, dev) = await twoHubModel()
        gtm.reply(thePath, "signin-state-done")
        gtm.readDelay = .milliseconds(300)
        model.beginCliSignIn(openLink: { _ in }, sleep: { _ in })
        let flow = try #require(model.cliSignIn)
        await flow.start()
        let following = Task { await flow.follow() }
        let settled = await settle { gtm.reads.contains(thePath) }
        #expect(settled)

        await model.switchModule(to: .dev)
        #expect(model.cliSignIn == nil)
        let cancelled = await settle { !commands(gtm, "account.signIn.cancel").isEmpty }
        #expect(cancelled, "the cancel does not wait for anything")

        dev.failCommands(refusal(409, .signInNeeded, theWords, target: theTarget))
        model.directionDraft = "Plan the release notes"
        await model.fileDirection()
        #expect(model.directionSignIn == theTarget)
        await following.value
        #expect(model.directionSignIn == theTarget, "the stale flow's Signed in does not clear the new session's target")
        #expect(model.directionFailure == theWords)
    }

    // MARK: 2e. A waiting state that carries a problem shows its words

    @Test func aWaitingStateWithAProblemShowsItsWordsAndKeepsTheCodeField() async throws {
        let mock = started()
        mock.reply(thePath, fixture: "signin-state-waiting") { $0["problem"] = refusedWords }
        let flow = flow(mock, sleep: { _ in throw CancellationError() })
        await flow.start()
        await flow.follow()
        #expect(flow.words == refusedWords)
        #expect(!flow.finished)
        #expect(flow.needsCode)
    }

    // MARK: 2f. An unknown phase is followed until the expiry

    @Test func anUnknownPhaseIsFollowedUntilTheStatesExpiryThenEndsWithTheExpiryWords() async throws {
        let mock = started()
        mock.reply(thePath, fixture: "signin-state-waiting") { $0["phase"] = "a-phase-from-a-newer-hub" }
        // The fixture expires at 2026-12-03T10:05:00Z; the clock starts a minute before and moves two minutes a sleep.
        let expiry = try #require(Cockpit.Timestamp("2026-12-03T10:05:00.000Z").date)
        let sleeps = Sleeps(clock: expiry.addingTimeInterval(-60), step: 120)
        let flow = flow(mock, sleeps: sleeps)
        await flow.start()
        await flow.follow()
        #expect(mock.reads.filter { $0 == thePath }.count == 2, "read again while unexpired, not after")
        #expect(sleeps.sleeps == 1)
        #expect(flow.finished)
        #expect(flow.words == "The sign-in ran out of time.")
    }

    // MARK: 3. Only an https link is opened

    @Test func onlyAnHttpsLinkIsOpenedAndAnyOtherSchemeOpensNothingAndShowsWords() async throws {
        for link in ["file:///etc/hosts", "http://claude.example.test/oauth", "smb://host.example.test/share", "vnc://host.example.test", "other-app://open?x=1"] {
            let mock = started()
            mock.reply(thePath, fixture: "signin-state-waiting") { $0["link"] = link }
            let opened = Opened()
            let flow = flow(mock, opened: opened, sleep: { _ in throw CancellationError() })
            await flow.start()
            await flow.follow()
            flow.openTheLink()
            #expect(opened.links.isEmpty, "\(link) opens nothing")
            #expect(flow.words != nil, "\(link) says why")
        }
    }

    @Test func anHttpsLinkIsStillOpened() async throws {
        let mock = started()
        let opened = Opened()
        let flow = flow(mock, opened: opened)
        await flow.start()
        flow.openTheLink()
        #expect(opened.links == [URL(string: "https://claude.example.test/oauth/authorize?code=true&state=fixture-1")!])
        #expect(flow.words == nil)
    }

    // MARK: 4. The code's size

    @Test func aCodeWhoseSealedFormExceeds4096CharactersIsRefused() throws {
        let code = String(repeating: "k", count: 3000)
        #expect(throws: AgeSeal.Failure.codeTooLong) { try AgeSeal.seal(code: code, recipient: theRecipient) }
    }

    @Test func aLongButFittingCodeStillSeals() throws {
        let sealed = try AgeSeal.seal(code: String(repeating: "k", count: 2000), recipient: theRecipient)
        #expect(sealed.count <= 4096)
    }

    @Test func theSheetSaysTheCodeIsTooLongAndSendsNothing() async throws {
        let mock = started()
        let flow = flow(mock)
        await flow.start()
        await flow.submit(code: String(repeating: "k", count: 3000))
        #expect(flow.words == "The code is too long.")
        #expect(commands(mock, "account.signIn.code").isEmpty)
        #expect(!flow.finished)
    }

    // MARK: 5. The sheet's subtitle

    @Test func theSubtitleUsesTheRuntimesDisplayWordAsTheWebsSheetTitleDoes() {
        func subtitle(_ account: String, _ runtime: String) -> String {
            CliSignInFlow.subtitle(for: Cockpit.SignInTarget(account: account, node: "node-1", runtime: runtime))
        }
        #expect(subtitle("main", "claude") == "Claude (main) on node-1")
        #expect(subtitle("work", "claude") == "Claude work on node-1")
        #expect(subtitle("main", "cursor") == "Cursor on node-1")
    }

    // MARK: 1. The hub's words are shown as they are

    @Test func aFailedSignInShowsTheSentenceTheHubGives() async throws {
        let mock = started()
        mock.reply(thePath, fixture: "signin-state-waiting") { object in
            object["phase"] = "failed"
            object["problem"] = refusedWords
            object["link"] = NSNull()
            object["userCode"] = NSNull()
        }
        let flow = flow(mock)
        await flow.start()
        await flow.follow()
        #expect(flow.words == refusedWords)
        #expect(flow.finished)
    }

    @Test func aConflictAnswerToTheCodeShowsTheHubsDetailAsItIs() async throws {
        let mock = started()
        let flow = flow(mock)
        await flow.start()
        mock.failCommands(refusal(409, .conflict, "This sign-in is not waiting for a code right now.", target: nil))
        await flow.submit(code: "Zq7x-Kd29")
        #expect(flow.words == "This sign-in is not waiting for a code right now.")
        #expect(!flow.finished)
    }
}
