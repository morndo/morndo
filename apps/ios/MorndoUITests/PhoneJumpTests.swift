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
        XCTAssertTrue(manager.wait(for: \.isSelected, toEqual: true, timeout: 8))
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
        let transcript = app.scrollViews.containing(.staticText, identifier: words).firstMatch
        XCTAssertEqual(y, transcript.frame.minY + 12, accuracy: 2)
        return y
    }

    func testThreeQuestionsAndBack() {
        open()
        XCTAssertTrue(jump.waitForExistence(timeout: 8))
        XCTAssertTrue(newest.waitForNonExistence(timeout: 5))
        picture("end")
        jump.tap()
        _ = atTop("Which cover?")
        picture("one")
        app.scrollViews.firstMatch.swipeUp()
        picture("long")
        jump.tap()
        _ = atTop("Which cover?")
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
        picture("returned")
        let proof = app.staticTexts["The proof is ready."]
        XCTAssertTrue(proof.wait(for: \.isHittable, toEqual: true, timeout: 5))
        XCTAssertLessThanOrEqual(proof.frame.maxY, field.frame.minY)
    }

    func testUnreadReplyAndReading() async throws {
        open()
        XCTAssertTrue(jump.waitForExistence(timeout: 8))
        jump.tap()
        previous.tap()
        let y = atTop("Which paper?")
        let words = "Check the trim"
        try await post(words)
        XCTAssertTrue(app.staticTexts[words].waitForExistence(timeout: 12))
        XCTAssertEqual(app.staticTexts["Which paper?"].frame.minY, y, accuracy: 2)
        app.terminate()
        open()
        picture("unread")
        _ = atTop(words)
        app.terminate()
        open()
        XCTAssertTrue(newest.waitForNonExistence(timeout: 5))
    }

    private func post(_ words: String) async throws {
        var request = URLRequest(url: URL(string: address + "/api/cockpit/actions")!)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(UUID().uuidString, forHTTPHeaderField: "Idempotency-Key")
        request.httpBody = Data("""
        {"type":"message.send","threadId":"manager","text":"\(words)"}
        """.utf8)
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
    }

    func testVisibleAnswerOnTabReturn() async throws {
        open()
        XCTAssertTrue(field.waitForExistence(timeout: 8))
        if newest.exists { newest.tap() }
        app.buttons.matching(NSPredicate(format: "label == 'Brief'")).firstMatch.tap()
        try await post("Check the blue stock")
        manager.tap()
        _ = atTop("Check the blue stock")
        app.terminate()
        open()
        XCTAssertTrue(newest.waitForNonExistence(timeout: 5))
    }

    func testInlinePrompts() {
        open()
        XCTAssertTrue(jump.waitForExistence(timeout: 8))
        let suggestion = app.buttons["What waits for me?"]
        XCTAssertEqual(jump.frame.midY, suggestion.frame.midY, accuracy: 2)
        XCTAssertGreaterThanOrEqual(jump.frame.width, 44)
    }

    func testWritingHoldsTheRow() async throws {
        open()
        field.tap()
        field.typeText("Still writing")
        let row = app.staticTexts["The proof is ready."]
        let y = row.frame.minY
        try await post("Check the blue ink")
        XCTAssertTrue(app.staticTexts["Check the blue ink"].waitForExistence(timeout: 12))
        XCTAssertTrue(newest.waitForExistence(timeout: 5))
        XCTAssertEqual(row.frame.minY, y, accuracy: 2)
    }

    func testAgentFindsAQuestionBeyondTwoPages() {
        open()
        app.buttons.matching(NSPredicate(format: "label == 'Agents'")).firstMatch.tap()
        app.buttons["agent-row-search-budget"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["agent-draft"].waitForExistence(timeout: 12))
        picture("agent-end")
        XCTAssertTrue(jump.waitForExistence(timeout: 8))
        jump.tap()
        _ = atTop("Does it work on small phones?")
        picture("agent")
        XCTAssertTrue(newest.isHittable)
    }

    func testKeyboard() {
        open()
        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        jump.tap()
        XCTAssertTrue(app.keyboards.firstMatch.exists)
        XCTAssertTrue(newest.isHittable)
        XCTAssertLessThanOrEqual(newest.frame.maxY, field.frame.minY)
        _ = atTop("Which cover?")
        picture("keyboard")
    }

    func testNarrow() {
        open(["--capture-width", "320"])
        jump.tap()
        _ = atTop("Which cover?")
        XCTAssertTrue(newest.wait(for: \.isHittable, toEqual: true, timeout: 4))
        XCTAssertLessThanOrEqual(newest.frame.maxY, field.frame.minY)
        picture("narrow")
        newest.tap()
        XCTAssertTrue(newest.waitForNonExistence(timeout: 5))
    }

    func testLargest() {
        open(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        jump.tap()
        _ = atTop("Which cover?")
        XCTAssertTrue(newest.wait(for: \.isHittable, toEqual: true, timeout: 4))
        XCTAssertLessThanOrEqual(newest.frame.maxY, field.frame.minY)
        picture("largest")
        newest.tap()
        XCTAssertTrue(newest.waitForNonExistence(timeout: 5))
    }
}
