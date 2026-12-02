// Comment mode captures, not a check: the app's window in the states the sketch's frames show (frames/lines.txt of the
// approved sketch), for the side-by-side page, and the steps of a walk through the mode by hand. It runs only when the
// runner is given a folder (TEST_RUNNER_MORNDO_COMMENT_DIR); each state is an attachment named <module>-<frame> of the
// test result (the sandboxed runner may not write outside its container; the attachments are exported after the run).
// The window is the sketch's (1360 x 860) and, for the owner's two bugs, the smallest (860 x 560). Made-up data only.

import AppKit
import XCTest

final class CommentCaptureTests: XCTestCase {
    override func setUp() { continueAfterFailure = true }

    private var folder: String? {
        let value = ProcessInfo.processInfo.environment["MORNDO_COMMENT_DIR"]
        return value?.isEmpty == false ? value : nil
    }

    @MainActor private func take(_ app: XCUIApplication, _ name: String, settle: Double = 1.0) async throws {
        try await Task.sleep(for: .seconds(settle))
        let png = app.windows.firstMatch.screenshot().pngRepresentation
        if let folder { try? png.write(to: URL(fileURLWithPath: folder).appending(path: name + ".png")) }
        let attachment = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    /// How wide a text stands in the page's face (the bundled Schibsted Grotesk, as the app draws the chart's words), so a
    /// drag can start at a word; the system face when the font file cannot be read.
    private static func width(of text: String, size: CGFloat) -> CGFloat {
        let file = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appending(path: "Morndo/Resources/Fonts/SchibstedGrotesk.ttf")
        var font = NSFont.systemFont(ofSize: size)
        if let descriptors = CTFontManagerCreateFontDescriptorsFromURL(file as CFURL) as? [CTFontDescriptor], let first = descriptors.first {
            font = CTFontCreateWithFontDescriptor(first, size, nil) as NSFont
        }
        return ceil((text as NSString).size(withAttributes: [.font: font]).width)
    }

    @MainActor private func launch(_ hub: URL, dev: Bool = false, size: String = "1360x860") -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = [dev ? "--hub-url-dev" : "--hub-url", hub.absoluteString, "--window-size", size, "--reset-state",
                               "--defaults-suite", "com.morndo.Morndo.comment-capture"]
        app.launchInForeground()
        app.activate()
        return app
    }

    @MainActor private func rest(_ app: XCUIApplication) {
        app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: 0.028)).hover()
    }

    @MainActor private func openPartnerships(_ app: XCUIApplication) {
        let row = app.el("sidebar.group.partnerships")
        _ = row.waitForExistence(timeout: 20)
        row.rightClick()
        let open = app.menuItems["Open Partnerships"]
        _ = open.waitForExistence(timeout: 4)
        open.click()
        _ = app.el("topic.deal.1").waitForExistence(timeout: 10)
    }

    @MainActor private func send(_ app: XCUIApplication, _ text: String) {
        let field = app.el("comment.box.field")
        _ = field.waitForExistence(timeout: 5)
        field.typeText(text)
        field.typeKey(.return, modifierFlags: [])
    }

    @MainActor private func waitFor(_ element: XCUIElement, _ text: String, timeout: TimeInterval = 10) {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if element.exists, element.label.contains(text) || ((element.value as? String)?.contains(text) ?? false) { return }
            Thread.sleep(forTimeInterval: 0.2)
        }
    }

    /// The go-to-market frames: the topic page Partnerships.
    @MainActor func testCaptureTheTopicPage() async throws {
        guard folder != nil else { throw XCTSkip("Set TEST_RUNNER_MORNDO_COMMENT_DIR to capture the comment mode") }
        let gtm = try await Pool.fresh("gtm")
        let app = launch(gtm)
        openPartnerships(app)
        rest(app)
        try await take(app, "gtm-desk-01-before", settle: 2)

        app.el("toolbar.comment").click()
        _ = app.el("comment.bar").waitForExistence(timeout: 5)
        app.reveal(app.el("comment.target.item.deal.Brightmoor Retail"))
        app.el("comment.target.item.deal.Brightmoor Retail").hover()
        try await take(app, "gtm-desk-02-mode")
        app.reveal(app.el("comment.target.item.chart.forecast"))
        app.el("comment.target.item.chart.forecast").hover()
        try await take(app, "gtm-desk-03-mode-chart")

        app.reveal(app.el("comment.target.item.deal.Brightmoor Retail"))
        app.el("comment.target.item.deal.Brightmoor Retail").click()
        let field = app.el("comment.box.field")
        _ = field.waitForExistence(timeout: 5)
        field.typeText("Find out who owns partners there before the call.")
        try await take(app, "gtm-desk-04-item-box")
        field.typeKey(.return, modifierFlags: [])
        waitFor(app.el("comment.box.message.1"), "check")
        try await take(app, "gtm-desk-05-item-thread")
        app.typeKey(.escape, modifierFlags: [])

        // Words: from "Two" to the line's end, then the bubble.
        let words = app.el("comment.words.insight")
        if words.waitForExistence(timeout: 5) {
            app.reveal(words)
            // From the start of "Two" (the space before it: the quote loses spaces at its edges), so the quote is whole words.
            let from = words.coordinate(withNormalizedOffset: .zero)
                .withOffset(CGVector(dx: Self.width(of: "Only Halden is likely. ", size: 14) - 1, dy: words.frame.height / 2))
            from.press(forDuration: 0.1, thenDragTo: words.coordinate(withNormalizedOffset: CGVector(dx: 0.985, dy: 0.5)))
            _ = app.el("comment.bubble").waitForExistence(timeout: 4)
            try await take(app, "gtm-desk-06-words-select")
            if app.el("comment.bubble").exists {
                app.el("comment.bubble").click()
                _ = field.waitForExistence(timeout: 5)
                field.typeText("Which two? Put names on it.")
                try await take(app, "gtm-desk-07-words-box")
                XCTAssertTrue(app.el("comment.box.quote").label.hasPrefix("Two more deals"), "the quote starts at a word (got \(app.el("comment.box.quote").label))")
                field.typeKey(.return, modifierFlags: [])
                waitFor(app.el("comment.box.message.1"), "check")
                try await take(app, "gtm-desk-08-words-thread")
            }
            app.typeKey(.escape, modifierFlags: [])
        }

        // A section: Funnel's pill, the To menu, Sender (the menu names each lane an agent leads, by the lane's id).
        let pill = app.el("comment.section.funnel")
        if pill.waitForExistence(timeout: 5) {
            app.reveal(pill)
            pill.hover()
            try await take(app, "gtm-desk-09-section-point")
            pill.click()
            _ = field.waitForExistence(timeout: 5)
            field.typeText("Why is booking below plan?")
            app.el("comment.box.to").click()
            _ = app.el("comment.box.to.outreach-wave-2").waitForExistence(timeout: 4)
            try await take(app, "gtm-desk-10-section-to")
            app.el("comment.box.to.outreach-wave-2").click()
            field.typeKey(.return, modifierFlags: [])
            waitFor(app.el("comment.box.message.1"), "check")
            try await take(app, "gtm-desk-11-section-thread")
            send(app, "Can the follow-ups go out today?")
            waitFor(app.el("comment.box.message.3"), "check")
            try await take(app, "gtm-desk-12-reply")
            app.el("comment.box.resolve").click()
            _ = app.el("comment.undo").waitForExistence(timeout: 4)
            // The pointer rests off the page (where Resolve was it is over the chart, which it would ring and name).
            rest(app)
            try await take(app, "gtm-desk-13-resolved", settle: 0.6)
        }

        app.el("toolbar.comment.count").click()
        _ = app.el("comment.panel").waitForExistence(timeout: 4)
        try await take(app, "gtm-desk-14-panel")
        let first = app.el("comment.panel.entry.0")
        if first.exists {
            first.click()
            try await take(app, "gtm-desk-15-panel-choose")
        }
        app.el("comment.panel.close").click()
        app.typeKey(.escape, modifierFlags: [])
        app.typeKey(.escape, modifierFlags: [])
        rest(app)
        try await take(app, "gtm-desk-16-outside")
        let count = app.el("comment.pin.item.deal.Brightmoor Retail")
        if count.exists {
            app.reveal(count)
            count.click()
            try await take(app, "gtm-desk-17-outside-open")
            app.typeKey(.escape, modifierFlags: [])
        }
    }

    /// The same page in a coloured workspace (Tide): the mode from C, the highlighted words' thread.
    @MainActor func testCaptureTheTopicPageInAColour() async throws {
        guard folder != nil else { throw XCTSkip("Set TEST_RUNNER_MORNDO_COMMENT_DIR to capture the comment mode") }
        let gtm = try await Pool.fresh("gtm")
        try await Standin(base: gtm).act(["type": "prefs.set", "theme": ["id": "tide"]])
        try await Standin(base: gtm).act(["type": "comment.create", "page": ["kind": "topic", "id": "partnerships"],
                                          "target": ["kind": "words", "item": ["kind": "chart", "id": "forecast", "label": "Forecast vs goal"],
                                                     "words": ["field": "insight", "start": 23, "end": 68, "quote": "Two more deals need an offer by early January"]],
                                          "text": "Which two? Put names on it."])
        let app = launch(gtm)
        openPartnerships(app)
        app.typeKey("c", modifierFlags: [])
        let markers = app.all(prefix: "comment.marker.")
        if let marker = markers.first {
            marker.click()
        }
        try await take(app, "gtm-desk-18-colour", settle: 2)
    }

    /// The development frames: the project page Web app.
    @MainActor func testCaptureTheProjectPage() async throws {
        guard folder != nil else { throw XCTSkip("Set TEST_RUNNER_MORNDO_COMMENT_DIR to capture the comment mode") }
        let dev = try await Pool.fresh("dev")
        let app = launch(dev, dev: true)
        let pin = app.el("sidebar.pin.p-web")
        _ = pin.waitForExistence(timeout: 20)
        pin.click()
        _ = app.el("topic.stuck.title").waitForExistence(timeout: 10)
        rest(app)
        try await take(app, "dev-desk-01-before", settle: 2)

        app.el("toolbar.comment").click()
        let task = app.el("comment.target.item.task.shipment-filters")
        _ = task.waitForExistence(timeout: 5)
        app.reveal(task)
        task.hover()
        try await take(app, "dev-desk-02-mode")
        task.click()
        let field = app.el("comment.box.field")
        _ = field.waitForExistence(timeout: 5)
        field.typeText("Can round 2 run before main is green?")
        try await take(app, "dev-desk-03-item-box")
        field.typeKey(.return, modifierFlags: [])
        waitFor(app.el("comment.box.message.1"), "check")
        try await take(app, "dev-desk-04-item-thread")
        app.typeKey(.escape, modifierFlags: [])

        let words = app.el("comment.words.detail")
        if words.waitForExistence(timeout: 5) {
            app.reveal(words)
            words.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.75)).doubleClick()
            if app.el("comment.bubble").waitForExistence(timeout: 4) {
                app.el("comment.bubble").click()
                send(app, "Is pinning safe for the release?")
                waitFor(app.el("comment.box.message.1"), "check")
                try await take(app, "dev-desk-05-words-thread")
            }
            app.typeKey(.escape, modifierFlags: [])
        }

        let lanes = app.el("comment.section.crew")
        if lanes.waitForExistence(timeout: 5) {
            app.reveal(lanes)
            lanes.click()
            send(app, "Who takes the session library upgrade?")
            waitFor(app.el("comment.box.message.1"), "check")
            try await take(app, "dev-desk-06-section-thread")
            app.typeKey(.escape, modifierFlags: [])
        }

        app.el("toolbar.comment.count").click()
        _ = app.el("comment.panel").waitForExistence(timeout: 4)
        try await take(app, "dev-desk-07-panel")
        app.el("comment.panel.close").click()
        app.typeKey(.escape, modifierFlags: [])
        rest(app)
        try await take(app, "dev-desk-08-outside")

        app.typeKey("c", modifierFlags: [])
        let failing = app.el("comment.target.item.check.check-5")
        var tabs = 0
        while failing.exists, !failing.isSelected, tabs < 20 {
            app.typeKey(.tab, modifierFlags: [])
            tabs += 1
        }
        try await take(app, "dev-desk-09-keyboard", settle: 0.6)
        app.typeKey(.return, modifierFlags: [])
        try await take(app, "dev-desk-10-keyboard-box", settle: 0.8)
        app.typeKey(.escape, modifierFlags: [])
    }

    /// The owner's two bugs at the smallest window: one badge, inside the window, clear of the pills, as Tab goes round.
    @MainActor func testCaptureTheBadgeAtTheSmallestWindow() async throws {
        guard folder != nil else { throw XCTSkip("Set TEST_RUNNER_MORNDO_COMMENT_DIR to capture the comment mode") }
        let gtm = try await Pool.fresh("gtm")
        let app = launch(gtm, size: "860x560")
        openPartnerships(app)
        app.el("toolbar.comment").click()
        for index in 1...9 {
            app.typeKey(.tab, modifierFlags: [])
            try await take(app, String(format: "small-%02d-tab", index), settle: 0.6)
        }
        app.reveal(app.el("comment.target.item.deal.Halden Freight Network"))
        app.el("comment.target.item.deal.Halden Freight Network").hover()
        try await take(app, "small-10-pointer", settle: 0.6)
    }
}
