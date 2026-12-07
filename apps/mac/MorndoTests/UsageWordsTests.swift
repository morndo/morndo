import Foundation
import Testing
@testable import Morndo

struct UsageWordsTests {
    private func meter(_ used: Double = 0.41, resetsAt: String?) throws -> Cockpit.Meter {
        let at = resetsAt.map { "\"\($0)\"" } ?? "null"
        let json = """
        {"what": "Week", "used": \(used), "note": null, "resetsAt": \(at), "spend": null, "cap": null, "count": null}
        """
        return try JSONDecoder().decode(Cockpit.Meter.self, from: Data(json.utf8))
    }

    /// What an account's line says beside its name: its lanes, and its state when that is said there.
    private func line(_ state: String, lanes: Int, meters used: [Double]) throws -> [String?] {
        let json = """
        {"name": "paper-kite", "lanes": \(lanes), "state": "\(state)", "note": null, "failsOverTo": null, "meters": []}
        """
        var account = try JSONDecoder().decode(Cockpit.UsageAccount.self, from: Data(json.utf8))
        account.meters = try used.map { try meter($0, resetsAt: nil) }
        return [UsageWords.lanes(account), UsageWords.state(account)]
    }

    /// The weekly limit of a plan resets days from now. Its hour alone read as today's.
    @Test("a meter says the day it resets when that is not today")
    func theDayOfAReset() throws {
        let now = try #require(Cockpit.Timestamp("2026-11-16T08:45:00+01:00").date)
        #expect(UsageWords.reset(try meter(resetsAt: "2026-11-16T14:20:00+01:00"), now: now) == "resets 14:20")
        #expect(UsageWords.reset(try meter(resetsAt: "2026-11-20T08:40:00+01:00"), now: now) == "resets Fri 08:40")
        #expect(UsageWords.reset(try meter(resetsAt: "2026-12-01T17:00:00+01:00"), now: now) == "resets 1 Dec")
        #expect(UsageWords.reset(try meter(resetsAt: nil), now: now) == nil)
    }

    /// The design says it there: which window is full is what decides when the plan is back.
    @Test("a full or nearly full meter says so before its reset")
    func aFullMeter() throws {
        let now = try #require(Cockpit.Timestamp("2026-11-16T08:45:00+01:00").date)
        let friday = "2026-11-20T08:40:00+01:00"
        #expect(UsageWords.meterState(try meter(1, resetsAt: friday), now: now) == "Limit reached \u{B7} resets Fri 08:40")
        #expect(UsageWords.meterState(try meter(0.8, resetsAt: friday), now: now) == "Close \u{B7} resets Fri 08:40")
        #expect(UsageWords.meterState(try meter(0.79, resetsAt: friday), now: now) == "resets Fri 08:40")
        #expect(UsageWords.meterState(try meter(1.04, resetsAt: nil), now: now) == "Limit reached")
        #expect(UsageWords.meterState(try meter(resetsAt: nil), now: now) == nil)
    }

    @Test("an account at its limit does not stand by")
    func anAccountAtItsLimit() throws {
        #expect(try line("limit", lanes: 0, meters: [1]) == ["0 lanes", nil])
        #expect(try line("standingBy", lanes: 0, meters: [0.2]) == ["Standing by", nil])
        #expect(try line("near", lanes: 0, meters: [0.2, 0.86]) == ["Standing by", nil])
    }

    /// The hub can know that a plan is out of usage without a window that says so.
    @Test("the account says its state when none of its meters does")
    func theStateWithoutAMeter() throws {
        #expect(try line("limit", lanes: 2, meters: [0.2, 1]) == ["2 lanes", nil])
        #expect(try line("limit", lanes: 2, meters: []) == ["2 lanes", "Limit reached"])
        #expect(try line("limit", lanes: 0, meters: [0.86]) == ["0 lanes", "Limit reached"])
        #expect(try line("near", lanes: 1, meters: [0.4]) == ["1 lane", "Close"])
        #expect(try line("held", lanes: 1, meters: [1]) == ["1 lane", "held"])
    }

    /// No node is chosen while the sheet opens.
    @Test("the name's hint names the node once one is chosen")
    func theNameHint() {
        let rule = "Use 1\u{2013}31 lowercase letters, digits or dashes, starting with a letter or digit."
        #expect(AccountWords.nameHint(node: "") == "Names this login for its lanes. \(rule)")
        #expect(AccountWords.nameHint(node: "finch-bay") == "Names this login for lanes on finch-bay. \(rule)")
    }

    /// The CLIs name a plan in lower case ("max", "plus").
    @Test("a plan is written as a name")
    func aPlanIsAName() throws {
        func detail(plan: String) throws -> String {
            let json = """
            {
              "kind": "claude", "id": "finch-bay/claude/paper-kite", "email": "kite@example.com", "hint": null, "lanes": 0, "meters": [],
              "name": "paper-kite", "node": "finch-bay", "org": null, "plan": "\(plan)", "provider": "Anthropic", "sameAs": [], "state": "signedIn"
            }
            """
            return AccountWords.detail(try JSONDecoder().decode(Cockpit.AccountItem.self, from: Data(json.utf8)))
        }
        #expect(try detail(plan: "max") == "finch-bay · kite@example.com · Max")
        #expect(try detail(plan: "Max 20x") == "finch-bay · kite@example.com · Max 20x")
    }
}
