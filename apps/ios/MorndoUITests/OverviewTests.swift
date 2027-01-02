import XCTest

@MainActor final class OverviewTests: XCTestCase {
    private func start(quiet: Bool = false) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        let key = quiet ? "MORNDO_IOS_CLOSED" : "MORNDO_IOS_STANDIN"
        let address = ProcessInfo.processInfo.environment[key] ?? (quiet ? "http://127.0.0.1:44273" : "http://127.0.0.1:44271")
        app.launchArguments = ["--hub-url", address]
        app.launch()
        XCTAssertTrue(app.buttons["open-brief"].waitForExistence(timeout: 20))
        return app
    }

    func testOverviewPathAndQuestionLink() {
        let app = start()
        XCTAssertFalse(app.buttons["read-brief"].exists)
        app.buttons["open-brief"].tap()
        XCTAssertTrue(app.buttons["read-brief"].waitForExistence(timeout: 5))
        app.buttons["Brief"].firstMatch.tap()
        XCTAssertTrue(app.buttons["open-brief"].waitForExistence(timeout: 5))
        app.buttons["preview-d1"].tap()
        XCTAssertTrue(app.buttons["choose-answer"].waitForExistence(timeout: 10))
    }

    func testTaskOpensDirectly() {
        let app = start()
        app.buttons["task-sample-owner-task--v1"].tap()
        XCTAssertTrue(app.buttons["decision-back"].waitForExistence(timeout: 10))
        app.buttons["decision-back"].tap()
        XCTAssertTrue(app.buttons["open-brief"].waitForExistence(timeout: 5))
    }

    func testProjectBackAndFoldAfterRestart() {
        let app = start()
        app.swipeUp()
        let fold = app.buttons["fold-Projects"]
        XCTAssertTrue(fold.waitForExistence(timeout: 5))
        if fold.value as? String == "Collapsed" { fold.tap() }
        let project = app.buttons["project-kite"]
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        let y = project.frame.minY
        project.tap()
        XCTAssertTrue(app.buttons["project-back"].waitForExistence(timeout: 5))
        app.buttons["project-back"].tap()
        XCTAssertTrue(project.waitForExistence(timeout: 5))
        XCTAssertEqual(project.frame.minY, y, accuracy: 3)
        app.terminate()
        app.launch()
        XCTAssertTrue(project.waitForExistence(timeout: 20))
        fold.tap()
    }

    func testNothingWaitingWithoutSheet() {
        let app = start(quiet: true)
        XCTAssertFalse(app.buttons["fold-Projects"].exists)
        XCTAssertFalse(app.staticTexts["Yours to decide"].exists)
        XCTAssertTrue(app.buttons["fold-Usage"].waitForExistence(timeout: 10))
    }
}
