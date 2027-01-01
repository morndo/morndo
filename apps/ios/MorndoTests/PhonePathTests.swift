import Foundation
import SwiftUI
import Testing
import UIKit
@testable import Morndo

/// The question path: one question at a time, with a list beside it.
@MainActor struct PhonePathTests {
    // MARK: Order and place

    @Test(arguments: [0, 1, 3, 10])
    func theBriefOpensOnTheMostUrgentQuestionOrOnDone(count: Int) {
        var rows = (0..<count).map { row("q\($0)") }
        if count > 1 { rows[1].dueAt = "2026-12-30T09:00:00Z" }
        var path = PhonePath()
        path.update(rows)
        #expect(path.count == count)
        switch count {
        case 0: #expect(path.page == .done)
        case 1: #expect(path.page == .question("q0"))
        default:
            #expect(path.page == .question("q1"))
            #expect(path.position == 1)
        }
        #expect(path.segmented == (count <= 8))
    }

    @Test func dueTimeComesFirstUndatedLastThenTheHubsOrder() {
        var undated = row("undated")
        undated.dueAt = "1970-01-01T00:00:00Z"
        var path = PhonePath()
        path.update([undated, row("later", due: "2026-12-31T09:00:00Z"), row("first", due: "2026-12-30T15:00:00Z"),
                     row("tied", due: "2026-12-30T16:00:00+01:00")])
        #expect(path.order == ["first", "tied", "later", "undated"])
    }

    @Test func aQuestionThePersonCannotDecideStaysOffThePath() {
        var other = row("theirs", due: "2026-12-30T08:00:00Z")
        other.canDecide = false
        var closed = row("closed")
        closed.state = .expired
        var path = PhonePath()
        path.update([other, closed, row("mine")])
        #expect(path.order == ["mine"])
        #expect(path.page == .question("mine"))
    }

    @Test func positionsStayWhenQuestionsComeAndGo() {
        let a = row("a", due: "2026-12-30T10:00:00Z")
        let b = row("b", due: "2026-12-30T11:00:00Z")
        let c = row("c", due: "2026-12-30T12:00:00Z")
        var path = PhonePath()
        path.update([a, b, c])
        path.later()
        #expect(path.page == .question("b"))

        // A more urgent question joins at the end.
        path.update([row("urgent", due: "2026-12-30T08:00:00Z"), a, b, c])
        #expect(path.order == ["a", "b", "c", "urgent"])
        #expect(path.page == .question("b"))

        // One answered elsewhere leaves without moving the page.
        path.update([row("urgent"), b, c])
        #expect(path.order == ["b", "c", "urgent"])
        #expect(path.page == .question("b"))

        // Even the one under the finger stays until the person moves on.
        path.update([row("urgent"), c])
        #expect(path.page == .question("b"))
        path.later()
        #expect(path.page == .question("c"))
        #expect(path.order == ["c", "urgent"])
    }

    @Test func laterSwipeAndTheListKeepThePlace() {
        var path = PhonePath()
        path.update(["a", "b", "c"].map { row($0) })
        path.later()
        #expect(path.page == .question("b"))
        #expect(path.position == 2)
        #expect(path.lit == [false, true, false])
        path.previous()
        #expect(path.page == .question("a"))
        path.previous()
        #expect(path.page == .question("c"))
        path.later()
        #expect(path.page == .question("a"))
        path.later()
        path.openList()
        #expect(path.page == .list)
        path.closeList()
        #expect(path.page == .question("b"))

        var one = PhonePath()
        one.update([row("only")])
        one.later()
        #expect(one.page == .list)
    }

    @Test func aSwipeNeedsAClearSidewaysMove() {
        #expect(PhoneSwipe(CGSize(width: -80, height: 10)) == .later)
        #expect(PhoneSwipe(CGSize(width: 80, height: -10)) == .back)
        #expect(PhoneSwipe(CGSize(width: -50, height: 0)) == nil)
        #expect(PhoneSwipe(CGSize(width: -90, height: 55)) == nil)
    }

    @Test func anAnsweredQuestionKeepsItsSegmentAndAdvancesToTheNext() {
        var path = PhonePath()
        path.update(["a", "b"].map { row($0) })
        path.answered("a")
        path.update([row("b")])
        #expect(path.page == .question("a"))
        #expect(path.count == 2)
        path.advance()
        #expect(path.page == .question("b"))
        #expect(path.lit == [true, true])
        path.answered("b")
        path.advance()
        #expect(path.page == .done)
        path.reopen("a")
        #expect(path.page == .question("a"))
        #expect(path.lit == [true, true])
    }

    @Test func theSameQuestionKeepsTheSamePainting() {
        var path = PhonePath()
        path.update(["a", "b", "c"].map { row($0) })
        #expect(path.painting("a", briefIndex: 13) == 13)
        #expect(path.painting("b", briefIndex: 13) == 14)
        #expect(path.painting("c", briefIndex: 13) == 1)
        path.update([row("c"), row("d")])
        path.later()
        #expect(path.painting("c", briefIndex: 13) == 1)
        #expect(path.painting("d", briefIndex: 13) == 2)
        // A brief without artwork starts on the seaport.
        #expect(path.painting("a", briefIndex: 0) == 9)
    }

    // MARK: Answers

    @Test func theConfirmationAppearsOnlyAfterTheHubAccepted() async throws {
        let hub = TestHub()
        let app = await opened(hub)
        defer { app.pause() }
        let answer = Task { await app.answer("sample", .option("ship"), shownLabel: "Ship the sample") }
        await hub.waitForCommand()
        #expect(app.saved == nil)
        await hub.releaseCommand()
        #expect(await answer.value == nil)
        #expect(app.saved?.words == "Ship the sample")
        #expect(app.saved?.topic == "Workshop")
        #expect(app.questions.page == .question("sample"))
        #expect(app.answers.map(\.words) == ["Ship the sample"])

        #expect(await app.takeBack("sample") == nil)
        #expect(app.saved == nil)
        #expect(app.questions.page == .question("sample"))
        #expect(app.answers.isEmpty)
        #expect(await hub.commands == ["decision.choose", "decision.undo"])
    }

    @Test func anUnclearResultNeverClaimsSuccess() async {
        let hub = TestHub(holdFirstChoice: false)
        let app = await opened(hub)
        defer { app.pause() }
        await hub.failSend(.unreachable("offline"))
        #expect(await app.answer("sample", .option("ship"), shownLabel: "Ship the sample") != nil)
        #expect(app.saved == nil)
        #expect(app.answers.isEmpty)
    }

    @Test(arguments: ["Sent: Fold", "Queued: Ship", ""])
    func anotherOptionCannotConfirmOurChoice(note: String) async {
        let hub = TestHub(holdFirstChoice: false)
        let app = await opened(hub)
        defer { app.pause() }
        await hub.failSend(.unreachable("lost reply"), loseDetail: true)
        _ = await app.answer("sample", .option("ship"), shownLabel: "Ship the sample")
        await hub.resolveAnswer(true, note: note)
        await app.refresh()
        #expect(app.quickAnswerRefusalTitle("sample") == "Already answered")
        #expect(app.decisionRows.first?.doneNote == note)
        #expect(app.answers.isEmpty)
        #expect(app.saved == nil)
    }

    @Test func anEditedRetryCannotConfirmAnUnsentDraft() async {
        let hub = TestHub(holdFirstChoice: false)
        let app = await opened(hub)
        defer { app.pause() }
        app.write("Use blue", for: "sample")
        await hub.failSend(.unreachable("lost reply"), loseDetail: true)
        _ = await app.answer("sample", .words, shownLabel: "")
        await hub.resolveAnswer(true, note: "Sent: Written answer")
        app.write("Use green", for: "sample")
        #expect(await app.answer("sample", .words, shownLabel: "") != nil)
        #expect(await hub.commands.count == 1)
        #expect(app.saved == nil)
        #expect(app.words(for: "sample") == "Use green")
        #expect(app.answers.isEmpty)
    }

    // answerNote in cockpit-views/decisions.ts names the option or the
    // kind of answer. The hub never puts a written draft in the note.
    private enum Submission: String, CaseIterable {
        case ship = "Ship the sample"
        case hold = "Hold the sample"
        case written = "Written answer"

        var choice: PhoneAnswer {
            switch self {
            case .ship: .option("ship")
            case .hold: .option("hold")
            case .written: .words
            }
        }

        var words: String { self == .written ? "Choose the green cover" : rawValue }
        var command: String { self == .written ? "decision.change" : "decision.choose" }

        @MainActor func send(to app: PhoneWorkspace) async -> String? {
            if self == .written { app.write(words, for: "sample") }
            return await app.answer("sample", choice, shownLabel: words)
        }
    }

    private func receiptHub() async -> TestHub {
        let hub = TestHub(holdFirstChoice: false)
        await hub.offer(options: #"[{"key":"ship","label":"Ship the sample","recommended":true},"#
            + #"{"key":"hold","label":"Hold the sample","recommended":false}]"#)
        return hub
    }

    @Test(arguments: Submission.allCases, ["Ship the sample", "Hold the sample", "Written answer", ""])
    private func aReceiptMustNameTheSubmittedAnswer(own: Submission, reported: String) async throws {
        let hub = await receiptHub()
        let app = await opened(hub)
        defer { app.pause() }
        await hub.loseNextReceiptRead()
        let problem = await own.send(to: app)
        try #require(problem != nil)
        #expect(app.saved == nil)
        let note = reported.isEmpty ? "" : "Sent: \(reported)"
        await hub.resolveAnswer(true, note: note)
        await app.refresh()
        let ours = own.rawValue == reported
        #expect(app.answers.map(\.words) == (ours ? [own.words] : []))
        #expect(app.decisionRows.first?.doneNote == note)
        #expect(app.canTakeBack("sample") == ours)
        #expect(app.canUndoQuickAnswer("sample") == ours)
        _ = await app.takeBack("sample")
        #expect(await hub.commands == (ours ? [own.command, "decision.undo"] : [own.command]))
    }

    @Test(arguments: Submission.allCases, ["Ship the sample", "Hold the sample", "Written answer", ""])
    private func takeBackChecksTheFreshNoteBeforeActing(own: Submission, reported: String) async throws {
        let hub = await receiptHub()
        let app = await opened(hub)
        defer { app.pause() }
        await hub.setReceipt("Sent: \(own.rawValue)")
        try #require(await own.send(to: app) == nil)
        try #require(app.canTakeBack("sample"))
        await hub.setReceipt(reported.isEmpty ? "" : "Sent: \(reported)")
        _ = await app.takeBack("sample")
        let ours = own.rawValue == reported
        #expect(await hub.commands == (ours ? [own.command, "decision.undo"] : [own.command]))
        #expect(app.answers.isEmpty)
    }

    @Test(arguments: Submission.allCases, ["Queued", "Delivery uncertain", "Sent"])
    private func deliveryChangesKeepTheOriginalWordsAndUndo(own: Submission, delivery: String) async throws {
        let hub = await receiptHub()
        let app = await opened(hub)
        defer { app.pause() }
        await hub.setReceipt("Queued: \(own.rawValue)")
        try #require(await own.send(to: app) == nil)
        app.finishSaved()
        let note = "\(delivery): \(own.rawValue)"
        await hub.setReceipt(note)
        await app.refresh()
        #expect(app.answers.map(\.words) == [own.words])
        #expect(app.decisionRows.first?.doneNote == note)
        #expect(app.canTakeBack("sample"))
        await hub.setUndoRight(false)
        await app.refresh()
        #expect(!app.canTakeBack("sample"))
        await hub.setUndoRight(true)
        await hub.setReceipt("Sent: \(own.rawValue)")
        await app.refresh()
        #expect(app.answers.first?.words == own.words)
        #expect(app.canTakeBack("sample"))
        _ = await app.takeBack("sample")
        #expect(await hub.commands == [own.command, "decision.undo"])
    }

    @Test func aLostReplyAndTakeBackEndTheFirstAttempt() async throws {
        let hub = TestHub(holdFirstChoice: false)
        await hub.setReceipt("Sent: Ship the sample")
        let app = await opened(hub)
        defer { app.pause() }
        await hub.dropStoredReply()
        try #require(await app.answer("sample", .option("ship"), shownLabel: "Ship the sample") == nil)
        #expect(app.saved != nil)
        try #require(await app.takeBack("sample") == nil)
        #expect(app.questions.page == .question("sample"))
        _ = await app.answer("sample", .option("ship"), shownLabel: "Ship the sample")
        let keys = await hub.answerKeys
        try #require(keys.count == 2)
        #expect(keys.first != keys.last)
        await app.refresh()
        #expect(app.brief.view?.openCount == 0)
        #expect(app.saved != nil)
    }

    @Test func aStoredSuccessWithAnOpenReadKeepsTheDraft() async {
        let hub = TestHub(holdFirstChoice: false)
        let app = await opened(hub)
        defer { app.pause() }
        app.write("Use blue", for: "sample")
        await hub.takeBackBeforeReply()
        let failure = await app.answer("sample", .words, shownLabel: "")
        #expect(failure != nil)
        #expect(app.saved == nil)
        #expect(app.answers.isEmpty)
        #expect(app.words(for: "sample") == "Use blue")
        #expect(app.decisionRows.first?.state == .open)
    }

    @Test(arguments: [true, false])
    func aReplacementCannotBeTakenBackUnderTheOldLabel(refreshFirst: Bool) async throws {
        let hub = TestHub(holdFirstChoice: false)
        await hub.setReceipt("Sent: Ship the sample")
        let app = await opened(hub)
        defer { app.pause() }
        try #require(await app.answer("sample", .option("ship"), shownLabel: "Ship the sample") == nil)
        try #require(app.canTakeBack("sample"))
        await hub.resolveAnswer(false)
        await hub.resolveAnswer(true, note: "Sent: Hold the sample")
        if refreshFirst { await app.refresh() }
        else { _ = await app.takeBack("sample") }
        #expect(app.answers.isEmpty)
        #expect(!app.canTakeBack("sample"))
        #expect(app.decisionRows.first?.doneNote == "Sent: Hold the sample")
        #expect(await hub.commands == ["decision.choose"])
        #expect(app.saved == nil)
    }

    @Test func aTakeBackDuringConfirmationKeepsTheQuestionInFront() async throws {
        let hub = TestHub(holdFirstChoice: false)
        await hub.setReceipt("Sent: Ship the sample")
        await hub.addAnotherDecision()
        let app = await opened(hub)
        defer { app.pause() }
        try #require(await app.answer("sample", .option("ship"), shownLabel: "Ship the sample") == nil)
        try #require(app.saved != nil)
        await hub.resolveAnswer(false)
        await app.refresh()
        app.finishSaved()
        #expect(app.questions.page == .question("sample"))
        #expect(app.saved == nil)
        #expect(app.answers.isEmpty)
    }

    @Test(arguments: [false, true])
    func expiryAndRemovalRetireTheReceipt(gone: Bool) async throws {
        let hub = TestHub(holdFirstChoice: false)
        await hub.setReceipt("Sent: Ship the sample")
        let app = await opened(hub)
        defer { app.pause() }
        try #require(await app.answer("sample", .option("ship"), shownLabel: "Ship the sample") == nil)
        await hub.resolveAnswer(false)
        if gone { await hub.removeDecision() }
        else { await hub.expireDecision() }
        await app.refresh()
        #expect(app.saved == nil)
        #expect(app.answers.isEmpty)
        #expect(!app.canTakeBack("sample"))
        #expect(app.decisionRows.first?.state == (gone ? nil : .expired))
    }

    @Test func aRemoteTakeBackReturnsFromDoneInOneRead() async {
        let hub = TestHub(holdFirstChoice: false)
        let app = await opened(hub)
        defer { app.pause() }
        _ = await app.answer("sample", .option("ship"), shownLabel: "Ship the sample")
        app.finishSaved()
        #expect(app.questions.page == .done)
        await hub.resolveAnswer(false)
        await app.refresh()
        #expect(app.questions.page == .question("sample"))
        #expect(app.answers.isEmpty)
    }

    @Test func aReceiptLastsUntilTheNextSuccessfulBriefRead() async {
        let hub = TestHub(holdFirstChoice: false)
        let app = await opened(hub)
        defer { app.pause() }
        _ = await app.answer("sample", .option("ship"), shownLabel: "Ship the sample")
        #expect(app.agentReceipts["paper-382635c9"] == "Answered: Ship the sample")
        await hub.setBriefAvailable(false)
        await app.refresh()
        #expect(!app.agentReceipts.isEmpty)
        await hub.setBriefAvailable(true)
        await app.refresh()
        #expect(app.agentReceipts.isEmpty)
        #expect(app.answers.count == 1)
    }

    @Test func onlyTheSameAttemptReusesItsKey() async throws {
        let hub = TestHub(holdFirstChoice: false)
        let app = await opened(hub)
        defer { app.pause() }
        await hub.failSend(.unreachable("lost reply"))
        for text in ["Fold", "Fold", "Bind"] {
            app.write(text, for: "sample")
            _ = await app.answer("sample", .words, shownLabel: "")
        }
        for _ in 0..<2 {
            _ = await app.answer("sample", .option("ship"), shownLabel: "Ship the sample")
        }
        await hub.offer(options: #"[{"key":"hold","label":"Hold","recommended":true}]"#)
        _ = await app.answer("sample", .option("hold"), shownLabel: "Hold")
        _ = await app.answer("another", .option("hold"), shownLabel: "Hold")
        let keys = await hub.answerKeys
        try #require(keys.count == 7)
        #expect(keys[0] == keys[1])
        #expect(keys[1] != keys[2])
        #expect(keys[2] != keys[3])
        #expect(keys[3] == keys[4])
        #expect(keys[4] != keys[5])
        #expect(keys[5] != keys[6])
    }

    @Test func aChangedAnswerSendsNothing() async {
        let hub = TestHub(holdFirstChoice: false)
        let app = await opened(hub)
        defer { app.pause() }
        await hub.changeApproveLabel(to: "Wait")
        #expect(await app.answer("sample", .option("ship"), shownLabel: "Ship the sample") != nil)
        #expect(await hub.commands.isEmpty)
        #expect(app.saved == nil)
    }

    @Test func finishingTheConfirmationMovesOn() async {
        let hub = TestHub(holdFirstChoice: false)
        let app = await opened(hub)
        defer { app.pause() }
        #expect(await app.answer("sample", .option("ship"), shownLabel: "Ship the sample") == nil)
        app.finishSaved()
        #expect(app.saved == nil)
        #expect(app.questions.page == .done)
        // The sitting's answers survive a visit to another tab.
        #expect(app.answers.map(\.id) == ["sample"])
    }

    @Test func aFailureAndAConfirmationSpeakOnceEachAcrossReads() async throws {
        let hub = TestHub(holdFirstChoice: false)
        let app = await opened(hub)
        defer { app.pause() }
        var spoken: [String] = []
        app.announce = { spoken.append($0) }
        await hub.failSend(.unreachable("lost reply"))
        let failure = await app.answer("sample", .option("ship"), shownLabel: "Ship the sample")
        let words = try #require(failure)
        await app.refresh()
        #expect(spoken == [words])
        await hub.allowSend()
        _ = await app.answer("sample", .option("ship"), shownLabel: "Ship the sample")
        await app.refresh()
        #expect(spoken == [words, "Answer saved"])
    }

    @Test func reduceMotionDuringConfirmationWaitsForNext() async throws {
        let hub = TestHub(holdFirstChoice: false)
        let app = await opened(hub)
        defer { app.pause() }
        _ = await app.answer("sample", .option("ship"), shownLabel: "Ship the sample")
        let page = PhoneDecision(workspace: app, id: "sample", captureScreen: nil)
        let host = UIHostingController(rootView: page.environment(\._accessibilityReduceMotion, false))
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        try await Task.sleep(for: .milliseconds(300))
        host.rootView = page.environment(\._accessibilityReduceMotion, true)
        try await Task.sleep(for: .seconds(PhoneSavedClock.seconds))
        #expect(app.saved != nil)
    }

    @Test func theClockStopsForVoiceOverTouchAndReduceMotion() {
        #expect(PhoneSavedClock.seconds == 3.2)
        var clock = PhoneSavedClock(voiceOver: false, reduceMotion: false)
        #expect(clock.runs)
        clock.stop()
        #expect(!clock.runs)
        #expect(!PhoneSavedClock(voiceOver: true, reduceMotion: false).runs)
        #expect(!PhoneSavedClock(voiceOver: false, reduceMotion: true).runs)
    }

    @Test(arguments: [(0, 3.2), (20, 3.2), (21, 3.25), (40, 4.2), (96, 7.0), (97, 7.0), (2_000, 7.0)])
    func aLongerAnswerStaysLonger(characters: Int, seconds: Double) {
        let shown = String(repeating: "a", count: characters)
        #expect(abs(PhoneSavedClock.seconds(showing: shown) - seconds) < 0.001)
    }

    // MARK: Reading

    @Test func aShortLeadAndSuggestionStandCentred() {
        #expect(PhoneReadingAlignment.centres(
            "Half leave at the form. In calls, most say they could not find the price.", width: 386))
        #expect(PhoneReadingAlignment.centres("Show the price **tonight**.", width: 386))
    }

    @Test(arguments: [
        String(repeating: "This sentence is much too long for three lines. ", count: 5),
        "One paragraph.\n\nAnother paragraph.",
        "- One\n- Two",
        "1. First\n2. Second",
        "## Part\n\nWords.",
        "| A | B |\n| - | - |\n| 1 | 2 |",
        "```\ncode\n```",
    ])
    func longerTextAndOtherMaterialStaysLeftAligned(words: String) {
        #expect(!PhoneReadingAlignment.centres(words, width: 386))
    }

    @Test func theSuggestionFollowsTheLead() {
        #expect(PhoneReadingAlignment.order([.context, .examples, .numbers, .suggestion, .nextSteps])
            == [.suggestion, .context, .examples, .numbers, .nextSteps])
        #expect(PhoneReadingAlignment.order([.context, .filed(0)]) == [.context, .filed(0)])
    }

    @Test(arguments: [
        (DecisionModel.Section.numbers, false, 2, true), (.numbers, false, 1, false), (.proof, false, 3, true),
        (.proof, false, 0, false), (.examples, true, 0, true), (.examples, false, 0, false),
        (.filed(0), false, 0, false), (.context, false, 0, false), (.nextSteps, false, 2, false),
    ])
    func aHeadingIsCentredAboveAPictureOrNumberPair(section: DecisionModel.Section, comparison: Bool, figures: Int,
                                                    centred: Bool) {
        #expect(PhoneReadingAlignment.headsPair(section, comparison: comparison, figures: figures) == centred)
    }

    // MARK: Choices and own words

    @Test func choicesKeepTheHubsOrderWithNothingSelected() async {
        let hub = TestHub()
        await hub.offer(options: #"[{"key":"b","label":"Bind","recommended":false},"#
            + #"{"key":"a","label":"Fold","detail":"By hand.","recommended":true}]"#)
        let model = await loaded(hub)
        let choices = PhoneChoices(model: model)
        #expect(choices.rows.map(\.label) == ["Bind", "Fold", model.changeLabel])
        #expect(choices.rows.map(\.choice) == [.option("b"), .option("a"), .words])
        #expect(choices.rows.map(\.suggested) == [false, true, false])
        #expect(choices.rows[1].detail == "By hand.")
        #expect(!choices.writesOnly)
        #expect(choices.openTitle == "Choose an answer")
        #expect(choices.commitTitle(nil) == "Select an answer")
        #expect(choices.commitTitle(.option("a")) == "Fold")
    }

    @Test func approveAndDeclineStayTheirOwnRows() async {
        let hub = TestHub()
        await hub.offer(options: "[]")
        let model = await loaded(hub)
        let choices = PhoneChoices(model: model)
        #expect(choices.rows.map(\.choice) == [.approve, .decline, .words])
        #expect(choices.rows.map(\.label) == ["Ship the sample", "Decline", model.changeLabel])
    }

    @Test func aQuestionWithOnlyOwnWordsOpensTheField() async {
        let hub = TestHub()
        await hub.requireWrittenAnswer()
        let choices = PhoneChoices(model: await loaded(hub))
        #expect(choices.writesOnly)
        #expect(choices.openTitle == "Write an answer")
    }

    @Test func ownWordsGoAsTheMacSendsThemAndSurviveUntilAccepted() async throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let file = PhoneDraftFile(origin: "https://fold.example", root: root)
        let hub = TestHub(holdFirstChoice: false)
        await hub.requireWrittenAnswer()
        let app = await opened(hub, draftFile: file)
        defer { app.pause() }

        app.write("   ", for: "sample")
        #expect(await app.answer("sample", .words, shownLabel: "") != nil)
        #expect(await hub.commands.isEmpty)

        app.write("  Cover the blue labels \n", for: "sample")
        #expect(PhoneWorkspace(hub: hub, draftFile: file).words(for: "sample") == "  Cover the blue labels \n")

        await hub.failSend(.unreachable("offline"))
        #expect(await app.answer("sample", .words, shownLabel: "") != nil)
        #expect(app.words(for: "sample") == "  Cover the blue labels \n")
        #expect(PhoneWorkspace(hub: hub, draftFile: file).words(for: "sample") == "  Cover the blue labels \n")

        await hub.allowSend()
        #expect(await app.answer("sample", .words, shownLabel: "") == nil)
        #expect(await hub.writtenText == "Cover the blue labels")
        #expect(app.saved?.words == "Cover the blue labels")
        #expect(app.words(for: "sample").isEmpty)
        #expect(PhoneWorkspace(hub: hub, draftFile: file).words(for: "sample").isEmpty)
    }

    // MARK: Done and looks

    @Test func doneShowsOnlyWhatTheHubSent() throws {
        let zone = try #require(TimeZone(identifier: "Europe/Berlin"))
        var brief = try JSONDecoder().decode(Cockpit.BriefView.self, from: PhoneHubFixtures.brief(0))
        let empty = PhoneDonePage(brief: brief, answers: [], zone: zone)
        #expect(empty.answers.isEmpty)
        #expect(empty.overnight.isEmpty)
        #expect(empty.nextBrief == nil)

        brief.nextBriefAt = "2026-12-31T07:15:00+01:00"
        brief.overnight = [.init(id: "night", at: "2026-12-30T00:30:00Z", laneId: nil, outcome: nil, rule: nil,
                                 text: "Filed the draft.", topicId: nil, topicName: "Books", undoUntilAt: nil,
                                 undoable: false, undone: false)]
        let full = PhoneDonePage(brief: brief, answers: [], zone: zone)
        #expect(full.overnight.map(\.text) == ["Filed the draft."])
        #expect(full.nextBrief == "Thursday \u{B7} 07:15")
    }

    @Test func wordsOverThePaintingStayReadableOnWhiteArt() {
        typealias Ink = Tokens.Color
        let cover = PhoneScrim.underWords
        let blend = RGBA(red: Ink.bg.red * cover + 255 * (1 - cover),
                         green: Ink.bg.green * cover + 255 * (1 - cover),
                         blue: Ink.bg.blue * cover + 255 * (1 - cover), alpha: 1)
        for color in [Ink.textHi, Ink.text, Ink.text2, Ink.sun] {
            #expect(PhoneContrast.ratio(color, blend) >= 4.5)
        }
    }

    @Test func aLongAnswerStopsAtThreeLines() {
        func height(_ words: String) -> CGFloat {
            UIHostingController(rootView: PhoneSavedWords(words: words).dynamicTypeSize(.large))
                .sizeThatFits(in: CGSize(width: 386, height: 3000)).height
        }
        let long = String(repeating: "Show the price after the mobile page is checked. ", count: 12)
        #expect(height(long) == height(long + long))
        #expect(height(long) > height("Yes") * 2)
        #expect(height(long) < height("Yes") * 3.5)
    }

    @Test func aLongTitleIsNeverCut() {
        func height(_ words: String) -> CGFloat {
            UIHostingController(rootView: PhoneCoverTitle(title: words).dynamicTypeSize(.large))
                .sizeThatFits(in: CGSize(width: 386, height: 3000)).height
        }
        let long = String(repeating: "Show the price before sign-up ", count: 10)
        #expect(height(long + long) > height(long) * 1.7)
    }

    // MARK: Fixtures

    private func row(_ id: String, due: String = "2026-12-30T18:00:00Z") -> Cockpit.BriefDecision {
        .init(id: .init(id), canDecide: true, context: "Ready.", doneNote: "", dueAt: .init(due), laneId: nil,
              minutes: 2, proposer: nil, rule: nil, state: .open, title: id, topicId: "workshop",
              topicName: "Workshop", whyYours: "")
    }

    private func loaded(_ hub: TestHub) async -> DecisionModel {
        let model = DecisionModel(hub: hub, id: "sample")
        await model.load()
        return model
    }

    private func opened(_ hub: TestHub, draftFile: PhoneDraftFile? = nil) async -> PhoneWorkspace {
        let app = PhoneWorkspace(hub: hub, draftFile: draftFile)
        await app.sceneChanged(.active)
        return app
    }
}
