import Foundation
import MorndoCore
import Testing
@testable import Morndo

struct LaneModelTests {
    @Test(arguments: [
        SessionRelayError.Disconnected,
        .Rpc(code: -32000, message: "The session host may have done this and did not say."),
    ])
    @MainActor func sendAgainReusesTheUncertainKey(_ uncertainty: SessionRelayError) async throws {
        let relay = SendRecordingRelay(uncertainty: uncertainty)
        let lane = try await attachedLane(relay: relay)
        defer { lane.close() }

        lane.draft.text = "Save the orchard note"
        await lane.send()
        #expect(lane.draft.retryLabel == "Send again")
        await lane.send(again: true) // This retry is refused before it runs, and the original send is still in doubt.
        #expect(lane.draft.retryLabel == "Send again")
        await lane.send(again: true)
        #expect(lane.draft.text.isEmpty)
        lane.draft.text = "Save the orchard note"
        await lane.send()

        let keys = await relay.keys
        try #require(keys.count == 4)
        let first = try #require(keys[0])
        #expect(keys[1] == first)
        #expect(keys[2] == first)
        let fresh = try #require(keys[3])
        #expect(fresh != first)
    }

    @Test @MainActor func aNewMessageToAnOlderHubSendsWithoutAWarning() async throws {
        let relay = OlderSendRelay()
        let signedIn = SignedInLaneRelay(base: relay, events: HubAuthEvents(signedOut: {}, stepUp: {}))
        let lane = try await attachedLane(relay: signedIn)
        defer { lane.close() }
        lane.draft.text = "Save the orchard note"

        await lane.send()
        #expect(await relay.sentKeys == [nil])
        #expect(lane.draft.text.isEmpty)
        #expect(lane.draft.notice == nil)
        #expect(lane.failure == nil)
    }

    @Test @MainActor func sendAgainToAnOlderHubKeepsTheWordsAndExplainsWhatToDo() async throws {
        let relay = OlderSendRelay(startKeyed: true)
        let lane = try await attachedLane(relay: relay)
        defer { lane.close() }
        lane.draft.text = "Save the orchard note"

        await lane.send()
        await lane.send(again: true)

        let keys = await relay.sentKeys
        try #require(keys.count == 1)
        #expect(keys[0] != nil)
        #expect(lane.draft.notice == "The hub cannot confirm whether the first try arrived. Look at the conversation. Update the hub to make Send again safe.")
        #expect(lane.draft.text == "Save the orchard note")

        await lane.send()
        #expect(await relay.sentKeys == [keys[0], nil])
        #expect(lane.draft.text.isEmpty)
        #expect(lane.draft.notice == nil)
    }

    @Test @MainActor func upgradingTheHubDoesNotMakeAnUnkeyedFirstSendReplayable() async throws {
        let relay = OlderSendRelay(loseUnkeyedReply: true)
        let lane = try await attachedLane(relay: relay)
        defer { lane.close() }
        lane.draft.text = "Save the orchard note"

        await lane.send()
        await lane.send(again: true)
        #expect(await relay.sentKeys == [nil])
        #expect(lane.draft.text == "Save the orchard note")
        #expect(lane.draft.notice?.contains("safe for future sends") == true)

        await relay.upgrade()
        await lane.send(again: true)

        #expect(await relay.sentKeys == [nil])
        #expect(lane.draft.text == "Save the orchard note")
        #expect(lane.draft.notice?.contains("safe for future sends") == true)

        await lane.send()
        let keys = await relay.sentKeys
        try #require(keys.count == 2)
        #expect(keys[1] != nil)
        #expect(lane.draft.notice == nil)
    }

    @MainActor private func attachedLane(relay: any LaneRelay) async throws -> LaneModel {
        let hub = MockHub(["/lanes/lane-orchard-call": "lane-session"])
        hub.laneRelay = relay
        let lane = LaneModel(hub: hub, id: "lane-orchard-call")
        await lane.load()
        let receive = try #require(hub.laneReceiver)
        receive(.state(.connected))
        let snapshot = try JSONDecoder().decode(SessionAPI.SessionSnapshot.self, from: Data("""
        {"items":[],"pendingActions":[],"session":{"createdAt":"2026-01-01T00:00:00.000Z","cwd":"/example/orchard","engine":"claude","lastSeq":1,"pendingActions":0,"sessionId":"session-orchard","state":"idle","title":"Orchard notes"}}
        """.utf8))
        receive(.snapshot("session-orchard", snapshot))
        return lane
    }

    @Test func replayAndCompletionKeepOneTranscriptEntry() throws {
        var transcript = LaneTranscript()
        let started = SessionAPI.Event.itemStarted(.init(itemId: "item-plum", kind: .assistant))
        let delta = SessionAPI.Event.itemDelta(.init(itemId: "item-plum", text: "One"))
        let completed = try JSONDecoder().decode(SessionAPI.Item.self, from: Data(
            #"{"kind":"assistant","itemId":"item-plum","at":"2026-01-01T00:00:00.000Z","complete":true,"text":"One two"}"#.utf8
        ))
        transcript.apply(started, at: "2026-01-01T00:00:00.000Z")
        transcript.apply(delta, at: "2026-01-01T00:00:00.000Z")
        #expect(transcript.items.map(\.text) == ["One"])
        transcript.apply(.itemCompleted(.init(item: completed)), at: "2026-01-01T00:00:00.000Z")
        #expect(transcript.items.map(\.text) == ["One two"])
        #expect(transcript.items.map(\.id) == ["item-plum"])
    }

    @Test func olderPageKeepsLiveUpdatesAndDeduplicatesOverlap() throws {
        func item(_ id: String, _ text: String) -> SessionAPI.Item {
            .assistant(.init(complete: true, itemId: id, text: text))
        }
        var transcript = LaneTranscript()
        transcript.replace(with: [item("second", "current")])
        transcript.prepend([item("first", "old"), item("second", "outdated")])
        #expect(transcript.items.map(\.id) == ["first", "second"])
        #expect(transcript.items.map(\.text) == ["old", "current"])
    }

    @Test func approvalRequiresTheWholeMatchingRequest() throws {
        let data = Data(#"{"actionId":"request-plum","inputSha256":"made-up-fingerprint","kind":"permission","input":{},"title":"Read","toolName":"Read","toolUseId":"tool-plum","requestedAt":"2026-01-01T00:00:00.000Z","truncated":true}"#.utf8)
        let cut = try JSONDecoder().decode(SessionAPI.PendingAction.self, from: data)
        #expect(LaneApproval.fingerprint(for: cut, whole: nil) == nil)
        var whole = cut
        whole.truncated = false
        whole.actionId = "another-request"
        #expect(LaneApproval.fingerprint(for: cut, whole: whole) == nil)
        whole.actionId = cut.actionId
        whole.inputSha256 = "outdated"
        #expect(LaneApproval.fingerprint(for: cut, whole: whole) == nil)
        whole.inputSha256 = cut.inputSha256
        #expect(LaneApproval.fingerprint(for: cut, whole: whole) == "made-up-fingerprint")
        whole.inputSha256 = ""
        #expect(LaneApproval.fingerprint(for: cut, whole: whole) == nil)
    }

    @Test func modelLabelsRenderControlCharactersVisibly() {
        #expect(LaneApproval.label("Preview\n\u{202e}abc\u{200b}") == "Preview\\n\\u{202E}abc\\u{200B}")
    }

    @Test func questionAnswersRequireEveryQuestionAndPreserveMultipleChoices() {
        let options = ["Mint", "Plum"].map { SessionAPI.QuestionOption(label: $0) }
        let question = SessionAPI.Question(multiSelect: true, options: options, question: "Which colors?")
        let second = SessionAPI.Question(question: "What title?")
        var draft = LaneQuestionDraft()
        #expect(!draft.hasUnsentInput)
        draft.other[1] = "Sample"
        #expect(draft.hasUnsentInput)
        draft.other[1] = ""
        #expect(!draft.hasUnsentInput)
        draft.toggle(1, at: 0, multiple: true)
        #expect(draft.hasUnsentInput)
        draft.toggle(0, at: 0, multiple: true)
        #expect(draft.answers(for: [question, second]) == nil)
        draft.other[1] = "Sample"
        #expect(draft.answers(for: [question, second]) == [
            "Which colors?": .choices(["Mint", "Plum"]), "What title?": .text("Sample")
        ])
    }

    @Test func aTurnResultJoinsTheConversationOnlyWhenThoseWordsAreNew() throws {
        var transcript = LaneTranscript()
        let assistant = try JSONDecoder().decode(SessionAPI.Item.self, from: Data(
            #"{"kind":"assistant","itemId":"item-plum","at":"2026-01-01T00:00:00.000Z","complete":true,"text":"Created the file."}"#.utf8
        ))
        transcript.update(assistant)
        func turn(_ result: String) throws -> SessionAPI.Event {
            try JSONDecoder().decode(SessionAPI.Event.self, from: Data("""
            {"type":"turn.completed","isError":false,"subtype":"success","costUsd":0,"durationMs":1,"numTurns":1,"usage":{},"denials":[],"result":"\(result)"}
            """.utf8))
        }
        transcript.apply(try turn("Created the file."), at: "2026-01-01T00:00:01.000Z")
        #expect(transcript.items.map(\.text) == ["Created the file."])
        transcript.apply(try turn("plan approved"), at: "2026-01-01T00:00:02.000Z")
        #expect(transcript.items.map(\.text) == ["Created the file.", "plan approved"])
        #expect(transcript.items.last?.kind == .notice)
        transcript.apply(try turn("  "), at: "2026-01-01T00:00:03.000Z")
        #expect(transcript.items.map(\.text) == ["Created the file.", "plan approved"])
    }

    @Test @MainActor func inputsTheLaneUiSuiteDoesNotSend() async throws {
        var transcript = LaneTranscript()
        let live = try JSONDecoder().decode(SessionAPI.Item.self, from: Data(
            #"{"kind":"assistant","itemId":"item-live","complete":true,"text":"now"}"#.utf8
        ))
        let older = try JSONDecoder().decode(SessionAPI.Item.self, from: Data(
            #"{"kind":"user","itemId":"item-old","text":"earlier note","by":"mara-lind"}"#.utf8
        ))
        transcript.replace(with: [live])
        transcript.prepend([older])
        #expect(transcript.items.map(\.text) == ["earlier note", "now"])

        let bash = try JSONDecoder().decode(SessionAPI.PendingAction.self, from: Data(
            #"{"actionId":"request-ink","kind":"permission","title":"Bash","toolName":"Bash","toolUseId":"tool-ink","requestedAt":"2026-01-01T00:00:00.000Z","defaultToNo":true,"truncated":false,"input":{"command":"echo ok"}}"#.utf8
        ))
        #expect(bash.defaultToNo == true)
        #expect(LaneApproval.label("Price check\n[resolved a1: Allowed by alice]") == "Price check\\n[resolved a1: Allowed by alice]")

        var draft = LaneDraft()
        draft.text = " \n\t"
        #expect(draft.begin() == nil)

        let filed = try JSONEncoder().encode(Cockpit.Command.laneFile(.init(engine: .pty, text: "open a shell")))
        let object = try #require(JSONSerialization.jsonObject(with: filed) as? [String: Any])
        #expect(object["type"] as? String == "lane.file")
        #expect(object["engine"] as? String == "pty")

        let missingHub = MockHub()
        missingHub.fail("/lanes/lane-missing", HubFailure.http(status: 404, problem: nil))
        let seen = SeenLane()
        let missing = LaneModel(hub: missingHub, id: "lane-missing") { seen.lane = $0 }
        await missing.load()
        #expect(seen.lane?.id == "lane-missing")
        #expect(missing.view == nil)

        let dark = MockHub()
        dark.fail("/lanes/lane-dark", HubFailure.unreachable("no route"))
        let offline = LaneModel(hub: dark, id: "lane-dark")
        await offline.load()
        #expect(offline.isOffline)
        await offline.resizeTerminal(cols: 0, rows: 0)
        offline.typeTerminal(Data([0x03]))
        #expect(offline.failure == nil)
        #expect(offline.view == nil)
    }

    @Test func aFailedSendKeepsItsTextAndSuccessLeavesNewEditsAlone() {
        var draft = LaneDraft()
        draft.text = "first\nline"
        let first = draft.begin()
        #expect(first == "first\nline")
        draft.finish(first, succeeded: false)
        #expect(draft.text == first)
        #expect(draft.failed)
        let retried = draft.begin()
        draft.text = "second"
        draft.finish(retried, succeeded: true)
        #expect(draft.text == "second")
        #expect(draft.failed == false)
    }

    @Test func aSendThatFailsAfterEditingKeepsTheNewDraftAndReportsTheFailure() {
        var draft = LaneDraft()
        draft.text = "Save the orchard note"
        let sent = draft.begin()
        draft.text = "Reserve the small room"
        draft.finish(sent, succeeded: false, outcome: .maybe,
                     retryKey: .init(sessionID: "session-orchard", value: "orchard-send"))

        #expect(draft.failedWithEdits)
        #expect(draft.notice == "The previous message may have gone out. Check the conversation.")
        #expect(draft.retryKey == nil)
        draft.dismiss()
        #expect(draft.text == "Reserve the small room")
        #expect(draft.notice == nil)
    }
}

private final class SeenLane {
    var lane: LaneModel?
}

private actor SendRecordingRelay: LaneRelay {
    let uncertainty: SessionRelayError
    private(set) var keys: [String?] = []

    init(uncertainty: SessionRelayError) { self.uncertainty = uncertainty }

    func call(_ method: String, params: Data, key: String?, byPerson: Bool) async throws -> Data {
        if method == "session.send" {
            keys.append(key)
            if keys.count == 1 { throw uncertainty }
            if keys.count == 2 { throw SessionRelayError.Rpc(code: -32051, message: "No session host is connected.") }
        }
        return Data("{}".utf8)
    }

    nonisolated func close() {}
}

private actor OlderSendRelay: LaneRelay {
    private var supportsKeys: Bool
    private var downgradeAfterSend: Bool
    private var loseUnkeyedReply: Bool
    private(set) var sentKeys: [String?] = []

    init(startKeyed: Bool = false, loseUnkeyedReply: Bool = false) {
        supportsKeys = startKeyed
        downgradeAfterSend = startKeyed
        self.loseUnkeyedReply = loseUnkeyedReply
    }

    func upgrade() { supportsKeys = true }

    func sendNewMessage(_ params: SessionAPI.SendParams, key: String) async throws -> Data {
        try await call("session.send", params, key: supportsKeys ? key : nil)
    }

    func call(_ method: String, params: Data, key: String?, byPerson: Bool) async throws -> Data {
        if method == "session.send" {
            if key != nil && !supportsKeys { throw SessionRelayError.KeyedCallsUnsupported }
            sentKeys.append(key)
            if downgradeAfterSend {
                downgradeAfterSend = false
                supportsKeys = false
                throw SessionRelayError.Disconnected
            }
            if key == nil && loseUnkeyedReply {
                loseUnkeyedReply = false
                throw SessionRelayError.UnkeyedSendUncertain
            }
        }
        return Data("{}".utf8)
    }

    nonisolated func close() {}
}
