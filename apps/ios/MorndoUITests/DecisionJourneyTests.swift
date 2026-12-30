import XCTest

final class DecisionJourneyTests: XCTestCase {
    @MainActor func testManagerSuggestion() {
        let app = launchConversation()
        XCTAssertTrue(app.buttons["Manager"].waitForExistence(timeout: 10))
        app.buttons["Manager"].tap()
        let choice = app.buttons["What is stuck?"]
        XCTAssertTrue(choice.waitForExistence(timeout: 10))
        choice.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        let field = app.descendants(matching: .any)["manager-draft"]
        XCTAssertTrue(field.value as? String == "What is stuck?")
        XCTAssertFalse(app.staticTexts["What is stuck?"].exists)
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 14))
    }

    @MainActor func testManagerRefusal() {
        let app = launchConversation()
        let field = app.descendants(matching: .any)["manager-draft"]
        field.tap()
        field.typeText("/status")
        app.buttons["manager-send"].tap()
        let failure = app.staticTexts["Commands that start with / work only in the Manager's own window."]
        XCTAssertTrue(failure.waitForExistence(timeout: 10))
        XCTAssertTrue(field.value as? String == "/status")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: 0.24)).tap()
        XCTAssertTrue(app.buttons["Brief"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Brief"].isSelected)
        field.tap()
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 7))
    }

    @MainActor private func launchConversation() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        let address = ProcessInfo.processInfo.environment["MORNDO_IOS_STANDIN"] ?? "http://127.0.0.1:44271"
        app.launchArguments = ["--hub-url", address]
        app.launch()
        let field = app.descendants(matching: .any)["manager-draft"]
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        return app
    }

    @MainActor func testManagerJourney() {
        let app = launchConversation()
        let field = app.descendants(matching: .any)["manager-draft"]
        field.tap()
        field.typeText("Check the fold")
        app.buttons["manager-send"].tap()
        let tab = app.buttons["Manager"]
        XCTAssertTrue(tab.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Check the fold"].waitForExistence(timeout: 10))
        XCTAssertTrue(tab.isSelected)
        field.tap()
        field.typeText("Next page")
        app.staticTexts["Check the fold"].tap()
        XCTAssertTrue(app.buttons["Brief"].waitForExistence(timeout: 5))
        app.buttons["Brief"].tap()
        XCTAssertTrue(field.value as? String == "Next page")
        tab.tap()
        XCTAssertTrue(field.value as? String == "Next page")
        app.terminate()
        app.launch()
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        XCTAssertTrue(field.value as? String == "Next page")
        field.tap()
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 9))
    }

    @MainActor func testWorkingAgentOpensItsFiledDecision() {
        continueAfterFailure = false
        let app = XCUIApplication()
        let address = ProcessInfo.processInfo.environment["MORNDO_IOS_PLAIN"] ?? "http://127.0.0.1:44272"
        app.launchArguments = ["--hub-url", address]
        app.launch()
        let agents = app.buttons["Agents"]
        XCTAssertTrue(agents.waitForExistence(timeout: 20))
        for word in ["Brief", "Manager", "Agents", "Usage"] {
            let buttons = app.buttons.matching(NSPredicate(format: "label == %@", word))
            XCTAssertEqual(buttons.count, 1, word)
        }
        XCTAssertTrue(app.buttons["Brief"].isSelected)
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
        let agents = app.buttons["Agents"]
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
        app.buttons["Usage"].tap()
        XCTAssertTrue(app.staticTexts["Studio account"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Standing by"].exists)
        agents.tap()
        XCTAssertTrue(marker.waitForExistence(timeout: 10))
        XCTAssertEqual(marker.frame.minY, scrolled, accuracy: 3)
        app.buttons["Brief"].tap()
        let first = app.staticTexts["What got done"]
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        let top = first.frame.minY
        app.swipeUp()
        XCTAssertLessThan(first.frame.minY, top)
        app.buttons["Usage"].tap()
        XCTAssertTrue(app.staticTexts["Studio account"].waitForExistence(timeout: 10))
        app.buttons["Brief"].tap()
        XCTAssertLessThan(first.frame.minY, top)
        app.buttons["Brief"].tap()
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
