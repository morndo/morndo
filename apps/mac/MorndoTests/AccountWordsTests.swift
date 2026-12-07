import Foundation
import Testing
@testable import Morndo

struct AccountWordsTests {
    @Test("an API key's row shows its last four and reads Ready")
    func apiKeyLastFourAndReady() throws {
        let json = """
        {
          "kind": "apiKey", "id": "finch-bay/apiKey/spare-budget",
          "email": null, "hint": "1111", "lanes": 0, "meters": [],
          "name": "spare-budget", "node": "finch-bay", "org": null, "plan": null,
          "provider": "Anthropic", "sameAs": [], "state": "signedIn"
        }
        """
        let account = try JSONDecoder().decode(Cockpit.AccountItem.self, from: Data(json.utf8))

        #expect(AccountWords.detail(account) == "finch-bay · Anthropic · …1111")
        #expect(AccountWords.state(account) == "Ready")
        #expect(AccountWords.state(.signedOut) == "Signed out")
        #expect(AccountWords.state(.retired) == "Retired")
        #expect(AccountWords.state(.limit) == "At its limit")
        #expect(AccountWords.state(.unknown) == "Unknown")
    }
}
