import XCTest

final class LetterDecisionUITests: XCTestCase {
    @MainActor func testReadAtMinimumWindowAndCancelSignature() async throws {
        continueAfterFailure = false
        let hub = try await Pool.fresh(letters: true)
        let app = launchApp(gtm: hub, open: "decision/sample-letter-long", windowSize: "960x700",
                            environment: ["MORNDO_DEBUG_LETTERS": "cancel"])
        waitText(app.el("letter.recipient"), contains: "larch@fern")
        waitText(app.el("letter.subject"), contains: "Seed trays")
        let button = app.el("letter.sign")
        waitExists(button)
        XCTAssertFalse(button.isEnabled)
        app.typeKey(.return, modifierFlags: [.command])
        XCTAssertFalse(app.el("letter.waiting").exists)
        XCTAssertFalse(app.el("letter.message").exists)
        for _ in 0..<90 where !button.isEnabled {
            app.el("shell.content").scroll(byDeltaX: 0, deltaY: -120)
        }
        XCTAssertTrue(button.isEnabled)
        button.click()
        waitText(app.el("letter.message"), contains: "Not signed. Nothing was sent.")
        XCTAssertTrue(button.isEnabled)
    }

    @MainActor func testLargePrintNeedsTheLineBehindTheBar() async throws {
        continueAfterFailure = false
        let hub = try await Pool.fresh(letters: true)
        let app = launchApp(gtm: hub, open: "decision/sample-letter-open", windowSize: "960x700",
                            environment: ["MORNDO_DEBUG_LETTERS": "enrolled", "MORNDO_DEBUG_LETTER_LARGE_TEXT": "1"])
        let sign = app.el("letter.sign")
        waitExists(sign)
        XCTAssertFalse(sign.isEnabled)
        let window = app.windows.firstMatch
        let edge = window.coordinate(withNormalizedOffset: CGVector(dx: 0.99, dy: 0.99))
        edge.press(forDuration: 0.1, thenDragTo: edge.withOffset(CGVector(dx: -40, dy: -45)))
        XCTAssertFalse(sign.isEnabled)
        for _ in 0..<12 where !sign.isEnabled {
            app.el("shell.content").scroll(byDeltaX: 0, deltaY: -70)
        }
        XCTAssertTrue(sign.isEnabled)
    }

    @MainActor func testDeliveryAndSettings() async throws {
        continueAfterFailure = false
        let hub = try await Pool.fresh(letters: true)
        let app = launchApp(gtm: hub, open: "decision/sample-letter-sent",
                            environment: ["MORNDO_DEBUG_LETTERS": "setup"])
        waitText(app.el("letter.delivery"), contains: "Letter sent")
        XCTAssertFalse(app.el("letter.sign").exists)
        app.typeKey(",", modifierFlags: [.command])
        app.el("settings.pane.letters").click()
        app.el("settings.letters.setup").click()
        waitExists(app.el("settings.letters.public.copy"))
        waitExists(app.el("settings.letters.partners.add"))
        app.el("settings.letters.reset").click()
        waitText(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "partner must")).firstMatch,
                 contains: "partner must")
        app.buttons["Cancel"].click()
        waitExists(app.el("settings.letters.public.copy"))
    }
}
