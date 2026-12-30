import Foundation
import SwiftUI
import Testing
import UIKit
@testable import Morndo

@MainActor struct PhoneScreenTests {
    @Test func briefRowsKeepTheHubsOrderAndWords() {
        let first = decision("second-id", title: "Send the draft", context: "The draft is ready.")
        let second = decision("first-id", title: "Keep the old label", context: "The new label is unclear.")
        let late = overnight("newer", text: "Filed the draft.", time: "2026-12-30T06:05:00+01:00")
        let early = overnight("older", text: "Sorted the notes.", time: "2026-12-30T01:40:00+01:00")
        let rows = PhoneBriefRows(decisions: [first, second], overnight: [late, early])

        #expect(rows.decisions.map(\.title) == ["Send the draft", "Keep the old label"])
        #expect(rows.decisions.map(\.context) == ["The draft is ready.", "The new label is unclear."])
        #expect(rows.overnight.map(\.number) == ["01", "02"])
        #expect(rows.overnight.map(\.text) == ["Filed the draft.", "Sorted the notes."])
        #expect(rows.overnight.map(\.time) == ["06:05", "01:40"])
    }

    @Test func eachKnownBlockSelectsItsPhoneView() {
        let picture = Cockpit.DecisionBlockPicture(id: "sample", alt: "An outline", caption: "Draft",
                                                   height: 100, width: 200)
        let pair = Cockpit.DecisionBlockComparison(after: .text(.init(text: "New line")),
                                                   today: .text(.init(text: "Old line")))
        let examples: [(Cockpit.DecisionBlock, PhoneDecisionBlock.Kind)] = [
            (.example(.init(text: "Example")), .example),
            (.copy(.init(text: "Exact words")), .copy),
            (.picture(picture), .picture),
            (.comparison(pair), .comparison),
        ]
        for (block, kind) in examples {
            let presentation = PhoneDecisionBlock(block)
            #expect(presentation.kind == kind)
            let content = presentation.content(hub: OfflineHub(), decision: "sample", includeTitle: true)
            let host = UIHostingController(rootView: content.dynamicTypeSize(.xxxLarge))
            let size = host.sizeThatFits(in: CGSize(width: 350, height: 1500))
            #expect(size.width <= 350)
            #expect(size.height > 0)
        }
    }

    @Test func unknownBlockKeepsItsTextThroughDecodingAndRendering() throws {
        let bytes = Data(#"{"kind":"future","text":"Keep this line as filed."}"#.utf8)
        let decoded = try JSONDecoder().decode(Cockpit.DecisionBlock.self, from: bytes)
        let roundTrip = try JSONDecoder().decode(Cockpit.DecisionBlock.self, from: JSONEncoder().encode(decoded))
        #expect(PhoneDecisionBlock(roundTrip).fallbackText == "Keep this line as filed.")
    }

    @Test func answerBarChoosesAtTheLargestRequestedTextSize() {
        #expect(PhoneAnswerLayout.arrangement(width: 350, labels: ["No", "Yes"], size: .xxxLarge) == .row)
        #expect(PhoneAnswerLayout.arrangement(width: 350, labels: [
            "Ask the workshop to run another full trial", "Send the version with the revised opening"
        ], size: .xxxLarge) == .stack)
    }

    private func decision(_ id: String, title: String, context: String) -> Cockpit.BriefDecision {
        .init(id: .init(id), canDecide: true, context: context, doneNote: "",
              dueAt: "2026-12-30T18:00:00+01:00", laneId: nil, minutes: 2, proposer: nil, rule: nil,
              state: .open, title: title, topicId: "workshop", topicName: "Workshop", whyYours: "")
    }

    private func overnight(_ id: String, text: String, time: String) -> Cockpit.OvernightAction {
        .init(id: .init(id), at: .init(time), laneId: nil, outcome: nil, rule: nil, text: text,
              topicId: "workshop", topicName: "Workshop", undoUntilAt: nil, undoable: false, undone: false)
    }
}
