import Foundation
import Testing
import UserNotifications
@testable import Morndo

@MainActor
struct QuestionAttentionTests {
    private let address = "https://orchard.example"
    private let other = "https://meadow.example"

    @Test func aSingleNoticeUsesOnlyTheCleanedTopicAndOpensTheQuestion() {
        var ledger = QuestionAttention()
        _ = ledger.update(address: address, rows: [], page: .brief, front: false)
        let topic = "Orchard\n\u{202E}" + String(repeating: "🍐", count: 120)
        let row = question("orchard--v1", topic: topic)
        let notices = ledger.update(address: address, rows: [row], page: .manager, front: false).notices
        #expect(notices.map(\.title) == ["A question for you"])
        #expect(notices.map(\.body) == [String(LaneApproval.label(topic).prefix(120))])
        #expect(notices.map(\.page) == [.decision(row.id)])
    }

    @Test func firstMeetingAndRestartRememberOpenQuestions() {
        let old = question("pear")
        let new = question("plum")
        let store = MemoryStore()
        var ledger = QuestionAttention()
        #expect(ledger.update(address: address, rows: [old], page: .brief, front: false).notices.isEmpty)
        store.set(ledger.saved, for: .questionNotices)

        ledger = QuestionAttention(saved: store.string(for: .questionNotices))
        #expect(ledger.update(address: address, rows: [old, new], page: .brief, front: false).notices.map(\.page)
                == [.decision(new.id)])
        store.set(ledger.saved, for: .questionNotices)
        ledger = QuestionAttention(saved: store.string(for: .questionNotices))
        #expect(ledger.update(address: address, rows: [old, new], page: .brief, front: false).notices.isEmpty)
    }

    @Test func aRestatedQuestionKeepsItsNoticeAndUsesTheCurrentVersion() {
        let original = question("orchard--v1")
        let restated = question("orchard--v2", topic: "Meadow")
        var ledger = QuestionAttention()
        _ = ledger.update(address: address, rows: [], page: .brief, front: false)
        let first = ledger.update(address: address, rows: [original], page: .brief, front: false)
        #expect(first.notices.count == 1)
        ledger = QuestionAttention(saved: ledger.saved)
        let next = ledger.update(address: address, rows: [restated], page: .brief, front: false)
        #expect(next.notices.isEmpty)
        #expect(next.removed.isEmpty)
        #expect(QuestionAttention.currentPage(for: .decision(original.id), rows: [restated]) == .decision(restated.id))
    }

    @Test(arguments: [1, 3, 4, 5])
    func batchesUseSinglesThroughThreeAndThenOneSummary(count: Int) {
        var ledger = QuestionAttention()
        _ = ledger.update(address: address, rows: [], page: .brief, front: false)
        let rows = (1...count).map { question(.init("question-\($0)")) }
        let notices = ledger.update(address: address, rows: rows, page: .brief, front: false).notices
        if count <= 3 {
            #expect(notices.map(\.page) == rows.map { .decision($0.id) })
        } else {
            #expect(notices.map(\.title) == ["\(count) questions for you"])
            #expect(notices.map(\.body) == [""])
            #expect(notices.map(\.page) == [.decide])
        }
    }

    @Test(arguments: [nil, .answered, .approved, .declined, .expired] as [Cockpit.DecisionState?])
    func aWithdrawnOrSettledQuestionRemovesItsNoticeAndIsForgotten(state: Cockpit.DecisionState?) throws {
        let row = question("pear")
        var ledger = try recorded(rows: [row], notice: "pear-notice")
        let rows = state.map { [question(row.id, state: $0)] } ?? []
        let next = ledger.update(address: address, rows: rows, page: .manager, front: false)
        #expect(next.removed == ["pear-notice"])
        #expect(next.notices.isEmpty)
        #expect(ledger.saved == baseline(address: address).saved)
    }

    @Test func openingAQuestionClearsItsNoticeAndKeepsItRemembered() throws {
        let row = question("pear")
        var ledger = try recorded(rows: [row], notice: "pear-notice")
        let opened = ledger.update(address: address, rows: [row], page: .decision(row.id), front: true)
        #expect(opened.removed == ["pear-notice"])
        #expect(ledger.update(address: address, rows: [row], page: .brief, front: false).notices.isEmpty)
    }

    @Test func openingAMemberClearsTheSummaryWithoutReannouncingTheOthers() throws {
        let rows = (1...5).map { question(.init("question-\($0)")) }
        var ledger = try recorded(rows: rows, notice: "orchard-summary")
        let opened = ledger.update(address: address, rows: rows, page: .decision(rows[2].id), front: true)
        #expect(opened.removed == ["orchard-summary"])
        #expect(ledger.update(address: address, rows: Array(rows.dropFirst()), page: .brief, front: false).notices.isEmpty)
    }

    @Test func aSummaryStaysUntilItsLastQuestionIsAnsweredElsewhere() throws {
        let rows = (1...4).map { question(.init("question-\($0)")) }
        var ledger = try recorded(rows: rows, notice: "orchard-summary")
        for count in (1..<rows.count).reversed() {
            let remaining = Array(rows.prefix(count))
            let answered = rows.dropFirst(count).map { question($0.id, state: .answered) }
            let change = ledger.update(address: address, rows: remaining + answered, page: .brief, front: false)
            #expect(change.removed.isEmpty)
            #expect(change.notices.isEmpty)
            #expect(ledger.contains(noticeID: "orchard-summary", address: address))
        }
        let change = ledger.update(address: address, rows: [], page: .brief, front: false)
        #expect(change.removed == ["orchard-summary"])
    }

    @Test(arguments: [true, false])
    func lanesAndBriefsPostWithNoViewAndDoNotRepeatAfterReopening(waitingAtLaunch: Bool) async throws {
        let hub = MockHub.gtm()
        let (model, attention, notices, _) = try await observedApp(hub, store: MemoryStore())
        notices.active = true
        try serveAttention(hub, waiting: waitingAtLaunch)
        await model.start()
        if !waitingAtLaunch {
            #expect(notices.posted.isEmpty)
            try serveAttention(hub, waiting: true)
            await model.handle(.unreadable)
        }
        let expected = ["gtm/pear-lane", "brief/\(address)/2026-03-29T13:00"]
        #expect(await notices.waitForPosts(2))
        #expect(notices.posted.map(\.identifier).sorted() == expected.sorted())

        var opened = false
        attention.showWindow = {
            opened = true
            notices.windowVisible = true
        }
        await attention.openNotification(id: expected[1], info: ["morndoBriefModule": "gtm"],
                                         action: UNNotificationDefaultActionIdentifier)
        #expect(opened)
        await model.handle(.unreadable)
        notices.windowVisible = false
        await model.handle(.unreadable)
        #expect(notices.posted.map(\.identifier).sorted() == expected.sorted())
    }

    @Test func anApprovalsOwnReadPostsTheNewBriefOnce() async throws {
        let hub = MockHub.gtm()
        hub.reply(Path.decision("pear"), "decision-d1")
        try serveAttention(hub, waiting: false, rows: [question("pear")])
        let (model, attention, notices, _) = try await observedApp(hub, store: MemoryStore())
        await model.start()
        await attention.questionQueueRead?.value
        #expect(notices.posted.isEmpty)

        try serveAttention(hub, waiting: false, rows: [question("pear", state: .approved)], edition: true)
        let reads = hub.reads.filter { $0 == Path.brief }.count
        await model.brief.approve("pear")
        #expect(model.brief.actionFailure == nil)
        #expect(hub.reads.filter { $0 == Path.brief }.count == reads + 1)
        let id = "brief/\(address)/2026-03-29T13:00"
        #expect(await notices.waitForPosts(1))
        #expect(notices.posted.map(\.identifier) == [id])

        await model.handle(try changedQuestion("pear", seq: 1, state: "approved"))
        #expect(hub.reads.filter { $0 == Path.brief }.count == reads + 2)
        #expect(notices.posted.map(\.identifier) == [id])
    }

    @Test func aReplacedBriefModelCannotReportAnEditionIntoTheCurrentSession() async throws {
        let hub = MockHub.gtm()
        try serveAttention(hub, waiting: false)
        let (model, _, _, _) = try await observedApp(hub, store: MemoryStore())
        await model.start()
        let retired = model.brief
        await model.start()
        #expect(retired !== model.brief)
        var changes = 0
        model.onBriefAttentionChange = { changes += 1 }

        try serveAttention(hub, waiting: false, edition: true)
        await retired.load()
        #expect(retired.view?.written != nil)
        #expect(changes == 0)
        await model.handle(.unreadable)
        #expect(changes == 1)
    }

    @Test(arguments: [Page.lane("pear-lane"), .brief, .decision("pear")])
    func clickingANoticeActivatesThenShowsTheWindowBeforeOpeningThePage(page: Page) async throws {
        let hub = MockHub.gtm()
        try serveAttention(hub, waiting: false)
        hub.scriptGet("/lanes/pear-lane", [:])
        hub.scriptGet(Path.decision("pear"), [:])
        let (model, attention, notices, _) = try await observedApp(hub, store: MemoryStore())
        await model.start()
        model.navigate(to: .skills)
        attention.showWindow = {
            #expect(notices.active)
            #expect(model.page == .skills)
            notices.windowShows += 1
        }

        let info: [String: String] = switch page {
        case .lane: ["morndoLane": "pear-lane", "morndoModule": "gtm"]
        case .decision: ["morndoQuestionAddress": address, "morndoQuestionModule": "gtm", "morndoQuestionDecision": "pear"]
        default: ["morndoBriefModule": "gtm"]
        }
        await attention.openNotification(id: "orchard-notice", info: info, action: UNNotificationDefaultActionIdentifier)
        #expect(notices.windowShows == 1)
        #expect(model.page == page)
    }

    @Test func aFailedFirstQueueReadRetriesAndRemembersTheQuestionOnLater() async throws {
        let hub = MockHub.gtm()
        try serveAttention(hub, waiting: false)
        hub.fail(Path.decisions, HubFailure.http(status: 503, problem: nil))
        let store = MemoryStore()
        let (model, attention, notices, _) = try await observedApp(hub, store: store)
        await model.start()
        let first = try #require(attention.questionQueueRead)
        await first.value
        #expect(!QuestionAttention(saved: store.string(for: .questionNotices)).hasMet(address: address))
        try serveAttention(hub, waiting: false, rows: [question("pear")])
        await model.handle(try changedQuestion("pear", seq: 1))
        await attention.questionQueueRead?.value
        #expect(notices.posted.isEmpty)
        #expect(!QuestionAttention(saved: store.string(for: .questionNotices)).hasMet(address: address))

        try serveAttention(hub, waiting: false, rows: [question("pear")])
        hub.bytes(Path.decisions, try queueWithPlum(later: "2026-01-02T00:00:00.000Z"))
        await model.handle(try changedQuestion("plum", seq: 2))
        await attention.questionQueueRead?.value
        let saved = QuestionAttention(saved: store.string(for: .questionNotices))
        #expect(hub.reads.filter { $0 == Path.decisions }.count == 3)
        #expect(saved.missing(address: address, rows: [question("pear")]) == ["plum"])

        try serveAttention(hub, waiting: false, rows: [question("pear"), question("plum"), question("quince")])
        await model.handle(try changedQuestion("plum", seq: 3))
        #expect(await notices.waitForPosts(1))
        #expect(notices.posted.compactMap { $0.content.userInfo["morndoQuestionDecision"] as? String } == ["quince"])
    }

    @Test(arguments: [true, false])
    func endingTheSessionRemovesPendingAndDeliveredQuestionsAndKeepsThemSeen(revoked: Bool) async throws {
        let hub = MockHub.gtm()
        let store = MemoryStore()
        let (model, attention, notices, tokens) = try await observedApp(hub, store: store)
        try serveAttention(hub, waiting: false)
        await model.start()
        await attention.questionQueueRead?.value
        let pear = question("pear")
        try serveAttention(hub, waiting: false, rows: [pear])
        await model.handle(try changedQuestion("pear", seq: 1))
        try #require(await notices.waitForPosts(1))
        let id = try #require(notices.posted.first?.identifier)

        if revoked { await model.handle(.signedOut) } else { await model.signOut() }
        #expect(notices.removedPending == [id])
        #expect(notices.removedDelivered == [id])
        let saved = QuestionAttention(saved: store.string(for: .questionNotices))
        #expect(saved.missing(address: address, rows: []) == ["pear"])
        #expect(!saved.contains(noticeID: id, address: address))

        let origin = try #require(HubOrigin(URL(string: address)!))
        await model.auth.load([origin])
        try await tokens.save(DeviceToken("fixture-returning-session"), for: origin)
        await model.start()
        #expect(model.signedIn)
        try serveAttention(hub, waiting: false, rows: [pear, question("quince")])
        await model.handle(try changedQuestion("quince", seq: 2))
        #expect(await notices.waitForPosts(2))
        #expect(notices.posted.compactMap { $0.content.userInfo["morndoQuestionDecision"] as? String } == ["pear", "quince"])
    }

    @Test(arguments: [true, false])
    func endingTheSessionClearsAllAddressesOfItsOrigin(revoked: Bool) async throws {
        let gtm = "\(address)/west"
        let dev = "https://orchard.example:443/east"
        let separate = "https://orchard.example:7443/east"
        let separateOrigin = try #require(HubOrigin(URL(string: separate)!))
        let store = MemoryStore()
        let saved = [
            gtm: ["pear": ["noticeID": "west-notice"]],
            dev: ["plum": ["noticeID": "east-notice"]],
            separate: ["quince": ["noticeID": "quince-notice"]],
        ]
        store.set(String(decoding: try JSONEncoder().encode(saved), as: UTF8.self), for: .questionNotices)
        let hub = MockHub.gtm()
        try serveAttention(hub, waiting: false, rows: [question("pear")])
        let options = LaunchOptions.parse(["--hub-url", gtm, "--hub-url-dev", dev])
        let (model, attention, notices, tokens) = try await observedApp(hub, store: store, options: options)
        try await tokens.save(DeviceToken("fixture-separate-session"), for: separateOrigin)
        await model.auth.load([separateOrigin])
        await model.start()
        await attention.questionQueueRead?.value
        try #require(model.signedIn)
        try #require(model.auth.state(separateOrigin) == .signedIn)
        #expect(notices.removedDelivered.isEmpty)

        if revoked { await model.handle(.signedOut) } else { await model.signOut() }
        #expect(notices.removedPending == ["west-notice", "east-notice"])
        #expect(notices.removedDelivered == ["west-notice", "east-notice"])
        let ledger = QuestionAttention(saved: store.string(for: .questionNotices))
        #expect(!ledger.contains(noticeID: "east-notice", address: dev))
        #expect(ledger.missing(address: dev, rows: []) == ["plum"])
        #expect(ledger.contains(noticeID: "quince-notice", address: separate))
        #expect(model.auth.state(separateOrigin) == .signedIn)
    }

    @Test func aQuestionPutAsideStaysRememberedUntilItIsClosed() throws {
        let row = question("pear")
        var ledger = try recorded(rows: [row], notice: "pear-notice")
        let putAside = ledger.update(address: address, rows: [], page: .brief, front: false, deferred: [row.id.rawValue])
        #expect(putAside.removed == ["pear-notice"])
        ledger = QuestionAttention(saved: ledger.saved)
        #expect(ledger.saved != baseline(address: address).saved)
        #expect(ledger.update(address: address, rows: [row], page: .brief, front: false).notices.isEmpty)

        var firstMeeting = QuestionAttention()
        _ = firstMeeting.update(address: address, rows: [], page: .brief, front: false, deferred: [row.id.rawValue])
        #expect(firstMeeting.saved != baseline(address: address).saved)
        #expect(firstMeeting.update(address: address, rows: [row], page: .brief, front: false).notices.isEmpty)
    }

    @Test func aSecondHubStartsQuietlyAndDoesNotShareTheFirstHubsHistory() {
        var ledger = baseline(address: address)
        let pear = question("pear")
        let plum = question("plum")
        #expect(ledger.update(address: address, rows: [pear], page: .brief, front: false).notices.map(\.page)
                == [.decision(pear.id)])
        #expect(ledger.update(address: other, rows: [plum], page: .brief, front: false).notices.isEmpty)
        #expect(ledger.update(address: other, rows: [pear, plum], page: .brief, front: false).notices.map(\.page)
                == [.decision(pear.id)])
    }

    @Test func questionsSeenInFrontStayQuietWhenTheAppGoesBehind() {
        var ledger = baseline(address: address)
        let pear = question("pear")
        let plum = question("plum")
        #expect(ledger.update(address: address, rows: [pear], page: .manager, front: true).notices.isEmpty)
        #expect(ledger.update(address: address, rows: [pear, plum], page: .manager, front: false).notices.map(\.page)
                == [.decision(plum.id)])
    }

    @Test func isolatedAndSignedOutLaunchesDoNotUseQuestionNotifications() {
        #expect(QuestionAttention.enabled(isolated: false, signedIn: true))
        #expect(!QuestionAttention.enabled(isolated: true, signedIn: true))
        #expect(!QuestionAttention.enabled(isolated: false, signedIn: false))
    }

    @Test func theDockCountsDistinctQuestionsAndLanesAndIgnoresTasksAndOtherReaders() {
        let rows = [
            question("pear--v1", lane: "orchard"), question("pear--v2", lane: "orchard"),
            question("plum"), question("fruit-task", need: .task),
            question("someone-elses", canDecide: false), question("settled", state: .answered),
        ]
        #expect(QuestionAttention.badgeCount(lanes: ["orchard", "meadow"], rows: rows) == 3)
    }

    @Test func theFeedReachesAttentionAwayFromTheBriefWithOnlyTheExistingRead() async throws {
        let hub = MockHub.gtm()
        hub.reply(Path.brief, fixture: "brief") { $0["decisions"] = [] }
        let model = AppModel(options: LaunchOptions.parse(["--hub-url", address]),
                             store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        var last: [Cockpit.DecisionId]?
        model.onQuestionAttentionChange = {
            last = model.attentionDecisions?.map(\.id)
        }
        defer { model.onQuestionAttentionChange = nil }
        await model.start()
        model.navigate(to: .skills)
        let before = hub.reads.filter { $0 == Path.brief }.count
        let data = try JSONEncoder().encode(question("question-orchard--v1"))
        let row = try JSONSerialization.jsonObject(with: data)
        hub.reply(Path.brief, fixture: "brief") { $0["decisions"] = [row] }
        last = nil
        let frame = try JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(
            #"{"type":"decision.changed","decisionId":"question-orchard--v1","state":"open","seq":1,"at":"2026-01-01T00:00:00.000Z"}"#.utf8
        ))
        await Task.detached { hub.emit(.frame(frame)) }.value
        #expect(last == ["question-orchard--v1"])
        #expect(hub.reads.filter { $0 == Path.brief }.count == before + 1)
        #expect(hub.reads.filter { $0 == Path.decisions }.isEmpty)
    }

    @Test(.timeLimit(.minutes(1)))
    func aQueueReadThatOverlapsPuttingAQuestionAsideIsDiscardedAndRetried() async throws {
        let pear = question("pear")
        let plum = question("plum")
        var ledger = baseline(address: address)
        _ = ledger.update(address: address, rows: [pear, plum], page: .brief, front: true)
        let store = MemoryStore()
        store.set(ledger.saved, for: .questionNotices)
        let hub = MockHub.gtm()
        hub.fail(Path.sidebar, HubFailure.http(status: 404, problem: nil))
        let plumRow = try JSONSerialization.jsonObject(with: JSONEncoder().encode(plum))
        hub.reply(Path.brief, fixture: "brief") { $0["decisions"] = [plumRow] }
        let queue = HeldQuestionQueue(before: try queueWithPlum(later: nil),
                                      after: try queueWithPlum(later: "2026-01-02T00:00:00.000Z"))
        let tokens = MemoryTokenStore()
        let url = try #require(URL(string: address))
        let origin = try #require(HubOrigin(url))
        try await tokens.save(DeviceToken("fixture-session"), for: origin)
        let signIn = SignInModel(store: tokens, sheet: UnavailableSheet(), device: "Orchard Mac", install: "orchard-install")
        let model = AppModel(options: LaunchOptions.parse(["--hub-url", address]), store: store,
                             makeHub: { _ in QuestionTestHub(base: hub, queue: queue) }, signIn: signIn, display: .plain)
        let attention = LaneAttention(store: store, authorize: { _ in false })
        attention.observe(model)
        await model.start()
        let read = try #require(attention.questionQueueRead)
        await queue.waitForFirstRead()

        hub.reply(Path.brief, fixture: "brief") { $0["decisions"] = [] }
        let frame = try JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(
            #"{"type":"decision.changed","decisionId":"plum","state":"open","seq":1,"at":"2026-01-01T00:00:00.000Z"}"#.utf8
        ))
        await Task.detached { hub.emit(.frame(frame)) }.value
        await queue.releaseFirstRead()
        await read.value

        #expect(await queue.reads == 2)
        var saved = QuestionAttention(saved: store.string(for: .questionNotices))
        #expect(saved.missing(address: address, rows: []) == ["plum"])
        #expect(saved.update(address: address, rows: [plum], page: .brief, front: false).notices.isEmpty)
    }

    private func queueWithPlum(later: Cockpit.Timestamp?) throws -> Data {
        let row = Cockpit.QueueItem(id: "plum", canDecide: true, goalChange: nil, laterUntil: later, proposer: nil,
                                    state: .open, target: .init(kind: .decision, id: "plum"),
                                    title: "Which basket?", topicName: "Orchard")
        return try JSONEncoder().encode(Cockpit.DecisionQueueView(items: [row], open: later == nil ? 1 : 0, total: 1))
    }

    private func observedApp(_ hub: MockHub, store: MemoryStore, options: LaunchOptions? = nil) async throws
        -> (AppModel, LaneAttention, NoticeRecorder, MemoryTokenStore) {
        let options = options ?? LaunchOptions.parse(["--hub-url", address])
        let url = try #require(options.hubURL)
        let origin = try #require(HubOrigin(url))
        let tokens = MemoryTokenStore()
        try await tokens.save(DeviceToken("fixture-session"), for: origin)
        let signIn = SignInModel(store: tokens, sheet: UnavailableSheet(), device: "Orchard Mac", install: "orchard-install")
        let model = AppModel(options: options, store: store,
                             makeHub: { _ in QuestionTestHub(base: hub) },
                             signIn: signIn, signOutRetryDelays: [], display: .plain)
        let notices = NoticeRecorder()
        let attention = LaneAttention(store: store, authorize: { _ in true }, delivery: notices.delivery,
                                      windowInFront: { notices.active && notices.windowVisible },
                                      activate: { notices.active = true })
        attention.observe(model)
        return (model, attention, notices, tokens)
    }

    private func serveAttention(_ hub: MockHub, waiting: Bool, rows: [Cockpit.BriefDecision] = [], edition: Bool? = nil) throws {
        var sidebar = Fixture.decode(Cockpit.SidebarView.self, "sidebar")
        sidebar.groups = []
        sidebar.managerLanes = waiting ? [.init(id: "pear-lane", fresh: false, leadName: "Orchard",
                                               state: .warn, stateWord: "Waiting", title: "Sort pears")] : []
        hub.bytes(Path.sidebar, try JSONEncoder().encode(sidebar))
        var brief = Fixture.decode(Cockpit.BriefView.self, "brief")
        brief.at = "2026-03-29T11:24:00Z"
        brief.decisions = rows
        brief.written = (edition ?? waiting) ? .init(blocks: [], dueAt: "2026-03-29T11:00:00Z", filedAt: nil,
                                        lede: "The pears are sorted.", slot: "2026-03-29T13:00",
                                        state: .here, updatedAt: nil) : nil
        hub.bytes(Path.brief, try JSONEncoder().encode(brief))
    }

    private func changedQuestion(_ id: String, seq: Int, state: String = "open") throws -> FeedSignal {
        let body = #"{"type":"decision.changed","decisionId":"\#(id)","state":"\#(state)","seq":\#(seq),"at":"2026-01-01T00:00:00.000Z"}"#
        return .frame(try JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(body.utf8)))
    }

    private func recorded(rows: [Cockpit.BriefDecision], notice: String) throws -> QuestionAttention {
        let entries = Dictionary(uniqueKeysWithValues: rows.map { ($0.id.rawValue, ["noticeID": notice]) })
        let data = try JSONEncoder().encode([address: entries])
        return QuestionAttention(saved: String(decoding: data, as: UTF8.self))
    }

    private func baseline(address: String) -> QuestionAttention {
        var ledger = QuestionAttention()
        _ = ledger.update(address: address, rows: [], page: .brief, front: false)
        return ledger
    }

    private func question(_ id: Cockpit.DecisionId, topic: String = "Orchard", lane: Cockpit.LaneId? = nil,
                          state: Cockpit.DecisionState = .open, need: Cockpit.DecisionNeed = .decision,
                          canDecide: Bool = true) -> Cockpit.BriefDecision {
        .init(id: id, canDecide: canDecide, context: "Evidence", doneNote: "",
              dueAt: "2026-01-01T00:00:00.000Z", laneId: lane, minutes: 0, need: need, proposer: nil,
              rule: nil, state: state, title: "Which basket?", topicId: "orchard", topicName: topic, whyYours: "")
    }
}

@MainActor private final class NoticeRecorder {
    var active = false
    var windowVisible = false
    var windowShows = 0
    var posted: [UNNotificationRequest] = []
    var removedPending: Set<String> = []
    var removedDelivered: Set<String> = []

    var delivery: LaneAttention.Delivery {
        .init(add: { self.posted.append($0) }, removePending: { self.removedPending.formUnion($0) },
              removeDelivered: { self.removedDelivered.formUnion($0) })
    }

    func waitForPosts(_ count: Int) async -> Bool {
        let deadline = ContinuousClock.now + .seconds(1)
        while posted.count < count && ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(5))
        }
        return posted.count >= count
    }
}

private actor HeldQuestionQueue {
    let before: Data
    let after: Data
    private(set) var reads = 0
    private var started: CheckedContinuation<Void, Never>?
    private var firstRead: CheckedContinuation<Data, Never>?

    init(before: Data, after: Data) {
        self.before = before
        self.after = after
    }

    func get() async -> Data {
        reads += 1
        guard reads == 1 else { return after }
        return await withCheckedContinuation {
            firstRead = $0
            started?.resume()
            started = nil
        }
    }

    func waitForFirstRead() async {
        if firstRead == nil { await withCheckedContinuation { started = $0 } }
    }

    func releaseFirstRead() {
        firstRead?.resume(returning: before)
        firstRead = nil
    }
}

private struct QuestionTestHub: Hub {
    let base: MockHub
    var queue: HeldQuestionQueue? = nil
    var actionKeys: ActionKeys { base.actionKeys }
    var clockOffset: TimeInterval? { base.clockOffset }

    func get(_ path: String) async throws -> Data {
        if path == Path.decisions, let queue { return await queue.get() }
        return try await base.get(path)
    }

    func act(_ command: Data, key: String) async throws -> Data { try await base.act(command, key: key) }
    func signOut() async throws {}
    func subscribe(_ receive: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription { base.subscribe(receive) }
    func close() { base.close() }
}
