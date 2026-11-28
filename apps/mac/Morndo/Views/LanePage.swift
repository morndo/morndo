import AppKit
import SwiftUI

struct LanePage: View {
    @Bindable var lane: LaneModel

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            if let detail = lane.failure {
                FailureLine(words: detail, id: "lane.failure") { lane.dismissFailure() }
            }
            if let view = lane.view, view.session == nil {
                Text(verbatim: view.standing.detail)
                    .foregroundStyle(Palette.muted)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                    .padding(26)
            } else if lane.attached {
                if lane.terminal {
                    LaneTerminal(lane: lane)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    LaneTimeline(lane: lane)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .safeAreaInset(edge: .bottom, spacing: 0) {
                            VStack(spacing: 0) {
                                actions
                                composer
                            }
                        }
                }
            } else {
                ProgressView().controlSize(.small)
                    .accessibilityLabel("Connecting to session")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Palette.bg)
        .foregroundStyle(Palette.text)
        .landmark("lane.page", label: "Lane")
        .task { await lane.monitor() }
    }

    private var header: some View {
        HStack(spacing: 14) {
            VStack(alignment: .leading, spacing: 5) {
                Text(verbatim: lane.view?.title ?? "Lane")
                    .font(Fonts.sans(20, weight: 660)).lineLimit(1)
                HStack(spacing: 10) {
                    if lane.attached, let engine = lane.view?.session?.engine {
                        Text(engine == .pty ? "Terminal" : engine == .claude ? "Claude Code" : "Session")
                            .accessibilityIdentifier("lane.engine")
                    }
                    Dot(color: lane.state == .waiting ? Palette.warn : Palette.muted)
                    Text(lane.stateWord).landmark("lane.state", label: lane.stateWord)
                }
                .font(Fonts.sans(12, weight: 500)).foregroundStyle(Palette.muted)
            }
            Spacer()
            if lane.attached {
                if lane.ending {
                    Button("Restart") { Task { await lane.changeLife("restart") } }
                        .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                        .disabled(lane.lifecyclePending || lane.isOffline)
                        .accessibilityIdentifier("lane.restart")
                }
                Menu {
                    Button("Stop lane") { Task { await lane.changeLife("stop") } }.disabled(lane.ending)
                    Button("Restart") { Task { await lane.changeLife("restart") } }.disabled(!lane.ending)
                } label: {
                    Image(systemName: "ellipsis").accessibilityLabel("Lane actions")
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
                .disabled(lane.lifecyclePending || lane.isOffline)
                .accessibilityIdentifier("lane.menu")
            }
        }
        .padding(.horizontal, 20).padding(.vertical, 12)
        .background(Palette.surface)
    }

    @ViewBuilder private var actions: some View {
        if !lane.actions.isEmpty {
            ViewThatFits(in: .vertical) {
                actionStack.fixedSize(horizontal: false, vertical: true)
                ScrollView { actionStack.background(NoBounce()) }
            }
            .frame(maxHeight: 335)
            .background(Palette.bg)
        }
    }

    private var actionStack: some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(lane.actions, id: \.actionId) { action in
                LaneActionCard(lane: lane, action: action)
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 7)
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 7) {
            LaneComposer(text: $lane.draft.text, enabled: lane.canType, focusNonce: lane.composerFocusNonce) {
                Task { await lane.send() }
            }
                .frame(height: 48)
            HStack {
                if lane.draft.failed {
                    Text("Message kept in the composer.").foregroundStyle(Palette.warn)
                    Button("Retry") { Task { await lane.send() } }
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                        .disabled(!lane.canType || lane.isOffline)
                        .accessibilityIdentifier("lane.retry")
                    Button("Dismiss") { lane.draft.dismiss() }
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                        .accessibilityIdentifier("lane.draft.dismiss")
                } else if lane.queued {
                    Text("Queued for the next turn").foregroundStyle(Palette.muted)
                        .accessibilityIdentifier("lane.queued")
                }
                Spacer()
                if lane.canInterrupt {
                    Button("Stop") { Task { await lane.interrupt() } }
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                        .disabled(lane.isOffline)
                        .accessibilityIdentifier("lane.stop")
                }
                Button("Send") { Task { await lane.send() } }
                    .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                    .disabled(!lane.canType || lane.draft.sending || lane.draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("lane.send")
            }
            .font(Fonts.sans(11))
        }
        .padding(.horizontal, 16).padding(.vertical, 9)
        .background(Palette.surface)
    }
}

private struct LaneComposer: NSViewRepresentable {
    @Binding var text: String
    var enabled: Bool
    var focusNonce: Int
    var send: () -> Void

    func makeNSView(context: Context) -> NSScrollView {
        let editor = ComposerEditor()
        editor.delegate = context.coordinator
        editor.isRichText = false
        editor.drawsBackground = false
        editor.isHorizontallyResizable = false
        editor.isVerticallyResizable = true
        editor.autoresizingMask = [.width]
        editor.textContainer?.widthTracksTextView = true
        editor.textContainerInset = NSSize(width: 6, height: 5)
        editor.font = NSFont.systemFont(ofSize: 14)
        editor.textColor = NSColor(Palette.text)
        editor.insertionPointColor = NSColor(Palette.text)
        editor.isAutomaticQuoteSubstitutionEnabled = false
        editor.isAutomaticDashSubstitutionEnabled = false
        editor.isAutomaticTextReplacementEnabled = false
        editor.isAutomaticSpellingCorrectionEnabled = false
        editor.setAccessibilityIdentifier("lane.composer")
        editor.setAccessibilityLabel("Message")
        let scroll = NSScrollView()
        scroll.drawsBackground = true
        scroll.backgroundColor = NSColor(Palette.frame)
        scroll.hasVerticalScroller = true
        scroll.autohidesScrollers = true
        scroll.documentView = editor
        scroll.wantsLayer = true
        scroll.layer?.cornerRadius = 7
        return scroll
    }

    func updateNSView(_ view: NSScrollView, context: Context) {
        context.coordinator.owner = self
        guard let editor = view.documentView as? ComposerEditor else { return }
        if editor.string != text { editor.string = text }
        editor.isEditable = enabled
        editor.setAccessibilityEnabled(enabled)
        editor.send = send
        if focusNonce != 0, focusNonce != context.coordinator.appliedNonce, editor.window != nil {
            context.coordinator.appliedNonce = focusNonce
            FirstResponder.claim(editor)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(owner: self) }

    final class Coordinator: NSObject, NSTextViewDelegate {
        var owner: LaneComposer
        var appliedNonce = 0
        init(owner: LaneComposer) { self.owner = owner }

        func textDidChange(_ notification: Notification) {
            guard let editor = notification.object as? NSTextView else { return }
            owner.text = editor.string
        }
    }

    final class ComposerEditor: NSTextView {
        var send: (() -> Void)?

        override func keyDown(with event: NSEvent) {
            if isEditable, !hasMarkedText(), event.keyCode == 36 || event.keyCode == 76 {
                if event.modifierFlags.contains(.shift) { insertNewline(nil) }
                else { send?() }
                return
            }
            super.keyDown(with: event)
        }
    }
}
