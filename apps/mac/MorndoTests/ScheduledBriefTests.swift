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

    @Test("the spoken masthead includes an edition only once a brief is due")
    func mastheadLabel() {
        var brief = view()
        brief.title = "Morning brief"
        brief.at = .init("2026-03-29T07:45:00+02:00")
        let titleAndTime = "Morning brief, 29 Mar 2026 07:45 AM"

        brief.edition = .init(of: 3, used: 0)
        #expect(ScheduledBriefWords.mastheadLabel(brief) == titleAndTime)

        brief.edition = .init(of: 3, used: 1)
        #expect(ScheduledBriefWords.mastheadLabel(brief) == titleAndTime + ", edition 1 of 3")

        brief.edition = nil
        #expect(ScheduledBriefWords.mastheadLabel(brief) == titleAndTime)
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

    @Test("the evening result survives midnight and the next waiting slot takes its place")
    func olderEdition() {
        var old = view()
        old.written?.dueAt = .init("2026-03-29T18:00:00+02:00")
        old.written?.filedAt = nil
        old.written?.slot = "2026-03-29T18:00"
        old.at = .init("2026-03-29T22:01:00Z")
        old.nextBriefAt = .init("2026-03-30T08:00:00+02:00")
        let midnight = ScheduledBriefWords.home(old, zone: zone)
        #expect(midnight.lede == "The sample is ready.")
        #expect(midnight.line == "Yesterday, 18:00 brief")
        #expect(midnight.next == "Next brief at 08:00")

        var friday = old
        friday.written?.dueAt = .init("2026-03-27T18:00:00+01:00")
        friday.written?.slot = "2026-03-27T18:00"
        #expect(ScheduledBriefWords.home(friday, zone: zone).line == "Friday, 18:00 brief")

        var older = old
        older.at = .init("2026-12-10T01:00:00+01:00")
        older.nextBriefAt = .init("2026-12-10T08:00:00+01:00")
        older.written?.slot = "2026-12-02T18:00"
        older.written?.dueAt = .init("2026-12-02T18:00:00+01:00")
        #expect(ScheduledBriefWords.home(older, zone: zone).line == "2 December, 18:00 brief")

        old.at = old.nextBriefAt
        #expect(ScheduledBriefWords.home(old, zone: zone).lede == old.lede)
        old.written?.dueAt = old.at
        old.written?.state = .waiting
        old.nextBriefAt = .init("2026-03-30T13:00:00+02:00")
        let waiting = ScheduledBriefWords.home(old, zone: zone)
        #expect(waiting.line == "The 08:00 brief is not here yet.")
        #expect(waiting.blocks.isEmpty)
    }

    @Test("earlier briefs have one day group with newest times first")
    func archiveDays() {
        let afternoon = view(.unknown).written!
        var later = afternoon
        later.slot = "2026-03-29T18:00"
        later.dueAt = .init("2026-03-29T18:00:00+02:00")
        later.state = .here
        var yesterday = later
        yesterday.slot = "2026-03-28T18:00"
        yesterday.dueAt = .init("2026-03-28T18:00:00+01:00")
        let groups = ScheduledBriefWords.archiveDays([afternoon, yesterday, later])
        #expect(groups.map(\.id) == ["2026-03-29", "2026-03-28"])
        #expect(groups.first?.editions.map(\.slot) == [later.slot, afternoon.slot])
        #expect(ScheduledBriefWords.missing(afternoon) == "There was no 13:00 brief.")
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
