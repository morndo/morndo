import AppKit
import SwiftTerm
import SwiftUI

struct LaneTerminal: NSViewRepresentable {
    let lane: LaneModel
    /// The frame's colour now (it follows the workspace colour); read where the view is built, so a change redraws it.
    var background = Palette.frame

    func makeNSView(context: Context) -> ScreenView {
        let screen = ScreenView(frame: .zero, font: .monospacedSystemFont(ofSize: 13, weight: .regular))
        screen.nativeForegroundColor = NSColor(Palette.text)
        screen.nativeBackgroundColor = NSColor(background)
        screen.setAccessibilityElement(true)
        screen.setAccessibilityRole(.textArea)
        screen.setAccessibilityIdentifier("lane.terminal")
        screen.setAccessibilityLabel("Terminal")
        screen.terminalDelegate = context.coordinator
        context.coordinator.attach(screen)
        return screen
    }

    func updateNSView(_ screen: ScreenView, context: Context) {
        let colour = NSColor(background)
        if screen.nativeBackgroundColor != colour { screen.nativeBackgroundColor = colour }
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
    }

    @MainActor final class Coordinator: TerminalViewDelegate {
        private let lane: LaneModel
        private var resizeTask: Task<Void, Never>?
        private var lastSize: CGSize?
        private var applyingSnapshot = false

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
        func setTerminalTitle(source: TerminalView, title: String) {}
        func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
        func scrolled(source: TerminalView, position: Double) {}
        func bell(source: TerminalView) {}
        func clipboardCopy(source: TerminalView, content: Data) {}
        func clipboardRead(source: TerminalView) -> Data? { nil }
        func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
        func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
    }
}
