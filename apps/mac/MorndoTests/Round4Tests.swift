import Foundation
import Testing
@testable import Morndo

private final class Round4Hub: Hub, Sendable {
    let base: MockHub
    let feedUpgradeStatus: Int?
    let observeRead: @Sendable (String) async -> Void

    init(_ base: MockHub, upgradeStatus: Int? = nil, observeRead: @escaping @Sendable (String) async -> Void = { _ in }) {
        self.base = base
        feedUpgradeStatus = upgradeStatus
        self.observeRead = observeRead
    }

    func get(_ path: String) async throws -> Data {
        await observeRead(path)
        return try await base.get(path)
    }

    func act(_ command: Data, key: String) async throws -> Data { try await base.act(command, key: key) }
    func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription { base.subscribe(onSignal) }
    func close() { base.close() }
    var actionKeys: ActionKeys { base.actionKeys }
    var clockOffset: TimeInterval? { base.clockOffset }
}

private actor ReadGate {
    private let blockAt: Int
    private var blocked: CheckedContinuation<Void, Never>?
    private var entries = 0
    private var released = false
    private(set) var callbackReturned = false

    init(blockAt: Int = 2) { self.blockAt = blockAt }

    func enter(_ path: String) async {
        guard path == Path.brief else { return }
        entries += 1
        if entries == blockAt, !released { await withCheckedContinuation { blocked = $0 } }
    }

    func count() -> Int { entries }
    func markCallbackReturned() { callbackReturned = true }
    func release() {
        released = true
        blocked?.resume()
        blocked = nil
    }
}

@MainActor
struct Round4Tests {
    private let decisionURL = URL(string: "morndo://decision/d1")!

    private func app(_ hub: any Hub, now: @escaping () -> Date = { Date() }, delays: [Duration] = [.milliseconds(40), .milliseconds(80), .milliseconds(120)]) -> AppModel {
        let options = LaunchOptions(hubURL: URL(string: "http://hub.example.test"), hubURLDev: nil, viewer: nil,
                                    windowSize: nil, resetState: true, open: nil, defaultsSuite: nil)
        return AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, linkNow: now, linkRetryDelays: delays, display: .plain)
    }

    private func until(timeout: Duration = .seconds(1), _ condition: () async -> Bool) async -> Bool {
        let deadline = ContinuousClock.now + timeout
        repeat {
            if await condition() { return true }
            try? await Task.sleep(for: .milliseconds(10))
        } while ContinuousClock.now < deadline
        return false
    }

    @Test func everyReadAndUpgradeReturns404EvenWhileTheFeedRetries() async {
        let hub = Round4Hub(MockHub(), upgradeStatus: 404)
        let model = app(hub)
        await model.start()
        for state in [HubConnection.reconnecting, .offline] {
            await Task.detached { hub.base.emit(.state(state)) }.value
            #expect(await until { model.connection == state })
            #expect(model.notice == .noCockpit)
        }
    }

    @Test func aMissingSidebarDoesNotHideAnAnswerFromTheCockpit() async {
        let base = MockHub.gtm()
        base.fail(Path.sidebar, HubFailure.http(status: 404, problem: nil))
        let model = app(Round4Hub(base, upgradeStatus: 404))
        await model.start()
        #expect(model.notice != .noCockpit)
    }

    @Test func aFailedCheckRetriesWithoutAFeedReconnectOrManualRetry() async {
        let hub = MockHub.gtm()
        hub.fail(Path.decision("d1"), HubFailure.http(status: 503, problem: nil))
        let model = app(hub)
        await model.start()
        await model.open(url: decisionURL)
        #expect(model.pendingLink != nil)
        hub.reply(Path.decision("d1"), "decision-d1")
        #expect(await until { model.page == .decision("d1") })
        #expect(model.pendingLink == nil)
    }

    @Test func aVerifiedCrossHubLinkOpensWhileTheTargetBriefIsStillLoading() async {
        let gtm = MockHub.gtm()
        let dev = MockHub.gtm()
        let gate = ReadGate(blockAt: 1)
        let target = Round4Hub(dev, observeRead: { await gate.enter($0) })
        let options = LaunchOptions.parse(["--hub-url", "https://orchard.example",
                                           "--hub-url-dev", "https://meadow.example"])
        let model = AppModel(options: options, store: MemoryStore(),
                             makeHub: {
                                 if $0.url.host() == "meadow.example" { return target }
                                 return gtm
                             },
                             linkRetryDelays: [.milliseconds(40)], display: .plain)
        dev.fail(Path.decision("d1"), HubFailure.http(status: 503, problem: nil))
        await model.start()
        await model.open(url: URL(string: "morndo://dev/decision/d1")!)
        #expect(model.linkCheckNotice != nil)
        #expect(model.module == .gtm)

        dev.reply(Path.decision("d1"), "decision-d1")
        let briefIsLoading = await until { await gate.count() == 1 }
        #expect(briefIsLoading)
        #expect(model.module == .dev)
        #expect(model.page == .decision("d1"))
        #expect(model.linkCheckNotice == nil)
        await gate.release()
        #expect(await until { model.decision?.view != nil })
    }

    @Test func repeatedFailuresDropTheLinkAfterAFewChecks() async {
        let hub = MockHub.gtm()
        hub.fail(Path.decision("d1"), HubFailure.unreachable("no answer"))
        let model = app(hub)
        await model.start()
        await model.open(url: decisionURL)
        #expect(await until { model.pendingLink == nil })
        hub.reply(Path.decision("d1"), "decision-d1")
        await model.retry()
        #expect(model.page == .brief, "a manual retry after the window cannot revive the link")
        #expect(hub.reads.filter { $0 == Path.decision("d1") }.count == 4, "one check and three retries")
    }

    @Test func aLinkWaitingForTheFirstReadExpiresBeforeThatReadArrives() async {
        let hub = MockHub.gtm()
        var now = Date(timeIntervalSince1970: 10_000)
        let model = app(hub, now: { now })
        await model.open(url: decisionURL)
        now += 121
        await model.start()
        #expect(model.page == .brief)
        #expect(!hub.reads.contains(Path.decision("d1")), "an old link is never checked")
    }

    @Test func navigatingAwayDiscardsTheLinkEvenIfTheHubAnswersLater() async {
        let hub = MockHub.gtm()
        hub.fail(Path.decision("d1"), HubFailure.unreachable("no answer"))
        let model = app(hub)
        await model.start()
        await model.open(url: decisionURL)
        model.navigate(to: .decide)
        hub.reply(Path.decision("d1"), "decision-d1")
        await model.retry()
        #expect(model.page == .decide)
        #expect(model.pendingLink == nil)
    }

    @Test func aLostActionReplyRefreshesTheViewsWhenReadsAnswerAgain() async {
        let hub = MockHub.gtm()
        let model = app(hub)
        await model.start()
        hub.failCommands(HubFailure.unreachable("reply lost"))
        hub.fail(Path.brief, HubFailure.unreachable("no answer"))
        hub.fail(Path.sidebar, HubFailure.unreachable("no answer"))
        await model.brief.approve("d2")
        hub.reply(Path.brief, "brief-d2-approved")
        hub.reply(Path.sidebar, "sidebar")
        #expect(await until(timeout: .seconds(3)) { model.brief.openCount == 3 })
        #expect(hub.commands.count == 1, "recovery reads the hub without pressing the button again")
    }

    @Test func briefDecisionAndSidebarRefusalsOutliveBackgroundReads() async {
        let hub = MockHub.gtm()
        hub.failCommands(HubFailure.http(status: 409, problem: nil))
        let brief = BriefModel(hub: hub)
        let decision = DecisionModel(hub: hub, id: "d1")
        let sidebar = SidebarModel(hub: hub)
        await brief.approve("d2")
        await decision.approve()
        await sidebar.unpin("missing-pin")
        let words = brief.failure
        #expect(words != nil)
        await brief.load()
        await decision.load()
        await sidebar.load()
        #expect(brief.failure == words)
        #expect(decision.failure == words)
        #expect(sidebar.failure == words)
        decision.dismissFailure()
        #expect(decision.failure == nil)
        hub.replyToCommands("result-approve-d2")
        await brief.approve("d2")
        #expect(brief.failure == nil)
    }

    @Test func theFeedCallbackWaitsForTheCurrentFrameBeforeTakingAnother() async {
        let gate = ReadGate()
        let hub = Round4Hub(.gtm(), observeRead: { await gate.enter($0) })
        let model = app(hub)
        await model.start()
        let delivery = Task.detached {
            hub.base.emit(.unreadable)
            await gate.markCallbackReturned()
        }
        #expect(await until { await gate.count() == 2 })
        #expect(await until(timeout: .milliseconds(120)) { await gate.callbackReturned } == false,
                "the listener waits while the current frame's read is blocked")
        await gate.release()
        await delivery.value
    }

    @Test func windowFramesPreferTheOverlappingScreenAndFitItsVisibleBounds() {
        let primary = CGRect(x: 0, y: 25, width: 1440, height: 845)
        let left = CGRect(x: -1200, y: 80, width: 1200, height: 720)
        #expect(WindowFrames.fitted(CGRect(x: -1000, y: 10, width: 900, height: 680), to: [primary, left])
                == CGRect(x: -1000, y: 80, width: 900, height: 680))
        #expect(WindowFrames.fitted(CGRect(x: 1900, y: 100, width: 1600, height: 900), to: [primary])
                == primary)
    }
}

/// Plays the transport retry within one act, as the core does below the Hub boundary.
final class RetryingPressHub: Hub, Sendable {
    let base = MockHub.gtm()

    func get(_ path: String) async throws -> Data { try await base.get(path) }
    func act(_ command: Data, key: String) async throws -> Data {
        do {
            return try await base.act(command, key: key)
        } catch HubFailure.unreachable {
            return try await base.act(command, key: key)
        }
    }
    func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription { base.subscribe(onSignal) }
    func close() { base.close() }
    var clockOffset: TimeInterval? { base.clockOffset }
    var actionKeys: ActionKeys { base.actionKeys }
}
