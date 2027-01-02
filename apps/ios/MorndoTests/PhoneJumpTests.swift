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
}
