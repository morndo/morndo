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
        waitExists(app.el("settings.letters.code.copy"))
        app.el("settings.letters.reset").click()
        waitText(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "partner must")).firstMatch,
                 contains: "partner must")
        app.buttons["Cancel"].click()
        waitExists(app.el("settings.letters.public.copy"))
    }
}
