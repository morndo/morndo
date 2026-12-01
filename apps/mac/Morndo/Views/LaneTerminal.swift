import AppKit
import SwiftTerm
import SwiftUI

struct LaneTerminal: NSViewRepresentable {
    let lane: LaneModel
    /// The terminal's colours now (they follow the workspace colour); read where the view is built, so a change redraws it.
    var colors = TerminalColors.ink
    /// The box around the terminal (`TerminalBox`), which shows its scroll, its bell and whether it holds the keyboard.
    let status: TerminalStatus

    func makeNSView(context: Context) -> ScreenView {
        context.coordinator.makeScreen(colors: colors, status: status)
    }

    func updateNSView(_ screen: ScreenView, context: Context) {
        screen.paint(colors)
        if !lane.isOffline { context.coordinator.sendSize(screen) }
    }

    static func dismantleNSView(_ screen: ScreenView, coordinator: Coordinator) {
        screen.terminalDelegate = nil
        coordinator.detach()
    }

    func makeCoordinator() -> Coordinator { Coordinator(lane: lane) }

    final class ScreenView: TerminalView {
        /// What the terminal sent by itself: its answers to queries and its focus reports, never a key or a paste.
        var onReply: (([UInt8]) -> Void)?

        // Only the terminal's own answers come through here; what the person types and pastes reaches the delegate by
        // `TerminalView.send(data:)`.
        nonisolated override func send(source: Terminal, data: ArraySlice<UInt8>) {
            let bytes = Array(data)
            DispatchQueue.main.async { [weak self] in
                MainActor.assumeIsolated { self?.onReply?(bytes) }
            }
        }

        override func accessibilityValue() -> Any? {
            visibleRowsText(0..<terminalDimensions.rows).joined(separator: "\n")
        }

        /// The box around this terminal, told when the terminal takes the keyboard and lets it go.
        weak var status: TerminalStatus?
        /// The pasteboard Command-C and Command-V use: the general one, or a test's own.
        var pasteboard = NSPasteboard.general
        private var painted: TerminalColors?
        private var keys: Any?

        /// The workspace's terminal colours; a change of theme repaints, the same colours again do nothing.
        func paint(_ colors: TerminalColors) {
            guard painted != colors else { return }
            painted = colors
            nativeForegroundColor = NSColor(colors.foreground)
            nativeBackgroundColor = NSColor(colors.background)
            installColors(colors.ansi.map { SwiftTerm.Color(red: Self.channel($0.red), green: Self.channel($0.green), blue: Self.channel($0.blue)) })
            caretColor = NSColor(colors.cursor)
            caretTextColor = NSColor(colors.cursorText)
            selectedTextBackgroundColor = NSColor(colors.selection)
            selectedTextForegroundColor = NSColor(colors.selectionText)
        }

        /// A design channel (0 to 255) as SwiftTerm's (0 to 65535).
        private static func channel(_ value: Double) -> UInt16 {
            UInt16((min(255, max(0, value)) * 257).rounded())
        }

        // MARK: Copy and paste

        /// Command-C: the selection on the pasteboard. Without a selection the pasteboard is left as it is.
        override func copy(_ sender: Any) {
            guard let text = getSelection(), !text.isEmpty else { return }
            pasteboard.clearContents()
            pasteboard.setString(text, forType: .string)
        }

        /// Command-V: the pasteboard's text typed into the lane by the same path as a key (`send(data:)`, the delegate,
        /// the lane's `typeTerminal`), bracketed when the program asked for that, at the bottom of the terminal.
        override func paste(_ sender: Any) {
            guard let text = pasteboard.string(forType: .string), !text.isEmpty else { return }
            let bytes = Self.pasted(text, bracketed: terminalStateSnapshot().bracketedPasteMode)
            scroll(toPosition: 1)
            send(data: bytes[...])
        }

        /// What a paste types, by SwiftTerm's own rules for a paste: a byte a terminal would take for a command (Control-C,
        /// Escape, Delete and their kin) becomes a space, a line end is Return unless the program brackets pastes
        /// (mode 2004), when the text goes between the bracket's marks. A Windows line end is one.
        static func pasted(_ text: String, bracketed: Bool) -> [UInt8] {
            let refused = TerminalPasteControls.fixedDisallowedBytes.union(TerminalPasteControls.approximateTerminalControlBytes)
            var bytes = bracketed ? EscapeSequences.bracketedPasteStart : []
            for byte in text.replacingOccurrences(of: "\r\n", with: "\n").utf8 {
                if refused.contains(byte) {
                    bytes.append(0x20)
                } else if byte == 0x0A, !bracketed {
                    bytes.append(0x0D)
                } else {
                    bytes.append(byte)
                }
            }
            if bracketed { bytes += EscapeSequences.bracketedPasteEnd }
            return bytes
        }

        // MARK: The keys the terminal takes before the menu

        /// What Command-C, Command-V and Command-K do in the terminal.
        enum KeyAction: Equatable {
            case copy, paste, clearScrollback
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            watchKeys(window != nil)
        }

        /// Command-C, Command-V and Command-K reach the terminal that holds the keyboard before the menu does (where
        /// Command-K opens the palette). SwiftTerm's own key handling is not open to a subclass, so they are taken as
        /// AppKit hands the key to the window, the way SwiftTerm's documentation says a host rebinds a chord.
        private func watchKeys(_ on: Bool) {
            if on, keys == nil {
                keys = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                    guard let self, let action = self.keyAction(for: event) else { return event }
                    self.perform(action)
                    return nil
                }
            } else if !on, let keys {
                NSEvent.removeMonitor(keys)
                self.keys = nil
            }
        }

        /// The action of a key, while this terminal holds the keyboard of the key window; nil for anything else.
        func keyAction(for event: NSEvent) -> KeyAction? {
            guard event.type == .keyDown, let window, window.isKeyWindow, window.firstResponder === self else { return nil }
            return Self.keyAction(event.modifierFlags, keyCode: event.keyCode)
        }

        /// Command alone with the key at C, V or K (by its key code, so any keyboard layout has them where its letters are
        /// not Latin); Caps Lock changes nothing, and with Shift, Option or Control it is not ours.
        static func keyAction(_ flags: NSEvent.ModifierFlags, keyCode: UInt16) -> KeyAction? {
            guard flags.intersection([.command, .shift, .option, .control]) == .command else { return nil }
            switch keyCode {
            case 8: return .copy
            case 9: return .paste
            case 40: return .clearScrollback
            default: return nil
            }
        }

        /// Command-K clears this view's scroll-back and nothing else: no byte goes to the pane, the screen stays.
        func perform(_ action: KeyAction) {
            switch action {
            case .copy: copy(self)
            case .paste: paste(self)
            case .clearScrollback: clearScrollback()
            }
        }

        // MARK: The keyboard

        override var hasFocus: Bool {
            get { super.hasFocus }
            set {
                super.hasFocus = newValue
                status?.noteFocus(newValue)
            }
        }
    }

    @MainActor final class Coordinator: TerminalViewDelegate {
        private let lane: LaneModel
        private var resizeTask: Task<Void, Never>?
        private var lastSize: CGSize?
        private var applyingSnapshot = false
        private weak var status: TerminalStatus?

        init(lane: LaneModel) { self.lane = lane }

        func attach(_ screen: ScreenView) {
            screen.onReply = { [weak self] bytes in self?.lane.typeTerminal(Data(bytes), typed: false) }
            lane.watchTerminal { [weak self, weak screen] change in
                guard let self, let screen else { return }
                switch change {
                case .reset(let snapshot):
                    applyingSnapshot = true
                    screen.resetToInitialState()
                    if let snapshot, let data = Data(base64Encoded: snapshot.vt) {
                        screen.feed(byteArray: Array(data)[...])
                    }
                    lastSize = nil
                    applyingSnapshot = false
                    status?.noteReset()
                    sendSize(screen)
                case .output(let data):
                    screen.feed(byteArray: Array(data)[...])
                }
            }
        }

        func detach() {
            resizeTask?.cancel()
            lane.watchTerminal(nil)
        }

        /// The terminal view as the lane page draws it, joined to the lane: the app's mono type at the log box's size and
        /// line height, the workspace's terminal colours, a program's own colours kept at 4.5:1 too, and what a screen
        /// reader reads.
        func makeScreen(colors: TerminalColors, status: TerminalStatus) -> ScreenView {
            let screen = ScreenView(frame: .zero, font: TerminalMetrics.font)
            screen.lineSpacing = TerminalMetrics.lineSpacing
            screen.minimumContrastRatio = TerminalColors.leastContrast
            // Option types what the keyboard layout puts behind it ([ ] { } \ | @ ~ are Option chords on a German
            // layout), and stays Meta on the keys that carry no text (Option-Left goes back a word, Option-Backspace
            // deletes one): SwiftTerm's "Option as Normal", as in iTerm2, kitty and Ghostty.
            screen.optionAsMetaKey = false
            screen.optionAsMetaKeyForFunctionalKeys = true
            screen.paint(colors)
            screen.setAccessibilityElement(true)
            screen.setAccessibilityRole(.textArea)
            screen.setAccessibilityIdentifier("lane.terminal")
            screen.setAccessibilityLabel("Terminal")
            self.status = status
            status.screen = screen
            screen.status = status
            screen.terminalDelegate = self
            attach(screen)
            return screen
        }

        func sendSize(_ screen: TerminalView) {
            guard !applyingSnapshot, screen.bounds.width > 0, screen.bounds.height > 0, !lane.isOffline,
                  lane.canType else { return }
            let size = screen.terminalDimensions
            let count = CGSize(width: size.cols, height: size.rows)
            guard lastSize != count else { return }
            lastSize = count
            resizeTask?.cancel()
            resizeTask = Task { [weak lane] in
                do { try await Task.sleep(for: .milliseconds(80)) } catch { return }
                await lane?.resizeTerminal(cols: size.cols, rows: size.rows)
            }
        }

        func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) { sendSize(source) }
        func send(source: TerminalView, data: ArraySlice<UInt8>) { lane.typeTerminal(Data(data)) }
        /// The program's title is the lane's, for its header.
        func setTerminalTitle(source: TerminalView, title: String) { lane.noteTerminalTitle(title) }
        func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
        /// Scrolled up from the bottom, the box offers Jump to bottom.
        func scrolled(source: TerminalView, position: Double) { status?.noteScroll(canScroll: source.canScroll, position: position) }
        /// The bell lights the box's border; it never sounds.
        func bell(source: TerminalView) { status?.ring() }
        /// A program does not write the person's pasteboard (OSC 52) nor read it: Command-C and Command-V are the person's.
        func clipboardCopy(source: TerminalView, content: Data) {}
        func clipboardRead(source: TerminalView) -> Data? { nil }
        func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
        func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
    }
}
