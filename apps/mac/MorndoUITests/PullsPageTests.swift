import XCTest

final class PullsPageTests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    @MainActor func testPRsPinOpensFivePullRequests() async throws {
        let gtm = try await Pool.fresh("gtm")
        let dev = try await Pool.fresh("dev")
        let app = launchApp(gtm: gtm, dev: dev, open: "dev/brief")
        let pin = app.el("sidebar.pin.t-pulls")
        waitExists(pin, timeout: 20)
        pin.click()

        waitText(app.el("shell.breadcrumb"), contains: "Pull requests")
        let titles = app.staticTexts.matching(NSPredicate(format: "identifier BEGINSWITH %@", "pulls.card."))
        for id in ["412", "96", "731", "58", "413"] { waitExists(titles["pulls.card.\(id)"]) }
        XCTAssertEqual(titles.count, 5)
    }
}
