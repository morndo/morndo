import AppKit
import Testing
@testable import Morndo

@MainActor
struct LaneQaTests {
    @Test func theNewLaneFieldAndTheComposerCanTakeTheKeyboard() {
        let field = NSTextView(frame: NSRect(x: 0, y: 0, width: 200, height: 40))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 200),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        let host = NSView(frame: window.contentRect(forFrameRect: window.frame))
        window.contentView = host
        host.addSubview(field)
        FirstResponder.claim(field)
        #expect(window.firstResponder === field)
    }

    @Test func aLongRequestWrapsInsideTheCard() {
        let editor = NSTextView(frame: NSRect(x: 0, y: 0, width: 180, height: 80))
        RequestText.configure(editor)
        editor.frame.size.width = 180
        let line = String(repeating: "path/to/notes/", count: 12) + "TAIL"
        RequestText.show(line, in: editor)
        guard let container = editor.textContainer, let layout = editor.layoutManager else {
            Issue.record("the request view has no layout")
            return
        }
        let width = container.containerSize.width
        #expect(editor.string.hasSuffix("TAIL"))
        #expect(container.widthTracksTextView == true)
        #expect(editor.isHorizontallyResizable == false)
        #expect(width > 40)
        #expect(width < 400)
        container.widthTracksTextView = false
        container.containerSize = NSSize(width: width, height: CGFloat.greatestFiniteMagnitude)
        layout.ensureLayout(for: container)
        let used = layout.usedRect(for: container)
        let lineHeight = layout.defaultLineHeight(for: editor.font!)
        #expect(used.height > lineHeight * 2)
    }

    @Test func anOpenCardDoesNotCoverTheEndBeingFollowed() {
        #expect(TimelineFollow.pinToEnd(followsEnd: true, userScrolling: false, contentChanged: false, uncovered: true))
        #expect(TimelineFollow.pinToEnd(followsEnd: true, userScrolling: false, contentChanged: true, uncovered: false))
        #expect(!TimelineFollow.pinToEnd(followsEnd: false, userScrolling: false, contentChanged: false, uncovered: true))
        #expect(!TimelineFollow.pinToEnd(followsEnd: true, userScrolling: true, contentChanged: true, uncovered: true))
        #expect(TimelineFollow.uncoveredByCard(contentChanged: false, previousVisible: 400, nextVisible: 280, remaining: 90))
        #expect(!TimelineFollow.uncoveredByCard(contentChanged: false, previousVisible: 400, nextVisible: 398, remaining: 90))
        #expect(!TimelineFollow.uncoveredByCard(contentChanged: true, previousVisible: 400, nextVisible: 280, remaining: 90))
        #expect(!TimelineFollow.uncoveredByCard(contentChanged: false, previousVisible: 400, nextVisible: 280, remaining: 8))
    }

    @Test func aResolutionLivesWithItsCard() {
        var transcript = LaneTranscript()
        transcript.recordOutcome("Answered by Lea.", marker: LaneTranscript.outcomeMarker)
        #expect(transcript.items.map(\.text) == ["Answered by Lea."])
        #expect(transcript.items.map(\.marker) == [LaneTranscript.outcomeMarker])
        transcript.recordOutcome("Request cancelled.", marker: LaneTranscript.outcomeMarker)
        #expect(transcript.items.map(\.marker) == [nil, LaneTranscript.outcomeMarker])
        let kept = transcript.items.map(\.text)
        transcript.replace(with: [])
        #expect(transcript.items.isEmpty)
        transcript.restoreOutcomes(kept, marker: LaneTranscript.outcomeMarker)
        #expect(transcript.items.map(\.text) == kept)
        #expect(transcript.items.last?.marker == LaneTranscript.outcomeMarker)
        #expect(transcript.items.dropLast().allSatisfy { $0.marker == nil })
    }
}
