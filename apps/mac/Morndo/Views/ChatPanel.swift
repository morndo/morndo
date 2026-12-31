import SwiftUI

/// The chat floats as a card at the bottom right, 440 by 720 points, without pushing the page. Escape, its X or
/// changing page closes it (docs/design/cockpit/README.md, "Chat"). Kept as a sidebar, it stays beside the page. On a
/// decision too narrow for the decide bar beside it, it stands above the bar (`bottom`). On a coding-agent lane it holds
/// the lane's conversation and is as wide as that needs (`ChatWidth`).
struct FloatingChat: View {
    let model: AppModel
    var bottom: CGFloat = DecisionLayout.chatInset

    var body: some View {
        GeometryReader { proxy in
            ChatPanel(model: model)
                .frame(width: ChatWidth.floating(lane: model.conversationLane != nil, page: proxy.size.width),
                       height: max(0, min(720, proxy.size.height - 58 - bottom)))
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
                .padding([.top, .leading, .trailing], DecisionLayout.chatInset)
                .padding(.bottom, bottom)
        }
    }
}

struct ChatPanel: View {
    let model: AppModel
    /// Kept as a sidebar: full height beside the page, no card around it, no close button.
    var docked = false
    @FocusState private var composing: Bool

    private var chat: ChatModel { model.chat }

    var body: some View {
        Group {
            if let lane = model.conversationLane {
                LaneChat(model: model, lane: lane, docked: docked, asManager: model.chatIsManagerSession)
            } else {
                VStack(alignment: .leading, spacing: 14) {
                    ChatHeader(model: model, docked: docked, title: title, sub: sub)
                    if chat.pointsToManager {
                        Button("Open Manager chat") {
                            model.navigate(to: .manager)
                            if !model.chatOpen { model.toggleChat() }
                        }
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                        .accessibilityIdentifier("chat.openManager")
                        Spacer(minLength: 0)
                    } else {
                        reading
                        ChatMessages(model: model)
                            .id(ChatScrollStart(place: chat.place, opening: model.chatOpening, populated: !chat.messages.isEmpty))
                    }
                    if let words = chat.actionFailure {
                        FailureLine(words: words, id: "chat.failure") { chat.dismissFailure() }
                    }
                    if !chat.pointsToManager { composer }
                }
                .onAppear { takeKeyboard() }
                .onChange(of: chat.focusRequest) { _, _ in takeKeyboard() }
            }
        }
        .padding(.top, docked ? 8 : 14).padding(.horizontal, ChatWidth.panelSides).padding(.bottom, 16)
        .background {
            if docked {
                Palette.raised
            } else {
                RoundedRectangle(cornerRadius: Tokens.Radius.r2xl).fill(Palette.raised)
            }
        }
        .overlay {
            if !docked {
                RoundedRectangle(cornerRadius: Tokens.Radius.r2xl).stroke(Palette.rim, lineWidth: 1).allowsHitTesting(false)
            }
        }
        .overlay(alignment: .leading) {
            if docked { Rectangle().fill(Palette.line).frame(width: 1).allowsHitTesting(false) }
        }
        .shadow(color: .black.opacity(docked ? 0 : 0.62), radius: 40, y: 28)
        .shadow(color: .black.opacity(docked ? 0 : 0.4), radius: 6, y: 2)
        .landmark("chat.panel", label: "Chat")
    }

    /// The composer takes the keyboard, and asks again a moment later: the click that opened the chat (Change something
    /// on the decide bar) may still be handing the keyboard around as the chat appears.
    private func takeKeyboard() {
        composing = true
        for delay in [0.05, 0.3] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { composing = true }
        }
    }

    /// The thread's own name, or what the page is when the hub calls it just "Chat".
    private var title: String {
        let named = chat.thread?.title.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !named.isEmpty, named != "Chat" { return LaneTitle.short(named) }
        switch chat.place?.page.kind {
        case .decision? where model.decision != nil: return model.decision?.breadcrumb.last ?? "Decision"
        case .lane?: if case .lane(let id) = model.page, let title = model.laneTitle(id) { return title }
        default: break
        }
        return named.isEmpty ? "Manager" : named
    }

    /// The one line under the title: the hub's, or what this chat is for.
    private var sub: String? {
        if let given = chat.thread?.sub?.trimmingCharacters(in: .whitespacesAndNewlines), !given.isEmpty { return given }
        guard chat.thread != nil else { return nil }
        switch chat.place?.page.kind {
        case .decision?: return "You and the Manager, about this decision. Nothing else lives here."
        case .lane?: return "You, the Manager and this lane's agents. Nothing else lives here."
        case .topic?: return "You and the topic's agents."
        default: return "Your chief of staff. It knows every topic and every lane."
        }
    }

    /// What the chat reads with you (`.ctx`): "Reading this decision and its numbers".
    @ViewBuilder private var reading: some View {
        if let reading = chat.thread?.reading {
            HStack(spacing: 7) {
                IconView(name: chat.place?.page.kind == .decision ? "decide" : "file", size: 13)
                Text(reading).font(Fonts.sans(Tokens.FontSize.fsXs))
            }
            .foregroundStyle(Palette.text2)
            .padding(.horizontal, 10).frame(height: 28)
            .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(Palette.fill))
            .accessibilityElement(children: .combine)
        }
    }

    /// The small composer (`.composer.s`): the words, then the plus, the engine and Send.
    private var composer: some View {
        @Bindable var chat = chat
        return ComposerFrame(
            size: .small,
            focused: composing,
            addID: "chat.add",
            onAddLink: { chat.draft = ComposerLink.appending($0, to: chat.draft) },
            button: .send(enabled: chat.canSend && !chat.sending),
            sendID: "chat.send", stopID: "chat.stop",
            onSend: { Task { await chat.send() } }
        ) {
            TextField(chat.placeholder, text: $chat.draft, axis: .vertical)
                .textFieldStyle(.plain)
                .font(Fonts.sans(Tokens.FontSize.fsMd))
                .foregroundStyle(Palette.text)
                .lineLimit(1...6)
                .focused($composing)
                .caretAtEnd(focused: composing, text: chat.draft)
                .onSubmit { Task { await chat.send() } }
                .padding(.vertical, 8)
                .accessibilityIdentifier("chat.composer")
        } engine: {
            if chat.changing != nil {
                ChangeChip { chat.stopChange() }
            } else {
                EngineMenu(chat: chat)
            }
        }
    }
}

/// A new viewport starts at its bottom even when the thread finished loading before the panel appeared.
private struct ChatScrollStart: Hashable {
    let place: ChatPlace?
    let opening: Int
    let populated: Bool
}

private struct ChatMessages: View {
    let model: AppModel
    @Environment(\.motion) private var motion
    @State private var scroller = ChatScroller()

    private var chat: ChatModel { model.chat }

    var body: some View {
        let me = model.workspace?.me.id
        let newestOwn = me.flatMap { person in chat.messages.last { $0.author.id == person }?.id }
        return ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 17) {
                    if chat.nextCursor != nil {
                        Button(chat.paging ? "Loading…" : "Show earlier") {
                            if let first = chat.messages.first { scroller.keepReading(at: first.id) }
                            Task { await chat.loadEarlier() }
                        }
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                        .disabled(chat.paging)
                    }
                    ForEach(chat.messages, id: \.id) { message in
                        messageRow(message, mine: message.author.id == me, newestOwn: newestOwn)
                            .id(message.id)
                            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(ChatScroller.space)).maxY } action: {
                                scroller.row(message.id, bottom: $0)
                            }
                    }
                    if let request = changeRequest {
                        ChangeRequestRow(text: request)
                    }
                    if chat.actionFailure == nil, let failure = chat.readFailure {
                        Text(failure).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.warn)
                            .accessibilityIdentifier("chat.failure")
                    }
                    suggestions
                }
                .padding(.vertical, 2)
                .frame(maxWidth: .infinity, alignment: .leading)
                .coordinateSpace(.named(ChatScroller.space))
                .background(NoBounce { scroller.scrollView = $0 })
            }
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .defaultScrollAnchor(.top, for: .alignment)
            .scrollIndicators(.never)
            .accessibilityIdentifier("chat.messages")
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.contentSize.height - geometry.visibleRect.maxY <= 120
            } action: { _, nearBottom in
                chat.setNearBottom(nearBottom)
            }
            // To someone else's new message in 180 ms; to the person's own, and to their change request, at once (LD7).
            .onChange(of: chat.messages.last?.id) { _, last in
                let mine = chat.newestIsMine(me: model.workspace?.me.id)
                guard let last, mine || chat.shouldFollowNewest(nearBottom: scroller.nearBottom) else { return }
                scroller.scroll(to: last, .scroll(toOwn: mine), motion)
            }
            .onChange(of: chat.sentMessage.flatMap { id in chat.messages.contains(where: { $0.id == id }) ? id : nil }) { _, id in
                if let id { scroller.scroll(to: id, .sentScroll, motion) }
            }
            .onChange(of: changeRequest) { _, request in
                if request != nil { Motion.perform(.sentScroll, motion) { proxy.scrollTo(ChangeRequestRow.id, anchor: .bottom) } }
            }
        }
        .frame(maxHeight: .infinity)
    }

    @ViewBuilder private func messageRow(_ message: Cockpit.Message, mine: Bool, newestOwn: Cockpit.MessageId?) -> some View {
        if let notes = message.notes, !notes.isEmpty {
            ManagerNotesRow(message: message, notes: notes, open: chat.notesOpen(message.id)) {
                scroller.keepReading()
                chat.toggleNotes(message.id)
            }
        } else {
            VStack(alignment: mine ? .trailing : .leading, spacing: 5) {
                MessageRow(message: message, mine: mine, lane: chat.place?.page.kind == .lane)
                if let file = message.attachment {
                    Button {
                        Task { await chat.openFile(file) }
                    } label: {
                        HStack(spacing: 6) {
                            IconView(name: "file", size: 13).accessibilityHidden(true)
                            Text(verbatim: file.name).lineLimit(1).truncationMode(.middle)
                        }
                    }
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                    .padding(.leading, mine ? 0 : 34)
                    .accessibilityIdentifier("chat.file.\(message.id.rawValue)")
                }
                if mine, let delivery = message.delivery,
                   ChatMessageCopy.showsDelivery(delivery.state, for: message.id, newestOwn: newestOwn) {
                    ChatDeliveryLine(delivery: delivery, sending: chat.sending) { Task { await chat.retry(message) } }
                }
            }
            .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
        }
    }

    /// The open decision's change request, shown in its chat after the messages.
    private var changeRequest: String? {
        chat.changeRequest(of: model.decision?.view, me: model.workspace?.me.id)
    }

    @ViewBuilder private var suggestions: some View {
        let items = chat.thread?.suggestions ?? []
        if !items.isEmpty {
            FlowLayout(spacing: 6) {
                ForEach(items, id: \.self) { text in
                    Button(text) {
                        chat.draft = text
                        Task { await chat.send() }
                    }
                    .buttonStyle(.plain)
                    .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                    .padding(.horizontal, 12).frame(height: 30)
                    .overlay(Capsule().stroke(Palette.line2, lineWidth: 1).allowsHitTesting(false))
                    .accessibilityIdentifier("chat.suggestion")
                    .disabled(chat.sending)
                }
            }
        }
    }

}

/// What the chat is about, in one line under it, then keep as a sidebar and close (`.chat header`).
private struct ChatHeader: View {
    let model: AppModel
    let docked: Bool
    let title: String
    let sub: String?

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 0) {
                Text(title)
                    .font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600)).foregroundStyle(Palette.text)
                    .lineLimit(1)
                    .frame(height: 28)
                    .accessibilityIdentifier("chat.title")
                if let sub {
                    Text(sub).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted).padding(.top, -3)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("chat.sub")
                }
            }
            Spacer(minLength: 0)
            Button { model.setChatDocked(!docked) } label: { IconView(name: docked ? "float" : "dock") }
                .buttonStyle(IconButtonStyle())
                .help(docked ? "Let the chat float" : "Keep as a sidebar")
                .accessibilityLabel(docked ? "Let the chat float" : "Keep the chat as a sidebar")
                .accessibilityIdentifier("chat.dock")
            if !docked {
                Button { model.closeChat() } label: { IconView(name: "x") }
                    .buttonStyle(IconButtonStyle())
                    .accessibilityLabel("Close chat")
                    .accessibilityIdentifier("chat.close")
            }
        }
    }
}

/// A coding-agent lane's whole conversation, in the chat panel (look round 06, LD2a): thinking, tool lines, diffs, code,
/// the permission, question and plan bars above the composer, and the composer with the engine and Stop. The page shows
/// the lane's overview; asks are answered here, where their input is shown.
///
/// The Manager's own session (`asManager`, M6) is drawn the same way, but what the person writes goes to the hub's Manager
/// queue through the chat's send, the way the window's chat sends it, and the unsent words are the chat's draft for the
/// Manager's thread, so a switch between its window and its session keeps them.
struct LaneChat: View {
    let model: AppModel
    @Bindable var lane: LaneModel
    let docked: Bool
    var asManager = false

    var body: some View {
        let agent = LaneOverview.agentName(lane.view)
        VStack(alignment: .leading, spacing: 12) {
            ChatHeader(model: model, docked: docked, title: asManager ? "Manager" : lane.title,
                       sub: asManager ? "Your chief of staff. It knows every topic and every lane." : LaneOverview.chatSubtitle(lane.view))
            if let failure = lane.failure {
                FailureLine(words: failure, id: "lane.failure") { lane.dismissFailure() }
                    .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
            }
            if asManager, let words = model.chat.actionFailure {
                FailureLine(words: words, id: "chat.failure") { model.chat.dismissFailure() }
                    .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
            }
            if lane.stepUpWaiting { StepUpLine(lane: lane).clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg)) }
            if lane.attached {
                let chat = asManager ? model.chat : nil
                let sends = chat?.managerSends(for: lane.session?.sessionId)
                let conversation = lane.conversation(me: model.workspace?.me, people: model.people,
                                                     managerMessages: sends?.messages ?? [], localManagerSends: sends?.local ?? [])
                LaneTimeline(lane: lane, conversation: conversation, managerChat: chat)
                    .id(LaneChatScrollStart(place: model.chat.place, session: lane.session?.sessionId, opening: model.chatOpening))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ProgressView().controlSize(.small)
                    .accessibilityLabel("Connecting to session")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            LaneDock(lane: lane, agent: agent, manager: asManager ? model.chat : nil)
        }
    }
}

private struct LaneChatScrollStart: Hashable {
    let place: ChatPlace?
    let session: String?
    let opening: Int
}

/// Under the conversation, above the composer: the open requests in the decide bar's style, what the composer has to
/// say, and the composer (`.composer.s`) with the engine and, while a turn runs and nothing is typed, Stop.
struct LaneDock: View {
    @Bindable var lane: LaneModel
    let agent: String
    /// The chat model, when this is the Manager's session: its draft and its send are the composer's.
    var manager: ChatModel?
    @State private var editorHeight: CGFloat = LaneEditor.minHeight
    @State private var focused = false
    @Environment(\.motion) private var motion

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !lane.actions.isEmpty {
                ScrollViewReader { proxy in
                    Bounded(height: 380) { actionStack }
                        .onChange(of: lane.answerNonce) { _, _ in
                            // "Answer in the chat": the first open ask in view.
                            guard let first = lane.actions.first?.actionId else { return }
                            Motion.perform(.askScroll, motion) { proxy.scrollTo(first, anchor: .top) }
                        }
                }
            }
            if lane.ending {
                HStack(spacing: 12) {
                    Dot(color: Palette.bad)
                    Text("This lane stopped. Restart it to go on; the conversation stays.")
                        .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 8)
                    Button("Restart") { Task { await lane.changeLife("restart") } }
                        .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                        .disabled(lane.lifecyclePending || lane.isOffline)
                        .accessibilityIdentifier("lane.restart")
                }
                .padding(.leading, 14).padding(.trailing, 8).padding(.vertical, 8)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
            }
            notes
            ComposerFrame(
                size: .small,
                focused: focused,
                addID: "lane.add",
                onAddLink: { text = ComposerLink.appending($0, to: text) },
                button: ComposerButton.state(text: text, canType: manager != nil || lane.canType,
                                             sending: manager?.sending ?? lane.draft.sending,
                                             running: lane.canInterrupt, offline: lane.isOffline),
                sendID: "lane.send", stopID: "lane.stop",
                onSend: { send() },
                onStop: { Task { await lane.interrupt() } }
            ) {
                LaneEditor(text: textBinding, height: $editorHeight, focused: $focused,
                           placeholder: manager != nil ? "Tell the Manager what to do" : lane.ending ? "This lane stopped" : "Message this lane",
                           enabled: manager != nil || lane.canType, focusNonce: lane.composerFocusNonce) {
                    send()
                }
                .frame(height: editorHeight)
            } engine: {
                let engine = LaneOverview.engineName(lane.view?.session?.engine) ?? agent
                EngineButton(name: lane.modelName ?? engine, small: true, id: "lane.model") {
                    if lane.modelChoices.isEmpty {
                        Text(lane.session?.claude?.model.map { "Model: \($0)" } ?? engine)
                    } else {
                        ForEach(lane.modelChoices, id: \.value) { model in
                            Button(model.displayName ?? model.value) { Task { await lane.setModel(model.value) } }
                        }
                    }
                }
            }
        }
    }

    /// The unsent words: the lane's own, or for the Manager's session the chat's draft of its thread.
    private var text: String {
        get { manager?.draft ?? lane.draft.text }
        nonmutating set { if let manager { manager.draft = newValue } else { lane.draft.text = newValue } }
    }

    private var textBinding: Binding<String> { Binding(get: { text }, set: { text = $0 }) }

    private func send() {
        if let manager {
            let session = lane.session?.sessionId ?? lane.view?.session?.sessionId
            Task { await manager.send(managerSession: session) }
        } else {
            Task { await lane.send() }
        }
    }

    private var actionStack: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(lane.actions, id: \.actionId) { action in
                LaneActionCard(lane: lane, action: action, agent: agent)
                    .id(action.actionId)
            }
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder private var notes: some View {
        if let notice = lane.draft.notice {
            HStack(spacing: 8) {
                Dot(color: Palette.warn)
                Text(notice).foregroundStyle(Palette.text2)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                if !lane.draft.failedWithEdits {
                    Button(lane.draft.retryLabel) { Task { await lane.send(again: true) } }
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                        .disabled(!lane.canType || lane.isOffline)
                        .accessibilityIdentifier("lane.retry")
                }
                Button("Dismiss") { lane.draft.dismiss() }
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                    .accessibilityIdentifier("lane.draft.dismiss")
            }
            .font(Fonts.sans(Tokens.FontSize.fsUi))
            .padding(.horizontal, 6)
        } else if lane.queued {
            HStack(spacing: 7) {
                Image(systemName: "clock").font(.system(size: 11)).accessibilityHidden(true)
                Text("Queued for the next turn")
            }
            .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.muted)
            .padding(.horizontal, 6)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("lane.queued")
        }
    }
}

/// In the composer's engine place while it writes a change request: what Send does, and its x to ask instead.
private struct ChangeChip: View {
    let ask: () -> Void

    var body: some View {
        HStack(spacing: 5) {
            Text("Change request")
                .font(Fonts.sans(Tokens.FontSize.fsSm, weight: 500)).foregroundStyle(Palette.text2)
                .lineLimit(1)
            Button(action: ask) {
                IconView(name: "x", size: 12).foregroundStyle(Palette.muted).frame(width: 14, height: 14).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.trailing, -3)
            .help("Ask about this decision instead")
            .accessibilityLabel("Ask about this decision instead")
            .accessibilityIdentifier("chat.change.ask")
        }
        .padding(.horizontal, 10)
        .frame(height: 24)
        .background(Capsule().fill(Palette.fill))
        .fixedSize()
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Change request")
        .accessibilityIdentifier("chat.change")
    }
}

/// The decision's change request, in the reader's own bubble (`.said`), with what it is under it.
private struct ChangeRequestRow: View {
    static let id = "chat.changeRequest"
    let text: String

    var body: some View {
        VStack(alignment: .trailing, spacing: 5) {
            Text(text)
                .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.text)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 13).padding(.vertical, 9)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).fill(Palette.fill))
            Text("Sent as a change request")
                .font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 56)
        .id(Self.id)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Your change request: \(text)")
        .accessibilityIdentifier(Self.id)
    }
}

/// The model the next message goes to: Auto, or one the workspace connected.
struct EngineMenu: View {
    @Bindable var chat: ChatModel
    var small = true
    var id = "chat.model"

    var body: some View {
        EngineButton(name: name, small: small, id: id) {
            Button("Auto") { chat.engine = nil }
            ForEach(chat.engines.filter { $0.id != "auto" }, id: \.id) { engine in
                Button(engine.name) { chat.engine = engine.id }
            }
        }
        .accessibilityLabel("Model \(name)")
    }

    private var name: String {
        chat.engines.first { $0.id == chat.engine }?.name ?? "Auto"
    }
}

/// The brief composer's model menu: the palette's engines without Terminal. The ones the lanes cannot run are listed and
/// greyed ("Not in lanes yet"); the lane is filed with the one chosen, and Auto lets the hub choose.
struct DirectionEngineMenu: View {
    let model: AppModel

    var body: some View {
        EngineButton(name: model.directionEngineName, small: false, id: "brief.model") {
            ForEach(model.directionChoices, id: \.engine) { choice in
                Button(choice.title) { model.chooseDirectionEngine(choice) }
                    .disabled(!choice.enabled)
            }
        }
        .accessibilityLabel("Model \(model.directionEngineName)")
    }
}

/// One message: yours as a soft bubble on the right (`.said`); anyone else's with their avatar, name and time, then
/// the words (`.msg`).
struct MessageRow: View {
    let message: Cockpit.Message
    let mine: Bool
    let lane: Bool

    var authorName: String {
        lane && message.author.kind == .agent ? message.author.name : message.author.shortName
    }

    private var words: String? { ChatMessageCopy.words(message.text, fileName: message.attachment?.name) }

    var spokenLabel: String {
        let name = mine ? "You" : authorName
        return words.map { "\(name): \($0)" } ?? name
    }

    var body: some View {
        let attributed = words.map { PageLinkWords.plain($0) }
        let hasLinks = attributed?.runs.contains { $0.link != nil } == true
        return Group {
            if mine {
                if let attributed {
                    Text(attributed)
                        .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.text)
                        .padding(.horizontal, 13).padding(.vertical, 9)
                        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).fill(Palette.fill))
                        .padding(.leading, 56)
                }
            } else {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 10) {
                        ConversationAvatar(author: author, size: 24)
                        HStack(alignment: .firstTextBaseline, spacing: 7) {
                            Text(authorName).font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600)).foregroundStyle(Palette.text)
                            if let time = Clock.local(message.at) {
                                Text(time).font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
                            }
                        }
                    }
                    if let attributed {
                        Text(attributed)
                            .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.prose)
                            .lineSpacing(Fonts.lineSpacing(size: Tokens.FontSize.fsMd, multiple: Tokens.LineHeight.lhBody))
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                            .padding(.leading, 34)
                    }
                }
            }
        }
        .accessibilityElement(children: hasLinks ? .contain : .ignore)
        .accessibilityLabel(hasLinks ? (mine ? "You" : authorName) : spokenLabel)
        .accessibilityIdentifier("chat.message.\(message.id)")
    }

    private var author: ConversationAuthor {
        let initial = message.author.avatar.flatMap { $0.count <= 2 ? $0 : nil } ?? ConversationAuthor.initial(of: message.author.name)
        return ConversationAuthor(kind: message.author.kind == .person ? .person : .agent, name: message.author.shortName, initial: initial)
    }
}

/// The same receipt under a window chat message and a session chat message.
struct ChatDeliveryLine: View {
    let delivery: Cockpit.ManagerChatDelivery
    let sending: Bool
    let retry: () -> Void

    private var words: String {
        switch delivery.state {
        case "waiting": "Waiting for the Manager"
        case "arrived": delivery.at.flatMap { Clock.hourMinute($0) }.map { "Arrived \($0)" } ?? "Arrived"
        case "failed": "Could not be sent"
        default: "Arrival not confirmed"
        }
    }

    var body: some View {
        VStack(alignment: .trailing, spacing: 3) {
            HStack(spacing: 8) {
                Text(words)
                    .accessibilityIdentifier("chat.delivery")
                if delivery.state == "failed" {
                    Button("Try again", action: retry)
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                        .disabled(sending)
                }
            }
            if delivery.state == "failed", let reason = delivery.reason { Text(reason).multilineTextAlignment(.trailing) }
        }
        .font(Fonts.sans(Tokens.FontSize.fsSm))
        .foregroundStyle(Palette.muted)
    }
}

/// The chat's own scroll to its newest message (LD7): to someone else's in 180 ms on the strong ease-out, to the person's
/// own at once, both through `Motion.scroll`. It waits until the new message's row is laid out, then brings the row's
/// bottom to the bottom of what shows, where `scrollTo(_:anchor: .bottom)` brought it. The scroll view is the one under
/// the messages (`NoBounce` hands it over); the rows' bottoms are in the content's coordinates, from its top.
@MainActor final class ChatScroller {
    /// The messages' coordinate space: the scroll view's content, from its top.
    nonisolated static let space = "chat.messages"
    /// The scroll view under the messages; a scroll asked for before it was there starts when it is.
    weak var scrollView: NSScrollView? {
        didSet { if pending != nil { startSoon() } }
    }
    private var bottoms: [Cockpit.MessageId: CGFloat] = [:]
    private var pending: (id: Cockpit.MessageId, kind: Motion.Kind, setting: Motion.Setting)?
    private var anchor: (id: Cockpit.MessageId, bottom: CGFloat, origin: CGFloat)?

    var nearBottom: Bool {
        guard let scrollView, let document = scrollView.documentView else { return true }
        return document.frame.height - scrollView.documentVisibleRect.maxY <= 120
    }

    /// Opening a visible disclosure keeps the top of the viewport, including when a scroll was pending.
    func keepReading() {
        pending = nil
        guard let scrollView else { return }
        let y = scrollView.contentView.bounds.origin.y
        DispatchQueue.main.async { [weak scrollView] in
            guard let scrollView else { return }
            Motion.scroll(scrollView, toY: y, .sentScroll, .on)
        }
    }

    /// Older rows enter above the first visible message. Keep that message at its prior offset.
    func keepReading(at id: Cockpit.MessageId) {
        guard let bottom = bottoms[id], let scrollView else { return }
        pending = nil
        anchor = (id, bottom, scrollView.contentView.bounds.origin.y)
    }

    /// A message's row was laid out: where its bottom is in the content.
    func row(_ id: Cockpit.MessageId, bottom: CGFloat) {
        if bottoms.count > 400 { bottoms.removeAll() }
        bottoms[id] = bottom
        if let anchor, anchor.id == id, let scrollView, anchor.bottom != bottom {
            self.anchor = nil
            let y = anchor.origin + bottom - anchor.bottom
            DispatchQueue.main.async { [weak scrollView] in
                guard let scrollView else { return }
                Motion.scroll(scrollView, toY: y, .sentScroll, .on)
            }
        }
        if pending?.id == id { startSoon() }
    }

    /// Scrolls to a message once its row is laid out, as a kind of motion does.
    func scroll(to id: Cockpit.MessageId, _ kind: Motion.Kind, _ setting: Motion.Setting) {
        pending = (id, kind, setting)
        if bottoms[id] != nil { startSoon() }
    }

    /// On a later turn of the run loop, outside SwiftUI's layout.
    private func startSoon(tries: Int = 0) {
        DispatchQueue.main.asyncAfter(deadline: .now() + (tries == 0 ? 0 : 1.0 / 120)) { [weak self] in self?.start(tries: tries) }
    }

    private func start(tries: Int) {
        guard let pending, let bottom = bottoms[pending.id], let scrollView else { return }
        // AppKit sizes the content a moment after SwiftUI lays the row out, and a scroll started before that stops where
        // the content ended (look round 08's probe): it waits for the content to hold the row, a quarter second at most.
        if let document = scrollView.documentView, document.frame.height < bottom, tries < 30 {
            startSoon(tries: tries + 1)
            return
        }
        self.pending = nil
        Motion.scroll(scrollView, toY: bottom - scrollView.contentView.bounds.height, pending.kind, pending.setting)
    }
}
