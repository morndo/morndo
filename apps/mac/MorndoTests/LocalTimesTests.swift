import Foundation
import Testing
@testable import Morndo

/// The clock a time is shown on. The hub writes a time with an offset when it means a clock ("+01:00", the office's), and
/// with a Z when it means only the moment. A moment is shown on this Mac's clock.
struct LocalTimesTests {
    private static let berlin = TimeZone(identifier: "Europe/Berlin")!
    private static let newYork = TimeZone(identifier: "America/New_York")!

    @Test("a moment is shown on this Mac's clock, in winter and in summer")
    func aMomentIsLocal() {
        #expect(Clock.wall("2026-11-16T07:45:00Z", here: Self.berlin) == Clock.Wall(year: 2026, month: 11, day: 16, hour: 8, minute: 45))
        #expect(Clock.wall("2026-06-16T07:45:00.123Z", here: Self.berlin) == Clock.Wall(year: 2026, month: 6, day: 16, hour: 9, minute: 45))
        #expect(Clock.wall("2026-12-31T23:30:00Z", here: Self.berlin) == Clock.Wall(year: 2027, month: 1, day: 1, hour: 0, minute: 30))
        #expect(Clock.wall("2026-11-16T03:00:00Z", here: Self.newYork) == Clock.Wall(year: 2026, month: 11, day: 15, hour: 22, minute: 0))
    }

    @Test("a time that names its clock is shown on that clock")
    func anOffsetIsKept() {
        for here in [Self.berlin, Self.newYork, .gmt] {
            #expect(Clock.wall("2026-11-16T08:45:00+01:00", here: here) == Clock.Wall(year: 2026, month: 11, day: 16, hour: 8, minute: 45))
            #expect(Clock.zone(of: "2026-11-16T08:45:00+01:00", here: here).secondsFromGMT() == 3600)
        }
        #expect(Clock.zone(of: "2026-11-16T07:45:00Z", here: Self.newYork) == Self.newYork)
    }

    /// Half past midnight tomorrow and half past eleven tonight are either side of a day on any clock but UTC's own.
    @Test("a moment's day is this Mac's day")
    func theDayIsLocal() throws {
        let calendar = Calendar.current
        let noon = try #require(calendar.date(from: DateComponents(year: 2026, month: 11, day: 16, hour: 12)))
        let afterMidnight = try #require(calendar.date(from: DateComponents(year: 2026, month: 11, day: 17, hour: 0, minute: 30)))
        let lateTonight = try #require(calendar.date(from: DateComponents(year: 2026, month: 11, day: 16, hour: 23, minute: 30)))
        let z = { (date: Date) in Cockpit.Timestamp(date.formatted(.iso8601)) }

        #expect(Clock.dueWords(z(afterMidnight), now: noon) == "Tomorrow")
        #expect(Clock.dueWords(z(lateTonight), now: noon) == "Today, 23:30")
        #expect(Clock.daysAhead(z(afterMidnight), now: noon) == 1)
        #expect(Clock.daysAhead(z(lateTonight), now: noon) == 0)
        #expect(Clock.openedWords(z(noon), now: afterMidnight) == "yesterday, 12:00")
    }

    @Test("what comes next says its time today, its weekday in the next six days, and its date later")
    func ahead() throws {
        let now = try #require(Cockpit.Timestamp("2026-11-16T08:45:00+01:00").date)      // a Monday
        #expect(Clock.ahead("2026-11-16T14:20:00+01:00", now: now) == "14:20")
        #expect(Clock.ahead("2026-11-17T07:40:00+01:00", now: now) == "Tue 07:40")
        #expect(Clock.ahead("2026-11-20T08:40:00+01:00", now: now) == "Fri 08:40")
        #expect(Clock.ahead("2026-11-22T23:59:00+01:00", now: now) == "Sun 23:59")
        #expect(Clock.ahead("2026-11-23T08:40:00+01:00", now: now) == "23 Nov")
        #expect(Clock.ahead("2026-12-01T17:00:00+01:00", now: now) == "1 Dec")
    }

    @Test("a due time goes on the word Due, and a weekday keeps its capital")
    func due() throws {
        let now = try #require(Cockpit.Timestamp("2026-11-16T08:45:00+01:00").date)      // a Monday
        #expect(Clock.due("2026-11-16T14:00:00+01:00", nowDate: now) == "Due today, 14:00")
        #expect(Clock.due("2026-11-17T09:00:00+01:00", nowDate: now) == "Due tomorrow")
        #expect(Clock.due("2026-11-18T09:00:00+01:00", nowDate: now) == "Due Wednesday")
        #expect(Clock.due("2026-11-25T09:00:00+01:00", nowDate: now) == "Due 25 Nov")
        #expect(Clock.due("2026-11-16T08:00:00+01:00", nowDate: now) == "Overdue")
    }
}
