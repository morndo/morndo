import XCTest

final class LetterDecisionUITests: XCTestCase {
    @MainActor func testReadAtMinimumWindowAndCancelSignature() async throws {
        continueAfterFailure = false
        let hub = try await Pool.fresh(letters: true)
        let app = launchApp(gtm: hub, open: "decision/sample-letter-long", windowSize: "960x700",
                            environment: ["MORNDO_DEBUG_LETTERS": "cancel"])
        waitText(app.el("letter.recipient"), contains: "larch@fern")
        waitText(app.el("letter.subject"), contains: "Seed trays", timeout: 20)
        let button = app.el("letter.sign")
        waitExists(button)
        XCTAssertFalse(button.isEnabled)
        app.typeKey(.return, modifierFlags: [.command])
        XCTAssertFalse(app.el("letter.waiting").exists)
        XCTAssertFalse(app.el("letter.message").exists)
        readToEnd(app)
        button.click()
        let response = NSPredicate { _, _ in
            MainActor.assumeIsolated {
                button.exists && button.label == "Sign and send anyway"
                    || app.el("letter.waiting").exists || app.el("letter.message").exists
            }
        }
        let answered = expectation(for: response, evaluatedWith: button)
        XCTAssertEqual(XCTWaiter.wait(for: [answered], timeout: 8), .completed,
                       "Sign and send showed neither the delivery warning nor the software prompt.")
        if button.label == "Sign and send anyway" {
            returnToStart(app)
            readToEnd(app)
            button.click()
        }
        waitText(app.el("letter.message"), contains: "Not signed. Nothing was sent.")
        if !button.isEnabled {
            returnToStart(app)
            readToEnd(app)
        }
        XCTAssertTrue(button.isEnabled)
    }

    @MainActor func testLargePrintNeedsTheLineBehindTheBar() async throws {
        continueAfterFailure = false
        let hub = try await Pool.fresh(letters: true)
        let app = launchApp(gtm: hub, open: "decision/sample-letter-open", windowSize: "960x700",
                            environment: ["MORNDO_DEBUG_LETTERS": "enrolled", "MORNDO_DEBUG_LETTER_LARGE_TEXT": "1"])
        waitText(app.el("letter.subject"), contains: "Seed trays", timeout: 20)
        let sign = app.el("letter.sign")
        waitExists(sign)
        XCTAssertFalse(sign.isEnabled)
        XCTAssertFalse(isVisible(app.el("letter.end"), in: app))
        readToEnd(app)
        returnToStart(app)
        let window = app.windows.firstMatch
        let before = window.frame.size
        let edge = window.coordinate(withNormalizedOffset: CGVector(dx: 0.99, dy: 0.99))
        edge.press(forDuration: 0.1, thenDragTo: edge.withOffset(CGVector(dx: 48, dy: 40)))
        if window.frame.size != before {
            if !isVisible(app.el("letter.end"), in: app) { XCTAssertFalse(sign.isEnabled) }
            readToEnd(app)
        }
    }

    @MainActor func testDeliveryAndSettings() async throws {
        continueAfterFailure = false
        let hub = try await Pool.fresh(letters: true)
        let app = launchApp(gtm: hub, open: "decision/sample-letter-sent",
                            environment: ["MORNDO_DEBUG_LETTERS": "setup"])
        waitText(app.el("letter.delivery"), contains: "Letter sent")
        XCTAssertFalse(app.el("letter.sign").exists)
        app.el("sidebar.settings").click()
        waitExists(app.el("settings.page"))
        let letters = app.el("settings.pane.letters")
        waitExists(letters)
        letters.click()
        let setup = app.el("settings.letters.setup")
        waitExists(setup)
        setup.click()
        waitExists(app.el("settings.letters.public.copy"))
        waitExists(app.el("settings.letters.partners.add"))
        app.el("settings.letters.reset").click()
        let confirmation = app.el("settings.letters.confirm")
        waitExists(confirmation)
        waitText(confirmation.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "partner must")).firstMatch,
                 contains: "partner must")
        confirmation.buttons["Cancel"].click()
        waitGone(confirmation)
        waitExists(app.el("settings.letters.public.copy"))
        waitExists(app.el("settings.letters.partners.add"))
    }

    @MainActor private func readingScroll(in app: XCUIApplication) -> XCUIElement {
        let content = app.el("shell.content")
        let scroll = content.scrollViews.firstMatch
        return scroll.exists ? scroll : content
    }

    @MainActor private func isVisible(_ element: XCUIElement, in app: XCUIApplication) -> Bool {
        let bar = app.el("decision.bar")
        guard element.exists, bar.exists else { return false }
        let frame = element.frame
        let pane = readingScroll(in: app).frame
        return !frame.isEmpty && frame.minY >= pane.minY && frame.maxY <= min(pane.maxY, bar.frame.minY)
    }

    @MainActor private func readToEnd(_ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        let scroll = readingScroll(in: app)
        let end = app.el("letter.end")
        let limit = ContinuousClock.now + .seconds(60)
        while ContinuousClock.now < limit && !isVisible(end, in: app) {
            scroll.scroll(byDeltaX: 0, deltaY: -100)
        }
        XCTAssertTrue(isVisible(end, in: app), "Scrolling did not expose the end of the letter.", file: file, line: line)
        let enabled = expectation(for: NSPredicate(format: "enabled == true"), evaluatedWith: app.el("letter.sign"))
        XCTAssertEqual(XCTWaiter.wait(for: [enabled], timeout: 3), .completed,
                       "The end was visible but Sign and send stayed disabled.", file: file, line: line)
    }

    @MainActor private func returnToStart(_ app: XCUIApplication) {
        let scroll = readingScroll(in: app)
        let recipient = app.el("letter.recipient")
        let limit = ContinuousClock.now + .seconds(30)
        while ContinuousClock.now < limit && !isVisible(recipient, in: app) {
            scroll.scroll(byDeltaX: 0, deltaY: 400)
        }
        XCTAssertTrue(isVisible(recipient, in: app), "Scrolling did not return to the start of the letter.")
        scroll.scroll(byDeltaX: 0, deltaY: 200)
    }
}
