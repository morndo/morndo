import XCTest

@MainActor final class PhoneJumpTests: XCTestCase {
    private let app = XCUIApplication()
    private var address: String { ProcessInfo.processInfo.environment["MORNDO_IOS_JUMP"] ?? "http://127.0.0.1:44274" }
    private var jump: XCUIElement { app.buttons["Jump to your last message"] }
    private var previous: XCUIElement { app.buttons["Jump to your message before that"] }
    private var newest: XCUIElement { app.buttons["Newest message"] }
    private var field: XCUIElement { app.descendants(matching: .any)["manager-draft"] }
    private var manager: XCUIElement { app.buttons.matching(NSPredicate(format: "label == 'Manager'")).firstMatch }

    private func open(_ options: [String] = []) {
        continueAfterFailure = false
        app.launchArguments = ["--hub-url", address, "--clear-manager-draft"] + options
        app.launch()
        XCTAssertTrue(manager.waitForExistence(timeout: 20))
        manager.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 10))
    }

    private func picture(_ state: String) {
        let image = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        image.name = state
        image.lifetime = .keepAlways
        add(image)
    }

    private func atTop(_ words: String) -> CGFloat {
        let row = app.staticTexts[words]
        XCTAssertTrue(row.wait(for: \.isHittable, toEqual: true, timeout: 5))
        let y = row.frame.minY
        XCTAssertEqual(y, app.scrollViews.firstMatch.frame.minY + 12, accuracy: 2)
        return y
    }

    func testThreeQuestionsAndBack() {
        open()
        XCTAssertTrue(jump.waitForExistence(timeout: 8))
        XCTAssertFalse(newest.exists)
        picture("end")
        jump.tap()
        _ = atTop("Which cover?")
        picture("one")
        previous.tap()
        _ = atTop("Which paper?")
        picture("two")
        app.buttons.matching(NSPredicate(format: "label == 'Brief'")).firstMatch.tap()
        manager.tap()
        _ = atTop("Which paper?")
        previous.tap()
        let y = atTop("Which fold?")
        previous.tap()
        XCTAssertEqual(atTop("Which fold?"), y, accuracy: 2)
        newest.tap()
        XCTAssertTrue(newest.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.buttons["What is stuck?"].isHittable)
        XCTAssertTrue(app.staticTexts["The proof is ready."].isHittable)
    }

    func testUnreadReplyAndReading() async throws {
        open()
        XCTAssertTrue(jump.waitForExistence(timeout: 8))
        jump.tap()
        previous.tap()
        let y = atTop("Which paper?")
        let words = "Check the trim"
        var request = URLRequest(url: URL(string: address + "/api/cockpit/actions")!)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(UUID().uuidString, forHTTPHeaderField: "Idempotency-Key")
        request.httpBody = Data("""
        {"type":"message.send","threadId":"manager","text":"\(words)"}
        """.utf8)
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        XCTAssertTrue(app.staticTexts[words].waitForExistence(timeout: 12))
        XCTAssertEqual(app.staticTexts["Which paper?"].frame.minY, y, accuracy: 2)
        app.terminate()
        open()
        _ = atTop(words)
    }

    func testKeyboard() {
        open()
        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        jump.tap()
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        XCTAssertTrue(newest.isHittable)
        XCTAssertLessThanOrEqual(newest.frame.maxY, field.frame.minY)
        picture("keyboard")
    }

    func testNarrow() {
        open(["--capture-width", "320"])
        jump.tap()
        XCTAssertTrue(newest.isHittable)
        picture("narrow")
    }

    func testLargest() {
        open(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        jump.tap()
        XCTAssertTrue(newest.isHittable)
        XCTAssertLessThanOrEqual(newest.frame.maxY, field.frame.minY)
        picture("largest")
    }
}
