import Foundation
import Testing
@testable import Morndo

@MainActor struct ScheduledBriefTests {
    private let zone = TimeZone(identifier: "Europe/Berlin")!
    private let due = Cockpit.Timestamp("2026-03-29T13:00:00+02:00")

    private func view(_ state: Cockpit.WrittenBriefState? = .here,
                      filed: String? = "2026-03-29T12:53:00+02:00",
                      updated: String? = nil) -> Cockpit.BriefView {
        var view = Fixture.decode(Cockpit.BriefView.self, "brief")
        view.at = .init("2026-03-29T11:24:00Z")
        view.nextBriefAt = .init("2026-03-29T18:00:00+02:00")
        view.cadence = ""
        view.lede = "1 question waits for you."
        view.written = state.map {
            .init(blocks: [.init(heading: "Next", markdown: "- Check the sample.")], dueAt: due,
                  filedAt: filed.map { .init($0) }, lede: "The sample is ready.", slot: "2026-03-29T13:00",
                  state: $0, updatedAt: updated.map { .init($0) })
        }
        return view
    }

    @Test("a written result comes before the live counts at a narrow width")
    func result() {
        let home = ScheduledBriefWords.home(view(), zone: zone)
        #expect(home.lede == "The sample is ready.")
        #expect(home.live == "1 question waits for you.")
        #expect(home.line == "13:00 brief")
        #expect(home.next == "Next brief at 18:00")
        #expect(home.blocks.map(\.heading) == ["Next"])
        #expect(BriefPage.isNarrow(700))
    }

    @Test("late and updated times belong to the same edition")
    func metadata() {
        #expect(ScheduledBriefWords.home(view(filed: "2026-03-29T13:12:00+02:00"), zone: zone).line == "13:00 brief · came at 13:12")
        #expect(ScheduledBriefWords.home(view(updated: "2026-03-29T13:20:00+02:00"), zone: zone).line == "13:00 brief · updated 13:20")
    }

    @Test("waiting, quiet, stopped and older hubs keep a readable home")
    func fallback() {
        let waiting = ScheduledBriefWords.home(view(.waiting, filed: nil), zone: zone)
        #expect(waiting.lede == "1 question waits for you.")
        #expect(waiting.line == "The 13:00 brief is not here yet.")
        #expect(waiting.blocks.isEmpty)
        let quiet = ScheduledBriefWords.home(view(.quiet, filed: nil), zone: zone)
        #expect(quiet.lede == "The sample is ready.")
        var stopped = view(nil)
        stopped.nextBriefAt = stopped.at
        #expect(ScheduledBriefWords.home(stopped, zone: zone).next == nil)
        #expect(ScheduledBriefWords.home(stopped, zone: zone).lede == stopped.lede)
        let older = Fixture.decode(Cockpit.BriefView.self, "brief")
        #expect(older.written == nil)
        #expect(ScheduledBriefWords.home(older, zone: zone).lede == older.lede)
    }

    @Test("an older result never appears under a new time")
    func olderEdition() {
        var old = view()
        old.at = .init("2026-03-30T06:05:00Z")
        old.nextBriefAt = .init("2026-03-30T13:00:00+02:00")
        #expect(ScheduledBriefWords.home(old, zone: zone).lede == old.lede)
        #expect(ScheduledBriefWords.home(old, zone: zone).blocks.isEmpty)
        var evening = view()
        evening.nextBriefAt = .init("2026-03-30T08:00:00+02:00")
        #expect(ScheduledBriefWords.home(evening, zone: zone).next == "Next brief tomorrow at 08:00")
    }

    @Test("brief notices honor freshness, page visibility and a persisted slot")
    func notice() {
        let edition = view().written!
        let now = Date(timeIntervalSince1970: due.date!.timeIntervalSince1970 + 29 * 60)
        #expect(ScheduledBriefWords.notice(edition, now: now, front: false, last: nil) == "Your 13:00 brief is here")
        #expect(ScheduledBriefWords.notice(edition, now: now, front: false, last: edition.slot) == nil)
        #expect(ScheduledBriefWords.notice(edition, now: now, front: true, last: nil) == nil)
        #expect(ScheduledBriefWords.notice(edition, now: now.addingTimeInterval(120), front: false, last: nil) == nil)
        #expect(ScheduledBriefWords.notice(view(.waiting).written!, now: now, front: false, last: nil) == nil)
    }

    @Test("a topic fact opens the module and topic it names")
    func topicLink() {
        #expect(LinkPlace.parse("gtm/topic/sample-cover") == LinkPlace(module: .gtm, page: .topic(.init("sample-cover"))))
    }
}
