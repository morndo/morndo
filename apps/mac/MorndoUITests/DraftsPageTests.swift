// Drafts (look round 09): what waits in the mail, from the hub. Made-up data only.

import XCTest

final class DraftsPageTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// Drafts: each draft in the mail, with Open in Mail; the breadcrumb says how many wait.
    @MainActor func testDraftsShowWhatWaitsInTheMail() async throws {
        let gtm = try await Pool.fresh("gtm")
        let app = launchApp(gtm: gtm)
        let pin = app.el("sidebar.pin.t-drafts")
        waitExists(pin, timeout: 20)
        pin.click()
        waitText(app.el("shell.breadcrumb"), contains: "4 waiting in your mail")
        for id in ["team", "board", "fenwick", "guest"] { waitExists(app.el("drafts.\(id).open")) }
    }
}
