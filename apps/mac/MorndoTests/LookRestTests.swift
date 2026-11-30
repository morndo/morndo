// Look round 07: the Manager's page, the Decide list, the decision page's proof and balanced titles. Made-up names and
// text only (the fixtures are the stand-in's own demo records).

import Foundation
import Testing
@testable import Morndo

/// A long conversation draws its newest turns, and earlier ones a batch at a time as the reader nears the top.
struct TimelineWindowTests {
    let ids = (1...100).map { "turn-\($0)" }

    @Test func itStartsWithTheNewestTurnsAndStaysWhereItStarts() {
        #expect(TimelineWindow.start(ids, first: nil) == 100 - TimelineWindow.initial, "the newest turns when the chat opens")
        #expect(TimelineWindow.start(ids, first: "turn-40") == 39, "where it started, as the conversation grows at its end")
        #expect(TimelineWindow.start(ids, first: "gone") == 100 - TimelineWindow.initial, "a turn no longer there: the newest again")
        #expect(TimelineWindow.start(Array(ids.prefix(10)), first: nil) == 0, "a short conversation: all of it")
    }

    @Test func nearTheTopItTakesInTheEarlierTurns() {
        #expect(TimelineWindow.grown(ids, from: 76) == "turn-\(76 - TimelineWindow.step + 1)")
        #expect(TimelineWindow.grown(ids, from: 10) == "turn-1", "never past the oldest")
        #expect(TimelineWindow.grown(ids, from: 0) == nil, "nothing earlier to draw")
        #expect(TimelineWindow.nearTop(offset: 40, visible: 600))
        #expect(!TimelineWindow.nearTop(offset: 900, visible: 600))
    }
}
