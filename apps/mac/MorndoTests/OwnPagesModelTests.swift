import AppKit
import Foundation
import Testing
@testable import Morndo

@MainActor struct OwnPagesModelTests {
    @Test func pageLinksHaveTheirOwnPlacesAndKeepGeneralChat() {
        let page = Page.ownPage("sample-stock")
        #expect(LinkPlace.parse("page/sample-stock")?.page == page)
        #expect(LinkPlace.parse(url: URL(string: "morndo://dev/page/sample-stock")!) == .init(module: .dev, page: page))
        #expect(LinkPlace.parse("pages")?.page == .ownPages)
        #expect(LinkPlace.parse("page/" + String(repeating: "a", count: 64)) != nil)
        for text in ["page", "pages/sample-stock", "page/-stock", "page/Stock", "page/" + String(repeating: "a", count: 65)] {
            #expect(LinkPlace.parse(text) == nil)
        }
        #expect(page.chatPlace.threadId == "general")
        #expect(Page.ownPages.chatPlace.threadId == "general")
    }

    @Test func inlineMarkdownLetsTheAppHandleMorndoLinksAndKeepsWebLinks() {
        let page = URL(string: "morndo://page/sample-stock")!
        #expect(LaneMarkdown.allows(page))
        #expect(DecisionMarkdown.allows(page))
        #expect(LaneMarkdown.allows(URL(string: "http://stock.example.test")!))
        #expect(LaneMarkdown.allows(URL(string: "https://stock.example.test")!))
        #expect(LaneMarkdown.allows(URL(string: "morndo://unknown")!) == false)
        #expect(DecisionMarkdown.allows(URL(string: "javascript:void(0)")!) == false)
    }

    @Test func theFeedReplacesTheOpenPageWithoutNavigatingAndRefreshesTheList() async throws {
        let (model, hub) = app()
        put(hub, title: "First stock")
        await model.start()
        model.navigate(to: .ownPages)
        await model.loadCurrentPage()
        #expect(model.ownPages.list?.items.first?.title == "First stock")
        await model.open(place: .init(module: nil, page: .ownPage("sample-stock")))
        await model.loadCurrentPage()
        #expect(model.ownPages.detail?.title == "First stock")
        let detailReads = hub.reads.filter { $0 == "/pages/sample-stock" }.count
        let scroll = model.canGoBack
        await model.handle(.frame(try change("other-stock")))
        #expect(hub.reads.filter { $0 == "/pages/sample-stock" }.count == detailReads)

        put(hub, title: "Revised stock")
        await model.handle(.frame(try change("sample-stock")))
        #expect(model.page == .ownPage("sample-stock"))
        #expect(model.canGoBack == scroll)
        #expect(model.ownPages.detail?.title == "Revised stock")
        #expect(model.ownPages.list?.items.first?.title == "Revised stock")

        hub.fail("/pages/sample-stock", HubFailure.http(status: 404, problem: nil))
        await model.handle(.frame(try change("sample-stock")))
        #expect(model.page == .ownPage("sample-stock"))
        #expect(model.ownPages.detail == nil)
        #expect(model.ownPages.detailMessage == "This page is not there any more.")
    }

    @Test func theOldHubShowsItsOwnMessageWithoutRequestingPages() async {
        let (model, hub) = app(version: "1.23.7")
        await model.start()
        await model.open(place: .init(module: nil, page: .ownPages))
        await model.loadCurrentPage()
        #expect(model.ownPages.listMessage == "This hub has no pages yet.")
        #expect(model.linkNotice == nil)
        await model.open(place: .init(module: nil, page: .ownPage("sample-stock")))
        await model.loadCurrentPage()
        #expect(model.ownPages.detailMessage == "This hub has no pages yet.")
        #expect(hub.reads.contains { $0.hasPrefix("/pages") } == false)
    }

    @Test(arguments: [Page.ownPages, .ownPage("sample-stock")])
    func reconnectingToANewerHubReplacesTheOldHubNotice(_ page: Page) async {
        let (model, hub) = app(version: "1.23.7")
        await model.start()
        model.navigate(to: page)
        await model.loadCurrentPage()
        #expect(hub.reads.contains { $0.hasPrefix("/pages") } == false)

        await model.handle(.state(.reconnecting))
        hub.readDelay = .milliseconds(50)
        hub.reply("/workspace", fixture: "workspace") { $0["contractVersion"] = "1.24.0" }
        put(hub, title: "Revised stock")
        await model.handle(.state(.connected))
        #expect(model.page == page)
        if page == .ownPages {
            #expect(model.ownPages.listMessage == nil)
            #expect(model.ownPages.list?.items.first?.title == "Revised stock")
        } else {
            #expect(model.ownPages.detailMessage == nil)
            #expect(model.ownPages.detail?.title == "Revised stock")
        }
    }

    @Test func damagedHTMLClearsAnAlreadyOpenPageAndShowsTheHubsWords() async throws {
        let (model, hub) = app()
        put(hub, title: "Sample stock")
        await model.start()
        model.navigate(to: .ownPage("sample-stock"))
        await model.loadCurrentPage()
        #expect(model.ownPages.detail != nil)
        let problem = try JSONDecoder().decode(Cockpit.ApiError.self, from: Data("""
        {"type":"urn:morndo:cockpit:problem:badRequest","status":400,"title":"Bad request","code":"badRequest",
        "detail":"This page can't be read any more.","errors":[]}
        """.utf8))
        hub.fail("/pages/sample-stock", HubFailure.http(status: 400, problem: problem))
        await model.handle(.frame(try change("sample-stock")))
        #expect(model.ownPages.detail == nil)
        #expect(model.ownPages.detailMessage == "This page can't be read any more.")
    }

    @Test func aMissingPageOpensTheLocalMessageOnAHubThatHasPages() async {
        let (model, _) = app(version: "1.24.0")
        await model.start()
        await model.open(place: .init(module: nil, page: .ownPage("sample-stock")))
        await model.loadCurrentPage()
        #expect(model.page == .ownPage("sample-stock"))
        #expect(model.ownPages.detailMessage == "This page is not there any more.")
        #expect(model.linkNotice == nil)
    }

    @Test func thePaletteCanOpenPages() async {
        let (model, _) = app()
        await model.start()
        model.openPalette(query: "Pages")
        #expect(model.palette.visibleRows.contains { $0.id == "open-pages" && $0.title == "Pages" })
        await model.runPalette(row: "open-pages")
        #expect(model.page == .ownPages)
        #expect(model.paletteOpen == false)
    }

    @Test func theBylineUsesTheWorkspaceClockAndEnglishDateWords() throws {
        let zone = try #require(TimeZone(identifier: "Europe/Berlin"))
        let stamp = Cockpit.Timestamp("2026-11-16T23:30:00Z")
        #expect(OwnPageByline.words(by: "Sample Workshop", at: stamp, zone: zone) == "by Sample Workshop, updated 17 Nov 2026 at 00:30")
    }

    @Test func theListAndPageDoNotTakeTheCommentKey() async throws {
        let (model, _) = app()
        await model.start()
        let key = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0,
                                               windowNumber: 0, context: nil, characters: "c", charactersIgnoringModifiers: "c",
                                               isARepeat: false, keyCode: 8))
        for page in [Page.ownPages, .ownPage("sample-stock")] {
            model.navigate(to: page)
            #expect(model.canToggleComments == false)
            model.toggleComments()
            #expect(model.comments.on == false)
            #expect(CommentKeys.handle(key, model) == false)
        }
    }

    private func app(version: String = "1.24.0") -> (AppModel, MockHub) {
        let hub = MockHub.gtm()
        hub.reply("/workspace", fixture: "workspace") { $0["contractVersion"] = version }
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001"), hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        return (AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain), hub)
    }

    private func put(_ hub: MockHub, title: String) {
        let summary = ["slug": "sample-stock", "title": title, "by": "Sample Workshop", "updatedAt": "2026-11-16T05:30:00Z"]
        hub.scriptGet("/pages", ["items": [summary]])
        hub.scriptGet("/pages/sample-stock", summary.merging(["html": "<h1>\(title)</h1>"]) { _, new in new })
    }

    private func change(_ slug: String) throws -> Cockpit.FeedFrame {
        let json = #"{"type":"page.changed","slug":"\#(slug)","seq":1,"at":"2026-11-16T05:30:00Z"}"#
        return try JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(json.utf8))
    }
}
