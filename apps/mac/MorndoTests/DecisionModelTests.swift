import AppKit
import SwiftUI
import Testing
@testable import Morndo

@MainActor struct DecisionModelTests {
    @Test func aWiderColumnOnlyDecodesAgainPastTenPercent() {
        #expect(!DecisionPictureLoad.needsDecode(previous: 320, requested: 352))
        #expect(DecisionPictureLoad.needsDecode(previous: 320, requested: 353))
        #expect(!DecisionPictureLoad.needsDecode(previous: 700, requested: 320))
    }

    @Test func growingUsesTheOriginalPictureWithoutAnotherRead() async throws {
        let bitmap = try #require(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 700, pixelsHigh: 350,
            bitsPerSample: 8, samplesPerPixel: 3, hasAlpha: false, isPlanar: false, colorSpaceName: .deviceRGB,
            bytesPerRow: 0, bitsPerPixel: 0))
        let hub = MockHub.gtm()
        let path = "/decisions/d1/pictures/sample"
        hub.bytes(path, try #require(bitmap.representation(using: .png, properties: [:])))
        let model = DecisionPictureLoad()
        await model.load(hub: hub, path: path, width: 700, height: 350, pixels: 320)
        #expect(model.image?.width == 320)
        await model.grow(width: 700, height: 350, pixels: 352)
        #expect(model.image?.width == 320)
        await model.grow(width: 700, height: 350, pixels: 700)
        #expect(model.image?.width == 700)
        #expect(hub.reads == [path])
    }

    @Test(arguments: [CGSize(width: 900, height: 760), CGSize(width: 1360, height: 860)])
    func largePicturesUseTheParentWindow(window: CGSize) {
        let chrome = CGSize(width: 48, height: 120)
        func size(_ w: Int, _ h: Int) -> CGSize {
            DecisionPicture.sheetSize(width: w, height: h, window: window, chrome: chrome)
        }
        #expect(size(80, 60) == CGSize(width: 480, height: 320))
        #expect(size(600, 400) == CGSize(width: 648, height: 520))
        // The narrow window limits the width. The wider one limits the height.
        let wide = window.width == 900 ? CGSize(width: 820, height: 558) : CGSize(width: 1213, height: 780)
        #expect(size(3000, 1700) == wide)
        let tall = size(1200, 4000)
        #expect(tall.height == window.height - 80)
        #expect(tall.width == 480)
    }

    @Test(arguments: ["markdown", "screen", "future", "missing"])
    func onlyExplicitMarkdownInterpretsTheQuestion(kind: String) async throws {
        let prompt = "rm -rf **/build/** ./__pycache__\n`echo dry` \\*\n# Check the path"
        let hub = MockHub.gtm()
        hub.reply(Path.decision("d1"), fixture: "decision-d1") {
            $0["context"] = prompt
            $0["contextKind"] = kind == "missing" ? nil : kind
            $0["sections"] = kind == "markdown" ? nil : []
        }
        let model = DecisionModel(hub: hub, id: "d1")
        await model.load()
        let view = try #require(model.view)
        #expect(view.context == prompt)
        #expect(DecisionContext(view) == (kind == "markdown" ? .markdown(prompt) : .screen(prompt)))
    }

    @Test(arguments: [700, 320])
    func picturesReserveTheirHeightBeforeLoading(width: Int) {
        let w = CGFloat(width)
        let size = DecisionPicture.size(width: 1400, height: 700, column: w)
        #expect(size == CGSize(width: w, height: w / 2))
        #expect(DecisionPicture.size(width: 70, height: 30, column: w).width == 70)
        #expect(DecisionPicture.size(width: 500, height: 1000, column: w).height == 420)
        #expect(DecisionPicture.size(width: 8193, height: 1, column: w) == .zero)
        #expect(DecisionPicture.size(width: 5000, height: 3400, column: w) == .zero)
        let hub = MockHub.gtm()
        let today = Cockpit.DecisionSidePicture(id: "first", alt: "Two controls", caption: "Two steps", height: 700, width: 1400)
        let after = Cockpit.DecisionSidePicture(id: "last", alt: "One control", caption: "One step", height: 700, width: 1400)
        let pair = Cockpit.DecisionBlockComparison(after: .picture(after), title: "Choice", today: .picture(today))
        let examples = DecisionExamples(blocks: [.comparison(pair)], hub: hub, decision: "d1")
        let host = NSHostingController(rootView: examples)
        #expect(host.sizeThatFits(in: CGSize(width: w, height: 2000)).width <= w)
        #expect(hub.reads.isEmpty)
    }

    @Test func picturesLoadOnlyInTheCaseAndCancelledVersionsCannotReappear() async throws {
        let hub = MockHub.gtm()
        hub.reply(Path.decision("d1"), fixture: "decision-d1") {
            $0["blocks"] = [["kind": "picture", "id": "sample", "caption": "First pass", "alt": "A dot", "width": 1, "height": 1]]
        }
        await QueueModel(hub: hub).load()
        #expect(!hub.reads.contains { $0.contains("/pictures/") })
        let page = DecisionModel(hub: hub, id: "d1")
        await page.load()
        #expect(page.examples.count == 1)
        #expect(!hub.reads.contains { $0.contains("/pictures/") })
        let path = "/decisions/d1/pictures/sample"
        let model = DecisionPictureLoad()
        #expect(!model.failed && model.image == nil)
        await model.load(hub: hub, path: path, width: 1, height: 1, pixels: 1)
        #expect(model.failed)
        let dot = try #require(Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="))
        hub.bytes(path, dot)
        await model.load(hub: hub, path: path, width: 1, height: 1, pixels: 1)
        #expect(!model.failed && model.image?.width == 1)
        model.open()
        #expect(model.large)
        model.close()
        #expect(!model.large)
        model.reset()
        hub.readDelay = .milliseconds(50)
        let task = Task { await model.load(hub: hub, path: path, width: 1, height: 1, pixels: 1) }
        while hub.reads.filter({ $0 == path }).count < 3 { await Task.yield() }
        task.cancel()
        await task.value
        #expect(!model.failed && model.image == nil)
        hub.bytes(path, dot.prefix(20))
        await model.load(hub: hub, path: path, width: 1, height: 1, pixels: 1)
        #expect(model.failed)
        hub.bytes(path, dot)
        await model.load(hub: hub, path: path, width: 2, height: 1, pixels: 1)
        #expect(model.failed)
    }

    @Test func theQueueListsWhatWaitsAndHowManyOpen() async {
        let hub = MockHub.gtm()
        let model = QueueModel(hub: hub)
        await model.load()
        #expect(model.items.map(\.id.rawValue) == ["d1", "d2", "d3", "d4"])
        #expect(model.openCount == 4)
        #expect(model.items[0].canDecide)
    }

    @Test func aDecisionPageHasItsFiveSectionsAndItsOwnApproveLabel() async {
        let hub = MockHub.gtm()
        hub.reply(Path.decision("d1"), fixture: "decision-d1") { $0["options"] = nil; $0["sections"] = nil; $0["blocks"] = nil }
        let model = DecisionModel(hub: hub, id: "d1")
        await model.load()
        #expect(model.title == "Move \u{20AC}1,200 a week from LinkedIn to Google Search")
        #expect(model.approveLabel == "Approve the shift")
        #expect(model.stateWord == "Open")
        #expect(model.sections == [.context, .numbers, .scenarios, .suggestion, .nextSteps])
        #expect(model.canDecide)
        #expect(model.actions == [.approve, .decline, .change])
        let labels = await DecisionModel.approvalLabels(for: ["d1"], hub: hub)
        #expect(labels["d1"] == model.approveLabel)
    }

    @Test func checkedNumbersComeRightAfterTheQuestionInAFiledCase() async {
        let hub = MockHub.gtm()
        hub.reply(Path.decision("d1"), fixture: "decision-d1") {
            $0["blocks"] = nil
            $0["numbers"] = [["label": "Trial size", "value": "27", "sub": "Checked by Aster Vale, Trial log", "money": NSNull()]]
            $0["sections"] = [["title": "Why now", "text": "Due **today**."],
                              ["title": "Options compared", "text": "Keep both."]]
        }
        let model = DecisionModel(hub: hub, id: "d1")
        await model.load()
        #expect(model.sections == [.context, .numbers, .filed(0), .filed(1), .scenarios, .suggestion, .nextSteps])
        #expect(model.view?.sections?.map(\.title) == ["Why now", "Options compared"])
    }

    @Test(arguments: [700, 320])
    func wideComparisonScrollsWithinItsColumn(width: Int) {
        let value = "The next batch takes two hours because each depot still checks every shipment by hand."
        let table = """
        | Factor | Keep | Extend · recommended | Replace |
        |---|---|---|---|
        | Waiting time | \(value) | \(value) | \(value) |
        | Internal effort | \(value) | \(value) | \(value) |
        """
        let columns = DecisionColumns(available: CGFloat(width), natural: [130, 650, 650, 650])
        #expect(columns.widths[0] <= CGFloat(width) / 4)
        #expect(columns.widths.dropFirst().allSatisfy { $0 >= 150 && $0 < 300 })
        #expect((columns.total > CGFloat(width)) == (width == 320))
        #expect(DecisionColumns(available: 700, natural: [60, 75, 80]).widths == [60, 75, 80])
        let host = NSHostingController(rootView: DecisionMarkdown(text: table))
        let limit = CGFloat(width)
        let fit = host.sizeThatFits(in: CGSize(width: limit, height: 1000))
        #expect(fit.width <= limit)
        #expect(fit.height.isFinite && fit.height > 100)
        #expect(fit.height < 1000)
    }

    @Test func decisionWordsKeepEmphasisAndPipesInsideCells() {
        let words = LaneMarkdown(source: "**$24**\n\n| Value | Other |\n|---|---|\n| X &#124; Y | Z |")
        #expect(words.plainText.contains("$24"))
        #expect(!words.plainText.contains("**"))
        #expect(words.plainText.contains("X | Y"))
        #expect(DecisionMarkdown.allows(URL(string: "https://sample.example/notes")!))
        #expect(!DecisionMarkdown.allows(URL(string: "http://sample.example/notes")!))
        #expect(!DecisionMarkdown.allows(URL(string: "file:///sample")!))
    }

    @Test func comparisonFiguresStayWithTheirSide() throws {
        let data = Data(#"""
        {"today":{"kind":"text","text":"Start","figure":{"value":"52 of 100 leave","note":"Last 14 days"}},
         "after":{"kind":"picture","id":"dot","caption":"Finish","alt":"One dot","width":1,"height":1,
                  "figure":{"value":"About 38 leave"}}}
        """#.utf8)
        let pair = try JSONDecoder().decode(Cockpit.DecisionBlockComparison.self, from: data)
        let today = try #require(pair.today.figure)
        #expect(today.value == "52 of 100 leave")
        #expect(today.note == "Last 14 days")
        #expect(today.label(for: "Today") == "Today, 52 of 100 leave, Last 14 days")
        let after = try #require(pair.after.figure)
        #expect(after.note == nil)
        #expect(after.label(for: "After") == "After, About 38 leave")
        let plain = Cockpit.DecisionSide.text(.init(text: "Start"))
        #expect(plain.figure == nil)
    }

    @Test func examplesKeepThePlaceOfEachUnknownPart() async {
        let hub = MockHub.gtm()
        hub.reply(Path.decision("d1"), fixture: "decision-d1") {
            $0["sections"] = [["title": "Reasons", "text": "Due."]]
            $0["blocks"] = [
                ["kind": "later"],
                ["kind": "example", "text": "**As written**"],
                ["kind": "comparison", "today": ["kind": "later"], "after": ["kind": "text", "text": "Soon"]],
                ["kind": "copy", "title": "Line", "text": "  Keep\tthis\n"],
            ] as [[String: Any]]
        }
        let model = DecisionModel(hub: hub, id: "d1")
        await model.load()
        #expect(model.sections.prefix(4).elementsEqual([.context, .numbers, .examples, .filed(0)]))
        #expect(model.examples.count == 4)
        guard case .unknown = model.examples.first else { Issue.record("Lost the first example"); return }
        guard case .comparison(let pair) = model.examples.dropFirst(2).first else { Issue.record("Missing pair"); return }
        #expect(DecisionExamples.side(pair.today) == .notice)
        #expect(DecisionExamples.side(.unknown("later")) == .notice)
        #expect(DecisionExamples.side(pair.after) == .words("Soon"))
        #expect(DecisionExamples.notice == "This part needs a newer version of Morndo.")
        let labels = await DecisionModel.approvalLabels(for: ["d1"], hub: hub)
        #expect(labels["d1"] == "")
        guard case .copy(let item) = model.examples.last else { Issue.record("Missing copy text"); return }
        #expect(item.text == "  Keep\tthis\n")
        #expect(item.title == "Line")
        #expect(DecisionExamples.sideBySide(width: 700))
        #expect(!DecisionExamples.sideBySide(width: 320))
    }

    @Test func onlyUnknownExamplesStillHaveASection() async {
        let hub = MockHub.gtm()
        hub.reply(Path.decision("d1"), fixture: "decision-d1") {
            $0["blocks"] = [["kind": "later"], ["kind": "another"]]
        }
        let model = DecisionModel(hub: hub, id: "d1")
        await model.load()
        #expect(model.examples.count == 2)
        #expect(model.sections.prefix(2).elementsEqual([.context, .examples]))
    }

    @Test func approveThenUndoThenDeclineThenUndo() async {
        let hub = MockHub.gtm()
        let model = DecisionModel(hub: hub, id: "d1")
        await model.load()
        hub.reply(Path.decision("d1"), "decision-d2-approved")  // any settled view stands in for the hub's reply
        await model.approve()
        #expect(hub.sent.last as NSDictionary? == ["type": "decision.approve", "decisionId": "d1"] as NSDictionary)
        #expect(model.stateWord == "Approved")
        #expect(model.actions == [.undo])
        hub.reply(Path.decision("d1"), "decision-d1")
        await model.undo()
        #expect(hub.sent.last?["type"] as? String == "decision.undo")
        #expect(model.stateWord == "Open")
        await model.decline()
        #expect(hub.sent.last?["type"] as? String == "decision.decline")
    }

    @Test func aReaderWhoMayNotDecideSeesWhoDoesAndNoButtons() async {
        let hub = MockHub()
        hub.reply(Path.decision("d1"), "decision-d1-reader")
        let model = DecisionModel(hub: hub, id: "d1")
        await model.load()
        #expect(!model.canDecide)
        #expect(model.actions.isEmpty)
        #expect(model.whoDecides == "Mara decides: over \u{20AC}500")
    }

    @Test func changeOpensTheChatOnTheDecisionsThread() async {
        let model = DecisionModel(hub: MockHub.gtm(), id: "d1")
        #expect(model.page.chatPlace.threadId == "decision:d1")
        #expect(model.page.chatPlace.page.kind == .decision)
        #expect(model.page.chatPlace.page.id == "d1")
    }

    @Test func aMissingDecisionSaysSo() async {
        let hub = MockHub()
        let model = DecisionModel(hub: hub, id: "zz")
        await model.load()
        #expect(model.view == nil)
        #expect(model.failure == "That decision is not there any more.")
    }

    @Test func theHubsBreadcrumbForADecisionNamesDecideFirst() async {
        let model = DecisionModel(hub: MockHub.gtm(), id: "d1")
        await model.load()
        #expect(model.breadcrumb == ["Decide", "Move \u{20AC}1,200 a week to Google Search"])
    }
}
