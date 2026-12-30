import XCTest

final class DecisionJourneyTests: XCTestCase {
    /// XCTest lists every button in a bar with the tab bar trait twice, one inside the other. The app's own
    /// accessibility tree has it once. The outer one carries the selected state.
    @MainActor private func tab(_ word: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label == %@", word)).firstMatch
    }

    @MainActor func testWorkingAgentOpensItsFiledDecision() {
        continueAfterFailure = false
        let app = XCUIApplication()
        let address = ProcessInfo.processInfo.environment["MORNDO_IOS_PLAIN"] ?? "http://127.0.0.1:44272"
        app.launchArguments = ["--hub-url", address]
        app.launch()
        let agents = tab("Agents", in: app)
        XCTAssertTrue(agents.waitForExistence(timeout: 20))
        XCTAssertTrue(tab("Brief", in: app).isSelected)
        agents.tap()
        let row = app.buttons["agent-decision"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        XCTAssertTrue(row.label.contains("Labels"))
        XCTAssertTrue(row.label.localizedCaseInsensitiveContains("needs you"))
        XCTAssertFalse(row.label.localizedCaseInsensitiveContains("working"))
        row.tap()
        XCTAssertTrue(app.buttons["decision-back"].waitForExistence(timeout: 10))
        let detail = app.descendants(matching: .any)["decision-title"]
        XCTAssertTrue(detail.waitForExistence(timeout: 10))
        XCTAssertTrue(detail.label.localizedCaseInsensitiveContains("workshop labels"))
        let setup = app.staticTexts["Factor: Setup"]
        XCTAssertTrue(setup.waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["Factor"].exists)
        XCTAssertFalse(agents.exists)
        app.buttons["decision-back"].tap()
        XCTAssertTrue(agents.waitForExistence(timeout: 10))
        XCTAssertTrue(agents.isSelected)
    }

    @MainActor func testTabsScrollAndReturnFromALaneDecision() {
        continueAfterFailure = false
        let app = XCUIApplication()
        let address = ProcessInfo.processInfo.environment["MORNDO_IOS_STANDIN"] ?? "http://127.0.0.1:44271"
        app.launchArguments = ["--hub-url", address]
        app.launch()
        let agents = tab("Agents", in: app)
        XCTAssertTrue(agents.waitForExistence(timeout: 20))
        if app.frame.height >= 812 {
            // The 50 pt button sits 5 pt inside the capsule, above the home indicator.
            let gap = app.frame.maxY - agents.frame.maxY
            XCTAssertGreaterThanOrEqual(gap, 24)
            XCTAssertLessThanOrEqual(gap, 37)
        }
        agents.tap()
        let row = app.buttons["agent-decision"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        let back = app.buttons["decision-back"]
        XCTAssertTrue(back.waitForExistence(timeout: 10))
        XCTAssertFalse(agents.exists)
        back.tap()
        XCTAssertTrue(agents.waitForExistence(timeout: 10))
        XCTAssertTrue(agents.isSelected)
        let marker = app.staticTexts["Quiet"]
        XCTAssertTrue(marker.waitForExistence(timeout: 10))
        let start = marker.frame.minY
        app.swipeUp()
        let moved = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            marker.frame.minY < start - 60
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [moved], timeout: 5), .completed)
        let scrolled = marker.frame.minY
        tab("Usage", in: app).tap()
        XCTAssertTrue(app.staticTexts["Studio account"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Standing by"].exists)
        agents.tap()
        XCTAssertTrue(marker.waitForExistence(timeout: 10))
        XCTAssertEqual(marker.frame.minY, scrolled, accuracy: 3)
        tab("Brief", in: app).tap()
        let first = app.staticTexts["What got done"]
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        let top = first.frame.minY
        app.swipeUp()
        XCTAssertLessThan(first.frame.minY, top)
        tab("Usage", in: app).tap()
        XCTAssertTrue(app.staticTexts["Studio account"].waitForExistence(timeout: 10))
        tab("Brief", in: app).tap()
        XCTAssertLessThan(first.frame.minY, top)
        tab("Brief", in: app).tap()
        let returned = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            abs(first.frame.minY - top) < 2
        }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [returned], timeout: 4), .completed)
    }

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
