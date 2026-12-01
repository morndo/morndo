// The terminal inside a lane (mac-foundation-terminal; the owner, 2026-11-30: "the shell in morndo needs a better design
// based on our current design", "The terminal inside a lane"). The mock-up draws no terminal; its nearest language is the
// log box (docs/design/cockpit/src/shell.html, `.logbox`). These tests hold its colours to the workspace colour and to
// 4.5:1, and walk a terminal lane played by a stand-in: a hub with one terminal lane and a relay the test speaks for, the
// terminal view the lane page draws for it, and what reaches the lane when the person copies, pastes, scrolls, clears or
// the program rings or names itself. Made-up names and text only.

import AppKit
import Foundation
import Observation
import SwiftUI
import Testing
@testable import Morndo

/// WCAG 2's relative luminance and contrast ratio, measured here rather than taken from the app.
enum Measure {
    static func luminance(_ colour: RGBA) -> Double {
        func channel(_ value: Double) -> Double {
            let c = value / 255
            return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * channel(colour.red) + 0.7152 * channel(colour.green) + 0.0722 * channel(colour.blue)
    }

    static func contrast(_ a: RGBA, _ b: RGBA) -> Double {
        let (x, y) = (luminance(a), luminance(b))
        return (max(x, y) + 0.05) / (min(x, y) + 0.05)
    }
}

struct TerminalColorsTests {
    @Test func inInkTheTerminalIsTheLogBox() {
        let ink = TerminalColors(theme: .ink)
        #expect(ink.background == Tokens.Color.bg, "the page's deepest background (`--bg`)")
        #expect(ink.foreground == Tokens.Color.text2, "the second text colour (`--text-2`)")
        #expect(ink.border == Tokens.Color.line, "a line border (`--line`)")
        #expect(ink.ansi.count == 16, "the eight colours and their bright forms")
        #expect(TerminalColors.ink == ink)
        let greys = [ink.ansi[0], ink.ansi[7], ink.ansi[8], ink.ansi[15]]
        #expect(greys.allSatisfy { abs($0.red - $0.green) < 0.5 && abs($0.green - $0.blue) < 0.5 }, "Ink's neutrals stay grey: \(greys)")
    }

    @Test func aColouredWorkspaceHasAColouredTerminal() {
        let theme = ThemeColors.make(.moss, strength: ThemeChoice.defaultStrength)
        let moss = TerminalColors(theme: theme)
        #expect(moss.background == theme.bg, "the theme's own ground")
        #expect(moss.border == theme.line)
        #expect(moss.cursor == theme.accent, "the cursor in the theme's accent")
        #expect(moss != .ink)
        let black = moss.ansi[0]
        #expect(black.green > black.red && black.green > black.blue, "its greys lean to moss's green: \(black)")
        #expect(moss.selection != TerminalColors.ink.selection, "and so does the selection")
        #expect(TerminalColors(theme: .make(.sky, strength: ThemeChoice.defaultStrength)) != moss, "another colour, another terminal")
        #expect(TerminalColors(theme: .make(.moss, strength: 100)) != moss, "Strength counts")
    }

    @Test(arguments: [ThemeChoice.ink, .moss, .sky])
    func everyColourKeepsFourAndAHalfToOneAgainstTheGround(_ choice: ThemeChoice) {
        for strength in [0, ThemeChoice.defaultStrength, 100] {
            let colors = TerminalColors(theme: .make(choice.themeId, strength: strength))
            let ground = colors.background
            for (index, colour) in colors.ansi.enumerated() {
                let ratio = Measure.contrast(colour, ground)
                #expect(ratio >= 4.5, "\(choice) at \(strength): ANSI \(index) keeps \(ratio)")
            }
            #expect(Measure.contrast(colors.foreground, ground) >= 4.5, "\(choice) at \(strength): the text")
            #expect(Measure.contrast(colors.cursor, ground) >= 4.5, "\(choice) at \(strength): the cursor")
            #expect(Measure.contrast(colors.cursorText, colors.cursor) >= 4.5, "\(choice) at \(strength): a letter under the cursor")
            #expect(Measure.contrast(colors.selectionText, colors.selection) >= 4.5, "\(choice) at \(strength): selected text")
        }
    }

    @Test func everyWorkspaceColourAtEveryStrengthHoldsTheSame() {
        for choice in ThemeChoice.allCases {
            for strength in stride(from: 0, through: 100, by: 5) {
                let colors = TerminalColors(theme: .make(choice.themeId, strength: strength))
                let least = (colors.ansi + [colors.foreground, colors.cursor]).map { Measure.contrast($0, colors.background) }.min() ?? 0
                #expect(least >= 4.5, "\(choice) at \(strength): \(least)")
            }
        }
    }

    @Test func theBrightFormsAreBrighterAndTheSixteenDiffer() {
        for choice in ThemeChoice.allCases {
            let colors = TerminalColors(theme: .make(choice.themeId, strength: ThemeChoice.defaultStrength))
            for index in 0..<8 {
                #expect(Measure.luminance(colors.ansi[index + 8]) > Measure.luminance(colors.ansi[index]), "\(choice): bright \(index)")
            }
            #expect(Set(colors.ansi).count == 16, "\(choice): sixteen different colours")
        }
    }

    @Test func redStaysRedAndBlueStaysBlueInEveryColour() {
        for theme in [ThemeColors.ink, .make(.moss, strength: 100), .make(.rose, strength: 100)] {
            for offset in [0, 8] {
                let c = TerminalColors(theme: theme).ansi
                let red = c[offset + 1], green = c[offset + 2], yellow = c[offset + 3], blue = c[offset + 4]
                let magenta = c[offset + 5], cyan = c[offset + 6]
                #expect(red.red > red.green && red.red > red.blue, "red \(red)")
                #expect(green.green > green.red, "green \(green)")
                #expect(yellow.red > yellow.blue && yellow.green > yellow.blue, "yellow \(yellow)")
                #expect(blue.blue > blue.red && blue.blue > blue.green, "blue \(blue)")
                #expect(magenta.red > magenta.green && magenta.blue > magenta.green, "magenta \(magenta)")
                #expect(cyan.blue > cyan.red && cyan.green > cyan.red, "cyan \(cyan)")
            }
        }
    }

    @Test func theTypeAndTheBoxAreTheLogBoxs() {
        #expect(TerminalMetrics.size == CGFloat(Tokens.FontSize.fsXs), "the mono type at the small size (12)")
        #expect(TerminalMetrics.font == NSFont.monospacedSystemFont(ofSize: 12, weight: .regular), "the app's mono face (`Fonts.mono`)")
        #expect(TerminalMetrics.radius == CGFloat(Tokens.Radius.rMd), "the medium radius")
        #expect(TerminalMetrics.insetX == 14 && TerminalMetrics.insetY == 12, "the log box's padding, 12 by 14")
        let font = TerminalMetrics.font
        let line = (font.ascender - font.descender + font.leading) * TerminalMetrics.lineSpacing
        #expect(abs(line - 12 * 1.65) < 0.01, "a line 1.65 times the size: \(line)")
    }
}

/// A hub with one terminal lane, as the session runtime serves it: the test delivers what the relay would (the
/// connection, the snapshot, events) and reads what the lane sent through it.
final class TerminalStandIn: Hub, @unchecked Sendable {
    static let laneId: Cockpit.LaneId = "lane-shell"
    static let sessionId = "session-shell"

    let relay = Relay()
    let actionKeys = ActionKeys()
    var clockOffset: TimeInterval? { nil }
    private let lock = NSLock()
    private var listener: (@MainActor @Sendable (LaneSignal) -> Void)?
    private var commandsSent: [Data] = []

    var commands: [[String: Any]] {
        lock.withLock { commandsSent.compactMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } }
    }

    func get(_ path: String) async throws -> Data {
        guard path == "/lanes/\(Self.laneId)" else { throw HubFailure.http(status: 404, problem: nil) }
        var lane = Fixture.json("lane-session")
        lane["id"] = Self.laneId.rawValue
        lane["title"] = "A shell for checks"
        lane["session"] = ["engine": "pty", "host": "local", "sessionId": Self.sessionId, "state": "running"]
        return try JSONSerialization.data(withJSONObject: lane)
    }

    func act(_ command: Data, key: String) async throws -> Data {
        lock.withLock { commandsSent.append(command) }
        return Fixture.data("result-file")
    }

    func subscribe(_ onSignal: @escaping @Sendable (FeedSignal) -> Void) -> any FeedSubscription { MockSubscription {} }
    func close() {}

    func openLaneRelay(_ receive: @escaping @MainActor @Sendable (LaneSignal) -> Void) -> (any LaneRelay)? {
        lock.withLock { listener = receive }
        return relay
    }

    @MainActor func deliver(_ signal: LaneSignal) {
        lock.withLock { listener }?(signal)
    }

    /// The pane's snapshot: a running shell by default, with what its screen shows and the title its program set.
    static func snapshot(state: String = "running", title: String? = nil, screen text: String = "") -> SessionAPI.SessionSnapshot {
        var screen: [String: Any] = ["alternate": false, "cols": 80, "rows": 24, "cursor": ["col": 0, "row": 0], "text": text,
                                     "vt": Data(text.utf8).base64EncodedString()]
        if let title { screen["title"] = title }
        let snapshot: [String: Any] = [
            "items": [], "pendingActions": [], "screen": screen,
            "session": ["createdAt": "2026-11-30T09:00:00.000Z", "cwd": "/tmp/made-up/lane-shell", "engine": "pty", "lastSeq": 0,
                        "pendingActions": 0, "sessionId": sessionId, "state": state, "title": "A shell for checks"],
        ]
        return try! JSONDecoder().decode(SessionAPI.SessionSnapshot.self, from: JSONSerialization.data(withJSONObject: snapshot))
    }

    /// A relay event of the pane, as JSON.
    static func event(_ seq: UInt64, _ event: String) -> SessionAPI.EventEnvelope {
        let json = #"{"at":"2026-11-30T09:00:01.000Z","seq":\#(seq),"sessionId":"\#(sessionId)","event":\#(event)}"#
        return try! JSONDecoder().decode(SessionAPI.EventEnvelope.self, from: Data(json.utf8))
    }

    /// Records every call the lane makes and answers each with an empty result.
    final class Relay: LaneRelay, @unchecked Sendable {
        private let lock = NSLock()
        private var made: [(method: String, params: Data)] = []

        func call(_ method: String, params: Data, key: String?, byPerson: Bool) async throws -> Data {
            lock.withLock { made.append((method, params)) }
            return Data("{}".utf8)
        }

        func close() {}

        var methods: [String] { lock.withLock { made.map(\.method) } }

        /// Everything the lane typed into its pane (`session.input`), in order.
        var typed: Data {
            lock.withLock {
                made.filter { $0.method == "session.input" }.reduce(into: Data()) { all, call in
                    if let params = try? JSONDecoder().decode(SessionAPI.InputParams.self, from: call.params),
                       let bytes = Data(base64Encoded: params.data) { all.append(bytes) }
                }
            }
        }
    }
}

/// A terminal lane attached to its pane, and the terminal view the lane page draws for it, on a pasteboard of its own.
@MainActor
struct AttachedTerminal {
    let hub: TerminalStandIn
    let lane: LaneModel
    let coordinator: LaneTerminal.Coordinator
    let screen: LaneTerminal.ScreenView
    let status: TerminalStatus
    let board: NSPasteboard

    static func open(title: String? = nil) async -> AttachedTerminal {
        let hub = TerminalStandIn()
        let lane = LaneModel(hub: hub, id: TerminalStandIn.laneId)
        await lane.load()
        hub.deliver(.state(.connected))
        hub.deliver(.snapshot(TerminalStandIn.sessionId, TerminalStandIn.snapshot(title: title)))
        let status = TerminalStatus()
        let coordinator = LaneTerminal.Coordinator(lane: lane)
        let screen = coordinator.makeScreen(colors: .ink, status: status)
        let board = NSPasteboard(name: NSPasteboard.Name("com.morndo.tests.terminal.\(UUID().uuidString)"))
        board.clearContents()
        screen.pasteboard = board
        return AttachedTerminal(hub: hub, lane: lane, coordinator: coordinator, screen: screen, status: status, board: board)
    }

    /// What the pane prints, through the lane as the relay brings it.
    func prints(_ text: String) {
        lane.apply(.output(.init(data: Data(text.utf8).base64EncodedString())))
    }

    /// The rows the terminal shows now.
    var shown: String { (screen.accessibilityValue() as? String) ?? "" }

    func close() { board.releaseGlobally() }
}

/// Raised once, from any thread: whether an observation's change came.
final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var value = false
    var raised: Bool { lock.withLock { value } }
    func raise() { lock.withLock { value = true } }
}

/// Waits, letting the main actor run, until `condition` holds or `timeout` passes.
@MainActor
func until(_ timeout: Duration = .seconds(3), _ condition: () -> Bool) async -> Bool {
    let end = ContinuousClock.now + timeout
    while ContinuousClock.now < end {
        if condition() { return true }
        try? await Task.sleep(for: .milliseconds(20))
    }
    return condition()
}

@MainActor
struct TerminalLaneTests {
    // MARK: Copy and paste

    @Test func commandCCopiesTheSelectionAndNothingWithoutOne() async throws {
        let pane = await AttachedTerminal.open()
        defer { pane.close() }
        pane.prints("plum-42 ready\r\n")
        #expect(pane.shown.contains("plum-42 ready"))
        pane.board.setString("kept as it was", forType: .string)
        pane.screen.copy(pane.screen)
        #expect(pane.board.string(forType: .string) == "kept as it was", "no selection: the pasteboard is left alone")
        pane.screen.selectAll(nil)
        pane.screen.copy(pane.screen)
        #expect(pane.board.string(forType: .string)?.contains("plum-42 ready") == true, "the selection is on the pasteboard")
        try await Task.sleep(for: .milliseconds(100))
        #expect(pane.hub.relay.typed.isEmpty, "copying types nothing into the pane")
    }

    @Test func commandVTypesThePasteIntoTheLaneAsTypingDoes() async throws {
        let pane = await AttachedTerminal.open()
        defer { pane.close() }
        pane.board.setString("echo plum-$((6*7))\n", forType: .string)
        pane.screen.paste(pane.screen)
        let sent = Data("echo plum-$((6*7))\r".utf8)
        #expect(await until { pane.hub.relay.typed == sent }, "the paste reaches the pane through the lane's input: \(String(decoding: pane.hub.relay.typed, as: UTF8.self).debugDescription)")
        // Typing takes the same path: the delegate's send, the lane's typeTerminal, the relay's session.input.
        pane.coordinator.send(source: pane.screen, data: Array("x".utf8)[...])
        #expect(await until { pane.hub.relay.typed == sent + Data("x".utf8) })
    }

    @Test func aPasteIsBracketedWhenTheProgramAsksAndNeverCarriesAnEscape() async throws {
        let pane = await AttachedTerminal.open()
        defer { pane.close() }
        pane.prints("\u{1b}[?2004h")
        #expect(pane.screen.terminalStateSnapshot().bracketedPasteMode, "the program turned bracketed paste on")
        pane.board.setString("two\r\nlines \u{1b}[201~ end", forType: .string)
        pane.screen.paste(pane.screen)
        let sent = Data("\u{1b}[200~two\nlines  [201~ end\u{1b}[201~".utf8)
        #expect(await until { pane.hub.relay.typed == sent }, "bracketed, one line end, and the escape that would end the bracket is a space: \(String(decoding: pane.hub.relay.typed, as: UTF8.self).debugDescription)")
    }

    @Test func pastedTextIsTheTerminalsOwnPaste() {
        typealias Screen = LaneTerminal.ScreenView
        #expect(Screen.pasted("ls\n", bracketed: false) == Array("ls\r".utf8), "a line end is Return outside a bracket")
        #expect(Screen.pasted("a\r\nb", bracketed: false) == Array("a\rb".utf8), "a Windows line end is one Return")
        #expect(Screen.pasted("a\u{3}b\u{7f}", bracketed: false) == Array("a b ".utf8), "Control-C and Delete never ride along")
        #expect(Screen.pasted("tab\there", bracketed: false) == Array("tab\there".utf8), "a tab does")
        #expect(Screen.pasted("x", bracketed: true) == Array("\u{1b}[200~x\u{1b}[201~".utf8))
    }

    @Test func aPastePastTheLimitSaysSoInTheTerminalsLine() async throws {
        let pane = await AttachedTerminal.open()
        defer { pane.close() }
        pane.board.setString(String(repeating: "x", count: 1024 * 1024 + 1), forType: .string)
        pane.screen.paste(pane.screen)
        #expect(pane.lane.failure?.contains("too large") == true, "the line says the paste was too large: \(pane.lane.failure ?? "nothing")")
        try await Task.sleep(for: .milliseconds(100))
        #expect(pane.hub.relay.typed.isEmpty, "nothing of it is sent")
    }

    // MARK: The keys the terminal takes before the menu

    @Test func commandCVAndKAreTheTerminalsWhileItHoldsTheKeyboard() async {
        typealias Screen = LaneTerminal.ScreenView
        let (c, v, k, j): (UInt16, UInt16, UInt16, UInt16) = (8, 9, 40, 38)
        #expect(Screen.keyAction([.command], keyCode: c) == .copy)
        #expect(Screen.keyAction([.command], keyCode: v) == .paste)
        #expect(Screen.keyAction([.command], keyCode: k) == .clearScrollback)
        #expect(Screen.keyAction([.command, .capsLock], keyCode: k) == .clearScrollback, "Caps Lock changes nothing")
        #expect(Screen.keyAction([.command, .shift], keyCode: k) == nil)
        #expect(Screen.keyAction([.command, .option], keyCode: c) == nil)
        #expect(Screen.keyAction([.control], keyCode: c) == nil, "Control-C is the program's")
        #expect(Screen.keyAction([.command], keyCode: j) == nil, "the chat's shortcut stays the app's")
        let pane = await AttachedTerminal.open()
        defer { pane.close() }
        let key = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 0, windowNumber: 0,
                                   context: nil, characters: "k", charactersIgnoringModifiers: "k", isARepeat: false, keyCode: 40)
        #expect(key.flatMap { pane.screen.keyAction(for: $0) } == nil, "a terminal that does not hold the keyboard takes no key")
    }

    /// On a Russian layout the keys at C, V and K type "с", "м" and "л": the key's place is what makes them copy, paste and clear.
    @Test func commandCVAndKWorkOnAKeyboardWithoutLatinLetters() async {
        typealias Screen = LaneTerminal.ScreenView
        let pane = await AttachedTerminal.open()
        defer { pane.close() }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 300), styleMask: [.titled], backing: .buffered, defer: true)
        window.contentView?.addSubview(pane.screen)
        window.makeFirstResponder(pane.screen)
        for (typed, code, action) in [("с", UInt16(8), Screen.KeyAction.copy), ("м", 9, .paste), ("л", 40, .clearScrollback)] {
            let key = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 0, windowNumber: window.windowNumber,
                                       context: nil, characters: typed, charactersIgnoringModifiers: typed, isARepeat: false, keyCode: code)
            #expect(key.flatMap { Screen.keyAction($0.modifierFlags, keyCode: $0.keyCode) } == action, "\(typed) at key \(code)")
        }
    }

    /// Option types what the keyboard layout puts behind it: on a German layout [ ] { } \ | @ and ~ are Option chords,
    /// and as Meta they reached the shell as Escape and a digit. It stays Meta on the keys that carry no text.
    @Test func optionTypesTheLayoutsCharactersAndStaysMetaOnKeysWithoutText() async {
        let pane = await AttachedTerminal.open()
        defer { pane.close() }
        #expect(!pane.screen.optionAsMetaKey, "Option-6 on a German layout is ], and types ]")
        #expect(pane.screen.optionAsMetaKeyForFunctionalKeys, "Option-Left still goes back a word, Option-Backspace deletes one")
    }

    /// A program's output streams into the terminal without drawing the page again: the lane's header (which reads the
    /// conversation, by its title) is not told of it. Every relay event waits for the main thread to take it, so a page
    /// redrawn per piece of output slowed a long run down by half (`seq 1 3000`, 17 s against 12).
    @Test func outputDoesNotRedrawTheLanesHeader() async {
        let pane = await AttachedTerminal.open()
        defer { pane.close() }
        let redrawn = Flag()
        withObservationTracking { _ = pane.lane.title } onChange: { redrawn.raise() }
        pane.prints((1...50).map { "row-\($0)" }.joined(separator: "\r\n"))
        #expect(pane.shown.contains("row-50"), "the output reached the terminal")
        #expect(!redrawn.raised, "and left the conversation, and the header that reads it, alone")
    }

    @Test func commandKClearsTheViewsScrollBackOnlyAndSendsNothingToThePane() async throws {
        let pane = await AttachedTerminal.open()
        defer { pane.close() }
        pane.prints((1...200).map { "row-\($0)" }.joined(separator: "\r\n"))
        #expect(pane.screen.canScroll, "200 rows: there is scroll-back")
        pane.screen.perform(.clearScrollback)
        #expect(!pane.screen.canScroll, "the view's scroll-back is gone")
        #expect(pane.shown.contains("row-200"), "the screen itself stays")
        try await Task.sleep(for: .milliseconds(150))
        #expect(pane.hub.relay.typed.isEmpty, "nothing reaches the pane")
        #expect(!pane.hub.relay.methods.contains("session.input"))
    }

    // MARK: Scrolled up, the bottom is a button away

    @Test func scrolledUpTheBoxOffersTheBottomAndTheButtonGoesThere() async throws {
        let pane = await AttachedTerminal.open()
        defer { pane.close() }
        pane.prints((1...200).map { "row-\($0)" }.joined(separator: "\r\n"))
        #expect(!pane.status.scrolledUp, "at the bottom: no button")
        pane.screen.scrollUp(lines: 40)
        #expect(pane.status.scrolledUp, "scrolled up: Jump to bottom")
        #expect(!pane.shown.contains("row-200"))
        pane.status.jumpToBottom()
        #expect(!pane.status.scrolledUp)
        #expect(pane.screen.scrollPosition == 1)
        #expect(pane.shown.contains("row-200"))
        pane.screen.scrollUp(lines: 10)
        #expect(pane.status.scrolledUp)
        pane.screen.perform(.clearScrollback)
        #expect(!pane.status.scrolledUp, "no scroll-back left: nothing to jump to")
    }

    // MARK: The title, the bell, the keyboard, the screen reader

    @Test func theProgramsTitleIsTheLanesAndControlCharactersNeverReachTheHeader() async throws {
        let pane = await AttachedTerminal.open(title: "orchard: ~/notes")
        defer { pane.close() }
        #expect(pane.lane.terminalTitle == "orchard: ~/notes", "the snapshot's title, before any output")
        pane.prints("\u{1b}]0;vim plums.md\u{07}")
        #expect(await until { pane.lane.terminalTitle == "vim plums.md" }, "\(pane.lane.terminalTitle ?? "none")")
        pane.prints("\u{1b}]2;a\u{202e}b\u{200b}c   d\u{07}")
        #expect(await until { pane.lane.terminalTitle == "abc d" }, "no bidi override or invisible character: \(pane.lane.terminalTitle ?? "none")")
        pane.prints("\u{1b}]0;\(String(repeating: "pear ", count: 40))\u{07}")
        #expect(await until { (pane.lane.terminalTitle?.count ?? 0) <= 80 && pane.lane.terminalTitle?.hasSuffix("\u{2026}") == true },
                "a long title is cut: \(pane.lane.terminalTitle ?? "none")")
        pane.prints("\u{1b}]0;\u{07}")
        #expect(await until { pane.lane.terminalTitle == nil }, "an empty title is none")
        pane.lane.noteTerminalTitle("again")
        pane.hub.deliver(.removed(sessionID: TerminalStandIn.sessionId, reason: "gone"))
        #expect(pane.lane.terminalTitle == nil, "a pane the lane lost takes its title with it")
    }

    @Test func theBellLightsTheBorderAndNeverBeeps() async throws {
        let pane = await AttachedTerminal.open()
        defer { pane.close() }
        #expect(pane.status.bells == 0)
        pane.prints("\u{07}")
        #expect(await until { pane.status.bells == 1 }, "the box hears the bell")
        let flash = try #require(Motion.Bell.plan(.off), "a flash with Reduce Motion off")
        #expect(flash.seconds > 0 && flash.seconds <= 0.4, "short: \(flash.seconds) s")
        #expect(Motion.Bell.plan(.on) == nil, "none with Reduce Motion on")
    }

    @Test func theFocusRingFollowsTheKeyboard() async throws {
        let pane = await AttachedTerminal.open()
        defer { pane.close() }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 640, height: 360), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let holder = NSView(frame: NSRect(x: 0, y: 0, width: 640, height: 360))
        window.contentView = holder
        pane.screen.frame = holder.bounds
        holder.addSubview(pane.screen)
        defer {
            pane.screen.removeFromSuperview()
            window.close()
        }
        #expect(!pane.status.focused)
        #expect(window.makeFirstResponder(pane.screen))
        #expect(pane.status.focused, "holding the keyboard, the box shows its ring")
        #expect(window.makeFirstResponder(nil))
        #expect(!pane.status.focused, "and not once it lets go")
    }

    @Test func theAccessibilityValueStaysTheScreensText() async {
        let pane = await AttachedTerminal.open()
        defer { pane.close() }
        pane.prints("orchard ready\r\n")
        #expect(pane.screen.accessibilityIdentifier() == "lane.terminal")
        #expect(pane.screen.accessibilityRole() == .textArea)
        #expect(pane.screen.accessibilityLabel() == "Terminal")
        #expect(pane.shown.contains("orchard ready"))
    }

    @Test func theViewWearsTheWorkspacesTerminalColoursAndTheLogBoxsType() async {
        let pane = await AttachedTerminal.open()
        defer { pane.close() }
        #expect(pane.screen.font == TerminalMetrics.font)
        #expect(pane.screen.lineSpacing == TerminalMetrics.lineSpacing)
        #expect(pane.screen.nativeBackgroundColor.usingColorSpace(.sRGB) == NSColor(TerminalColors.ink.background).usingColorSpace(.sRGB))
        #expect(pane.screen.nativeForegroundColor.usingColorSpace(.sRGB) == NSColor(TerminalColors.ink.foreground).usingColorSpace(.sRGB))
        let moss = TerminalColors(theme: .make(.moss, strength: ThemeChoice.defaultStrength))
        pane.screen.paint(moss)
        #expect(pane.screen.nativeBackgroundColor.usingColorSpace(.sRGB) == NSColor(moss.background).usingColorSpace(.sRGB), "a theme change repaints it")
        #expect(pane.screen.caretColor.usingColorSpace(.sRGB) == NSColor(moss.cursor).usingColorSpace(.sRGB))
        #expect(pane.screen.selectedTextBackgroundColor.usingColorSpace(.sRGB) == NSColor(moss.selection).usingColorSpace(.sRGB))
        #expect(pane.screen.minimumContrastRatio >= 4.5, "a program's own colours keep 4.5:1 too")
    }

    // MARK: What the box says

    @Test func theBoxSaysItConnectsUntilThePaneIsAttachedAndSaysWhenThePaneIsGone() async {
        let hub = TerminalStandIn()
        let lane = LaneModel(hub: hub, id: TerminalStandIn.laneId)
        await lane.load()
        #expect(lane.terminal)
        #expect(TerminalPane(lane: lane) == .connecting, "the lane is read, its pane not attached yet")
        #expect(TerminalPane.connecting.line == "Connecting to the terminal\u{2026}", "one line says so")
        hub.deliver(.state(.connected))
        #expect(TerminalPane(lane: lane) == .connecting, "connected is not attached")
        hub.deliver(.snapshot(TerminalStandIn.sessionId, TerminalStandIn.snapshot()))
        #expect(TerminalPane(lane: lane) == .live)
        #expect(TerminalPane.live.line == nil, "a live terminal says nothing of its own")
        hub.deliver(.event(TerminalStandIn.event(1, #"{"type":"exited","code":0}"#)))
        #expect(TerminalPane(lane: lane) == .ended("The terminal has ended."), "the pane is gone, and the box says so")
        #expect(TerminalPane(lane: lane).line == "The terminal has ended.")

        let failing = TerminalStandIn()
        let other = LaneModel(hub: failing, id: TerminalStandIn.laneId)
        await other.load()
        failing.deliver(.snapshot(TerminalStandIn.sessionId, TerminalStandIn.snapshot()))
        failing.deliver(.event(TerminalStandIn.event(1, #"{"type":"exited","code":2}"#)))
        #expect(TerminalPane(lane: other) == .ended("The terminal has ended with exit code 2."))
        #expect(TerminalPane.endedWords(state: .exited, exit: .init(at: "2026-11-30T09:00:01.000Z", signal: "SIGKILL")) == "The terminal was stopped by SIGKILL.")
        #expect(TerminalPane.endedWords(state: .failed, exit: nil) == "The terminal could not run.")
    }

    @Test func reattachRestartsTheLanesPane() async {
        let pane = await AttachedTerminal.open()
        defer { pane.close() }
        pane.hub.deliver(.event(TerminalStandIn.event(1, #"{"type":"exited","code":0}"#)))
        #expect(TerminalPane(lane: pane.lane) == .ended("The terminal has ended."))
        await TerminalBox.reattach(pane.lane)
        let sent = pane.hub.commands
        #expect(sent.contains { $0["type"] as? String == "lane.act" && $0["act"] as? String == "restart" && $0["laneId"] as? String == TerminalStandIn.laneId.rawValue },
                "Reattach asks the hub to start the lane's pane again: \(sent)")
    }
}

/// A stand-in that counts how often its view is made, to see whether the modifier under test rebuilds it.
private struct CountedView: NSViewRepresentable {
    nonisolated(unsafe) static var made = 0
    func makeNSView(context: Context) -> NSView { Self.made += 1; return NSView() }
    func updateNSView(_ view: NSView, context: Context) {}
}

@MainActor
struct TerminalMotionTests {
    @Test func turningReduceMotionOnAndOffKeepsTheTerminalsView() async {
        CountedView.made = 0
        let host = NSHostingView(rootView: AnyView(CountedView().motionBell(0, in: Rectangle(), color: .red).environment(\.motion, .off)))
        host.frame = NSRect(x: 0, y: 0, width: 200, height: 100)
        host.layoutSubtreeIfNeeded()
        #expect(CountedView.made == 1)
        host.rootView = AnyView(CountedView().motionBell(0, in: Rectangle(), color: .red).environment(\.motion, .on))
        host.layoutSubtreeIfNeeded()
        host.rootView = AnyView(CountedView().motionBell(0, in: Rectangle(), color: .red).environment(\.motion, .off))
        host.layoutSubtreeIfNeeded()
        #expect(CountedView.made == 1, "the view was made \(CountedView.made) times: Reduce Motion rebuilt it")
    }
}
