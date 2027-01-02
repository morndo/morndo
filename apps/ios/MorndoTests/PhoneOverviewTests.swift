import Synchronization
import SwiftUI
import Foundation
import Testing
@testable import Morndo

private final class OverviewBundle: NSObject {}

@MainActor struct PhoneOverviewTests {
    private let sample = """
    {"version":1,"sheet":{"at":"2026-12-30T00:00:00Z","lede":"**Literal**","extra":true,
    "projects":[{"id":"kite","name":"Kite","topicId":null,"at":"2026-12-30T00:00:00Z",
    "health":{"state":"future","word":"Checking"},"line":"Folding","next":{"day":null,"word":"Soon"},
    "counts":{"live":2,"dated":1,"undated":0},"strip":[{"state":"future","share":0.2}],
    "steps":["Fold"],"parts":[{"name":"Wing","line":"Paper","step":1,"day":null,"word":"Ready","state":"new"}],
    "holds":[],"done":[],"numbers":[]}],"burns":[{"project":"kite","title":"Wind","detail":"Wait","at":"2026-12-30T00:00:00Z"}],
    "shippedSince":"2026-12-29T18:00:00Z","shipped":[],"work":{"zone":"UTC","providers":[{"provider":"Wren","days":[{"date":"2026-12-29","hours":[null,0,45.5,100,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null,null]}]}]}}}
    """

    @Test func hubOverviewSurvivesThePhoneDecoder() throws {
        let url = try #require(Bundle(for: OverviewBundle.self).url(forResource: "overview-route", withExtension: "json"))
        let response = try Data(contentsOf: url)
        let view = try JSONDecoder().decode(Cockpit.OverviewView.self, from: response)
        let sheet = try #require(try Cockpit.OverviewSheet.decode(response))
        #expect(view.version == 1)
        #expect(view.sheet == sheet)
        #expect(sheet.projects.first?.name == "Folding Kites")
        #expect(sheet.projects.first?.next.day == "2026-10-04")
        #expect(sheet.projects.first?.parts.first?.day == nil)
        #expect(sheet.work.providers.first?.days.first?.percent(4) == 50)
        #expect(sheet.shippedSince.date != nil)

        // Keep the entire wire shape, including explicit nulls and numeric values.
        let original = try #require(JSONSerialization.jsonObject(with: response) as? NSDictionary)
        let roundTrip = try JSONEncoder().encode(view)
        let encoded = try #require(JSONSerialization.jsonObject(with: roundTrip) as? NSDictionary)
        #expect(encoded == original)
    }

    @Test func overviewAndReturnKeepThePath() {
        var tabs = PhoneTabs()
        #expect(!tabs.inBrief)
        tabs.inBrief = true
        tabs.select(.usage)
        tabs.select(.brief)
        #expect(tabs.inBrief)
        tabs.select(.brief)
        #expect(!tabs.inBrief)
        tabs.path = ["kite"]
        tabs.showBriefList()
        #expect(tabs.inBrief)
        let before = tabs.topRequest
        tabs.select(.brief, readingList: true)
        #expect(tabs.inBrief)
        #expect(tabs.topRequest == before + 1)
    }

    @Test func previewsTasksAndLater() throws {
        let brief = try JSONDecoder().decode(Cockpit.BriefView.self, from: PhoneHubFixtures.brief())
        var rows = (0..<7).map { index in
            var row = brief.decisions[0]
            row.id = .init("row-\(index)")
            return row
        }
        rows[0].need = .task
        rows[1].canDecide = false
        rows[2].laterUntil = "2026-12-31T12:00:00Z"
        rows[3].need = .unknown("future")
        let queue = PhoneQueue(rows, now: try #require(brief.at.date))
        #expect(queue.tasks == [rows[0]])
        #expect(queue.preview == Array(rows[3...5]))
        #expect(queue.more == 1)
        #expect(!queue.quiet)
        #expect(PhoneQueue([rows[1], rows[2]], now: .distantPast).quiet)
        #expect(PhoneQueue([rows[2]], now: .distantFuture).preview.count == 1)
    }

    @Test func officeFoldsDoNotSaveAutomaticExpansion() throws {
        let suite = UUID().uuidString
        let store = try #require(UserDefaults(suiteName: suite))
        defer { store.removePersistentDomain(forName: suite) }
        let folds = PhoneFolds(office: "hill", store: store)
        #expect(folds.open("Projects", quiet: true))
        for key in ["Projects", "Usage", "When your agents work", "Shipped since yesterday"] {
            #expect(!folds.open(key, quiet: false))
            folds.save(key, open: true)
            #expect(PhoneFolds(office: "hill", store: store).open(key, quiet: false))
            #expect(!PhoneFolds(office: "lake", store: store).open(key, quiet: false))
            folds.save(key, open: false)
        }
        #expect(!folds.open("Projects", quiet: true))
        #expect(!folds.open("Projects", quiet: false))
    }

    @Test func unknownStatesTextBurnAndHours() throws {
        let sheet = try #require(try Cockpit.OverviewSheet.decode(Data(sample.utf8)))
        #expect(sheet.lede == "**Literal**")
        let project = try #require(sheet.project(for: sheet.burns[0].project))
        #expect(project.parts.first?.state == .unknown("new"))
        #expect(project.strip.first?.share == 0.2)
        #expect(project.counts.live == 2)
        #expect(project.holds.isEmpty)
        #expect(sheet.shippedSince.date != nil)
        let day = try #require(sheet.work.providers.first?.days.first)
        #expect(day.spoken(year: 2026).contains("00:00 not known"))
        #expect(day.spoken(year: 2026).contains("01:00 0%"))
        #expect(day.percent(2) == 45.5)
        #expect(day.spoken(year: 2026).contains("02:00 \(45.5.formatted())%"))
        #expect(day.spoken(year: 2026).contains("03:00 100%"))
    }

    @Test func noSheetFailureRecoveryAndAge() throws {
        var read = PhoneSheetRead()
        read.failed()
        #expect(read.sheet == nil)
        #expect(!read.saved)
        read.sheet = try Cockpit.OverviewSheet.decode(Data(sample.utf8))
        let at = try #require(read.sheet?.at.date)
        #expect(!read.old(at.addingTimeInterval(86400)))
        #expect(read.old(at.addingTimeInterval(86401)))
        read.failed()
        #expect(read.saved)
        #expect(read.sheet?.projects.first?.name == "Kite")
        read.sheet = try Cockpit.OverviewSheet.decode(Data(#"{"sheet":null}"#.utf8))
        #expect(read.sheet == nil)
        #expect(!read.saved)
    }

    @Test func openingPullingReturningAndFeedRefresh() async throws {
        let hub = SheetHub()
        let office = PhoneWorkspace(hub: hub)
        await hub.serve(Data(#"{"sheet":null}"#.utf8))
        await office.sceneChanged(.active)
        defer { office.retire() }
        #expect(await hub.reads == 1)
        await office.refresh()
        #expect(await hub.reads == 2)
        await office.sceneChanged(.background)
        await office.sceneChanged(.active)
        #expect(await hub.reads == 3)
        try await office.deliver("overview.changed")
        #expect(await hub.reads == 4)
    }

    @Test func onlySheetEventsReloadTheSheet() async throws {
        let hub = SheetHub()
        let office = PhoneWorkspace(hub: hub)
        defer { office.retire() }
        await hub.serve(Data(sample.utf8))
        await office.sceneChanged(.active)
        try await office.deliver("thread.changed")
        #expect(await hub.reads == 1)
        #expect(await hub.briefs == 1)
        try await office.deliver("usage.changed")
        try await office.deliver("brief.changed")
        #expect(await hub.reads == 1)
        #expect(await hub.briefs == 2)
        try await office.deliver("overview.changed")
        #expect(await hub.reads == 2)
        #expect(await hub.briefs == 2)
    }

    @Test func resetAfterGapReplacesTheSheet() async throws {
        let hub = SheetHub()
        let office = PhoneWorkspace(hub: hub)
        defer { office.retire() }
        await hub.serve(Data(sample.utf8))
        await office.sceneChanged(.active)
        #expect(office.sheetRead.sheet != nil)
        await hub.serve(Data(#"{"sheet":null}"#.utf8))
        hub.send(.frame(.resetSignal(.feedReset(.init()))))
        try await office.deliver("thread.changed")
        #expect(await hub.reads == 2)
        #expect(office.sheetRead.sheet == nil)
    }

    @Test func firstConnectionRetriesTransientSheetFailure() async throws {
        let hub = SheetHub()
        let office = PhoneWorkspace(hub: hub)
        defer { office.retire() }
        await hub.serve(Data("incomplete".utf8))
        await office.sceneChanged(.active)
        #expect(office.sheetRead.sheet == nil)
        await hub.serve(Data(sample.utf8))
        hub.send(.state(.connected))
        try await office.deliver("thread.changed")
        #expect(await hub.reads == 2)
        #expect(office.sheetRead.sheet?.projects.first?.id == "kite")
    }

    @Test func oldHubWaitsForReentryOrPull() async throws {
        let hub = SheetHub()
        let office = PhoneWorkspace(hub: hub)
        defer { office.retire() }
        await office.sceneChanged(.active)
        hub.send(.frame(.resetSignal(.feedReset(.init()))))
        hub.send(.state(.connected))
        hub.send(.state(.reconnecting))
        hub.send(.state(.connected))
        try await office.deliver("overview.changed")
        try await office.deliver("brief.changed")
        #expect(await hub.reads == 1)
        await office.refresh()
        #expect(await hub.reads == 2)
        await office.sceneChanged(.background)
        await office.sceneChanged(.active)
        #expect(await hub.reads == 3)
    }

    @Test func answeredDetailWinsOverOpenBrief() async throws {
        let hub = SheetHub()
        let office = PhoneWorkspace(hub: hub)
        defer { office.retire() }
        await office.sceneChanged(.active)
        #expect(office.brief.detail(for: "sample")?.state == .answered)
        #expect(office.decisionRows.map(\.id) == ["sample"])
        #expect(PhoneQueue(office.previewRows, now: .now).quiet)
    }

    @Test func transportFailureThenSuccessThenOfflineAndWithdrawal() async throws {
        let hub = SheetHub()
        let office = PhoneWorkspace(hub: hub)
        defer { office.retire() }
        await office.sceneChanged(.active)
        #expect(office.sheetRead.sheet == nil)
        #expect(!office.sheetRead.saved)
        await hub.serve(Data(sample.utf8))
        await office.refresh()
        #expect(office.sheetRead.sheet?.projects.count == 1)
        await hub.serve(nil)
        await office.refresh()
        #expect(office.sheetRead.saved)
        await hub.serve(Data())
        await office.refresh()
        #expect(!office.sheetRead.saved)
        #expect(office.sheetRead.sheet?.projects.count == 1)
        await hub.serve(nil)
        await office.refresh()
        #expect(office.sheetRead.saved)
        #expect(office.sheetRead.sheet?.burns.first?.project == "kite")
        await hub.serve(Data(#"{"sheet":null}"#.utf8))
        await office.refresh()
        #expect(office.sheetRead.sheet == nil)
        #expect(!office.sheetRead.saved)
    }

    @Test func projectOrderAndUnknownDay() throws {
        let sheet = try #require(try Cockpit.OverviewSheet.decode(Data(sample.utf8)))
        #expect(sheet.project(for: "missing") == nil)
        #expect(sheet.projects.map(\.id) == ["kite"])
        #expect(sheet.projects.first?.parts.first?.day == nil)
        #expect(sheet.projects.first?.steps == ["Fold"])
        #expect(sheet.projects.first?.numbers.isEmpty == true)
        let day = Cockpit.OverviewWorkDay(date: "2026-12-29", hours: nil)
        #expect(day.percent(0) == nil)
        #expect(day.spoken(year: 2026) == "29 Dec, not known")
        #expect(PhoneWeek.summary([nil]) == nil)
    }

    @Test func officeDatesAndTallPicture() throws {
        let zone = try #require(TimeZone(identifier: "UTC"))
        let now = try #require(Cockpit.Timestamp("2027-01-02T18:01:00Z").date)
        #expect(PhoneDates.stamp("2027-01-01T07:15:00Z", now: now, zone: zone) == "yesterday 07:15")
        #expect(PhoneDates.day("2027-01-02", year: 2027) == "2 Jan")
        #expect(PhoneDates.day("2026-12-31", year: 2027) == "31 Dec 2026")
        #expect(PhoneZoom.initialScale(CGSize(width: 900, height: 2394), in: CGSize(width: 390, height: 844)) == 390.0 / 900)
        #expect(PhoneZoom.pixels(width: 900, height: 2394) == 2394)
        #expect(PhoneZoom.pixels(width: 4000, height: 4000) <= 3072)
    }

    @Test func everyAccountFullestFirst() {
        func account(_ name: String, _ reading: Double?) -> Cockpit.UsageAccount {
            let meters: [Cockpit.Meter] = reading.map {
                [.init(cap: nil, count: nil, note: nil, resetsAt: nil, spend: nil, used: $0, what: "Day")]
            } ?? []
            return .init(failsOverTo: nil, lanes: 1, meters: meters, name: name, note: nil, state: .ok)
        }
        let rows = [account("Wren", nil), account("Owl", 0), account("Finch", 0.9)]
        for name in ["Cursor · main (pc)", "Cursor · grok"] {
            #expect(PhoneUsage.ordered([account(name, nil)]).first?.name == name)
        }
        var usage = Cockpit.UsageView(at: "2026-12-30T06:00:00Z", keys: [], missing: ["cursor", "apiKey"], subscriptions: [])
        #expect(PhoneUsage.ordered(usage).isEmpty)
        usage.subscriptions = [rows[2]]
        usage.keys = [rows[0], rows[1]]
        #expect(PhoneUsage.ordered(usage) == [rows[2], rows[1], rows[0]])
        #expect(PhoneUsage.ordered(rows).map(\.name) == ["Finch", "Owl", "Wren"])
        #expect(PhoneUsage.reading(rows[0]) == "No reading yet")
    }

    @Test func weekThresholdCountsEachAccountOnce() {
        func meter(_ what: String, _ used: Double) -> Cockpit.Meter {
            .init(cap: nil, count: nil, note: nil, resetsAt: nil, spend: nil, used: used, what: what)
        }
        #expect(PhoneWeek.used([]) == nil)
        #expect(PhoneWeek.used([meter("Day", 1)]) == nil)
        #expect(PhoneWeek.used([meter("Week", 0.79)]) == 0.79)
        #expect(PhoneWeek.used([meter("Week", 0.8), meter("Week", 0.7)]) == 0.8)
        #expect(PhoneWeek.summary([nil, 0.79, 0.8, 1]) == "2 of 4 accounts are nearly empty this week")
    }
}

@MainActor private extension PhoneWorkspace {
    func deliver(_ tag: String) async throws {
        let data = Data(#"{"type":"\#(tag)","seq":4,"at":"2026-12-30T00:00:00Z","threadId":"paper"}"#.utf8)
        let frame = try JSONDecoder().decode(Cockpit.FeedFrame.self, from: data)
        let next: HubConnection = connection == .offline ? .reconnecting : .offline
        (hub as? SheetHub)?.send(.frame(frame))
        (hub as? SheetHub)?.send(.state(next))
        let deadline = ContinuousClock.now + .seconds(4)
        while connection != next, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(connection == next)
    }
}

private actor SheetHub: PhoneSheetSource {
    nonisolated let actionKeys = ActionKeys()
    nonisolated func clearToken() {}
    nonisolated func close() {}
    nonisolated var clockOffset: TimeInterval? { nil }
    private(set) var reads = 0
    private(set) var briefs = 0
    private var response: Data?
    func serve(_ data: Data?) { response = data }
    nonisolated let signal = Mutex<(@Sendable (FeedSignal) -> Void)?>(nil)

    func act(_ command: Data, key: String) async throws -> Data {
        throw HubFailure.unreachable("fixture")
    }

    func get(_ path: String) async throws -> Data {
        if path == "/brief" {
            briefs += 1
            return PhoneHubFixtures.brief()
        }
        if path == "/decisions/sample" {
            let fixture = TestHub()
            await fixture.resolveAnswer(true)
            return try await fixture.get(path)
        }
        guard path == "/overview" else { throw HubFailure.unreachable("fixture") }
        reads += 1
        if let response { return response }
        throw HubFailure.http(status: 404, problem: nil)
    }

    nonisolated func send(_ event: FeedSignal) {
        signal.withLock { $0 }?(event)
    }

    nonisolated func subscribe(_ receive: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription {
        signal.withLock { $0 = receive }
        return Subscription()
    }

    private struct Subscription: FeedSubscription {
        func cancel() {}
    }
}
