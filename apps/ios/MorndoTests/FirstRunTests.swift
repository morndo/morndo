import Foundation
import MorndoCore
import SwiftUI
import Synchronization
import Testing
@testable import Morndo

@MainActor struct FirstRunTests {
    @Test func dawnUsesTheLocalHour() {
        #expect(PhoneSignIn.greeting(hour: 11) == "Good morning.")
        #expect(PhoneSignIn.greeting(hour: 12) == "Good afternoon.")
        #expect(PhoneSignIn.greeting(hour: 17) == "Good afternoon.")
        #expect(PhoneSignIn.greeting(hour: 18) == "Good evening.")
    }

    @Test func signInReadsInOrderAndEditsTheAddressOnRequest() {
        let address = "https://hub.example.test"
        var form = SignInForm(address: address, message: "Check again")
        #expect(form.host == "hub.example.test")
        #expect(!form.editing)
        #expect(form.lines == [.heading, .detail, .message("Check again"), .button, .address])
        form.editing = true
        #expect(form.showsField)
        #expect(SignInForm(address: "").showsField)
        #expect(!SignInForm(address: "").canSubmit)
    }

    @Test func passkeyButtonAndReturnToTheBrief() {
        #expect(SignInForm.button(busy: false, checking: false) == "Sign in with your passkey")
        #expect(SignInForm.button(busy: true, checking: false) == "Waiting for your passkey…")
        #expect(SignInForm.button(busy: false, checking: true) == "Try again")
        #expect(PhoneSession.greetingDuration(presentSignIn: false) == .zero)
        #expect(PhoneSession.greetingDuration(presentSignIn: true) == .milliseconds(900))
    }

    @Test func theAppShowsOneLayerInFront() {
        #expect(PhoneSession.front(restoring: true, hasWorkspace: false, greeting: false) == .cover)
        #expect(PhoneSession.front(restoring: true, hasWorkspace: true, greeting: false) == .home)
        #expect(PhoneSession.front(restoring: false, hasWorkspace: true, greeting: false) == .home)
        #expect(PhoneSession.front(restoring: false, hasWorkspace: true, greeting: true) == .signIn)
        #expect(PhoneSession.front(restoring: false, hasWorkspace: false, greeting: false) == .signIn)
    }

    #if DEBUG
    @Test(.timeLimit(.minutes(1))) func aHubThatNeverAnswersLeavesNoBlankScreen() async throws {
        let hub = try SilentHub()
        defer { hub.close() }
        let session = PhoneSession(arguments: ["--hub-url", "http://127.0.0.1:\(hub.port)"])
        #expect(session.front == .cover)
        await session.sceneChanged(.active)
        let starting = Task { await session.start() }
        let deadline = ContinuousClock.now + .seconds(5)
        while session.workspace == nil, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        try #require(session.workspace != nil)
        #expect(session.front == .home)
        #expect(!session.busy)

        session.changeAddress()
        #expect(session.workspace == nil)
        #expect(session.front == .signIn)
        #expect(!session.busy)

        hub.close()
        await starting.value
    }
    #endif

    @Test func theAddressHintIsReadableInItsField() {
        let (page, hint) = (Tokens.Color.bg, Tokens.Color.text2)
        func linear(_ channel: Double) -> Double {
            let value: Double = channel / 255
            if value <= 0.04045 { return value / 12.92 }
            return pow((value + 0.055) / 1.055, 2.4)
        }
        func luminance(_ red: Double, _ green: Double, _ blue: Double) -> Double {
            let r: Double = 0.2126 * linear(red)
            let g: Double = 0.7152 * linear(green)
            let b: Double = 0.0722 * linear(blue)
            return r + g + b
        }
        let tint: Double = SignInForm.fieldTint
        func lit(_ channel: Double) -> Double { channel + (255 - channel) * tint }
        let behind: Double = luminance(lit(page.red), lit(page.green), lit(page.blue))
        let words: Double = luminance(hint.red, hint.green, hint.blue)
        let ratio: Double = (words + 0.05) / (behind + 0.05)
        #expect(hint.alpha == 1)
        #expect(ratio >= 4.5)
    }

    #if DEBUG
    @Test func aJourneyClearsOnlyItsFirstLaunchAddress() throws {
        let root = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let origin = "https://fold.example"
        let file = PhoneDraftFile(origin: origin, root: root)
        let other = PhoneDraftFile(origin: "https://leaf.example", root: root)
        try file.save("Index")
        try other.save("Fold")
        let session = PhoneSession(arguments: ["--hub-url", origin, "--clear-manager-draft"])
        let address = try #require(URL(string: origin).flatMap(HubOrigin.init))
        let alternate = try #require(URL(string: "https://leaf.example").flatMap(HubOrigin.init))
        _ = session.prepareDraft(for: alternate, root: root)
        _ = session.prepareDraft(for: address, root: root)
        #expect(!FileManager.default.fileExists(atPath: file.url.path))
        #expect(FileManager.default.fileExists(atPath: other.url.path))
        try file.save("Page")
        _ = session.prepareDraft(for: address, root: root)
        #expect(FileManager.default.fileExists(atPath: file.url.path))
        _ = PhoneSession(arguments: ["--hub-url", origin]).prepareDraft(for: address, root: root)
        #expect(FileManager.default.fileExists(atPath: file.url.path))
    }
    #endif

    @Test func feedRereadsTheAffectedPhonePages() async throws {
        let hub = TestHub()
        let app = PhoneWorkspace(hub: hub)
        await app.sceneChanged(.active)
        defer { app.pause() }
        #expect(app.sidebar.view?.groups.isEmpty == true)
        #expect(app.usage.view?.subscriptions.first?.meters.isEmpty == true)
        for (index, tag) in ["usage.changed", "lane.changed"].enumerated() {
            let frame = Data("""
                {"at":"2026-12-30T09:10:00Z","seq":\(index + 1),"type":"\(tag)","laneId":"paper"}
                """.utf8)
            hub.emit(.frame(try JSONDecoder().decode(Cockpit.FeedFrame.self, from: frame)))
            hub.emit(.state(index == 0 ? .reconnecting : .offline))
            try await waitFor { app.connection == (index == 0 ? .reconnecting : .offline) }
            #expect(await hub.usageReads == 2)
            #expect(await hub.sidebarReads == index + 1)
        }
    }

    @Test func aFailedUsageReadKeepsThePreviousPagesUntilRecovery() async {
        let hub = TestHub()
        let app = PhoneWorkspace(hub: hub)
        await app.sceneChanged(.active)
        defer { app.pause() }
        await hub.setUsageAvailable(false)
        await app.refresh()
        #expect(app.usage.failure != nil)
        #expect(app.usage.view?.subscriptions.first?.meters.isEmpty == true)
        #expect(app.sidebar.view?.groups.isEmpty == true)
        #expect(app.brief.view != nil)
        await app.sceneChanged(.background)
        await hub.setUsageAvailable(true)
        await app.sceneChanged(.active)
        #expect(app.usage.failure == nil)
        #expect(await hub.usageReads == 3)
        #expect(await hub.sidebarReads == 3)
    }

    @Test func theAppLinksTheSharedModels() {
        let hub = OfflineHub()
        #expect(BriefModel(hub: hub).view == nil)
        #expect(DecisionModel(hub: hub, id: "sample").id == "sample")
        #expect(DeviceName.current() == "iPhone")
        #expect(KeychainTokenStore.appService == "com.morndo.Morndo.ios")
    }

    @Test func callbackForAnotherStateCannotExchangeItsCode() async throws {
        let url = try #require(URL(string: "https://hub.example.test"))
        let origin = try #require(HubOrigin(url))
        let hub = TestHub()
        let store = MemoryTokenStore()
        let auth = SignInModel(store: store, sheet: WrongStateSheet(), device: "iPhone", install: "sample-install")
        #expect(await !auth.signIn(hub: hub, address: url, origin: origin))
        #expect(auth.state(origin) == .signedOut(.notThisRequest))
        #expect(await hub.exchanges == 0)
        #expect(store.peek(origin) == nil)
    }

    @Test func returningToTheForegroundReadsOnce() async {
        let hub = TestHub()
        let app = PhoneWorkspace(hub: hub)
        await app.sceneChanged(.active)
        await app.sceneChanged(.inactive)
        await app.sceneChanged(.active)
        #expect(await hub.briefReads == 1)
        await app.sceneChanged(.background)
        await app.sceneChanged(.inactive)
        await app.sceneChanged(.active)
        await app.sceneChanged(.active)
        #expect(await hub.briefReads == 2)
    }

    @Test func resetRereadsTheBriefAndOpenDecision() async throws {
        let hub = TestHub()
        let app = PhoneWorkspace(hub: hub)
        let open = app.decision("sample")
        await app.sceneChanged(.active)
        let before = await hub.decisionReads
        hub.emit(.frame(.resetSignal(.feedReset(.init()))))
        hub.emit(.state(.offline))
        try await waitFor { app.connection == .offline }
        #expect(await hub.briefReads == 2)
        #expect(await hub.decisionReads == before + 2)
        #expect(open.view?.id == "sample")
    }

    @Test func reconnectRecoversAFailedFirstRead() async throws {
        let hub = TestHub()
        await hub.setBriefAvailable(false)
        let app = PhoneWorkspace(hub: hub)
        _ = app.decision("sample")
        await app.sceneChanged(.active)
        #expect(app.brief.view == nil)
        let before = await hub.decisionReads
        await hub.setBriefAvailable(true)
        hub.emit(.state(.reconnecting))
        hub.emit(.state(.connected))
        hub.emit(.state(.offline))
        try await waitFor { app.connection == .offline }
        #expect(await hub.briefReads == 2)
        #expect(await hub.decisionReads == before + 2)
        #expect(app.brief.view?.title == "")
    }

    @Test func firstConnectAfterASuccessfulReadDoesNotReadAgain() async throws {
        let hub = TestHub()
        let app = PhoneWorkspace(hub: hub)
        await app.sceneChanged(.active)
        // The core emits reconnecting before its initial socket attempt, too.
        hub.emit(.state(.reconnecting))
        hub.emit(.state(.connected))
        hub.emit(.state(.offline))
        try await waitFor { app.connection == .offline }
        #expect(await hub.briefReads == 1)
    }

    @Test func aLaterReconnectRereadsBothViews() async throws {
        let hub = TestHub()
        let app = PhoneWorkspace(hub: hub)
        _ = app.decision("sample")
        await app.sceneChanged(.active)
        let before = await hub.decisionReads
        hub.emit(.state(.reconnecting))
        hub.emit(.state(.connected))
        hub.emit(.state(.reconnecting))
        hub.emit(.state(.connected))
        hub.emit(.state(.offline))
        try await waitFor { app.connection == .offline }
        #expect(await hub.briefReads == 2)
        #expect(await hub.decisionReads == before + 2)
    }

    @Test func anOptionlessHubAskExplainsWhereToAnswer() async throws {
        let hub = TestHub()
        await hub.requireWrittenAnswer()
        let model = DecisionModel(hub: hub, id: "sample")
        await model.load()
        let view = try #require(model.view)
        #expect(view.options == [])
        #expect(view.approveLabel.isEmpty)
        let choices = PhoneChoices(model: model)
        #expect(choices.writesOnly)
        #expect(choices.openTitle == "Write an answer")
    }

    @Test func decisionMetadataReplacesTheHubsFallbackLead() async throws {
        let hub = TestHub()
        let model = DecisionModel(hub: hub, id: "sample")
        await model.load()
        var view = try #require(model.view)
        #expect(PhoneDecisionLead.text(for: view) == nil)
        view.contextLine = "Samples · Due 30 Dec, 09:00 UTC"
        #expect(PhoneDecisionLead.text(for: view) == nil)
        view.contextLine = "Ready to send."
        #expect(PhoneDecisionLead.text(for: view) == "Ready to send.")
    }

    @Test(arguments: ["Queued: Ship the sample", "Sent: Ship the sample"])
    func quickAnswerKeepsItsReceiptAndUsesTheHubsUndoRight(note: String) async {
        let hub = TestHub(holdFirstChoice: false)
        await hub.setReceipt(note)
        let app = PhoneWorkspace(hub: hub)
        await app.sceneChanged(.active)
        #expect(app.decisionRows.map(\.id.rawValue) == ["sample"])
        #expect(await app.answerQuickly("sample", shownLabel: "Ship the sample") == nil)
        await app.refresh()
        #expect(app.brief.view?.decisions.isEmpty == true)
        #expect(app.brief.openCount == 0)
        #expect(app.decisionRows.first?.doneNote == note)
        #expect(app.canUndoQuickAnswer("sample"))
        await hub.setUndoRight(false)
        await app.refresh()
        #expect(!app.canUndoQuickAnswer("sample"))
        await hub.setUndoRight(true)
        await app.refresh()
        #expect(await app.undoQuickAnswer("sample") == nil)
        #expect(app.decisionRows.first?.state == .open)
        #expect(app.brief.openCount == 1)
        #expect(await hub.commands == ["decision.choose", "decision.undo"])
    }

    @Test(arguments: [Cockpit.DecisionState.answered, .expired])
    func aRefusedQuickAnswerKeepsTheDroppedRow(state: Cockpit.DecisionState) async throws {
        let hub = TestHub(holdFirstChoice: false)
        await hub.refuseChoice(as: state)
        let app = PhoneWorkspace(hub: hub)
        await app.sceneChanged(.active)
        let message = state == .expired ? "No decision with that id." : "The hub did not accept the answer."
        #expect(await app.answerQuickly("sample", shownLabel: "Ship the sample") == message)
        await app.refresh()
        #expect(app.brief.view?.decisions.isEmpty == true)
        #expect(app.brief.openCount == 0)
        let row = try #require(app.decisionRows.first)
        #expect(row.state == state)
        #expect(row.doneNote == message)
        #expect(app.quickAnswerRefusalTitle(row.id) == (state == .expired ? "Expired" : "Already answered"))
        #expect(!row.canDecide)
        #expect(!app.canUndoQuickAnswer(row.id))
        app.leaveBrief()
        #expect(app.decisionRows.isEmpty)
    }

    @Test func anUnreachableOverdueAskStaysOpenAndRecovers() async {
        let hub = TestHub(holdFirstChoice: false)
        await hub.setDue("2026-12-30T00:59:00Z")
        let app = PhoneWorkspace(hub: hub)
        await app.refresh()
        await hub.failDecisionRead(.unreachable("offline"))
        let words = await app.answerQuickly("sample", shownLabel: "Ship the sample")
        #expect(words == "The hub cannot be reached.")
        #expect(app.decisionRows.first?.state == .open)
        #expect(app.decisionRows.first?.canDecide == true)
        #expect(app.quickAnswerRefusalTitle("sample") == nil)
        #expect(app.quickAnswerFailure("sample") == words)
        #expect(await hub.commands.isEmpty)
        await hub.failDecisionRead(nil)
        await app.refresh()
        #expect(app.quickAnswerFailure("sample") == nil)
        #expect(app.decisionRows.first?.canDecide == true)
        #expect(app.brief.detail(for: "sample").flatMap(PhoneWorkspace.quickAnswerLabel) == "Ship the sample")
    }

    @Test(arguments: [HubFailure.stepUp(.cancelled), .stepUp(.failed),
                      .http(status: 401, problem: nil), .http(status: 403, problem: nil), .http(status: 429, problem: nil)])
    func aFailedSendCanLeaveTheRowOpenWithoutARefusal(failure: HubFailure) async {
        let hub = TestHub(holdFirstChoice: false)
        let app = PhoneWorkspace(hub: hub)
        await app.refresh()
        await hub.failSend(failure)
        let words = await app.answerQuickly("sample", shownLabel: "Ship the sample")
        #expect(words == failure.words(record: "decision"))
        #expect(app.quickAnswerFailure("sample") == words)
        #expect(app.quickAnswerRefusalTitle("sample") == nil)
        #expect(app.decisionRows.first?.canDecide == true)
        await app.refresh()
        #expect(app.quickAnswerFailure("sample") == words)
        #expect(app.decisionRows.first?.canDecide == true)
    }

    @Test(arguments: [HubFailure.unreachable("lost reply"), .http(status: 503, problem: nil)])
    func anUnknownSendSettlesOnlyOnAGoodRead(failure: HubFailure) async {
        for answered in [true, false] {
            let hub = TestHub(holdFirstChoice: false)
            let app = PhoneWorkspace(hub: hub)
            await app.refresh()
            await hub.failSend(failure, loseDetail: true)
            let words = await app.answerQuickly("sample", shownLabel: "Ship the sample")
            #expect(words == failure.words(record: "decision"))
            #expect(app.quickAnswerRefusalTitle("sample") == nil)
            #expect(app.decisionRows.first?.canDecide == true)
            #expect(app.quickAnswerFailure("sample") == words)
            await app.refresh()
            #expect(app.quickAnswerFailure("sample") == words)
            #expect(app.decisionRows.first?.state == .open)
            await hub.resolveAnswer(answered, note: "Sent: Ship the sample")
            await app.refresh()
            #expect(app.quickAnswerFailure("sample") == nil)
            #expect(app.decisionRows.first?.state == (answered ? .answered : .open))
            #expect(app.decisionRows.first?.doneNote == (answered ? "Sent: Ship the sample" : ""))
            #expect(app.canUndoQuickAnswer("sample") == answered)
            #expect(await hub.commands == ["decision.choose"])
        }
    }

    @Test func anUnconfirmedSendNeverInventsAReceipt() async {
        let hub = TestHub(holdFirstChoice: false)
        let app = PhoneWorkspace(hub: hub)
        await app.refresh()
        await hub.failSend(.unreachable("lost reply"), loseDetail: true)
        _ = await app.answerQuickly("sample", shownLabel: "Ship the sample")
        await hub.resolveAnswer(true, note: "")
        await app.refresh()
        #expect(app.decisionRows.first?.state == .answered)
        #expect(app.decisionRows.first?.doneNote == "")
    }

    @Test func aNotFoundBeforeTheDeadlineIsARefusal() async {
        let hub = TestHub(holdFirstChoice: false)
        await hub.refuseChoice(as: .expired)
        await hub.setDue("2026-12-30T18:00:00Z")
        let app = PhoneWorkspace(hub: hub)
        await app.refresh()
        _ = await app.answerQuickly("sample", shownLabel: "Ship the sample")
        await app.refresh()
        #expect(app.quickAnswerRefusalTitle("sample") == "Answer refused")
        #expect(app.decisionRows.first?.doneNote == "No decision with that id.")
    }

    @Test func aRefusedRowReopensOnlyAfterTheHubConfirmsIt() async {
        let hub = TestHub(holdFirstChoice: false)
        await hub.refuseChoice(as: .answered)
        let app = PhoneWorkspace(hub: hub)
        await app.refresh()
        _ = await app.answerQuickly("sample", shownLabel: "Ship the sample")
        await hub.showOlderOpenBrief()
        await app.refresh()
        #expect(app.quickAnswerRefusalTitle("sample") == "Already answered")

        await hub.failDecisionRead(.unreachable("offline"))
        await app.refresh()
        #expect(app.quickAnswerRefusalTitle("sample") == "Already answered")

        await hub.resolveAnswer(false)
        await app.refresh()
        #expect(app.quickAnswerRefusalTitle("sample") == nil)
        #expect(app.quickAnswerFailure("sample") == nil)
        #expect(app.decisionRows.first?.canDecide == true)
        #expect(app.brief.detail(for: "sample").flatMap(PhoneWorkspace.quickAnswerLabel) == "Ship the sample")
    }

    @Test(arguments: [false, true])
    func anOpenRefusalKeepsItsWordsUntilTheNextPress(labelChanged: Bool) async {
        let hub = TestHub(holdFirstChoice: false)
        let app = PhoneWorkspace(hub: hub)
        let original = "Ship the sample"
        let current = labelChanged ? "Send the workshop note" : original
        let words = labelChanged ? "This answer changed. Open the brief to review it." : "The list can't be read now."
        await app.refresh()
        if labelChanged { await hub.changeApproveLabel(to: current) }
        else { await hub.refuseChoice(as: .open) }

        #expect(await app.answerQuickly("sample", shownLabel: original) == words)
        #expect(!app.hasKeptQuickAnswer("sample"))
        for _ in 0..<2 {
            await app.refresh()
            #expect(app.decisionRows.first?.state == .open)
            #expect(app.decisionRows.first?.canDecide == true)
            #expect(app.brief.detail(for: "sample").flatMap(PhoneWorkspace.quickAnswerLabel) == current)
            #expect(app.quickAnswerFailure("sample") == words)
            #expect(app.quickAnswerRefusalTitle("sample") == nil)
        }

        await hub.resolveAnswer(false)
        #expect(await app.answerQuickly("sample", shownLabel: current) == nil)
        #expect(app.quickAnswerFailure("sample") == nil)
    }

    @Test(arguments: [HubFailure.http(status: 503, problem: nil), .unreachable("lost reply")])
    func aSendThatReadsBackOpenReturnsAndKeepsItsWords(failure: HubFailure) async {
        let hub = TestHub(holdFirstChoice: false)
        let app = PhoneWorkspace(hub: hub)
        await app.refresh()
        await hub.failSend(failure)
        let words = failure.words(record: "decision")
        #expect(await app.answerQuickly("sample", shownLabel: "Ship the sample") == words)
        #expect(!app.hasKeptQuickAnswer("sample"))
        await app.refresh()
        #expect(app.decisionRows.first?.canDecide == true)
        #expect(app.quickAnswerFailure("sample") == words)
        #expect(await hub.commands == ["decision.choose"])
        app.leaveBrief()
        #expect(app.quickAnswerFailure("sample") == nil)
    }

    @Test func aMissingDecisionAndAReadableBriefDropTheUncertainRow() async {
        let hub = TestHub(holdFirstChoice: false)
        let app = PhoneWorkspace(hub: hub)
        await app.refresh()
        await hub.failSend(.unreachable("lost reply"), loseDetail: true)
        _ = await app.answerQuickly("sample", shownLabel: "Ship the sample")
        #expect(app.hasKeptQuickAnswer("sample"))

        await hub.removeDecision()
        await hub.setBriefAvailable(false)
        await app.refresh()
        #expect(app.hasKeptQuickAnswer("sample"))
        #expect(app.quickAnswerFailure("sample") != nil)
        await hub.setBriefAvailable(true)
        await app.refresh()
        #expect(app.decisionRows.isEmpty)
        #expect(!app.hasKeptQuickAnswer("sample"))
        #expect(app.quickAnswerFailure("sample") == nil)
        #expect(await hub.commands == ["decision.choose"])
    }

    @Test(arguments: [
        HubFailure.http(status: 409, problem: .init(
            type: "about:blank", code: .conflict, detail: "The workshop has already acted on the answer.",
            errors: [], status: 409, title: "Conflict"
        )),
        .stepUp(.cancelled), .http(status: 503, problem: nil), .unreachable("lost reply"),
    ])
    func aFailedTakeBackKeepsItsWordsOnTheAnsweredRow(failure: HubFailure) async {
        let hub = TestHub(holdFirstChoice: false)
        let app = PhoneWorkspace(hub: hub)
        await app.refresh()
        #expect(await app.answerQuickly("sample", shownLabel: "Ship the sample") == nil)
        await hub.failUndo(failure)
        let words = failure.words(record: "decision")
        #expect(await app.undoQuickAnswer("sample") == words)
        for olderBrief in [false, true] {
            if olderBrief { await hub.showOlderOpenBrief() }
            await app.refresh()
            #expect(app.decisionRows.first?.state == .answered)
            #expect(app.quickAnswerFailure("sample") == words)
        }
    }

    @Test(arguments: [false, true])
    func aLostTakeBackReopensTheRowWhenItsReadArrives(loseDetail: Bool) async {
        let hub = TestHub(holdFirstChoice: false)
        let app = PhoneWorkspace(hub: hub)
        await app.refresh()
        #expect(await app.answerQuickly("sample", shownLabel: "Ship the sample") == nil)
        let lost = HubFailure.unreachable("lost reply")
        await hub.failUndo(lost, delivered: true, loseDetail: loseDetail)
        let failure = await app.undoQuickAnswer("sample")
        if loseDetail {
            #expect(failure == lost.words(record: "decision"))
            await app.refresh()
            #expect(app.decisionRows.first?.state == .answered)
            #expect(app.quickAnswerFailure("sample") == failure)
            await hub.failDecisionRead(nil)
            await hub.setBriefAvailable(false)
            await app.refresh()
            #expect(app.decisionRows.first?.state == .answered)
            #expect(app.quickAnswerFailure("sample") == failure)
            await hub.setBriefAvailable(true)
            await app.refresh()
        } else {
            #expect(failure == nil)
        }
        #expect(app.decisionRows.first?.state == .open)
        #expect(app.decisionRows.first?.canDecide == true)
        #expect(app.decisionRows.first?.doneNote == "")
        #expect(app.quickAnswerFailure("sample") == nil)
        #expect(!app.hasKeptQuickAnswer("sample"))
        #expect(await hub.commands == ["decision.choose", "decision.undo"])
    }

    @Test func aRefreshCannotDiscardAnAnswerThatReplacedATakeBack() async throws {
        let hub = TestHub(holdFirstChoice: false)
        await hub.addAnotherDecision()
        let app = PhoneWorkspace(hub: hub)
        await app.refresh()
        for id: Cockpit.DecisionId in ["sample", "another"] {
            #expect(await app.answerQuickly(id, shownLabel: "Ship the sample") == nil)
        }
        // Discover the dictionary's traversal order without inserting or deleting any entries.
        let before = await hub.decisionReads
        await app.refresh()
        let order = Array(await hub.readDecisionIDs.dropFirst(before))
        try #require(order.count == 2)
        let (held, reopened) = (order[0], order[1])
        await hub.holdNextRead(of: held)
        let refresh = Task { await app.undoQuickAnswer(reopened) }
        await hub.waitForHeldRead()
        #expect(app.hasKeptQuickAnswer(reopened))
        let error = await app.answerQuickly(reopened, shownLabel: "Ship the sample")
        await hub.releaseHeldRead()
        #expect(await refresh.value == nil)
        #expect(error == nil)
        #expect(app.decisionRows.first(where: { $0.id == reopened })?.state == .answered)
        #expect(app.canUndoQuickAnswer(reopened))
    }

    private func waitFor(_ condition: () -> Bool) async throws {
        for _ in 0..<100 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
        try #require(condition())
    }

    @Test func thePhoneUsesTheMacsWordAndTheHubsReadFirstPolicy() async throws {
        let hub = TestHub()
        let model = DecisionModel(hub: hub, id: "sample")
        await model.load()
        var detail = try #require(model.view)
        detail.approveLabel = "Send the draft"
        #expect(PhoneWorkspace.quickAnswerLabel(for: detail) == DecisionModel.inlineLabel(for: detail))
        #expect(PhoneWorkspace.quickAnswerLabel(for: detail) == "Send the draft")

        detail.blocks = [.example(.init(text: "Read this first."))]
        #expect(PhoneWorkspace.quickAnswerLabel(for: detail) == nil)

        detail.blocks = []
        detail.approveLabel = ""
        detail.options = [.init(key: "wait", label: "Wait", recommended: true)]
        #expect(PhoneWorkspace.quickAnswerLabel(for: detail) == nil)
    }

    @Test func aChangedQuickAnswerSendsNothingAndExplainsWhy() async throws {
        let hub = TestHub(holdFirstChoice: false)
        let workspace = PhoneWorkspace(hub: hub)
        let model = DecisionModel(hub: hub, id: "sample")
        await model.load()
        let detail = try #require(model.view)
        let shownLabel = try #require(PhoneWorkspace.quickAnswerLabel(for: detail))

        await hub.changeApproveLabel(to: "Wait for the next brief")
        let problem = await workspace.answerQuickly("sample", shownLabel: shownLabel)
        #expect(problem == "This answer changed. Open the brief to review it.")
        #expect(await hub.commands.isEmpty)
    }

    @Test func anUnchangedQuickAnswerSendsTheOptionNamedOnTheButton() async {
        let hub = TestHub(holdFirstChoice: false)
        let workspace = PhoneWorkspace(hub: hub)
        let problem = await workspace.answerQuickly("sample", shownLabel: "Ship the sample")
        #expect(problem == nil)
        #expect(await hub.commands == ["decision.choose"])
        #expect(await hub.chosenOption == "ship")
    }

    @Test func doubleTapSendsOnceAndTakeBackReopensTheDecision() async throws {
        let hub = TestHub()
        let workspace = PhoneWorkspace(hub: hub)
        let model = workspace.decision("sample")
        await model.load()
        let option = try #require(model.options.first)
        let answer = Task { await model.choose(option) }
        await hub.waitForCommand()
        await model.choose(option)
        await hub.releaseCommand()
        await answer.value
        #expect(model.stateWord == "Sent: Ship the sample")
        #expect(model.actions == [.undo])
        #expect(await hub.commands == ["decision.choose"])
        await model.undo()
        #expect(model.stateWord == "Open")
        #expect(await hub.commands == ["decision.choose", "decision.undo"])
    }
}

@MainActor private final class WrongStateSheet: AuthSheet {
    func present(_ url: URL, callbackScheme: String) async throws -> URL {
        try #require(URL(string: "morndo://auth?state=another-request&code=sample-code"))
    }
}

actor TestHub: Hub {
    nonisolated let actionKeys = ActionKeys()
    nonisolated var clockOffset: TimeInterval? { nil }
    private(set) var exchanges = 0
    private(set) var sidebarReads = 0
    private(set) var usageReads = 0
    private(set) var briefReads = 0
    private(set) var decisionReads = 0
    private(set) var readDecisionIDs: [Cockpit.DecisionId] = []
    nonisolated private let feed = Mutex<(@Sendable (FeedSignal) -> Void)?>(nil)
    private(set) var commands: [String] = []
    private var waiting: CheckedContinuation<Void, Never>?
    private var started: CheckedContinuation<Void, Never>?
    private var answered = false
    private var anotherAnswered: Bool?
    private var undoError: HubFailure?
    private var deliverFailedUndo = false
    private var loseDetailOnUndo = false
    private var readToHold: Cockpit.DecisionId?
    private var heldRead: CheckedContinuation<Void, Never>?
    private var readStarted: CheckedContinuation<Void, Never>?
    private var undoRight = true
    private var usageAvailable = true
    private var briefAvailable = true
    private var receipt: String?
    private var offlineAfterSend = false
    private var refusal: Cockpit.DecisionState?
    private var didRefuse = false
    private var dueOverride: String?
    private var detailError: HubFailure?
    private var sendError: HubFailure?
    private var loseDetailOnSend = false
    private var olderOpenBrief = false
    private var options = #"[{"key":"ship","label":"Ship the sample","recommended":true}]"#
    private var approveLabel = "Ship the sample"
    private let holdFirstChoice: Bool
    private var stored = [String: Cockpit.Command]()
    private var loseReply = false
    private var reopenBeforeReply = false

    func dropStoredReply() { loseReply = true }
    func takeBackBeforeReply() { reopenBeforeReply = true }

    private(set) var answerKeys: [String] = []
    private(set) var chosenOption: String?
    private(set) var writtenText: String?

    init(holdFirstChoice: Bool = true) {
        self.holdFirstChoice = holdFirstChoice
    }

    func changeApproveLabel(to label: String) {
        approveLabel = label
        options = #"[{"key":"ship","label":"\#(label)","recommended":true}]"#
    }
    func offer(options: String) { self.options = options }
    func allowSend() {
        sendError = nil
        detailError = nil
    }
    func setUsageAvailable(_ available: Bool) { usageAvailable = available }
    func setBriefAvailable(_ available: Bool) { briefAvailable = available }
    func setUndoRight(_ allowed: Bool) { undoRight = allowed }
    func loseNextReceiptRead() { offlineAfterSend = true }
    func setReceipt(_ note: String) { receipt = note }
    func refuseChoice(as state: Cockpit.DecisionState) { refusal = state }
    private var expired = false
    func expireDecision() {
        expired = true
        didRefuse = true
    }
    func removeDecision() {
        didRefuse = true
        detailError = refusalError(expired: true)
    }
    func setDue(_ due: String) { dueOverride = due }
    func failDecisionRead(_ error: HubFailure?) { detailError = error }
    func failSend(_ error: HubFailure, loseDetail: Bool = false) {
        sendError = error
        loseDetailOnSend = loseDetail
    }
    func failUndo(_ error: HubFailure, delivered: Bool = false, loseDetail: Bool = false) {
        undoError = error
        deliverFailedUndo = delivered
        loseDetailOnUndo = loseDetail
    }
    func addAnotherDecision() { anotherAnswered = false }
    func holdNextRead(of id: Cockpit.DecisionId) { readToHold = id }
    func waitForHeldRead() async {
        if heldRead == nil { await withCheckedContinuation { readStarted = $0 } }
    }
    func releaseHeldRead() {
        heldRead?.resume()
        heldRead = nil
    }
    func showOlderOpenBrief() { olderOpenBrief = true }
    func resolveAnswer(_ delivered: Bool, note: String = "") {
        answered = delivered
        didRefuse = false
        refusal = nil
        olderOpenBrief = false
        detailError = nil
        receipt = delivered ? note : nil
    }
    func requireWrittenAnswer() {
        approveLabel = ""
        options = "[]"
    }

    func get(_ path: String) async throws -> Data {
        let due = dueOverride ?? (refusal == .expired ? "2026-12-30T00:59:00Z" : "1970-01-01T00:00:00Z")
        switch path {
        case "/sidebar":
            sidebarReads += 1
            return PhoneHubFixtures.sidebar
        case "/usage":
            usageReads += 1
            guard usageAvailable else { throw HubFailure.unreachable("fixture") }
            return PhoneHubFixtures.usage
        case "/workspace":
            throw HubFailure.unreachable("fixture")
        default: break
        }
        if path == "/brief" {
            briefReads += 1
            guard briefAvailable else { throw HubFailure.unreachable("fixture") }
            return PhoneHubFixtures.brief(!olderOpenBrief && (answered || didRefuse) ? 0 : 1,
                                          dueAt: due, anotherOpen: anotherAnswered == false)
        }
        decisionReads += 1
        let id: Cockpit.DecisionId = path == "/decisions/another" ? "another" : "sample"
        readDecisionIDs.append(id)
        if readToHold == id {
            readToHold = nil
            await withCheckedContinuation {
                heldRead = $0
                readStarted?.resume()
                readStarted = nil
            }
        }
        if let detailError { throw detailError }
        // The hub keeps recent answers readable, but does not serve the expired ask.
        if didRefuse && refusal == .expired { throw refusalError(expired: true) }
        let isAnswered = id == "another" ? anotherAnswered == true : answered
        let state = expired ? "expired" : isAnswered || didRefuse ? "answered" : "open"
        let note = receipt ?? (writtenText == nil ? "Sent: \(approveLabel)" : "Sent: Written answer")
        return Data("""
            {"id":"\(id)","approveLabel":"\(approveLabel)","canDecide":\(state == "open"),"canUndo":\(isAnswered && undoRight),
            "cardContext":"The sample is ready.","changeRequest":null,"context":"Ready to send.","contextLine":"Samples · No deadline",
            "doneNote":"\(isAnswered ? note : "")","dueAt":"\(due)","goalChange":null,"guardrail":null,
            "ifNoAnswer":null,"laneId":"paper-382635c9","minutes":0,"nextSteps":[],"numbers":[],"opportunity":null,
            "options":\(options),"position":{"index":1,"of":1,"open":1},
            "proof":null,"proposer":null,"provenance":null,"release":null,"risk":null,"rule":null,"shortTitle":"Ship",
            "state":"\(state)","suggestion":null,"title":"Ship the sample","topicId":"sample","topicName":"Samples","whyYours":null}
            """.utf8)
    }

    func act(_ data: Data, key: String) async throws -> Data {
        let command = try JSONDecoder().decode(Cockpit.Command.self, from: data)
        if let prior = stored[key] {
            guard prior == command else { throw refusalError(expired: false) }
            answerKeys.append(key)
            return Data("{}".utf8)
        }
        switch command {
        case .decisionChoose(let choice):
            answerKeys.append(key)
            chosenOption = choice.option
            commands.append("decision.choose")
            if let sendError {
                if loseDetailOnSend { detailError = .unreachable("offline") }
                throw sendError
            }
            if let refusal {
                didRefuse = refusal != .open
                throw refusalError(expired: refusal == .expired, stillOpen: refusal == .open)
            }
            if holdFirstChoice && commands.count == 1 {
                await withCheckedContinuation { continuation in
                    waiting = continuation
                    started?.resume()
                    started = nil
                }
            }
            if choice.decisionId == "another" { anotherAnswered = true }
            else { answered = true }
        case .decisionUndo(let undo):
            commands.append("decision.undo")
            if undoError == nil || deliverFailedUndo {
                if undo.decisionId == "another" { anotherAnswered = false }
                else { answered = false }
            }
            if let undoError {
                if loseDetailOnUndo { detailError = .unreachable("offline") }
                throw undoError
            }
        case .decisionChange(let change):
            answerKeys.append(key)
            commands.append("decision.change")
            if let sendError {
                if loseDetailOnSend { detailError = .unreachable("offline") }
                throw sendError
            }
            writtenText = change.text
            answered = true
        default:
            Issue.record("Unexpected command")
        }
        stored[key] = command
        if offlineAfterSend {
            offlineAfterSend = false
            detailError = .unreachable("Detail offline after acceptance")
        }
        if reopenBeforeReply {
            reopenBeforeReply = false
            answered = false
        }
        if loseReply {
            loseReply = false
            throw HubFailure.unreachable("Reply lost after saving")
        }
        return Data("{}".utf8)
    }

    private func refusalError(expired: Bool, stillOpen: Bool = false) -> HubFailure {
        let status: UInt16 = expired ? 404 : 409
        let words = stillOpen ? "The list can't be read now." : "The hub did not accept the answer."
        return .http(status: Int(status), problem: .init(
            type: "about:blank", code: expired ? .notFound : .conflict,
            detail: expired ? "No decision with that id." : words,
            errors: [], status: status, title: expired ? "Not found" : "Conflict"
        ))
    }

    func waitForCommand() async {
        if waiting == nil { await withCheckedContinuation { started = $0 } }
    }

    func releaseCommand() {
        waiting?.resume()
        waiting = nil
    }

    nonisolated func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription {
        feed.withLock { $0 = onSignal }
        return NoSubscription()
    }

    nonisolated func emit(_ signal: FeedSignal) { feed.withLock { $0 }?(signal) }
    nonisolated func close() {}

    func proveIdentity(pin: HubPin?) async throws -> HubPin {
        HubPin(publicKey: "sample-key", fingerprint: "sample-fingerprint",
               statement: "sample-statement", statementSignature: "sample-signature")
    }

    func startSheet(challenge: String, state: String, device: String, install: String) async throws -> URL {
        try #require(URL(string: "https://hub.example.test/pair/app?flow=sample"))
    }

    func exchangeSignIn(code: String, verifier: String, device: String, install: String) async throws -> DeviceToken {
        exchanges += 1
        throw SignInFailure.refused
    }
}

enum PhoneHubFixtures {
    // sidebarView with an untitled quiet lane and accountViews before the first reading.
    static let sidebar = Data("""
        {"kindWord":"Project","pinLimit":12,"groups":[],"pins":[],"pinnable":[],
         "managerLanes":[{"id":"paper-382635c9","title":"Paper","state":"idle","stateWord":"idle",
                          "leadName":"You","fresh":false,"changedAt":"1970-01-01T00:00:01.234Z"}]}
        """.utf8)
    static let usage = Data("""
        {"at":"1970-01-01T00:00:01.234Z","subscriptions":[{"name":"Anthropic · paper (desk)",
         "lanes":0,"meters":[],"state":"standingBy","note":"Next for new lanes on desk","failsOverTo":null}],
         "keys":[],"missing":["codex","cursor","mistral","apiKey"]}
        """.utf8)

    static func brief(_ openCount: Int = 1, dueAt: String = "1970-01-01T00:00:00Z", anotherOpen: Bool = false) -> Data {
        let row = """
            {"id":"sample","topicId":"owner-asks","topicName":"Workshop","title":"Ship the sample",
             "dueAt":"\(dueAt)","whyYours":"","context":"Ready to send.","minutes":0,
             "doneNote":"","laneId":"paper-382635c9","state":"open","rule":null,"proposer":null,"canDecide":true,
             "need":"decision","laterUntil":null,"doneLabel":null}
            """
        var rows = openCount == 0 ? [] : [row]
        if anotherOpen { rows.append(row.replacingOccurrences(of: #""id":"sample""#, with: #""id":"another""#)) }
        return Data("""
            {"lede":"One decision waits for you.","decisions":[\(rows.joined(separator: ","))],
             "openCount":\(rows.count),"minutes":0,"topics":[],"overnight":[],"burns":[],"settledBurns":[],
             "sharedTopics":[],"spend":null,"edition":null,"inWorks":null,"burnsSub":null,
             "drafts":{"count":0,"text":"","detail":""},"title":"","cadence":"",
             "artwork":{"src":"","glass":"","position":"","index":0,"total":0,"title":"","manner":"","alt":"","credit":""},
             "at":"2026-12-30T01:00:00Z","nextBriefAt":"2026-12-30T01:00:00Z","overnightSinceAt":"2026-12-30T01:00:00Z"}
            """.utf8)
    }
}

/// A loopback listener that takes connections into its backlog and never answers one.
private final class SilentHub {
    let port: UInt16
    private var descriptor: Int32

    init() throws {
        let listener = socket(AF_INET, SOCK_STREAM, 0)
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let bound = withUnsafeMutablePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(listener, $0, length) == 0 && listen(listener, 32) == 0 && getsockname(listener, $0, &length) == 0
            }
        }
        guard bound else { throw POSIXError(.EADDRNOTAVAIL) }
        descriptor = listener
        port = UInt16(bigEndian: address.sin_port)
    }

    func close() {
        guard descriptor >= 0 else { return }
        _ = Darwin.close(descriptor)
        descriptor = -1
    }
}
