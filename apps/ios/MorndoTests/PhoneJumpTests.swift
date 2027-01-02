import Foundation
import Testing
@testable import Morndo

struct PhoneJumpTests {
    private func row(_ id: String, _ kind: String = "person", author: String = "reader") throws -> Cockpit.Message {
        try JSONDecoder().decode(Cockpit.Message.self, from: Data("""
        {"id":"\(id)","text":"Check the sample.","at":"2026-03-02T09:00:00Z","actions":[],"audience":{"kind":"owner"},
         "author":{"kind":"\(kind)","id":"\(author)","name":"Sample","shortName":"Sample"}}
        """.utf8))
    }

    @Test func walksOnlyThisReadersMessagesInTranscriptOrder() throws {
        var card = try row("card")
        card.decisionId = "choice"
        let rows = try [row("z"), row("a"), row("other", author: "guest"), card, row("tool", "agent")]
        let jumps = PhoneJumps(rows, me: "reader")
        #expect(jumps.previous(nil) == "a")
        #expect(jumps.previous("a") == "z")
        #expect(jumps.previous("z") == nil)
        #expect(PhoneJumps(rows, me: nil).previous(nil) == nil)
    }

    @Test func onlyAChangedAnswerAfterTheLatestQuestionReopensAtThatQuestion() throws {
        let question = try row("q")
        let answer = try row("r", "agent", author: "desk")
        let waiting = PhoneJumps([question], me: "reader")
        let answered = PhoneJumps([question, answer], me: "reader")
        #expect(answered.unread(since: nil) == nil)
        #expect(answered.unread(since: waiting.mark) == "q")
        #expect(answered.unread(since: answered.mark) == nil)
        var longer = answer
        longer.text += " It is ready."
        #expect(PhoneJumps([question, longer], me: "reader").unread(since: answered.mark) == "q")
        let sentAgain = PhoneJumps([question, answer, try row("next")], me: "reader")
        #expect(sentAgain.unread(since: waiting.mark) == nil)
    }

    @Test func aNoteOrAnotherReaderDoesNotCountAsAnAnswer() throws {
        let own = try row("ask")
        var activity = try row("record", "agent", author: "desk")
        activity.notes = try JSONDecoder().decode([Cockpit.ManagerChatNote].self, from: Data("""
        [{"id":"note","kind":"activity","sender":"Desk","at":"2026-03-02T09:00:00Z","text":"Read the draft."}]
        """.utf8))
        let seen = PhoneJumps([own], me: "reader").mark
        let rows = try [own, activity, row("other", author: "guest")]
        #expect(PhoneJumps(rows, me: "reader").unread(since: seen) == nil)
    }

    @Test(arguments: ["waiting", "failed", "uncertain"])
    func incompleteDeliveryDoesNotReplaceTheQuestion(_ state: String) throws {
        var send = try row("send")
        send.delivery = .init(at: nil, echoId: nil, reason: nil, state: state)
        let rows = try [row("question"), row("answer", "agent"), send]
        let jumps = PhoneJumps(rows, me: "reader")
        #expect(jumps.previous(nil) == "question")
        #expect(jumps.answer?.id == "answer")
    }
}
