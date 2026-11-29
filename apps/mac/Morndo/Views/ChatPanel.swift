import SwiftUI

/// The chat floats as a card at the bottom right, 440 by 720 points, without pushing the page. Escape, its X or
/// changing page closes it (docs/design/cockpit/README.md, "Chat"). Kept as a sidebar, it stays beside the page. On a
/// decision too narrow for the decide bar beside it, it stands above the bar (`bottom`).
struct FloatingChat: View {
    let model: AppModel
    var bottom: CGFloat = DecisionLayout.chatInset

    var body: some View {
        GeometryReader { proxy in
            ChatPanel(model: model)
                .frame(width: min(DecisionLayout.chatWidth, proxy.size.width - 28),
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
    @Environment(\.motion) private var motion

    private var chat: ChatModel { model.chat }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            reading
            messages
            if let words = chat.actionFailure {
                FailureLine(words: words, id: "chat.failure") { chat.dismissFailure() }
            }
            composer
        }
        .padding(.top, docked ? 8 : 14).padding(.horizontal, 16).padding(.bottom, 16)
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
        .onAppear { takeKeyboard() }
        .onChange(of: chat.focusRequest) { _, _ in takeKeyboard() }
    }

    /// The composer takes the keyboard, and asks again a moment later: the click that opened the chat (Change something
    /// on the decide bar) may still be handing the keyboard around as the chat appears.
    private func takeKeyboard() {
        composing = true
        for delay in [0.05, 0.3] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { composing = true }
        }
    }

    /// What the chat is about, in one line under it, then keep as a sidebar and close (`.chat header`).
    private var header: some View {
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

    private var messages: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 17) {
                    ForEach(chat.messages, id: \.id) { message in
                        MessageRow(message: message, mine: message.author.id == model.workspace?.me.id)
                            .id(message.id)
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
                .background(NoBounce())
            }
            .scrollIndicators(.never)
            .onChange(of: chat.messages.last?.id) { _, last in
                if let last { Motion.perform(.chatScroll, motion) { proxy.scrollTo(last, anchor: .bottom) } }
            }
            .onChange(of: changeRequest) { _, request in
                if request != nil { Motion.perform(.chatScroll, motion) { proxy.scrollTo(ChangeRequestRow.id, anchor: .bottom) } }
            }
        }
        .frame(maxHeight: .infinity)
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
                    .overlay(Capsule().stroke(Color(Tokens.Color.line2), lineWidth: 1).allowsHitTesting(false))
                    .accessibilityIdentifier("chat.suggestion")
                    .disabled(chat.sending)
                }
            }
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
private struct MessageRow: View {
    let message: Cockpit.Message
    let mine: Bool

    var body: some View {
        Group {
            if mine {
                Text(message.text)
                    .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.text)
                    .padding(.horizontal, 13).padding(.vertical, 9)
                    .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).fill(Palette.fill))
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .padding(.leading, 56)
            } else {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 10) {
                        ConversationAvatar(author: author, size: 24)
                        HStack(alignment: .firstTextBaseline, spacing: 7) {
                            Text(message.author.shortName).font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600)).foregroundStyle(Palette.text)
                            if let time = Clock.local(message.at) {
                                Text(time).font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
                            }
                        }
                    }
                    Text(message.text)
                        .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.prose)
                        .lineSpacing(Fonts.lineSpacing(size: Tokens.FontSize.fsMd, multiple: Tokens.LineHeight.lhBody))
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .padding(.leading, 34)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(mine ? "You" : message.author.shortName): \(message.text)")
        .accessibilityIdentifier("chat.message.\(message.id)")
    }

    private var author: ConversationAuthor {
        let initial = message.author.avatar.flatMap { $0.count <= 2 ? $0 : nil } ?? ConversationAuthor.initial(of: message.author.name)
        return ConversationAuthor(kind: message.author.kind == .person ? .person : .agent, name: message.author.shortName, initial: initial)
    }
}

/// Chips that wrap onto the next line when the row is full.
struct FlowLayout: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(width: proposal.width ?? .infinity, subviews: subviews).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let result = arrange(width: bounds.width, subviews: subviews)
        for (index, origin) in result.origins.enumerated() {
            subviews[index].place(at: CGPoint(x: bounds.minX + origin.x, y: bounds.minY + origin.y), proposal: .unspecified)
        }
    }

    private func arrange(width: CGFloat, subviews: Subviews) -> (size: CGSize, origins: [CGPoint]) {
        var origins: [CGPoint] = []
        var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0, maxX: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width { x = 0; y += rowHeight + spacing; rowHeight = 0 }
            origins.append(CGPoint(x: x, y: y))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
            maxX = max(maxX, x - spacing)
        }
        return (CGSize(width: maxX, height: y + rowHeight), origins)
    }
}
