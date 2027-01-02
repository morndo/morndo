import XCTest

final class DecisionJourneyTests: XCTestCase {
    /// XCTest lists every button in a bar with the tab bar trait twice, one inside the other. The app's own
    /// accessibility tree has it once. The outer one carries the selected state.
    @MainActor private func tab(_ word: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label == %@", word)).firstMatch
    }

    @MainActor func testManagerSuggestion() {
        let app = launchConversation()
        XCTAssertTrue(tab("Manager", in: app).waitForExistence(timeout: 10))
        let choice = app.buttons["What is stuck?"]
        XCTAssertTrue(choice.waitForExistence(timeout: 10))
        choice.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        let field = app.descendants(matching: .any)["manager-draft"]
        XCTAssertTrue(field.value as? String == "What is stuck?")
        XCTAssertFalse(app.staticTexts["What is stuck?"].exists)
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
        XCTAssertTrue(tab("Brief", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(tab("Manager", in: app).isSelected)
    }

    @MainActor private func launchConversation() -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        let address = ProcessInfo.processInfo.environment["MORNDO_IOS_STANDIN"] ?? "http://127.0.0.1:44271"
        app.launchArguments = ["--hub-url", address, "--clear-manager-draft"]
        app.launch()
        let field = app.descendants(matching: .any)["manager-draft"]
        let manager = tab("Manager", in: app)
        XCTAssertTrue(manager.waitForExistence(timeout: 20))
        manager.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        return app
    }

    @MainActor func testManagerJourney() {
        let app = launchConversation()
        let field = app.descendants(matching: .any)["manager-draft"]
        field.tap()
        field.typeText("Check the fold")
        app.buttons["manager-send"].tap()
        let manager = tab("Manager", in: app)
        XCTAssertTrue(manager.waitForExistence(timeout: 10))
        let sentRow = app.staticTexts["Check the fold"]
        XCTAssertTrue(sentRow.waitForExistence(timeout: 10))
        XCTAssertTrue(manager.isSelected)
        XCTAssertTrue(sentRow.wait(for: \.isHittable, toEqual: true, timeout: 5))
        for label in ["What waits for me?", "What is stuck?"] {
            let suggestion = app.buttons[label]
            XCTAssertTrue(suggestion.waitForExistence(timeout: 5))
            XCTAssertTrue(suggestion.wait(for: \.isHittable, toEqual: true, timeout: 5))
        }
        field.tap()
        field.typeText("Next page")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(sentRow.exists, "The sent row disappeared when the keyboard opened.")
        XCTAssertLessThanOrEqual(sentRow.frame.maxY, field.frame.minY,
                                 "The sent row should be above the field while typing.")
        sentRow.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
        XCTAssertTrue(tab("Brief", in: app).waitForExistence(timeout: 5))
        tab("Brief", in: app).tap()
        XCTAssertFalse(field.exists)
        manager.tap()
        XCTAssertTrue(field.value as? String == "Next page")
        XCUIDevice.shared.press(.home)
        app.terminate()
        app.launchArguments.removeAll { $0 == "--clear-manager-draft" }
        app.launch()
        XCTAssertTrue(manager.waitForExistence(timeout: 20))
        manager.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 20))
        XCTAssertTrue(field.value as? String == "Next page")
    }

    @MainActor func testWorkingAgentOpensItsFiledDecision() {
        continueAfterFailure = false
        let app = XCUIApplication()
        let address = ProcessInfo.processInfo.environment["MORNDO_IOS_PLAIN"] ?? "http://127.0.0.1:44272"
        app.launchArguments = ["--hub-url", address, "--clear-manager-draft"]
        app.launch()
        let agents = tab("Agents", in: app)
        XCTAssertTrue(agents.waitForExistence(timeout: 20))
        XCTAssertTrue(tab("Brief", in: app).isSelected)
        agents.tap()
        let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "agent-row-"))
            .matching(NSPredicate(format: "label CONTAINS %@", "Labels")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        XCTAssertTrue(row.label.contains("Labels"))
        XCTAssertTrue(row.label.localizedCaseInsensitiveContains("needs you"))
        XCTAssertFalse(row.label.localizedCaseInsensitiveContains("working"))
        row.tap()
        XCTAssertTrue(app.buttons["agent-open-decision"].waitForExistence(timeout: 10))
        app.buttons["agent-open-decision"].tap()
        XCTAssertTrue(app.buttons["decision-back"].waitForExistence(timeout: 10))
        let detail = app.descendants(matching: .any)["decision-title"]
        XCTAssertTrue(detail.waitForExistence(timeout: 10))
        XCTAssertTrue(detail.label.localizedCaseInsensitiveContains("workshop labels"))
        let setup = app.staticTexts["Setup"].firstMatch
        XCTAssertTrue(setup.waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["Factor"].exists)
        XCTAssertFalse(agents.exists)
        app.buttons["decision-back"].tap()
        XCTAssertTrue(app.buttons["agent-back"].waitForExistence(timeout: 10))
        app.buttons["agent-back"].tap()
        XCTAssertTrue(agents.waitForExistence(timeout: 10))
        XCTAssertTrue(agents.isSelected)
    }

    @MainActor func testTabsScrollAndReturnFromAnAgent() {
        continueAfterFailure = false
        let app = XCUIApplication()
        let address = ProcessInfo.processInfo.environment["MORNDO_IOS_STANDIN"] ?? "http://127.0.0.1:44271"
        app.launchArguments = ["--hub-url", address, "--clear-manager-draft"]
        app.launch()
        let agents = tab("Agents", in: app)
        XCTAssertTrue(agents.waitForExistence(timeout: 20))
        if app.frame.height >= 812 {
            // The 50 pt button sits 5 pt inside the capsule, above the home indicator.
            let gap = app.frame.maxY - agents.frame.maxY
            XCTAssertGreaterThanOrEqual(gap, 24)
            XCTAssertLessThanOrEqual(gap, 40)
        }
        agents.tap()
        let row = app.buttons["agent-row-search-budget"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        let back = app.buttons["agent-back"]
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
        openBrief(app)
        app.buttons["question-count"].tap()
        let first = app.staticTexts["5 to decide"]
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

    @MainActor func testAgentSendKeepsRosterPositionAndAnotherDraft() {
        continueAfterFailure = false
        let app = XCUIApplication()
        let address = ProcessInfo.processInfo.environment["MORNDO_IOS_STANDIN"] ?? "http://127.0.0.1:44271"
        app.launchArguments = ["--hub-url", address, "--clear-manager-draft"]
        app.launch()
        let agents = tab("Agents", in: app)
        XCTAssertTrue(agents.waitForExistence(timeout: 20))
        agents.tap()
        let first = app.buttons["agent-row-search-budget"]
        let other = app.buttons["agent-row-sequence-b"]
        let back = app.buttons["agent-back"]
        let draft = app.descendants(matching: .any)["agent-draft"]
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        other.tap()
        XCTAssertTrue(draft.waitForExistence(timeout: 10))
        draft.tap()
        clear(draft)
        draft.typeText("Check the blue cover.")
        back.tap()
        XCTAssertTrue(first.waitForExistence(timeout: 10))

        // Open a row below the top of the roster and come back to that offset.
        app.swipeUp()
        let lower = app.buttons["agent-row-archive-12"]
        for _ in 0..<3 where !lower.isHittable { app.swipeUp() }
        XCTAssertTrue(lower.isHittable)
        let offset = lower.frame.minY
        lower.tap()
        XCTAssertTrue(draft.waitForExistence(timeout: 10))
        XCTAssertFalse((draft.value as? String ?? "").contains("Check the blue cover."))
        draft.tap()
        clear(draft)
        draft.typeText("Check the page count.")
        app.buttons["agent-send"].tap()
        XCTAssertTrue(app.staticTexts["Check the page count."].waitForExistence(timeout: 10))
        back.tap()
        XCTAssertTrue(lower.waitForExistence(timeout: 10))
        XCTAssertEqual(lower.frame.minY, offset, accuracy: 3)
        for _ in 0..<4 where !other.isHittable { app.swipeDown() }
        other.tap()
        XCTAssertTrue(draft.waitForExistence(timeout: 10))
        XCTAssertEqual(draft.value as? String, "Check the blue cover.")
    }

    @MainActor func testAgentShowsAnOpenableFileWithAndWithoutACaption() {
        continueAfterFailure = false
        let app = XCUIApplication()
        let address = ProcessInfo.processInfo.environment["MORNDO_IOS_STANDIN"] ?? "http://127.0.0.1:44271"
        app.launchArguments = ["--hub-url", address]
        app.launch()
        let agents = tab("Agents", in: app)
        XCTAssertTrue(agents.waitForExistence(timeout: 20))
        agents.tap()
        let row = app.buttons["agent-row-sequence-b"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        let captioned = app.buttons["offer-notes.txt"]
        XCTAssertTrue(captioned.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["The draft for review."].exists)
        XCTAssertTrue(app.buttons["offer-counts.txt"].exists)
        captioned.tap()
        XCTAssertTrue(app.textViews["Review the yearly offer before sending."].waitForExistence(timeout: 10))
    }

    @MainActor func testAnswerInOwnWordsAndTakeItBack() {
        let app = launch("MORNDO_IOS_STANDIN", "http://127.0.0.1:44271")
        openWriting(app)
        let field = app.descendants(matching: .any)["decision-draft"]
        clear(field)
        let answer = "Try the blue page"
        field.typeText(answer)
        app.buttons["send-written-answer"].tap()

        let takeBack = app.buttons["take-back"]
        XCTAssertTrue(takeBack.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts[answer].exists)
        takeBack.tap()
        XCTAssertTrue(app.buttons["choose-answer"].waitForExistence(timeout: 10))
    }

    @MainActor func testAReopenedQuestionReturnsToReadingWithoutTheTakeBackCallback() async throws {
        let address = ProcessInfo.processInfo.environment["MORNDO_IOS_STANDIN"] ?? "http://127.0.0.1:44271"
        let app = launch("MORNDO_IOS_STANDIN", address)
        let read = app.buttons["read-brief"]
        XCTAssertTrue(read.waitForExistence(timeout: 20))
        read.tap()
        let choose = app.buttons["choose-answer"]
        XCTAssertTrue(choose.waitForExistence(timeout: 10))
        choose.tap()
        let option = app.buttons["answer-option-shift"]
        option.tap()
        let commit = app.buttons["commit-answer"]
        let words = commit.label
        commit.tap()
        XCTAssertTrue(app.buttons["take-back"].waitForExistence(timeout: 10))

        app.staticTexts[words].tap() // Stop automatic advance.

        // A feed read can retire the receipt before the undo reply arrives.
        // Reopen from another client so the confirmation never calls back.
        let url = try XCTUnwrap(URL(string: address + "/api/cockpit/actions"))
        var undo = URLRequest(url: url)
        undo.httpMethod = "POST"
        undo.setValue("application/json", forHTTPHeaderField: "Content-Type")
        undo.setValue(UUID().uuidString, forHTTPHeaderField: "Idempotency-Key")
        undo.httpBody = Data(#"{"type":"decision.undo","decisionId":"d1"}"#.utf8)
        let (_, response) = try await URLSession.shared.data(for: undo)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)

        guard choose.waitForExistence(timeout: 10) else {
            XCTFail("The reopened question should start on its reading page.")
            return
        }
        choose.tap()
        XCTAssertTrue(commit.waitForExistence(timeout: 5))
        XCTAssertFalse(option.isSelected)
        XCTAssertFalse(commit.isEnabled)
    }

    @MainActor func testReadAnswerTakeBackAndReturn() {
        let app = launch("MORNDO_IOS_STANDIN", "http://127.0.0.1:44271")
        let read = app.buttons["read-brief"]
        XCTAssertTrue(read.waitForExistence(timeout: 20), "The brief should open on a question")
        XCTAssertTrue(tab("Brief", in: app).exists)
        read.tap()

        let choose = app.buttons["choose-answer"]
        XCTAssertTrue(choose.waitForExistence(timeout: 10))
        XCTAssertFalse(tab("Brief", in: app).exists)
        choose.tap()
        let commit = app.buttons["commit-answer"]
        XCTAssertTrue(commit.waitForExistence(timeout: 5))
        XCTAssertFalse(commit.isEnabled)
        XCTAssertEqual(commit.label, "Select an answer")
        let option = app.buttons["answer-option-shift"]
        option.tap()
        XCTAssertTrue(option.isSelected)
        XCTAssertTrue(commit.isEnabled)
        XCTAssertEqual(commit.label, "Move the whole \u{20AC}1,200")
        commit.tap()
        let takeBack = app.buttons["take-back"]
        XCTAssertTrue(takeBack.waitForExistence(timeout: 10))
        takeBack.tap()
        XCTAssertTrue(choose.waitForExistence(timeout: 10))

        let back = app.buttons["decision-back"]
        XCTAssertGreaterThanOrEqual(back.frame.width, 44)
        XCTAssertGreaterThanOrEqual(back.frame.height, 44)
        back.tap()
        XCTAssertTrue(read.waitForExistence(timeout: 10))

        read.tap()
        XCTAssertTrue(back.waitForExistence(timeout: 10))
        let edge = app.coordinate(withNormalizedOffset: CGVector(dx: 0.001, dy: 0.5))
        edge.press(forDuration: 0.06, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5)))
        XCTAssertTrue(read.waitForExistence(timeout: 10))
    }

    @MainActor func testCountFromAnAgentReturnsToThatAgent() {
        let app = launch("MORNDO_IOS_PLAIN", "http://127.0.0.1:44272")
        let agents = tab("Agents", in: app)
        XCTAssertTrue(agents.waitForExistence(timeout: 20))
        // The filed question has a deadline so it starts first.
        let count = app.buttons["question-count"]
        XCTAssertTrue(count.waitForExistence(timeout: 10))
        let filed = count.label
        XCTAssertEqual(filed, "1 of 4")
        app.buttons["later"].tap()
        XCTAssertNotEqual(count.label, filed)
        agents.tap()
        let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "agent-row-"))
            .matching(NSPredicate(format: "label CONTAINS %@", "Labels")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        let read = app.buttons["agent-open-decision"]
        XCTAssertTrue(read.waitForExistence(timeout: 10))
        read.tap()
        XCTAssertTrue(count.waitForExistence(timeout: 10))
        XCTAssertEqual(count.label, filed)
        count.tap()
        let back = app.buttons["one-at-a-time"]
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        XCTAssertTrue(tab("Brief", in: app).isSelected)
        back.tap()
        XCTAssertTrue(count.waitForExistence(timeout: 5))
        XCTAssertEqual(count.label, filed)
        let cover = app.descendants(matching: .any)["cover-title"]
        XCTAssertTrue(cover.label.localizedCaseInsensitiveContains("workshop labels"), cover.label)
        agents.tap()
        XCTAssertTrue(read.waitForExistence(timeout: 5))
    }

    @MainActor private func openPlainRow(_ title: String) -> XCUIApplication {
        let app = launch("MORNDO_IOS_PLAIN", "http://127.0.0.1:44272")
        let count = app.buttons["question-count"]
        XCTAssertTrue(count.waitForExistence(timeout: 20))
        count.tap()
        let row = app.buttons.matching(identifier: "open-decision")
            .matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        return app
    }

    @MainActor func testNextDropsTheExpiredRowFromTheCount() {
        let app = openPlainRow("Fold the sheet")
        let next = app.buttons["next-question"]
        XCTAssertTrue(next.waitForExistence(timeout: 10))
        next.tap()
        let count = app.buttons["question-count"]
        XCTAssertTrue(count.waitForExistence(timeout: 5))
        XCTAssertTrue(count.label.hasSuffix(" of 3"), count.label)
    }

    @MainActor func testDoneAndOwnWordsStillNameTheRecipient() {
        let app = openPlainRow("File the blue card")
        let choose = app.buttons["choose-answer"]
        XCTAssertTrue(choose.waitForExistence(timeout: 10))
        choose.tap()
        XCTAssertTrue(app.buttons["answer-approve"].exists)
        app.buttons["answer-words"].tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        let field = app.descendants(matching: .any)["decision-draft"]
        XCTAssertTrue(field.label.contains("Labels"), field.label)
        XCTAssertTrue(app.staticTexts["To Labels"].exists)
    }

    @MainActor func testLaterLeavesEarlierQuestionsOpenForVoiceOver() {
        let app = launch("MORNDO_IOS_STANDIN", "http://127.0.0.1:44271")
        let count = app.buttons["question-count"]
        XCTAssertTrue(count.waitForExistence(timeout: 20))
        for _ in 0..<4 { app.buttons["later"].tap() }
        XCTAssertEqual(count.label, "5 of 5")
        let progress = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH %@", "Question 5 of 5,")).firstMatch
        XCTAssertTrue(progress.waitForExistence(timeout: 5))
        XCTAssertTrue(progress.label.contains("4 still open"), progress.label)
    }

    @MainActor func testLaterSwipeAndTheListKeepThePlace() {
        let app = launch("MORNDO_IOS_STANDIN", "http://127.0.0.1:44271")
        let count = app.buttons["question-count"]
        XCTAssertTrue(count.waitForExistence(timeout: 20))
        XCTAssertEqual(count.label, "1 of 5")
        app.buttons["later"].tap()
        XCTAssertEqual(count.label, "2 of 5")
        app.swipeRight()
        XCTAssertEqual(count.label, "1 of 5")
        app.swipeLeft()
        XCTAssertEqual(count.label, "2 of 5")
        count.tap()
        let back = app.buttons["one-at-a-time"]
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        XCTAssertTrue(tab("Brief", in: app).exists)
        back.tap()
        XCTAssertTrue(count.waitForExistence(timeout: 5))
        XCTAssertEqual(count.label, "2 of 5")
    }

    @MainActor func testTheReadingColumnIsLeftAligned() {
        let app = launch("MORNDO_IOS_PLAIN", "http://127.0.0.1:44272")
        let read = app.buttons["read-brief"]
        XCTAssertTrue(read.waitForExistence(timeout: 20))
        read.tap()
        let heading = app.staticTexts["Options compared"]
        XCTAssertTrue(heading.waitForExistence(timeout: 10))
        XCTAssertEqual(heading.frame.minX, 22, accuracy: 2)
    }

    @MainActor func testWordsOnlyAnswerOpensFocusedAndRestoresItsDraft() {
        let app = launch("MORNDO_IOS_PLAIN", "http://127.0.0.1:44272")
        let write = app.buttons["write-answer"]
        let field = app.descendants(matching: .any)["decision-draft"]
        func open() {
            let count = app.buttons["question-count"]
            XCTAssertTrue(count.waitForExistence(timeout: 20))
            count.tap()
            let row = app.buttons.matching(identifier: "open-decision")
                .matching(NSPredicate(format: "label CONTAINS %@", "workshop note")).firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 10))
            row.tap()
            XCTAssertTrue(write.waitForExistence(timeout: 10))
            write.tap()
            XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        }
        open()
        clear(field)
        let send = app.buttons["send-written-answer"]
        XCTAssertFalse(send.isEnabled)
        field.typeText("Cover the blue labels")
        XCTAssertTrue(send.isEnabled)
        app.buttons["decision-back"].tap()
        XCTAssertTrue(write.waitForExistence(timeout: 5))
        write.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "Cover the blue labels")
        app.terminate()
        app.launch()
        openBrief(app)
        open()
        XCTAssertEqual(field.value as? String, "Cover the blue labels")
        clear(field)
    }

    @MainActor func testTheRosterSharesOneInsetAndTheQuestionStandsAboveTheChat() {
        let app = launch("MORNDO_IOS_STANDIN", "http://127.0.0.1:44271")
        let agents = tab("Agents", in: app)
        XCTAssertTrue(agents.waitForExistence(timeout: 20))
        agents.tap()
        let rows = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "agent-row-"))
        XCTAssertTrue(rows.firstMatch.waitForExistence(timeout: 10))
        let frames = rows.allElementsBoundByIndex.prefix(12).map(\.frame)
        XCTAssertGreaterThan(frames.count, 4)
        XCTAssertEqual(Set(frames.map(\.minX)).count, 1, "Every group's rows start at the same place.")
        XCTAssertEqual(Set(frames.map(\.width)).count, 1)
        let asking = rows.matching(NSPredicate(format: "label CONTAINS[c] %@", "needs you")).firstMatch
        XCTAssertTrue(asking.exists)
        asking.tap()
        let question = app.buttons["agent-open-decision"]
        XCTAssertTrue(question.waitForExistence(timeout: 10))
        let manager = app.buttons["agent-segment-manager"]
        XCTAssertTrue(manager.waitForExistence(timeout: 10))
        XCTAssertLessThanOrEqual(question.frame.maxY, manager.frame.minY, "The question stands above the chat.")
        manager.tap()
        let field = app.descendants(matching: .any)["manager-draft"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        XCTAssertTrue(app.staticTexts["To Manager"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["writing-done"].exists)
        app.buttons["writing-done"].tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 5))
    }

    @MainActor func testTheWritingBoxStandsAboveTheButton() {
        let app = launch("MORNDO_IOS_STANDIN", "http://127.0.0.1:44271")
        checkWritingBox(app)
        app.terminate()
        app.launchArguments += ["--capture-width", "320"]
        app.launch()
        openBrief(app)
        checkWritingBox(app)
    }

    @MainActor private func checkWritingBox(_ app: XCUIApplication) {
        openWriting(app)
        let field = app.descendants(matching: .any)["decision-draft"]
        clear(field)
        field.typeText(String(repeating: "Show the price on Friday after we check the mobile page. ", count: 6))
        let send = app.buttons["send-written-answer"]
        let sentence = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "If you do not answer"))
            .firstMatch
        XCTAssertTrue(sentence.exists)
        XCTAssertLessThanOrEqual(field.frame.maxY, sentence.frame.minY, "The box runs under the sentence.")
        XCTAssertLessThanOrEqual(field.frame.maxY, send.frame.minY, "The box runs under the button.")
        clear(field)
    }

    @MainActor func testWritingWithOptionsNamesTheRecipient() {
        let app = launch("MORNDO_IOS_STANDIN", "http://127.0.0.1:44271")
        openWriting(app)
        let field = app.descendants(matching: .any)["decision-draft"]
        XCTAssertTrue(field.label.contains("Site builder"), field.label)
    }

    @MainActor func testExpiredQuestionOffersNext() {
        let app = launch("MORNDO_IOS_CLOSED", "http://127.0.0.1:44273")
        XCTAssertTrue(app.buttons["1 waiting for others"].waitForExistence(timeout: 20))
        app.buttons["1 waiting for others"].tap()
        XCTAssertTrue(app.buttons["open-decision"].waitForExistence(timeout: 5))
        app.buttons["open-decision"].tap()
        XCTAssertTrue(app.buttons["next-question"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["This question expired."].exists)
        XCTAssertFalse(app.buttons["question-count"].exists)
        XCTAssertFalse(app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH %@", "Question 0 of")).firstMatch.exists)
    }

    @MainActor func testReturnFromWaitingToAllDone() {
        let app = launch("MORNDO_IOS_CLOSED", "http://127.0.0.1:44273")
        XCTAssertTrue(app.buttons["1 waiting for others"].waitForExistence(timeout: 20))
        app.buttons["1 waiting for others"].tap()
        let back = app.buttons["one-at-a-time"]
        XCTAssertTrue(back.waitForExistence(timeout: 5))
        back.tap()
        XCTAssertTrue(app.buttons["1 waiting for others"].waitForExistence(timeout: 5))
    }

    @MainActor func testTheEdgeSwipeGoesOneStepBack() {
        let app = launch("MORNDO_IOS_STANDIN", "http://127.0.0.1:44271")
        openWriting(app)
        let field = app.descendants(matching: .any)["decision-draft"]
        clear(field)
        field.typeText("Keep the old page")
        func swipeBack() {
            let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.001, dy: 0.2))
            from.press(forDuration: 0.06,
                       thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.2)))
        }
        swipeBack()
        XCTAssertTrue(app.buttons["commit-answer"].waitForExistence(timeout: 5), "Writing goes back to choosing.")
        app.buttons["answer-words"].tap()
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        XCTAssertEqual(field.value as? String, "Keep the old page")
        clear(field)
        swipeBack()
        XCTAssertTrue(app.buttons["commit-answer"].waitForExistence(timeout: 5))
        swipeBack()
        XCTAssertTrue(app.buttons["choose-answer"].waitForExistence(timeout: 5), "Choosing goes back to reading.")
        swipeBack()
        XCTAssertTrue(app.buttons["read-brief"].waitForExistence(timeout: 5), "Reading goes back to the question.")
    }

    @MainActor private func openWriting(_ app: XCUIApplication) {
        let read = app.buttons["read-brief"]
        XCTAssertTrue(read.waitForExistence(timeout: 20))
        read.tap()
        let choose = app.buttons["choose-answer"]
        XCTAssertTrue(choose.waitForExistence(timeout: 10))
        choose.tap()
        let words = app.buttons["answer-words"]
        for _ in 0..<3 where !words.isHittable { app.swipeUp() }
        words.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
    }

    /// Empties a field whatever an earlier run left in it: the tap at its far corner puts the cursor at the end.
    @MainActor private func clear(_ field: XCUIElement) {
        guard let old = field.value as? String, old != field.placeholderValue, !old.isEmpty else { return }
        field.coordinate(withNormalizedOffset: CGVector(dx: 0.98, dy: 0.9)).tap()
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: old.count))
    }

    @MainActor private func launch(_ variable: String, _ fallback: String) -> XCUIApplication {
        continueAfterFailure = false
        let app = XCUIApplication()
        let address = ProcessInfo.processInfo.environment[variable] ?? fallback
        app.launchArguments = ["--hub-url", address, "--clear-manager-draft"]
        app.launch()
        openBrief(app)
        return app
    }

    @MainActor private func openBrief(_ app: XCUIApplication) {
        let button = app.buttons["open-brief"]
        XCTAssertTrue(button.waitForExistence(timeout: 20))
        button.tap()
    }
}
