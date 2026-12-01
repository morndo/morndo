// Look round 09: Drafts. Its words come from the hub's records and the mock-up's ways of writing them; its commands are
// the contract's. Made-up names and text only (the fixtures are the stand-in's own demo records).

import Foundation
import Testing
@testable import Morndo

/// Drafts say whom and when and with which skill; the breadcrumb says how many wait; the feed keeps them fresh.
@MainActor struct DraftsTests {
    func hub() -> MockHub {
        let hub = MockHub.gtm()
        hub.reply("/drafts", "drafts")
        return hub
    }

    @Test func draftsSayWhomAndWhenAndWithWhichSkill() {
        let view = Fixture.decode(Cockpit.DraftsView.self, "drafts")
        #expect(DraftWords.crumb(view.count) == "4 waiting in your mail")
        #expect(DraftWords.written(view.items[0]) == "written 07:15 with /weekly-summary")
        #expect(DraftWords.written(view.items[1]) == "written 07:15")
        #expect(view.items.map(\.to) == ["To the team", "To the board", "To Fenwick Freight", "To a webinar guest"])
    }

    @Test func itsBreadcrumbSaysHowManyWait() async {
        let hub = hub()
        let options = LaunchOptions(hubURL: URL(string: "http://127.0.0.1:5001")!, hubURLDev: nil, viewer: nil, windowSize: nil, resetState: true)
        let model = AppModel(options: options, store: MemoryStore(), makeHub: { _ in hub }, display: .plain)
        await model.start()
        model.navigate(to: .drafts)
        await model.loadCurrentPage()
        #expect(model.breadcrumb == ["Drafts", "4 waiting in your mail"])
    }

    @Test nonisolated func theFeedKeepsDraftsFresh() {
        func frame(_ json: String) -> Cockpit.FeedFrame { try! JSONDecoder().decode(Cockpit.FeedFrame.self, from: Data(json.utf8)) }
        #expect(FeedRouter.affected(by: frame(#"{"type":"drafts.changed","seq":1,"at":"2026-11-16T07:50:11.704Z"}"#)).contains(.drafts))
        #expect(FeedRouter.Views.all.contains(.drafts))
    }
}
