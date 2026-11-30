// Look round 07: the Manager's page, the Decide list, the decision page's proof and balanced titles. Made-up names and
// text only (the fixtures are the stand-in's own demo records).

import Foundation
import Testing
@testable import Morndo

/// A development decision proves itself: its proof is a section of its own, from the decision's own data.
struct DecisionProofTests {
    @Test func aDecisionWithProofHasTheProofSectionAfterItsContext() {
        let view = Fixture.decode(Cockpit.DecisionView.self, "decision-dev-d1")
        #expect(view.proof?.items.map(\.label) == ["Tests", "Fresh review", "Run on staging", "Checks"])
        #expect(DecisionModel.sections(of: view) == [.context, .proof, .scenarios, .suggestion, .nextSteps])
        let numbers = Fixture.decode(Cockpit.DecisionView.self, "decision-d1")
        #expect(!DecisionModel.sections(of: numbers).contains(.proof), "a decision without proof has none: nothing is invented")
    }

    @Test func aReferenceAndAChangesSizeAreSetInTheMonospacedFace() {
        #expect(DecisionModel.proofPartIsCode("#412"))
        #expect(DecisionModel.proofPartIsCode("9 files, +312 \u{2212}87"))
        #expect(!DecisionModel.proofPartIsCode("No database change"))
        #expect(!DecisionModel.proofPartIsCode("Rollback tried on staging: 2 minutes"))
    }
}

/// A serif page title's lines balanced as CSS's `text-wrap: balance` sets them.
struct BalancedLinesTests {
    /// A made-up text of `length` points on lines of 44 points.
    func height(_ length: CGFloat) -> (CGFloat) -> CGFloat {
        { width in (length / width).rounded(.up) * 44 }
    }

    @Test func theNarrowestWidthThatKeepsTheNumberOfLines() {
        let two = BalancedLines.balancedWidth(760, height: height(900))
        #expect(abs(two - 450) <= 0.25, "two lines of about equal length (\(two))")
        let one = BalancedLines.balancedWidth(760, height: height(500))
        #expect(abs(one - 500) <= 0.25, "one line: its own length (\(one))")
        let three = BalancedLines.balancedWidth(760, height: height(1700))
        #expect(abs(three - 1700.0 / 3) <= 0.25, "three lines (\(three))")
        #expect(BalancedLines.balancedWidth(0, height: height(900)) == 0)
    }
}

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
