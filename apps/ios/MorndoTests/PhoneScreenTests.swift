import Foundation
import SwiftUI
import Testing
import UIKit
@testable import Morndo

private final class PhoneTestBundle: NSObject {}

@MainActor struct PhoneScreenTests {
    @Test func anApprovalWrapsAnUnbrokenCommandWithinThePhoneWidth() {
        let command = "workshop --source=" + String(repeating: "folder", count: 40) + " --check"
        let view = PhoneDecisionCode(words: command, language: "sh")
        let host = UIHostingController(rootView: view)
        let fitting = host.sizeThatFits(in: CGSize(width: 300, height: 1000))
        #expect(fitting.width <= 300)
        #expect(fitting.height > 100)
    }

    @Test func officeHeaderStaysOnThe24HourClock() throws {
        let office = try #require(TimeZone(identifier: "Europe/Berlin"))
        let device = try #require(TimeZone(identifier: "America/New_York"))
        let american = Date.FormatStyle(locale: Locale(identifier: "en_US"), timeZone: device)
            .hour(.twoDigits(amPM: .wide)).minute()
        let midnight = try #require(Cockpit.Timestamp("2026-12-29T23:00:00Z").date)
        let afternoon = try #require(Cockpit.Timestamp("2026-12-30T15:41:00Z").date)
        #expect(afternoon.formatted(american).contains("AM"))
        #expect(PhonePage.stamp(midnight, zone: office) == "30 Dec, 00:00")
        #expect(PhonePage.stamp(afternoon, zone: office) == "30 Dec, 16:41")
        #expect(Clock.localTime(afternoon, zone: device) == "10:41")
        var calendar = Calendar(identifier: .gregorian)
        calendar.locale = Locale(identifier: "en_US")
        calendar.timeZone = office
        #expect(Clock.stepWhen(afternoon, now: midnight, calendar: calendar) == "16:41")
    }

    @Test func tabWordsFitFourAcrossAtTheLargestSetting() {
        Fonts.register()
        // Outer margins, capsule padding, then the three gaps between four buttons.
        let width: CGFloat = (375 - 32 - 10 - 6) / 4
        let words = PhoneTabs.Tab.allCases.map(\.rawValue)
        #expect(words == ["Brief", "Manager", "Agents", "Usage"])
        for word in words {
            for selected in [true, false] {
                let label = PhoneTabWord(word: word, selected: selected).dynamicTypeSize(.accessibility5)
                let host = UIHostingController(rootView: label)
                let natural = host.sizeThatFits(in: CGSize(width: 500, height: 500))
                #expect(natural.width <= width, "\(word) needs \(natural.width) points")
                let narrow = host.sizeThatFits(in: CGSize(width: width, height: 500))
                #expect(narrow.height == natural.height)
            }
        }
    }

    @Test func briefAndDecisionUseTheOfficeDay() throws {
        let berlin = try #require(TimeZone(identifier: "Europe/Berlin"))
        let york = try #require(TimeZone(identifier: "America/New_York"))
        var brief = try JSONDecoder().decode(Cockpit.BriefView.self, from: PhoneHubFixtures.brief())
        brief.at = "2026-12-29T23:01:00Z"
        brief.nextBriefAt = "2026-12-30T09:00:00-05:00"
        let now = try #require(brief.at.date)
        #expect(PhoneBriefMasthead(brief, zone: berlin).nextBriefLine?.contains("15:00") == true)
        #expect(PhoneBriefMasthead(brief, zone: york).nextBriefLine?.contains("09:00") == true)
        #expect(Clock.dayMonthYear(brief.at, zone: berlin) == "30 Dec 2026")
        #expect(Clock.longDay(brief.at, zone: york) == "Tuesday 29 December")
        let rows = PhoneBriefRows(decisions: [], overnight: [overnight("ink", text: "Sorted.", time: brief.at.rawValue)], zone: berlin)
        #expect(rows.overnight.first?.time == "00:01")
        let due: Cockpit.Timestamp = "2026-12-29T23:45:00+00:00"
        #expect(PhoneDue(due: due, now: now, zone: berlin).words == "Due today, 00:45")
        #expect(PhoneDue(due: due, now: now, zone: york).words == "Due today, 18:45")
    }

    @Test func suggestedFitsBesideAShortOptionAtPhoneWidth() {
        func height(_ suffix: String) -> CGFloat {
            let source = """
                | Factor | Keep | Trial\(suffix) |
                | --- | --- | --- |
                | Setup | Cards | Slips |
                """
            let table = PhoneDecisionMarkdown(source: source).dynamicTypeSize(.large)
            return UIHostingController(rootView: table).sizeThatFits(in: CGSize(width: 343, height: 500)).height
        }
        #expect(height(" · recommended") == height(""))
    }

    @Test func agentTimesUseEqualDigitsAndANaturalColon() {
        func width(_ words: String) -> CGFloat {
            let stamp = PhoneAgentStamp(time: words).dynamicTypeSize(.large)
            return UIHostingController(rootView: stamp).sizeThatFits(in: CGSize(width: 200, height: 100)).width
        }
        #expect(abs(width("11:11") - width("00:00")) < 1)
        let digits = Text("09018").phoneSans(13).monospacedDigit().dynamicTypeSize(.large)
        let host = UIHostingController(rootView: digits)
        let fiveDigits = host.sizeThatFits(in: CGSize(width: 200, height: 100)).width
        #expect(width("09:18") < fiveDigits - 1)
    }

    @Test func aFiledBriefShowsEveryComparisonCellWithoutMarkdownSource() throws {
        struct FiledWords: Decodable {
            struct Section: Decodable { let title: String; let text: String }
            let context: String
            let sections: [Section]
        }
        let url = try #require(Bundle(for: PhoneTestBundle.self).url(forResource: "filed-markdown", withExtension: "json"))
        let filed = try JSONDecoder().decode(FiledWords.self, from: Data(contentsOf: url))
        let document = ([filed.context] + filed.sections.map(\.text)).map { PhoneDecisionMarkdown(source: $0) }
        let expected = [
            "Factor", "Setup", "Coverage", "Stock", "Reversal", "Keep the cards", "Trial new labels",
            "Print a full set", "Suggested", "Keep existing slips", "Print a sample sheet",
            "Print six sheets", "Two drawers", "One trial shelf", "Every cabinet", "Paper cards",
            "Matte | removable", "Glossy labels", "No work to undo", "Peel off samples", "Replace the full run",
            "Alternative:", "The next workshop starts on 2026-12-31.", "Note:",
        ]
        let text = document.map(\.plainText).joined(separator: "\n")
        for cell in expected { #expect(text.contains(cell)) }
        let withoutLiteralPipe = text.replacingOccurrences(of: "Matte | removable", with: "")
        for source in ["|", "---", "**", "- ", "· recommended"] { #expect(!withoutLiteralPipe.contains(source)) }
        let comparison = try #require(filed.sections.first { $0.title == "Options compared" })
        let host = UIHostingController(rootView: PhoneDecisionMarkdown(source: comparison.text).dynamicTypeSize(.xxxLarge))
        #expect(host.sizeThatFits(in: CGSize(width: 350, height: 2000)).width <= 350)
    }

    @Test func markdownRecognizesNestedListsQuotesAndLiteralCode() {
        let note = PhoneDecisionMarkdown(source: """
            ## Plan

            - **Label** everything
              - Add a spare tag
            1. Check the lid
               2. Check the latch

            > Use the quiet room.

            ---

            ```text
            | literal | code |
            ```
            """)
        #expect(note.blocks == [
            .heading(2, "Plan"),
            .list([
                .init(marker: "•", text: "**Label** everything", depth: 0),
                .init(marker: "•", text: "Add a spare tag", depth: 1),
                .init(marker: "1.", text: "Check the lid", depth: 0),
                .init(marker: "2.", text: "Check the latch", depth: 1),
            ]),
            .quote("Use the quiet room."), .rule, .code(language: "text", text: "| literal | code |"),
        ])
    }
    @Test func briefRowsKeepTheHubsOrderAndWords() throws {
        let first = decision("second-id", title: "Send the draft", context: "The draft is ready.")
        let second = decision("first-id", title: "Keep the old label", context: "The new label is unclear.")
        let late = overnight("newer", text: "Filed the draft.", time: "2026-12-30T06:05:00+01:00")
        let early = overnight("older", text: "Sorted the notes.", time: "2026-12-30T01:40:00+01:00")
        let zone = try #require(TimeZone(identifier: "Europe/Berlin"))
        let rows = PhoneBriefRows(decisions: [first, second], overnight: [late, early], zone: zone)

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

    @Test func aComparisonShowsFiguresOnItsTextAndPictureSides() {
        let before = Cockpit.DecisionFigure(note: "Last 14 days", value: "52 of 100 leave")
        let after = Cockpit.DecisionFigure(note: "Estimate, small test", value: "About 38 leave")
        func height(today: Cockpit.DecisionFigure?, after: Cockpit.DecisionFigure?) -> CGFloat {
            let pair = Cockpit.DecisionBlockComparison(
                after: .picture(.init(id: "sample", alt: "An outline", caption: "Price page",
                                      figure: after, height: 100, width: 200)),
                today: .text(.init(figure: today, text: "The form asks first."))
            )
            let content = PhoneDecisionBlock(.comparison(pair))
                .content(hub: OfflineHub(), decision: "sample", includeTitle: true)
            return UIHostingController(rootView: content.dynamicTypeSize(.xxxLarge))
                .sizeThatFits(in: CGSize(width: 350, height: 1500)).height
        }

        let both = height(today: before, after: after)
        #expect(both > height(today: nil, after: after) + 35)
        #expect(both > height(today: before, after: nil) + 35)
    }

    @Test func aLoneOpenBriefButtonIsCompactUntilTheLargestSizes() {
        let card = CGSize(width: 330, height: 100)
        let label = PhoneOpenBriefLabel()
        let regular = UIHostingController(rootView: label.dynamicTypeSize(.large)).sizeThatFits(in: card)
        let largest = UIHostingController(rootView: label.dynamicTypeSize(.xxxLarge)).sizeThatFits(in: card)

        #expect(regular.width >= 44 && regular.width < card.width / 2)
        #expect(regular.height >= 44)
        #expect(largest.width == card.width)
    }

    @Test func answerBarChoosesAtTheLargestRequestedTextSize() {
        #expect(PhoneAnswerLayout.arrangement(width: 350, labels: ["No", "Yes"], size: .xxxLarge) == .row)
        #expect(PhoneAnswerLayout.arrangement(width: 350, labels: [
            "Ask the workshop to run another full trial", "Send the version with the revised opening"
        ], size: .xxxLarge) == .stack)
    }

    @Test func threeShortAnswersLeaveAtMostTenPointsBelowTheList() {
        let screen = CGSize(width: 402, height: 874)
        let panel = answerPanel(["Not now", "Test longer", "Show the price"])
        let visible = UIHostingController(rootView: panel.dynamicTypeSize(.large))
            .sizeThatFits(in: CGSize(width: screen.width - 32, height: screen.height))
        let reserved = UIHostingController(rootView: PhoneAnswerBarViewport(screenHeight: screen.height) {
            panel
        }.dynamicTypeSize(.large)).sizeThatFits(in: screen)

        // The list and the bottom-aligned panel share a stack with zero spacing.
        // The visible panel ends at the safe area, with just the top inset
        // separating it from the list.
        let gap = reserved.height - visible.height
        #expect(abs(gap - 5) < 0.5)
    }

    @Test func tenLongAnswersFitInAScrollableViewportAtXXXLarge() {
        let screen = CGSize(width: 402, height: 875)
        let labels = (1...10).map { "Send proposal \($0) to the workshop after reviewing every change" }
        let panel = answerPanel(labels)
        let natural = UIHostingController(rootView: panel.dynamicTypeSize(.xxxLarge))
            .sizeThatFits(in: CGSize(width: screen.width - 32, height: 2000))
        let reserved = UIHostingController(rootView: PhoneAnswerBarViewport(screenHeight: screen.height) {
            panel
        }.dynamicTypeSize(.xxxLarge)).sizeThatFits(in: screen)
        let cap = screen.height * 0.6

        #expect(natural.height > cap)
        #expect(reserved.height >= cap - 1 && reserved.height <= cap)
    }

    @Test func theBriefJumpLeavesTwelvePointsBelowTheTopLine() {
        let cardTop: CGFloat = 540
        for lineHeight: CGFloat in [46, 64] {
            let lineBottom = 62 + lineHeight
            let offset = PhoneBriefJump.offset(cardTop: cardTop, lineBottom: lineBottom, viewportTop: 0)
            #expect(cardTop - offset - lineBottom == 12)
        }
        let insetOffset = PhoneBriefJump.offset(cardTop: cardTop, lineBottom: 108, viewportTop: 62)
        #expect(62 + cardTop - insetOffset - 108 == 12)
    }

    private func answerPanel(_ labels: [String]) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            Text("If you do not answer by 18:00, nothing changes.")
                .phoneSans(14).phoneWrap().padding(.horizontal, 10)
            PhoneAnswerLayout {
                ForEach(labels, id: \.self) { label in
                    PhonePill(title: label, fullWidth: true)
                }
            }
        }
        .padding(.top, 11)
        .padding([.horizontal, .bottom], 10)
    }

    @Test(arguments: [DynamicTypeSize.large, .xxxLarge])
    func aSuggestionKeepsItsFullHeightWhenSpaceIsTight(size: DynamicTypeSize) {
        let view = PhoneSuggestion(
            words: "Show the price tonight. We can take it back in one minute.",
            guardrail: "If fewer people sign up for three days, bring the old page back."
        ).dynamicTypeSize(size)
        let host = UIHostingController(rootView: view)
        let width: CGFloat = 334
        let full = host.sizeThatFits(in: CGSize(width: width, height: 1500))
        let tight = host.sizeThatFits(in: CGSize(width: width, height: 75))
        #expect(full.height > 100)
        #expect(tight.height == full.height)
    }

    @Test func theTitleBalancesWithoutGainingALine() {
        let width = BalancedLines.balancedWidth(370) { width in
            width < 310 ? 120 : 80
        }
        #expect(width >= 310 && width < 310.25)
    }

    @Test func theDecisionDueLineSeparatesItsMinutes() {
        #expect(PhoneDue.line("Due today, 18:00", compact: true, minutes: 3) == "Today · 3 min")
        #expect(PhoneDue.line("Due tomorrow", compact: false, minutes: nil) == "Due tomorrow")
    }

    @Test func hubDeadlinesUseTheEpochAndCompareInstants() throws {
        let brief = try JSONDecoder().decode(Cockpit.BriefView.self, from: PhoneHubFixtures.brief())
        let row = try #require(brief.decisions.first)
        let now = try #require(Cockpit.Timestamp("2026-12-30T12:00:00Z").date)
        let absent = PhoneDue(due: row.dueAt, now: now, minutes: row.minutes, zone: .gmt)
        #expect(absent.words == "No deadline")
        #expect(!absent.showsWarning)
        let past = PhoneDue(due: "2026-12-30T09:00:00Z", now: now, zone: .gmt)
        #expect(past.words == "Overdue")
        #expect(past.showsWarning)
        let future = PhoneDue(due: "2026-12-30T18:00:00Z", now: now, zone: .gmt)
        #expect(future.words == "Due today, 18:00")
    }

    @Test func theHubBlankMastheadUsesTheBriefDayInThePhoneZone() throws {
        var brief = try JSONDecoder().decode(Cockpit.BriefView.self, from: PhoneHubFixtures.brief())
        let zone = try #require(TimeZone(secondsFromGMT: -4 * 3600))
        let blank = PhoneBriefMasthead(brief, zone: zone)
        #expect(blank.title == "The Tuesday Brief")
        #expect(blank.article == "The")
        #expect(blank.name == "Tuesday Brief")
        #expect(blank.nextBriefLine == nil)

        brief.title = "Morning notes"
        brief.nextBriefAt = "2026-12-30T00:50:00Z"
        brief.cadence = "Every morning"
        let named = PhoneBriefMasthead(brief, zone: zone)
        #expect(named.article == nil)
        #expect(named.nextBriefLine == nil)
        brief.nextBriefAt = "2026-12-30T05:30:00Z"
        #expect(PhoneBriefMasthead(brief, zone: zone).nextBriefLine == "Next brief at 01:30. Every morning")
    }

    @Test func linksInFiledMarkdownKeepTheirWordsAndOnlyHTTPSIsTappable() {
        let text = DecisionLinks.attributed("""
            [Plain](http://workshop.example/notes) [Tool](workshop://open/item)
            [App](morndo://open/item) [Script](javascript:alert) [Good](https://workshop.example/notes)
            """)
        #expect(String(text.characters).split(whereSeparator: \.isWhitespace) == ["Plain", "Tool", "App", "Script", "Good"])
        #expect(text.runs.compactMap(\.link).map(\.absoluteString) == ["https://workshop.example/notes"])
    }

    @Test func theHeroClipsTheRightAndBottomEdges() {
        let crop = PhoneArtworkCrop.frame(image: CGSize(width: 960, height: 600),
                                          viewport: CGSize(width: 402, height: 396))
        #expect(abs(crop.maxX - 416) < 0.01)
        #expect(crop.minY == -4)
        #expect(abs(crop.maxY - 406) < 0.01)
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
