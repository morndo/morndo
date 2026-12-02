// The sign-in sheet's answer (sign-in part B, H3.1-H3.2): AuthenticationServices hands it over on a queue of its own
// (Safari's answer arrives on an XPC reply queue), never on the main actor, and the sheet takes it there.
// Made-up callbacks only.

import AuthenticationServices
import Foundation
import Testing
@testable import Morndo

struct WebAuthSheetAnswerTests {
    /// Hands an answer to the sheet's handler the way AuthenticationServices does: from a serial queue that is not
    /// the main one.
    private func answered(_ callback: URL?, _ error: (any Error)?) async throws -> URL {
        try await withCheckedThrowingContinuation { continuation in
            let handler = WebAuthSheet.answer(OneReply(continuation))
            DispatchQueue(label: "fixture.auth-session-reply").async { handler(callback, error) }
        }
    }

    @Test func aCallbackFromAnotherQueueSignsIn() async throws {
        let callback = URL(string: "morndo://auth?code=fixture-code&state=fixture-state")!
        #expect(try await answered(callback, nil) == callback)
    }

    @Test func closingTheWindowIsACancel() async {
        await #expect(throws: AuthSheetFailure.cancelled) {
            try await answered(nil, ASWebAuthenticationSessionError(.canceledLogin))
        }
    }

    @Test func anyOtherEndIsAFailure() async {
        await #expect(throws: AuthSheetFailure.failed) {
            try await answered(nil, ASWebAuthenticationSessionError(.presentationContextInvalid))
        }
        await #expect(throws: AuthSheetFailure.failed) {
            try await answered(nil, nil)
        }
    }
}
