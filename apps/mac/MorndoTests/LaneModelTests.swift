import Foundation
import Testing
@testable import Morndo

struct LaneModelTests {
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
    }

    @Test func modelLabelsRenderControlCharactersVisibly() {
        #expect(LaneApproval.label("Preview\n\u{202e}abc\u{200b}") == "Preview\\n\\u{202E}abc\\u{200B}")
    }

    @Test func questionAnswersRequireEveryQuestionAndPreserveMultipleChoices() {
        let options = ["Mint", "Plum"].map { SessionAPI.QuestionOption(label: $0) }
        let question = SessionAPI.Question(multiSelect: true, options: options, question: "Which colors?")
        let second = SessionAPI.Question(question: "What title?")
        var draft = LaneQuestionDraft()
        draft.toggle(1, at: 0, multiple: true)
        draft.toggle(0, at: 0, multiple: true)
        #expect(draft.answers(for: [question, second]) == nil)
        draft.other[1] = "Sample"
        #expect(draft.answers(for: [question, second]) == [
            "Which colors?": .choices(["Mint", "Plum"]), "What title?": .text("Sample")
        ])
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
}
