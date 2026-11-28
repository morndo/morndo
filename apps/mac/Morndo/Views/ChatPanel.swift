import SwiftUI

/// The chat floats as a card at the bottom right, 440 by 720 points, without pushing the page. Escape, its X or
/// changing page closes it (docs/design/cockpit/README.md, "Chat").
struct FloatingChat: View {
    let model: AppModel

    var body: some View {
        GeometryReader { proxy in
            ChatPanel(model: model)
                .frame(width: min(440, proxy.size.width - 28), height: min(720, proxy.size.height - 72))
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
                .padding(14)
        }
    }
}

struct ChatPanel: View {
    let model: AppModel
    @FocusState private var composing: Bool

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
        .padding(.top, 14).padding(.horizontal, 16).padding(.bottom, 16)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.r2xl).fill(Palette.raised))
        .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.r2xl).stroke(Palette.rim, lineWidth: 1).allowsHitTesting(false))
        .shadow(color: .black.opacity(0.62), radius: 40, y: 28)
        .shadow(color: .black.opacity(0.4), radius: 6, y: 2)
        .landmark("chat.panel", label: "Chat")
        .onAppear { composing = true }
    }

    private var header: some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 0) {
                Text(chat.thread?.title ?? "Chat")
                    .font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600)).foregroundStyle(Palette.text)
                    .frame(height: 28)
                if let sub = chat.thread?.sub {
                    Text(sub).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted).padding(.top, -3)
                }
            }
            Spacer(minLength: 0)
            Button { model.closeChat() } label: { IconView(name: "x") }
                .buttonStyle(IconButtonStyle())
                .accessibilityLabel("Close chat")
                .accessibilityIdentifier("chat.close")
        }
    }

    @ViewBuilder private var reading: some View {
        if let reading = chat.thread?.reading {
            HStack(spacing: 7) {
                IconView(name: "decide", size: 13)
                Text(reading).font(Fonts.sans(Tokens.FontSize.fsXs))
            }
            .foregroundStyle(Palette.muted)
            .accessibilityElement(children: .combine)
        }
    }

    private var messages: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(chat.messages, id: \.id) { message in
                        MessageRow(message: message, mine: message.author.id == model.workspace?.me.id)
                            .id(message.id)
                    }
                    if chat.actionFailure == nil, let failure = chat.readFailure {
                        Text(failure).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.warn)
                            .accessibilityIdentifier("chat.failure")
                    }
                    suggestions
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(NoBounce())
            }
            .scrollIndicators(.never)
            .onChange(of: chat.messages.last?.id) { _, last in
                if let last { withAnimation { proxy.scrollTo(last, anchor: .bottom) } }
            }
        }
        .frame(maxHeight: .infinity)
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

    /// The words on top and a row of tools under them; Send stays grey until there is something to send.
    private var composer: some View {
        @Bindable var chat = chat
        return VStack(spacing: Tokens.Space.sp1) {
            TextField(chat.thread?.placeholder ?? "Tell Morndo what to do", text: $chat.draft, axis: .vertical)
                .textFieldStyle(.plain)
                .font(Fonts.sans(Tokens.FontSize.fsLg))
                .foregroundStyle(Palette.text)
                .lineLimit(1...6)
                .focused($composing)
                .onSubmit { Task { await chat.send() } }
                .padding(.horizontal, Tokens.Space.sp2).padding(.vertical, 10)
                .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
                .accessibilityIdentifier("chat.composer")
            HStack(spacing: 4) {
                EngineMenu(chat: chat)
                Spacer(minLength: 0)
                Button { Task { await chat.send() } } label: {
                    IconView(name: "up", size: 18)
                        .foregroundStyle(chat.canSend ? Palette.inkFg : Palette.muted)
                        .frame(width: Tokens.Size.hCtl, height: Tokens.Size.hCtl)
                        .background(Circle().fill(chat.canSend ? Palette.ink : Palette.fillHover))
                }
                .buttonStyle(.plain)
                .disabled(!chat.canSend || chat.sending)
                .accessibilityLabel("Send")
                .accessibilityIdentifier("chat.send")
            }
        }
        .padding(Tokens.Space.sp2)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).fill(Palette.field))
        .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).stroke(composing ? Palette.edge : Palette.rim, lineWidth: 1).allowsHitTesting(false))
    }
}

/// The model the next message goes to: Auto, or one the workspace connected.
private struct EngineMenu: View {
    @Bindable var chat: ChatModel

    var body: some View {
        Menu {
            Button("Auto") { chat.engine = nil }
            ForEach(chat.engines.filter { $0.id != "auto" }, id: \.id) { engine in
                Button(engine.name) { chat.engine = engine.id }
            }
        } label: {
            HStack(spacing: 5) {
                Text(name).font(Fonts.sans(Tokens.FontSize.fsSm, weight: 500))
                IconView(name: "down", size: 11)
            }
            .foregroundStyle(Palette.text2)
            .padding(.horizontal, 10).frame(height: Tokens.Size.hCtlS)
            .contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .accessibilityLabel("Model \(name)")
        .accessibilityIdentifier("chat.model")
    }

    private var name: String {
        chat.engines.first { $0.id == chat.engine }?.name ?? "Auto"
    }
}

/// One message: yours as a soft bubble on the right, anyone else's as a name, the time and the words.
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
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        Text(message.author.shortName).font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600)).foregroundStyle(Palette.text)
                        if let time = Clock.local(message.at) {
                            Text(time).font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
                        }
                    }
                    Text(message.text)
                        .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.prose)
                        .lineSpacing(Fonts.lineSpacing(size: Tokens.FontSize.fsMd, multiple: Tokens.LineHeight.lhBody))
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(mine ? "You" : message.author.shortName): \(message.text)")
        .accessibilityIdentifier("chat.message.\(message.id)")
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
