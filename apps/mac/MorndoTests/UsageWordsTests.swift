import Foundation
import Testing
@testable import Morndo

struct UsageWordsTests {
    private func meter(resetsAt: String?) throws -> Cockpit.Meter {
        let at = resetsAt.map { "\"\($0)\"" } ?? "null"
        let json = """
        {"what": "Week", "used": 0.41, "note": null, "resetsAt": \(at), "spend": null, "cap": null, "count": null}
        """
        return try JSONDecoder().decode(Cockpit.Meter.self, from: Data(json.utf8))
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
