import Foundation
import XCTest
@testable import Morndo

/// Every option of a decision is a button, a question under it leaves it open, and a sent answer can be taken back.
@MainActor
final class DecisionAnswerTests: XCTestCase {
    func testEachOptionIsOfferedTheRecommendedOneFirstAndSendsItself() async throws {
        let hub = MockHub()
        serve(on: hub)
        let decision = DecisionModel(hub: hub, id: "ny-cover")
        await decision.load()

        XCTAssertEqual(decision.options.map(\.label), ["Use blue", "Use green", "Print both"])
        XCTAssertEqual(decision.options.map(\.recommended), [true, false, false])
        XCTAssertEqual(decision.actions, [.change], "The options stand for Approve; the owner's own words stay possible.")

        await decision.choose(decision.options[1])
        let command = try XCTUnwrap(hub.sent.first)
        XCTAssertEqual(hub.sent.count, 1)
        XCTAssertEqual(command["type"] as? String, "decision.choose")
        XCTAssertEqual(command["decisionId"] as? String, "ny-cover")
        XCTAssertEqual(command["option"] as? String, "green")
    }

    func testAHubWithoutOptionsKeepsTheOneButton() async {
        let hub = MockHub()
        serve(on: hub) { $0["options"] = nil }
        let decision = DecisionModel(hub: hub, id: "ny-cover")
        await decision.load()
        XCTAssertTrue(decision.options.isEmpty)
        XCTAssertEqual(decision.actions, [.approve, .change])
    }

    func testAReaderWhoMayNotDecideSeesNoOptions() async {
        let hub = MockHub()
        serve(on: hub) { $0["canDecide"] = false }
        let decision = DecisionModel(hub: hub, id: "ny-cover")
        await decision.load()
        XCTAssertTrue(decision.options.isEmpty)
        XCTAssertTrue(decision.actions.isEmpty)
    }

    func testASentAnswerOffersUndoOnlyWhileTheHubAllowsIt() async throws {
        let hub = MockHub()
        serve(on: hub) { reply in
            reply["state"] = "answered"
            reply["canDecide"] = false
            reply["doneNote"] = "Sent: Use green"
            reply["canUndo"] = true
        }
        let decision = DecisionModel(hub: hub, id: "ny-cover")
        await decision.load()
        XCTAssertTrue(decision.options.isEmpty)
        XCTAssertEqual(decision.actions, [.undo])
        XCTAssertTrue(decision.showsBar)

        await decision.undo()
        XCTAssertEqual(hub.sent.first?["type"] as? String, "decision.undo")

        serve(on: hub) { reply in
            reply["state"] = "answered"
            reply["canDecide"] = false
            reply["canUndo"] = false
        }
        await decision.load()
        XCTAssertTrue(decision.actions.isEmpty)
        XCTAssertFalse(decision.showsBar)
    }

    func testAQuestionOpensAThreadAndTheNextOneContinuesIt() async throws {
        let hub = MockHub()
        serve(on: hub)
        hub.scriptGet(comments, ["page": page, "items": [] as [String]])
        let questions = DecisionQuestionsModel(hub: hub, id: "ny-cover", title: "Cover for print")
        await questions.load()
        XCTAssertTrue(questions.messages.isEmpty)
        XCTAssertFalse(questions.canSend)

        questions.draft = "  What does the green one cost?  "
        XCTAssertTrue(questions.canSend)
        hub.scriptCommands([result(thread("What does the green one cost?"))])
        await questions.send()

        let first = try XCTUnwrap(hub.sent.first)
        XCTAssertEqual(first["type"] as? String, "comment.create")
        XCTAssertEqual((first["page"] as? [String: Any])?["kind"] as? String, "decision")
        XCTAssertEqual((first["page"] as? [String: Any])?["id"] as? String, "ny-cover")
        XCTAssertEqual(first["text"] as? String, "What does the green one cost?")
        XCTAssertEqual(questions.draft, "")
        XCTAssertEqual(questions.messages.map(\.text), ["What does the green one cost?"])

        questions.draft = "And the blue one?"
        hub.scriptCommands([result(thread("What does the green one cost?", "And the blue one?"))])
        await questions.send()
        let second = try XCTUnwrap(hub.sent.last)
        XCTAssertEqual(second["type"] as? String, "comment.reply")
        XCTAssertEqual(second["commentId"] as? String, "c-cover")
        XCTAssertEqual(questions.messages.map(\.text), ["What does the green one cost?", "And the blue one?"])
    }

    func testAQuestionThatFailsKeepsItsWords() async {
        let hub = MockHub()
        serve(on: hub)
        hub.scriptGet(comments, ["page": page, "items": [] as [String]])
        let questions = DecisionQuestionsModel(hub: hub, id: "ny-cover", title: "Cover for print")
        await questions.load()
        questions.draft = "What does the green one cost?"
        hub.failCommands(HubFailure.http(status: 503, problem: nil))
        await questions.send()
        XCTAssertEqual(questions.draft, "What does the green one cost?")
        XCTAssertNotNil(questions.failure)
        XCTAssertTrue(questions.messages.isEmpty)
    }

    // MARK: Samples

    private let comments = "/comments?kind=decision&id=ny-cover"
    private let page: [String: Any] = ["kind": "decision", "id": "ny-cover"]

    private func serve(on hub: MockHub, change: (inout [String: Any]) -> Void = { _ in }) {
        hub.reply(Path.decision("ny-cover"), fixture: "decision-d1") { reply in
            reply["id"] = "ny-cover"
            reply["title"] = "Which colour should the sample cover use?"
            reply["topicId"] = "owner-asks"
            reply["state"] = "open"
            reply["canDecide"] = true
            reply["approveLabel"] = "Use blue"
            reply["doneNote"] = ""
            reply["canUndo"] = false
            reply["options"] = [
                ["key": "blue", "label": "Use blue", "recommended": true],
                ["key": "green", "label": "Use green", "recommended": false],
                ["key": "both", "label": "Print both", "recommended": false]
            ]
            change(&reply)
        }
    }

    private func thread(_ texts: String...) -> [String: Any] {
        var comment = Fixture.json("result-comment-create")["comment"] as! [String: Any]
        let sample = (comment["messages"] as! [[String: Any]])[0]
        comment["id"] = "c-cover"
        comment["page"] = page
        comment["target"] = ["kind": "item", "item": ["kind": "decision", "id": "ny-cover", "label": "Cover for print"]] as [String: Any]
        comment["messages"] = texts.enumerated().map { index, text in
            var message = sample
            message["id"] = "cm-\(index)"
            message["text"] = text
            return message
        }
        return comment
    }

    private func result(_ comment: [String: Any]) -> [String: Any] {
        var body = Fixture.json("result-comment-create")
        body["comment"] = comment
        return body
    }
}
