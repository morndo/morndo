// What the final hand walk found, as unit tests: the comment bar says "on" once; a deal's count stands inside its row,
// centred; words that come back keep the caret at their end; the model menu lists models even for a lane opened after
// its agent started (which is the only time the agent says them). Made-up names and text only.

import AppKit
import Foundation
import MorndoCore
import Testing
@testable import Morndo

@MainActor
struct CommentBarWordsTests {
    @Test func theBarSaysOnOnceWhereThePageHasNothingToCommentOn() {
        let comments = CommentModel(hub: MockHub())
        comments.source = CommentSource(page: .topic(.init(id: "partnerships")), name: "Empty", spots: [], recipients: [CommentAnchors.manager])
        let tip = CommentBar.tip(comments)
        #expect(!tip.contains("on on"), "“\(tip)” says on twice")
        #expect(tip == "Nothing to comment on this page")
    }
}

struct CommentPinInRowTests {
    @Test func aCountStandsInsideItsRowCentredOnIt() {
        let row = CGRect(x: 100, y: 300, width: 500, height: 48)
        let size = CGSize(width: 37, height: 20)
        let pin = CommentPin.place(inRow: row, size: size)
        #expect(row.contains(pin), "inside the row, not on its divider")
        #expect(pin.midY == row.midY, "vertically centred")
        #expect(pin.maxX <= row.maxX - CommentPin.rowInset + 0.001, "a little in from the row's end")
        #expect(pin.size == size)
    }
}

@MainActor
struct CaretAtEndTests {
    private func field(_ text: String) -> NSTextView {
        let view = NSTextView(frame: NSRect(x: 0, y: 0, width: 200, height: 40))
        view.string = text
        return view
    }

    @Test func wordsThatCameBackWhollySelectedGetTheCaretAtTheirEnd() {
        let view = field("Half a thought")
        view.setSelectedRange(NSRange(location: 0, length: 14))
        CaretAtEnd.settle(view)
        #expect(view.selectedRange() == NSRange(location: 14, length: 0))
    }

    @Test func aSelectionThePersonMadeIsLeftAlone() {
        let view = field("Half a thought")
        view.setSelectedRange(NSRange(location: 5, length: 1))
        CaretAtEnd.settle(view)
        #expect(view.selectedRange() == NSRange(location: 5, length: 1))
    }

    @Test func theLaneComposerShowsWordsPutBackWithTheCaretAtTheirEnd() {
        let editor = LaneEditor.Editor(frame: NSRect(x: 0, y: 0, width: 200, height: 40))
        LaneEditor.show("The message did not go out", in: editor)
        #expect(editor.string == "The message did not go out")
        #expect(editor.selectedRange() == NSRange(location: 26, length: 0), "caret at the end, nothing selected")
    }
}

@MainActor
struct ModelMenuTests {
    private func attachedLane() async throws -> LaneModel {
        let hub = MockHub(["/lanes/lane-orchard-call": "lane-session"])
        let lane = LaneModel(hub: hub, id: "lane-orchard-call")
        await lane.load()
        let receive = try #require(hub.laneReceiver)
        receive(.state(.connected))
        let snapshot = try JSONDecoder().decode(SessionAPI.SessionSnapshot.self, from: Data("""
        {"items":[],"pendingActions":[],"session":{"claude":{"model":"claude-example-1","permissionMode":"default"},"createdAt":"2026-01-01T00:00:00.000Z","cwd":"/example/orchard","engine":"claude","lastSeq":9,"pendingActions":0,"sessionId":"session-orchard","state":"idle","title":"Orchard notes"}}
        """.utf8))
        receive(.snapshot("session-orchard", snapshot))
        return lane
    }

    @Test func aLaneOpenedAfterItsAgentStartedStillOffersTheAgentsModels() async throws {
        let lane = try await attachedLane()
        defer { lane.close() }
        #expect(lane.models.isEmpty, "the agent said them at its start, before this app looked")
        #expect(lane.modelChoices.map(\.value) == ["default", "opus", "sonnet", "haiku"])
        #expect(lane.modelName == nil, "the model in use is none of the names offered, so the button keeps the engine's name")
    }

    @Test func whatTheAgentReportsReplacesTheStandardNames() async throws {
        let lane = try await attachedLane()
        defer { lane.close() }
        lane.apply(.claudeReady(.init(capabilities: [], models: [.init(displayName: "Quick", value: "quick"), .init(value: "deep")])), sessionId: "session-orchard")
        #expect(lane.modelChoices.map(\.value) == ["quick", "deep"])
    }

    @Test func choosingAModelNamesItOnTheButton() async throws {
        let lane = try await attachedLane()
        defer { lane.close() }
        lane.apply(.claudeSettings(.init(model: "sonnet")), sessionId: "session-orchard")
        #expect(lane.modelName == "sonnet")
        lane.apply(.claudeReady(.init(capabilities: [], models: [.init(displayName: "Sonnet", value: "sonnet")])), sessionId: "session-orchard")
        #expect(lane.modelName == "Sonnet", "by the name the agent gave it")
    }
}
