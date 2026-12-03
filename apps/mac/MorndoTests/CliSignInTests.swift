import Foundation
import Testing
@testable import Morndo

/// The Mac signs a server's Claude CLI in where a lane was refused (slice cli-signin-detect-app, B2): the refusal keeps
/// its target beside its words; the flow starts the sign-in, shows the link and the code field, seals the pasted code to
/// the sign-in's recipient, follows the hub's read until done, and can be cancelled. All made-up data; no real waits.

private let theTarget = Cockpit.SignInTarget(account: "main", node: "node-1", runtime: "claude")
private let theWords = "Claude isn't signed in on node-1."
private let theId: Cockpit.SignInId = "si-test-1"
private let thePath = "/signins/si-test-1"

private func refusal(_ status: UInt16, _ code: Cockpit.ErrorCode, _ detail: String, target: Cockpit.SignInTarget?) -> HubFailure {
    .http(status: Int(status), problem: Cockpit.ApiError(
        type: "about:blank", code: code, detail: detail, errors: [], signIn: target, status: status, title: "Refused"))
}

/// What the sleeper was asked for, and the links the opener was given.
private final class Record: @unchecked Sendable {
    private let lock = NSLock()
    private var waits: [Duration] = []
    var sleeps: Int { lock.withLock { waits.count } }
    func slept(_ wait: Duration) { lock.withLock { waits.append(wait) } }
}

@MainActor private final class Opened {
    var links: [URL] = []
}

/// A hub that refuses its first command (as a hub that wants a fresh passkey does) and passes the rest to the mock.
private final class RefusesFirstCommand: Hub, @unchecked Sendable {
    let base: MockHub
    private let lock = NSLock()
    private var refusal: HubFailure?
    init(_ base: MockHub, refusing: HubFailure) { self.base = base; self.refusal = refusing }
    func get(_ path: String) async throws -> Data { try await base.get(path) }
    func act(_ command: Data, key: String) async throws -> Data {
        if let failure = lock.withLock({ () -> HubFailure? in defer { refusal = nil }; return refusal }) { throw failure }
        return try await base.act(command, key: key)
    }
    func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription { base.subscribe(onSignal) }
    func close() { base.close() }
    var clockOffset: TimeInterval? { nil }
    var actionKeys: ActionKeys { base.actionKeys }
}

private actor Counter {
    private(set) var count = 0
    func bump() { count += 1 }
}

// MARK: The refusal keeps its target (T4)

@MainActor struct SignInTargetKeptTests {
    private func started() async -> (AppModel, MockHub) {
        let hub = MockHub.gtm()
        hub.replyToCommands("result-file")
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await model.start()
        await model.chat.loadEngines()
        return (model, hub)
    }

    @Test func aSignInNeededRefusalLeavesTheHubsWordsAndKeepsTheTarget() async {
        let (model, hub) = await started()
        hub.failCommands(refusal(409, .signInNeeded, theWords, target: theTarget))
        model.directionDraft = "Draft the webinar recap"
        await model.fileDirection()
        #expect(model.directionFailure == theWords)
        #expect(model.directionSignIn == theTarget)
        #expect(model.directionDraft == "Draft the webinar recap", "the draft stays")
    }

    @Test func theFailureYieldsTheTargetOnlyForSignInNeededWithOne() {
        #expect(refusal(409, .signInNeeded, theWords, target: theTarget).signInTarget == theTarget)
        #expect(refusal(409, .signInNeeded, theWords, target: nil).signInTarget == nil)
        #expect(refusal(409, .conflict, "No session host is connected.", target: nil).signInTarget == nil)
        #expect(HubFailure.unreachable("down").signInTarget == nil)
    }

    @Test func aConflictWithoutATargetAndOtherFailuresKeepNone() async {
        let (model, hub) = await started()
        model.directionDraft = "Draft the webinar recap"
        hub.failCommands(refusal(409, .signInNeeded, theWords, target: nil))
        await model.fileDirection()
        #expect(model.directionFailure == theWords)
        #expect(model.directionSignIn == nil, "a 409 without a target keeps none")
        hub.failCommands(refusal(409, .conflict, "No session host is connected.", target: nil))
        await model.fileDirection()
        #expect(model.directionFailure == "No session host is connected.")
        #expect(model.directionSignIn == nil)
        hub.failCommands(HubFailure.unreachable("down"))
        await model.fileDirection()
        #expect(model.directionFailure == "The hub cannot be reached.")
        #expect(model.directionSignIn == nil)
    }

    @Test func filingAgainClearsTheKeptTarget() async {
        let (model, hub) = await started()
        hub.failCommands(refusal(409, .signInNeeded, theWords, target: theTarget))
        model.directionDraft = "Draft the webinar recap"
        await model.fileDirection()
        #expect(model.directionSignIn == theTarget)
        hub.replyToCommands("result-file")
        await model.fileDirection()
        #expect(model.directionSignIn == nil)
        #expect(model.directionFailure == nil)
    }
}

// MARK: The flow (T5, T6)

@MainActor struct CliSignInFlowTests {
    private func started() async -> (AppModel, MockHub) {
        let hub = MockHub.gtm()
        hub.replyToCommands("result-file")
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await model.start()
        await model.chat.loadEngines()
        return (model, hub)
    }

    private func commands(_ hub: MockHub, _ type: String) -> [[String: Any]] { hub.sent.filter { $0["type"] as? String == type } }

    private func flow(_ hub: any Hub, opened: Opened = Opened(), record: Record = Record()) -> CliSignInFlow {
        CliSignInFlow(hub: hub, target: theTarget, openLink: { opened.links.append($0) }, sleep: { record.slept($0) })
    }

    @Test func theHappyPathFromTheKeptTargetToSignedInKeepsTheDraft() async throws {
        let (model, hub) = await started()
        hub.failCommands(refusal(409, .signInNeeded, theWords, target: theTarget))
        model.directionDraft = "Draft the webinar recap"
        await model.fileDirection()
        #expect(model.directionSignIn == theTarget)

        hub.replyToCommands("signin-start-result", "signin-code-result")
        hub.reply(thePath, "signin-state-checking", "signin-state-done")
        let opened = Opened()
        let record = Record()
        model.beginCliSignIn(openLink: { opened.links.append($0) }, sleep: { record.slept($0) })
        let flow = try #require(model.cliSignIn)

        // Start: the command carries the target, and the sheet shows the link, the user code and the code field.
        await flow.start()
        let start = try #require(commands(hub, "account.signIn.start").last)
        #expect(start["node"] as? String == "node-1")
        #expect(start["runtime"] as? String == "claude")
        #expect(start["account"] as? String == "main")
        #expect(flow.link == URL(string: "https://claude.example.test/oauth/authorize?code=true&state=fixture-1"))
        #expect(flow.userCode == "WXYZ-1234")
        #expect(flow.needsCode)

        // Opening the link hands it to the opener.
        flow.openTheLink()
        #expect(opened.links == [URL(string: "https://claude.example.test/oauth/authorize?code=true&state=fixture-1")!])

        // The code goes sealed: an age file, never the plain code.
        let plain = "Zq7x-Kd29-pasted-code"
        await flow.submit(code: "  \(plain)\n")
        let sent = try #require(commands(hub, "account.signIn.code").last)
        #expect(sent["signInId"] as? String == theId.rawValue)
        #expect(sent["code"] == nil, "no plain code field")
        let sealed = try #require(sent["sealed"] as? String)
        let bytes = try #require(Data(base64Encoded: sealed))
        #expect(bytes.starts(with: Data("age-encryption.org/v1\n-> X25519 ".utf8)))
        #expect(bytes.range(of: Data(plain.utf8)) == nil, "the plain code is not in the bytes")
        #expect(!sealed.contains(plain))
        #expect(sealed.count <= 4096)

        // Following: it reads the sign-in while checking, sleeping between reads with the injected sleeper.
        await flow.follow()
        #expect(hub.reads.filter { $0 == thePath }.count == 2)
        #expect(record.sleeps == 1)
        #expect(flow.words == "Signed in. Send it again.")
        #expect(flow.finished)
        #expect(model.directionSignIn == nil, "the kept target is cleared")
        #expect(model.directionDraft == "Draft the webinar recap", "the composer's draft stays")
    }

    @Test func followingWhileWaitingReadsAgainAfterEachWait() async throws {
        let hub = MockHub()
        hub.replyToCommands("signin-start-result")
        hub.reply(thePath, "signin-state-waiting", "signin-state-checking", "signin-state-done")
        let record = Record()
        let flow = flow(hub, record: record)
        await flow.start()
        await flow.follow()
        #expect(hub.reads.filter { $0 == thePath }.count == 3)
        #expect(record.sleeps == 2)
        #expect(flow.words == "Signed in. Send it again.")
    }

    @Test func cancelSendsTheCancelCommandAndEndsTheFlow() async throws {
        let hub = MockHub()
        hub.replyToCommands("signin-start-result", "signin-cancel-result")
        let flow = flow(hub)
        await flow.start()
        #expect(!flow.finished)
        await flow.cancel()
        let sent = try #require(commands(hub, "account.signIn.cancel").last)
        #expect(sent["signInId"] as? String == theId.rawValue)
        #expect(flow.finished)
    }

    @Test func aFailedOrExpiredSignInShowsItsProblemWords() async throws {
        for (phase, problem) in [("failed", "The code was refused."), ("expired", "The sign-in ran out of time.")] {
            let hub = MockHub()
            hub.replyToCommands("signin-start-result")
            hub.reply(thePath, fixture: "signin-state-waiting") { object in
                object["phase"] = phase
                object["problem"] = problem
                object["link"] = NSNull()
                object["userCode"] = NSNull()
            }
            let flow = flow(hub)
            await flow.start()
            await flow.follow()
            #expect(flow.words == problem, "\(phase) says the state's problem")
            #expect(flow.finished)
        }
    }

    @Test func aStartRefusedForAStepUpGoesThroughTheSameStepUpPathAsEveryCommand() async throws {
        let mock = MockHub()
        mock.replyToCommands("signin-start-result")
        let stepUps = Counter()
        let signedIn = SignedInHub(
            base: RefusesFirstCommand(mock, refusing: refusal(403, .stepUpRequired, "Needs a fresh passkey.", target: nil)),
            events: HubAuthEvents(signedOut: {}, stepUp: { await stepUps.bump() }))
        let flow = flow(signedIn)
        await flow.start()
        #expect(await stepUps.count == 1, "the hub client's step-up ran once")
        #expect(commands(mock, "account.signIn.start").count == 1, "the start was sent once, after it")
        #expect(flow.link != nil)
        #expect(!flow.finished)
    }

    @Test func aStepUpThePersonCancelsLeavesTheStartUndoneWithTheStepUpsWords() async throws {
        let mock = MockHub()
        mock.replyToCommands("signin-start-result")
        let signedIn = SignedInHub(
            base: RefusesFirstCommand(mock, refusing: refusal(403, .stepUpRequired, "Needs a fresh passkey.", target: nil)),
            events: HubAuthEvents(signedOut: {}, stepUp: { throw HubFailure.stepUp(.cancelled) }))
        let flow = flow(signedIn)
        await flow.start()
        #expect(flow.words == HubFailure.stepUp(.cancelled).words())
        #expect(commands(mock, "account.signIn.start").isEmpty, "nothing reached the hub")
        #expect(flow.link == nil)
    }
}
