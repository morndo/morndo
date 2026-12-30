import XCTest

final class DecisionJourneyTests: XCTestCase {
    @MainActor func testReadAnswerTakeBackAndReturn() {
        continueAfterFailure = false
        let app = XCUIApplication()
        let address = ProcessInfo.processInfo.environment["MORNDO_IOS_STANDIN"] ?? "http://127.0.0.1:44271"
        app.launchArguments = ["--hub-url", address]
        app.launch()

        let open = app.buttons.matching(identifier: "open-decision").firstMatch
        XCTAssertTrue(open.waitForExistence(timeout: 20), "The stand-in brief should offer a decision")
        if !open.isHittable { app.swipeUp() }
        open.tap()

        let answer = app.buttons["recommended-answer"]
        XCTAssertTrue(answer.waitForExistence(timeout: 10))
        answer.tap()
        let takeBack = app.buttons["take-back"]
        XCTAssertTrue(takeBack.waitForExistence(timeout: 10))
        takeBack.tap()
        XCTAssertTrue(answer.waitForExistence(timeout: 10))
        let back = app.buttons["decision-back"]
        XCTAssertTrue(back.exists)
        XCTAssertGreaterThanOrEqual(back.frame.width, 44)
        XCTAssertGreaterThanOrEqual(back.frame.height, 44)
        XCTAssertLessThanOrEqual(back.frame.minX, 2)
        back.tap()
        XCTAssertTrue(open.waitForExistence(timeout: 10))

        open.tap()
        XCTAssertTrue(back.waitForExistence(timeout: 10))
        let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.001, dy: 0.5))
        edge.press(forDuration: 0.06, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5)))
        XCTAssertTrue(open.waitForExistence(timeout: 10))
    }
}
