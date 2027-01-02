import AppKit
import SwiftUI

/// The window: the sidebar on the frame, the page flush beside it, the palette over everything.
struct RootView: View {
    @Bindable var model: AppModel
    @State private var keys = KeyMonitor()

    var body: some View {
        ZStack {
            FrameGround()
            if model.needsAddress {
                AddressSetup(model: model)
            } else if model.needsSignIn {
                // The hub refused this Mac, or the sheet is open: its address and Sign in, never its pages.
                SignInPage(model: model)
            } else {
                HStack(spacing: 0) {
                    if model.sidebarVisible {
                        // The frame around the sidebar: the window's 8 points at the left and 4 before the page.
                        SidebarPane(model: model)
                            .frame(width: model.sidebarWidth + SidebarFrame.inset)
                            .motionTransition(.sidebar)
                    }
                    PagePane(model: model)
                }
                .overlay(alignment: .leading) {
                    if model.sidebarVisible {
                        SidebarEdge(
                            width: model.sidebarWidth,
                            onResize: { model.setSidebarWidth($0) },
                            onReset: { model.resetSidebarWidth() },
                            onNudge: { model.nudgeSidebar(by: $0) }
                        )
                        .frame(width: 10)
                        .offset(x: model.sidebarWidth + SidebarFrame.inset - 5)
                    }
                }
            }
            if !model.needsAddress { WorkspacePopLayer(model: model) }
            if model.paletteOpen {
                PaletteView(model: model)
                    .motionTransition(.palette)
                // A lane filed from the palette says so above its veil, where the page's receipts stand.
                if let toast = model.toast {
                    ToastView(text: toast, open: model.toastLane == nil ? nil : { model.openToastLane() }) { model.dismissToast() }
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                        .padding(.bottom, 24)
                        .padding(.leading, model.sidebarVisible && !model.needsAddress && !model.needsSignIn ? model.sidebarWidth + SidebarFrame.inset : 0)
                        .padding(.trailing, model.chatDocked && model.chatOpen ? model.dockedChatWidth() : 0)
                }
            }
        }
        .environment(\.openURL, OpenURLAction { url in
            guard url.scheme?.lowercased() == AppScheme.name else { return .systemAction }
            guard let place = LinkPlace.parse(url: url) else { return .discarded }
            Task { await model.open(place: place) }
            return .handled
        })
        .ignoresSafeArea()
        .background(WindowFrameColour(colour: Palette.frame))
        // Where SwiftUI's keyboard focus is among the comment mode's surfaces, for the mode's keys.
        .background(CommentFocusReader(comments: model.comments))
        // A key's move snaps, a click's eases (LD7): the model notes which started it as it makes the move.
        .motionAnimation(.sidebar, value: model.sidebarVisible, by: model.panelTrigger)
        .sheet(isPresented: $model.addressSheetOpen) { AddressSheet(model: model) }
        .sheet(isPresented: Binding(get: { model.laneCloseConfirmation != nil }, set: { open in
            if !open { model.cancelLaneClose() }
        })) {
            if let words = model.laneCloseConfirmation, let button = model.laneCloseConfirmationButton {
                VStack(alignment: .leading, spacing: 18) {
                    Text(words).fixedSize(horizontal: false, vertical: true)
                    HStack {
                        Spacer()
                        Button("Cancel") { model.cancelLaneClose() }
                            .keyboardShortcut(.cancelAction)
                        Button(button, role: .destructive) { Task { await model.confirmLaneClose() } }
                            .accessibilityIdentifier("lane.close.confirm")
                    }
                }
                .frame(width: 320)
                .padding(24)
            }
        }
        // The sign-in with a phone: closing the sheet, by its button or by Escape, ends the request on the hub.
        .sheet(isPresented: Binding(get: { model.linkSheet != nil }, set: { open in if !open { Task { await model.closeLinkSheet() } } })) {
            if let shown = model.linkSheet { PhoneSignInSheet(model: model, shown: shown) }
        }
        // Signing a server's agent CLI in where a lane was refused: closing the sheet ends the sign-in on the hub.
        .sheet(isPresented: Binding(get: { model.cliSignIn != nil }, set: { open in
            if !open, let flow = model.cliSignIn { Task { await flow.cancel(); model.endCliSignIn() } }
        })) {
            if let flow = model.cliSignIn { CliSignInSheet(model: model, flow: flow) }
        }
        .onAppear { keys.install(model) }
    }
}

/// The window's own background, behind everything: the frame's colour, which follows the workspace colour.
private struct WindowFrameColour: NSViewRepresentable {
    let colour: Color

    func makeNSView(context: Context) -> NSView { NSView() }

    func updateNSView(_ view: NSView, context: Context) {
        let next = NSColor(colour.opacity(1))
        DispatchQueue.main.async { [weak view] in
            if let window = view?.window, window.backgroundColor != next { window.backgroundColor = next }
        }
    }
}

/// Escape closes what is on top, wherever the focus is.
@MainActor
final class KeyMonitor {
    private var monitor: Any?

    func install(_ model: AppModel) {
        guard monitor == nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            if event.keyCode == 48 { KeyboardFocus.noteTab() }
            if event.keyCode == 53, model.escape() { return nil }
            if model.laneCloseConfirmation != nil {
                return event.keyCode == 36 || event.keyCode == 76 ? nil : event
            }
            if CommentKeys.handle(event, model) { return nil }
            if !model.paletteOpen, !model.addressSheetOpen,
               event.charactersIgnoringModifiers == ".", event.modifierFlags.contains(.command),
               let lane = model.lane, lane.canInterrupt {
                Task { await lane.interrupt() }
                return nil
            }
            return event
        }
    }
}

/// The comment mode's keys, while nobody types (a field, an editable text, a terminal): C turns the mode on or off; in
/// it Tab and Shift-Tab go from target to target and Return or Space comments on the one the keyboard is on.
@MainActor
enum CommentKeys {
    /// Whether the keyboard is in something that takes typing.
    static func typing(_ window: NSWindow?) -> Bool {
        guard let responder = window?.firstResponder else { return false }
        if let text = responder as? NSTextView { return text.isEditable }
        return responder is NSTextInputClient
    }

    /// The roles of the things that take Tab, Space and Return as their own when they have the keyboard.
    private static let controlRoles: [NSAccessibility.Role] = [.button, .popUpButton, .menuButton, .checkBox, .radioButton, .link, .disclosureTriangle, .menuItem]

    /// Whether an AppKit control (a button, a menu, anything that says it is one) is the window's first responder: Tab,
    /// Space and Return are then its own, not the mode's.
    static func controlHasKeyboard(_ responder: NSResponder?, in window: NSWindow?) -> Bool {
        guard let view = responder as? NSView, view !== window?.contentView else { return false }
        if view is NSControl { return true }
        guard let role = view.accessibilityRole() else { return false }
        return controlRoles.contains(role)
    }

    /// Whether a control has the keyboard: a control of the box, the bar or the panel, as SwiftUI's focus reports it
    /// (`CommentModel.keyboardIn`), or an AppKit control that is the window's first responder. A SwiftUI control that
    /// keyboard navigation gave the keyboard is neither an AppKit control nor named by the accessibility focus: the
    /// window's first responder is then SwiftUI's own stand-in view for it, whose role is unknown, and the focused
    /// accessibility element does not say it is a button (probe, round 04).
    static func controlHasKeyboard(_ model: AppModel, in window: NSWindow?) -> Bool {
        model.comments.keyboardIn != nil || controlHasKeyboard(window?.firstResponder, in: window)
    }

    /// `control` says whether a control has the keyboard (by default `controlHasKeyboard(model, in: window)`); a test
    /// passes its own.
    static func handle(_ event: NSEvent, _ model: AppModel, controlHasKeyboard control: (() -> Bool)? = nil) -> Bool {
        guard !model.paletteOpen, !model.addressSheetOpen, !model.needsAddress, model.canToggleComments,
              event.modifierFlags.intersection([.command, .control, .option]).isEmpty,
              !typing(event.window ?? NSApp.keyWindow) else { return false }
        if event.charactersIgnoringModifiers?.lowercased() == "c", !event.modifierFlags.contains(.shift),
           model.comments.on || model.comments.hasTargets {
            model.toggleComments(byKey: true)
            return true
        }
        guard model.comments.on else { return false }
        // A control that has the keyboard (Full Keyboard Access) keeps Tab, Space and Return: the mode takes them only
        // when the page's targets have it.
        let window = event.window ?? NSApp.keyWindow
        if [48, 36, 76, 49].contains(event.keyCode),
           control?() ?? controlHasKeyboard(model, in: window) { return false }
        switch event.keyCode {
        case 48:
            model.comments.moveKey(event.modifierFlags.contains(.shift) ? -1 : 1)
            return true
        case 36, 76, 49:
            guard model.comments.keyed != nil else { return false }
            model.comments.openKeyed()
            return true
        default:
            return false
        }
    }
}

/// Where the keyboard is when nobody put it anywhere. With keyboard navigation on, AppKit hands it to the window's first
/// control (the workspace menu) when the window opens and whenever the field that held it goes away (the palette, the
/// chat), and rings that control unasked; the mock-up, a web page, leaves it with the page. Tab still moves it there.
@MainActor
enum KeyboardFocus {
    private static var lastTab: ContinuousClock.Instant?

    static func noteTab() { lastTab = .now }

    /// Whether the keyboard has just been moved by Tab or Shift-Tab.
    static var movedByTab: Bool { lastTab.map { ContinuousClock.now - $0 < .milliseconds(600) } ?? false }

    /// The window takes the keyboard back from a control that got it without Tab. A sheet's keyboard, and a field
    /// someone is typing in, are left alone.
    static func release() {
        guard let window = NSApp.keyWindow, window.sheetParent == nil, !(window.firstResponder is NSText) else { return }
        window.makeFirstResponder(nil)
    }
}

/// The page, with its toolbar: only the content scrolls.
struct PagePane: View {
    @Bindable var model: AppModel
    /// The page's size (without a chat kept beside it), for the decide bar's room beside the floating chat.
    @State private var pageSize: CGSize = .zero
    /// The decide bar's height with its foot, for the chat that stands above it on a narrow page.
    @State private var barHeight: CGFloat = 0
    @State private var letterBar: LetterFrame?
    @State private var letterViewport: LetterFrame?
    /// The page and a chat kept beside it, together: the room the docked chat shares with the page.
    @State private var paneWidth: CGFloat = 0
    /// The feed has been reconnecting for long enough to say so (`Reconnecting.grace`).
    @State private var reconnectingSaid = false
    /// The page's scroll position, to bring a comment's target into view.
    @State private var pagePosition = ScrollPosition()
    @Environment(\.motion) private var motion

    private func noticeWords(_ notice: AppModel.Notice) -> String {
        guard model.decision?.isLetter == true || (model.page == .settings && model.lettersSettingsOpen) else {
            return notice.words
        }
        switch notice {
        case .reconnecting: return "Reconnecting to Morndo's server…"
        case .unreachable: return "Morndo's server isn't answering. We'll keep trying."
        case .cannotReach: return "Morndo's server couldn't be reached. Check the server address and try again."
        case .noCockpit: return "That address doesn't serve the Morndo app. Check the server address."
        case .sidebarUnavailable: return "Morndo couldn't load the sidebar."
        }
    }

    private func noticeAction(for notice: AppModel.Notice) -> (String, () -> Void) {
        switch notice {
        case .noCockpit, .cannotReach: ("Hub address", { model.addressSheetOpen = true })
        case .reconnecting, .unreachable, .sidebarUnavailable: ("Try again", { Task { await model.retry() } })
        }
    }

    var body: some View {
        HStack(spacing: 0) {
            page
            if model.comments.panelOpen {
                // Where the chat docks: the Comments panel, while it is open; the chat comes back when it closes.
                CommentsPanel(model: model)
                    .frame(width: model.dockedChatWidth(room: paneWidth > 0 ? paneWidth : nil))
                    .motionTransition(.dockedChat)
            } else if model.chatDocked && model.chatOpen {
                // Kept as a sidebar: beside the page at the workspace's chat width, the page narrower (`--chat-w`); on a
                // coding-agent lane as wide as its conversation needs (`ChatWidth`).
                ChatPanel(model: model, docked: true)
                    .frame(width: model.dockedChatWidth(room: paneWidth > 0 ? paneWidth : nil))
                    .motionTransition(.dockedChat)
            }
        }
        .motionAnimation(.dockedChat, value: model.chatDocked && model.chatOpen, by: model.panelTrigger)
        .motionAnimation(.dockedChat, value: model.comments.panelOpen, by: model.panelTrigger)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { paneWidth = $0 }
        // Another page opens at its top, not where the last one was scrolled to.
        .onChange(of: model.page) { _, _ in pagePosition = ScrollPosition() }
    }

    private var page: some View {
        ZStack(alignment: .bottomTrailing) {
            VStack(spacing: 0) {
                Toolbar(model: model)
                Rectangle().fill(Palette.line).frame(height: 1)
                if model.comments.on && model.canToggleComments {
                    CommentBar(model: model)
                }
                if let lane = model.lane, lane.isOffline || model.connection == .offline || (model.connection == .reconnecting && reconnectingSaid) {
                    NoticeBar(words: "Offline. Reconnecting to the session…", tone: Palette.warn,
                              action: ("Try again", { Task { await lane.load() } }), id: "shell.offline")
                } else if let notice = model.notice, notice != .reconnecting || reconnectingSaid {
                    NoticeBar(
                        words: noticeWords(notice),
                        tone: notice == .reconnecting ? Palette.warn : Palette.bad,
                        action: noticeAction(for: notice)
                    )
                } else if let linkNotice = model.linkNotice {
                    NoticeBar(words: linkNotice, tone: Palette.muted, action: ("Dismiss", { model.dismissLinkNotice() }))
                }
                if let words = model.linkCheckNotice {
                    NoticeBar(words: words, tone: Palette.warn, action: ("Dismiss", { model.dismissLinkNotice() }),
                              id: "shell.link-check", actionID: "notice.link-check.dismiss")
                }
                if let words = model.laneCloseFailure(at: .page) {
                    FailureLine(words: words, id: "page.lane-close.failure") { model.dismissLaneCloseFailure() }
                }
                if let lane = model.lane {
                    LanePage(lane: lane, topic: model.laneTopic(lane.id), me: model.workspace?.me, people: model.people,
                             chatShowsLane: model.chatOpen && model.conversationLane === lane,
                             answer: { model.answerInChat() },
                             closeLane: { Task { await model.requestLaneClose(lane) } })
                        .id(lane.id)
                } else if case .ownPage = model.page {
                    PageContent(model: model).id(model.page)
                } else {
                    otherPage
                }
            }
            .background(Palette.bg)
            // A reconnection that ends within the grace says nothing: the feed's first connection at every launch
            // passes through it for a tenth of a second, and its notice flashed above the page.
            .task(id: model.connection == .reconnecting) {
                reconnectingSaid = false
                guard model.connection == .reconnecting else { return }
                try? await Task.sleep(for: Reconnecting.grace)
                if !Task.isCancelled, model.connection == .reconnecting { reconnectingSaid = true }
            }
            if model.chatOpen && !model.chatDocked && !model.comments.panelOpen {
                FloatingChat(model: model, bottom: chatBottom)
                    .motionTransition(.floatingChat)
            }
            if let words = model.comments.note {
                CommentFailureNote(words: words) { model.comments.dismissNote() }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                    .padding(.bottom, model.comments.undo != nil ? 76 : 24)
                    .motionTransition(.briefNote)
            }
            if model.comments.undo != nil {
                CommentUndoNote(model: model)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                    .padding(.bottom, model.toast != nil && !model.paletteOpen ? 72 : 24)
                    .motionTransition(.briefNote)
            }
            if let toast = model.toast, !model.paletteOpen {
                ToastView(text: toast, open: model.toastLane == nil ? nil : { model.openToastLane() }) { model.dismissToast() }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                    .padding(.bottom, 24)
                    .allowsHitTesting(true)
            }
        }
        .motionAnimation(.floatingChat, value: model.chatOpen, by: model.panelTrigger)
        .motionAnimation(.decisionBar, value: model.comments.on, by: model.panelTrigger)
        .motionAnimation(.briefNote, value: model.comments.undo)
        .motionAnimation(.briefNote, value: model.comments.note)
        .clipped()
        .onGeometryChange(for: CGSize.self) { $0.size } action: { pageSize = $0 }
    }

    /// Brings a comment target into view: a comment chosen in the panel eases there (180 ms, at once with Reduce Motion);
    /// the keyboard's next target is in view at once when it is not already (`CommentScroll`).
    private func reveal(_ key: String?, by trigger: Motion.Trigger) {
        guard let key, let frame = model.comments.frames["spot.\(key)"] else {
            if trigger == .click, key != nil { model.comments.revealed() }
            return
        }
        let shown = model.comments.visible
        if trigger == .keyboard {
            guard let y = CommentScroll.offset(toShow: frame, in: shown) else { return }
            Motion.perform(.sentScroll, motion) { pagePosition.scrollTo(y: y) }
        } else {
            Motion.perform(.chatScroll, motion) { pagePosition.scrollTo(y: max(0, frame.minY - 96)) }
            model.comments.revealed()
        }
    }

    /// Where the decide bar stands: at the column's foot, ending left of the chat while it floats open.
    private var barPlacement: DecisionLayout.BarPlacement {
        DecisionLayout.bar(page: pageSize.width, chatFloating: model.chatOpen && !model.chatDocked)
    }

    /// The floating chat's distance from the page's foot: 14, or above the decide bar where the page is too narrow for
    /// the two side by side.
    private var chatBottom: CGFloat {
        guard case .decision = model.page, model.decision?.view != nil, barPlacement.chatAbove, barHeight > 0 else {
            return DecisionLayout.chatInset
        }
        return barHeight + DecisionLayout.gap
    }

    private var otherPage: some View {
        ScrollViewReader { proxy in
            let scroll = ScrollView {
                PageContent(model: model)
                    .environment(\.letterBar, letterBar?.paneSize == pageSize ? letterBar : nil)
                    .environment(\.letterViewport, letterViewport?.paneSize == pageSize ? letterViewport : nil)
                    .environment(\.letterBarClearance, barHeight)
                    .frame(maxWidth: .infinity)
                    .commentLayer(model)
                    .background(NoBounce())
            }
            .scrollPosition($pagePosition)
            .scrollIndicators(.automatic)
            .onScrollGeometryChange(for: CGRect.self) { $0.visibleRect } action: { _, rect in
                if model.comments.source != nil, model.comments.visible != rect { model.comments.visible = rect }
            }
            .onChange(of: model.comments.reveal) { _, key in reveal(key, by: .click) }
            .onChange(of: model.comments.keyed) { _, key in
                if model.comments.lastInput == .keyboard { reveal(key, by: .keyboard) }
            }
            .onChange(of: model.brief.actionFailure?.place) { _, place in
                if model.page == .brief, place != nil { proxy.scrollTo(BriefFailureLine.scrollID) }
            }
            .onGeometryChange(for: LetterFrame?.self) { [identity = model.decision.map(ObjectIdentifier.init),
                                                        paneSize = pageSize] proxy in
                guard let identity else { return nil }
                return LetterFrame(decision: identity, frame: proxy.frame(in: .global), paneSize: paneSize)
            } action: { letterViewport = $0 }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if case .decision = model.page, let decision = model.decision {
                    DecisionBar(model: model, decision: decision, placement: barPlacement)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { barHeight = $0 }
                        .onGeometryChange(for: LetterFrame?.self) { [isLetter = decision.isLetter, paneSize = pageSize,
                                                                               identity = ObjectIdentifier(decision)] proxy in
                            guard isLetter, proxy.size.height > 0 else { return nil }
                            return LetterFrame(decision: identity, frame: proxy.frame(in: .global), paneSize: paneSize)
                        } action: { letterBar = $0 }
                } else if model.page == .manager {
                    ManagerDock(model: model)
                }
            }
            .accessibilityIdentifier("shell.content")
            #if DEBUG
            scroll.onReceive(NotificationCenter.default.publisher(for: DebugSnapshots.scrollLetterToEnd)) { _ in
                guard model.decision?.isLetter == true else { return }
                pagePosition.scrollTo(edge: .bottom)
            }
            #else
            scroll
            #endif
        }
        .id(model.page)
    }
}

private struct ToastView: View {
    /// A receipt's edge: the rim, and in a colour theme the accent at 32% over the tile-on step (`.receipt`).
    private var receiptEdge: Color {
        guard let accent = ThemeState.shared.colors.accent else { return Palette.rim }
        return Color(RGBA.mix(ThemeState.shared.colors.tileOn, accent, 0.32))
    }

    let text: String
    /// Opens what the receipt is about (the lane it filed), when it is about one.
    var open: (() -> Void)?
    let dismiss: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            IconView(name: "check", size: 14).foregroundStyle(Palette.ok)
            Text(text).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text)
            if let open {
                Button("Open", action: open)
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                    .accessibilityIdentifier("shell.toast.open")
            }
            Button(action: dismiss) { IconView(name: "x", size: 12) }
                .buttonStyle(IconButtonStyle())
                .accessibilityLabel("Dismiss")
        }
        .padding(.leading, 14).padding(.trailing, 6).padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).fill(Palette.raised))
        .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).stroke(receiptEdge, lineWidth: 1).allowsHitTesting(false))
        .shadow(color: .black.opacity(0.5), radius: 20, y: 10)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("shell.toast")
    }
}

/// The 48-point bar: sidebar, back and forward, where you are, and Chat.
struct Toolbar: View {
    @Bindable var model: AppModel
    /// The toolbar's width: on a narrow page Comment is its icon alone.
    @State private var width: CGFloat = 0

    var body: some View {
        HStack(spacing: 2) {
            Button { model.toggleSidebar() } label: { IconView(name: "panel") }
                .buttonStyle(IconButtonStyle())
                .accessibilityLabel("Show or hide the sidebar")
                .accessibilityIdentifier("toolbar.sidebar")
            Button { model.goBack() } label: { IconView(name: "left") }
                .buttonStyle(IconButtonStyle())
                .disabled(!model.canGoBack)
                .accessibilityLabel("Back")
                .accessibilityIdentifier("toolbar.back")
            Button { model.goForward() } label: { IconView(name: "right") }
                .buttonStyle(IconButtonStyle())
                .disabled(!model.canGoForward)
                .accessibilityLabel("Forward")
                .accessibilityIdentifier("toolbar.forward")
            Breadcrumb(parts: model.breadcrumb)
                .padding(.leading, Tokens.Space.sp3)
            Spacer(minLength: 8)
            if model.canToggleComments {
                CommentToolbarButtons(model: model, compact: width > 0 && width < 640)
                    .padding(.trailing, model.chatDocked ? 0 : 6)
            }
            if !model.chatDocked { chatButton }
        }
        .padding(.leading, Tokens.Space.sp2)
        .padding(.trailing, Tokens.Space.sp3)
        .frame(height: Tokens.Size.hBar)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .background(WindowDragArea())
        .landmark("shell.toolbar")
    }

    private var chatButton: some View {
        Button { model.toggleChat() } label: {
            HStack(spacing: 7) {
                IconView(name: "chat", size: 13)
                Text("Chat").font(Fonts.sans(Tokens.FontSize.fsUi, weight: 500))
            }
            .foregroundStyle(model.chatOpen ? Palette.text : Palette.text2)
            .padding(.leading, 10).padding(.trailing, 12)
            .frame(height: 30)
            .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(model.chatOpen ? Palette.fill : Palette.surface))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Chat")
        .accessibilityValue(model.chatOpen ? "open" : "closed")
        .accessibilityIdentifier("toolbar.chat")
    }
}

/// Where you are: the place above in a quiet grey, then the page itself, brighter.
struct Breadcrumb: View {
    let parts: [String]

    var body: some View {
        HStack(spacing: 6) {
            ForEach(Array(parts.enumerated()), id: \.offset) { index, part in
                let last = index == parts.count - 1
                Text(part)
                    .font(Fonts.sans(Tokens.FontSize.fsMd, weight: last ? 500 : 400))
                    .foregroundStyle(last ? Palette.text2 : Palette.muted)
                    .lineLimit(1)
                    .truncationMode(.tail)
                if !last { Text("/").font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.muted) }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(parts.joined(separator: ", "))
        .accessibilityIdentifier("shell.breadcrumb")
    }
}

/// A quiet line under the toolbar: the hub cannot be reached, or a link opened nothing; with a way to go on.
/// How long the feed reconnects before the window says so (look round 07: at launch the first connection passes through
/// the reconnecting state for 110 to 160 ms, which flashed "Reconnecting to the hub…" above the page every time).
enum Reconnecting {
    static let grace: Duration = .milliseconds(800)
}

private struct NoticeBar: View {
    let words: String
    let tone: Color
    let action: (String, () -> Void)
    var id = "shell.notice"
    var actionID = "notice.action"

    var body: some View {
        HStack(spacing: 10) {
            Dot(color: tone)
            Text(words).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
            Spacer(minLength: 8)
            Button(action.0, action: action.1)
                .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                .accessibilityIdentifier(actionID)
        }
        .padding(.horizontal, Tokens.Space.sp4)
        .padding(.vertical, 8)
        .background(Palette.surface)
        .landmark(id, label: words)
    }
}

/// What the page in front shows; it reads what the page needs when the page opens.
struct PageContent: View {
    let model: AppModel

    var body: some View {
        Group {
            switch model.page {
            case .brief: BriefPage(model: model)
            case .earlierBriefs: EarlierBriefsPage(model: model)
            case .earlierBrief(let slot): EarlierBriefPage(model: model, slot: slot)
            case .ownPages: OwnPagesList(model: model)
            case .ownPage: OwnPageView(model: model)
            case .decide: DecidePage(model: model)
            case .decision: if let decision = model.decision { DecisionPage(model: model, decision: decision) }
            case .manager: ManagerPage(model: model)
            case .topic: TopicPage(model: model)
            case .drafts: DraftsPage(model: model)
            case .pulls: PullsPage(model: model)
            case .skills: SkillsPage(model: model)
            case .settings: SettingsPage(model: model)
            case .usage: UsagePage(model: model)
            case .accounts: AccountsPage(model: model)
            default: ElsewherePage(model: model)
            }
        }
        .task(id: model.page) { await model.loadCurrentPage() }
    }
}

/// A page the Mac app does not draw yet: it says so and where to find it, instead of a blank.
struct ElsewherePage: View {
    let model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp4) {
            PageTitle(text: model.breadcrumb.last ?? model.page.title)
            Prose(text: "This page is not in the Mac app yet. It is in the web app, with the same records.")
        }
        .frame(maxWidth: 680, alignment: .leading)
        .padding(.horizontal, 36)
        .padding(.top, Tokens.Space.sp8)
        .landmark("elsewhere.page")
    }
}
