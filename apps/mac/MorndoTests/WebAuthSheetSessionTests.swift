import AuthenticationServices
import Foundation
import Testing
@testable import Morndo

/// The sheet opens the hub's page in the person's default browser. macOS hands an authentication session to another
/// browser than Safari only when that browser can do every part the session asks for, so a private session keeps the
/// sheet in Safari whenever the default browser cannot do private sessions.
@MainActor struct WebAuthSheetSessionTests {
    @Test func theSheetDoesNotAskForAPrivateSession() throws {
        let page = try #require(URL(string: "https://hub.example/pair/app?flow=fixture-flow"))
        let session = WebAuthSheet.session(page, callbackScheme: "morndo") { _, _ in }
        #expect(!session.prefersEphemeralWebBrowserSession, "the default browser may take the sheet")
    }
}
