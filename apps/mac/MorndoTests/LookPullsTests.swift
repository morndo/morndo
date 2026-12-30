import Foundation
import Testing
@testable import Morndo

@MainActor struct PullsTests {
    private func pull(_ number: Int64, state: Cockpit.PullState = .ready) -> Cockpit.PullRequest {
        .init(id: .init("sample-\(number)"), author: "Builder", autoMergeAt: nil, decisionId: nil,
              gates: [], held: false, laneId: nil, number: number, openedAt: "2026-11-16T06:10:00+01:00",
              projectId: "orchard", projectName: "Orchard", state: state, summary: "Adds an export.",
              target: nil, title: "Export the harvest", url: "https://code.example.test/pulls/\(number)", verdict: "Review complete")
    }

    private func serve(_ items: [Cockpit.PullRequest], on hub: MockHub) throws -> Cockpit.PullsView {
        let view = Cockpit.PullsView(intro: "Changes your agents opened.", items: items, summary: "A change is ready.")
        hub.bytes("/pulls", try JSONEncoder().encode(view))
        return view
    }

    @Test func loadsPullRequestsInHubOrderIncludingReleased() async throws {
        let hub = MockHub()
        let expected = try serve([pull(91, state: .blocked), pull(12), pull(42, state: .released)], on: hub)
        let model = PullsModel(hub: hub)

        await model.load()

        #expect(hub.reads == ["/pulls"])
        #expect(model.view == expected)
        #expect(model.failure == nil)
    }

    @Test func loadsAnEmptyPage() async throws {
        let hub = MockHub()
        _ = try serve([], on: hub)
        let model = PullsModel(hub: hub)

        await model.load()

        #expect(model.view?.items == [])
        #expect(model.failure == nil)
    }

    @Test(arguments: [404, 501])
    func unavailableHubFinishesLoading(status: Int) async throws {
        let hub = MockHub()
        hub.fail("/pulls", HubFailure.http(status: status, problem: nil))
        let model = PullsModel(hub: hub)

        await model.load()

        #expect(model.view == nil)
        #expect(model.failure == "Pull requests aren't available on this hub.")

        let expected = try serve([pull(12)], on: hub)
        await model.load()
        #expect(model.view == expected)
        #expect(model.failure == nil)
    }

    @Test(arguments: [
        (HubFailure.http(status: 500, problem: nil), "The hub could not do that."),
        (.unreachable("Connection failed."), "The hub cannot be reached."),
    ])
    func refreshFailureKeepsTheLoadedView(error: HubFailure, words: String) async throws {
        let hub = MockHub()
        let expected = try serve([pull(12)], on: hub)
        let model = PullsModel(hub: hub)
        await model.load()
        try #require(model.view == expected)

        hub.fail("/pulls", error)
        await model.load()

        #expect(model.failure == words)
        #expect(model.view == expected)
    }

    @Test(arguments: [
        (.init(kind: .decision, id: "sample-review"), "fallback-lane", "Open brief", .decision("sample-review")),
        (.init(kind: .topic, id: "orchard"), "fallback-lane", "Go to Orchard", .topic("orchard")),
        (.init(kind: .lane, id: "target-lane"), "fallback-lane", "Open lane", .lane("target-lane")),
        (.init(kind: .run, id: "sample-run"), "fallback-lane", "Open lane", .lane("fallback-lane")),
        (nil, "fallback-lane", "Open lane", .lane("fallback-lane")),
        (.init(kind: .run, id: "sample-run"), nil, nil, nil),
        (nil, nil, nil, nil),
    ] as [(Cockpit.Target?, Cockpit.LaneId?, String?, Page?)])
    func internalButton(target: Cockpit.Target?, lane: Cockpit.LaneId?, title: String?, page: Page?) {
        var item = pull(12)
        item.target = target
        item.laneId = lane

        let button = PullWords.internalLink(item)
        #expect(button?.title == title)
        #expect(button?.page == page)
    }

    @Test func githubButtonUsesTheHTTPSAddress() {
        let address = "https://code.example.test/pulls/12"
        let button = PullWords.githubLink(address)

        #expect(button?.title == "Open on GitHub")
        #expect(button?.url.absoluteString == address)
    }

    @Test(arguments: ["", "http://code.example.test/pulls/12", "javascript:void(0)", "https:///pulls/12"])
    func githubButtonRequiresHTTPSAndAHost(address: String) {
        #expect(PullWords.githubLink(address) == nil)
    }

    @Test(arguments: [
        (Cockpit.GateState.pass, 2 as Int64?, "Tests", "Tests, passed"),
        (.running, 1, "Tests", "Tests, running"),
        (.running, 2, "Tests, round 2", "Tests, round 2, running"),
        (.todo, nil, "Tests", "Tests, to do"),
        (.fail, nil, "Tests", "Tests, failed"),
        (.skipped, nil, "Tests", "Tests, skipped"),
        (.unknown("waiting"), nil, "Tests", "Tests, unknown state"),
    ])
    func gateWords(state: Cockpit.GateState, round: Int64?, visible: String, spoken: String) {
        let gate = Cockpit.Gate(detail: nil, name: "Tests", reviewer: nil, round: round, runId: nil, state: state)
        #expect(PullWords.gate(gate) == visible)
        #expect(PullWords.voice(gate) == spoken)
    }

    @Test(arguments: [
        ("2026-11-16T06:10:00+01:00", "opened by Builder, today 06:10"),
        ("2026-11-15T17:20:00+01:00", "opened by Builder, yesterday 17:20"),
        ("2026-11-13T17:20:00+01:00", "opened by Builder, Friday"),
        ("2026-11-05T17:20:00+01:00", "opened by Builder, 5 Nov"),
    ])
    func openedLine(timestamp: String, expected: String) throws {
        let now = try #require(Cockpit.Timestamp("2026-11-16T08:00:00+01:00").date)
        var item = pull(12)
        item.openedAt = .init(timestamp)

        #expect(PullWords.opened(item, now: now) == expected)
    }

    @Test func opensThePageFromThePRsPinAndReloadsOnChange() async throws {
        let hub = MockHub.gtm()
        _ = try serve([pull(12), pull(42, state: .released)], on: hub)
        let pin = try JSONDecoder().decode(Cockpit.Pin.self, from: Data("""
        {"id":"t-pulls","kind":"page","label":"PRs","name":"Pull requests","note":null,
         "icon":"pr","run":null,"badge":false,"badgeCount":null,"pinned":true,"target":{"kind":"pull","id":null}}
        """.utf8))
        let options = LaunchOptions.parse(["morndo", "--hub-url-dev", "https://dev.example.test", "--reset-state"])
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await model.start()

        model.open(pin: pin)
        #expect(model.page == .pulls)
        await model.loadCurrentPage()
        #expect(model.breadcrumb == ["Pull requests", "1 open"])
        #expect(hub.reads.filter { $0 == "/pulls" }.count == 1)

        _ = try serve([pull(12), pull(91)], on: hub)
        let frame = try JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(
            #"{"type":"pull.changed","pullId":"sample-91","seq":1,"at":"2026-11-16T07:50:11.704Z"}"#.utf8
        ))
        await model.handle(.frame(frame))
        #expect(model.breadcrumb == ["Pull requests", "2 open"])
        #expect(hub.reads.filter { $0 == "/pulls" }.count == 2)
    }

    @Test func opensThePageFromLaunchArguments() async throws {
        let hub = MockHub.gtm()
        let dev = MockHub.gtm()
        _ = try serve([], on: dev)
        let options = LaunchOptions.parse(["morndo", "--hub-url", "https://hub.example.test",
                                           "--hub-url-dev", "https://dev.example.test", "--open", "dev/pulls", "--reset-state"])
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { endpoint in
            endpoint.url == options.hubURLDev ? dev : hub
        }, display: .plain)
        await model.start()

        #expect(model.module == .dev)
        #expect(model.page == .pulls)
        await model.loadCurrentPage()
        #expect(dev.reads.contains("/pulls"))
        #expect(hub.reads.contains("/pulls") == false)
    }
}
