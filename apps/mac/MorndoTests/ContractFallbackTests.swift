// Contract 1.7.0 is additive over 1.6.0 (the hub's update hold, an invitation link on a command's result, the link
// sign-in). A reader built before the new types keeps working on what a newer hub sends: an error code it does not know
// and a field it does not read. These tests hold before and after the generated types learn the new names.

import Foundation
import Testing
@testable import Morndo

struct ContractFallbackTests {
    /// What a hub that is updating answers a write: 503, code `unavailable`.
    private let unavailable = #"{"type":"urn:morndo:cockpit:problem:unavailable","title":"Unavailable","status":503,"detail":"The hub is updating.","code":"unavailable","errors":[]}"#

    @Test func anErrorCodeThisReaderDoesNotKnowKeepsTheResponse() throws {
        let problem = try JSONDecoder().decode(Cockpit.ApiError.self, from: Data(unavailable.utf8))
        #expect(problem.status == 503)
        #expect(problem.title == "Unavailable")
        let code = try JSONEncoder().encode(problem.code)
        #expect(String(decoding: code, as: UTF8.self) == "\"unavailable\"", "the code goes back out as it came in")
    }

    @Test func aCommandResultWithAnInvitationLinkStillDecodes() throws {
        let result = Data(#"""
        {"receipt":null,"ok":true,"events":[],"laneId":null,"message":null,
         "invitation":{"invitationId":"invite-1","url":"https://hub.example.test/pair#token","code":"246810","expiresAt":"2026-12-02T10:00:00.000Z"}}
        """#.utf8)
        let decoded = try JSONDecoder().decode(Cockpit.CommandResult.self, from: result)
        #expect(decoded.ok)
        #expect(decoded.events.isEmpty)
    }
}
