import SwiftUI

/// Where a composer names who gets the message: the person sees it in every state.
enum PhoneRecipient: Equatable {
    /// The empty field says it.
    case placeholder
    /// The bar above the page says it while writing.
    case bar
    /// A line above the field says it for a draft that hides the placeholder.
    case line

    static func place(focused: Bool, draft: String) -> Self {
        if focused { return .bar }
        return draft.isEmpty ? .placeholder : .line
    }

    static func words(_ name: String) -> String { "To \(name)" }
    static func placeholder(_ name: String) -> String { "Message \(name)" }
}

/// Stands above the page while the keyboard is up.
struct PhoneWritingBar: View {
    let title: String
    var serif = false
    let done: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            if serif {
                Text(title).phoneSerif(26.5, italic: true).foregroundStyle(PhoneColor.white).phoneWrap()
                    .accessibilityAddTraits(.isHeader)
            } else {
                Text(title).phoneSans(16, weight: 600).foregroundStyle(PhoneColor.white).phoneWrap()
            }
            Spacer(minLength: 8)
            Button(action: done) {
                Text("Done").phoneSans(16).foregroundStyle(PhoneColor.sun)
                    .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("writing-done")
        }
        .padding(.horizontal, 22)
        .frame(minHeight: 48)
        .background(PhoneColor.background)
    }
}

/// Questions the person often asks the Manager. One fills the draft; nothing is sent.
struct PhonePrompts: View {
    let conversation: PhoneChat

    var body: some View {
        if !conversation.inlineArrows {
            PhonePromptRow(conversation: conversation, arrows: PhoneChatArrows())
        }
    }
}

struct PhonePromptRow: View {
    let conversation: PhoneChat
    let arrows: PhoneChatArrows

    var body: some View {
        HStack(alignment: .bottom, spacing: 8) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { choices.fixedSize() }
                scrollingChoices
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if arrows.visible {
                PhoneArrowButtons(conversation: conversation, state: arrows)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 6)
    }

    private var scrollingChoices: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) { choices.fixedSize() }.padding(.trailing, 14)
        }
        .scrollIndicators(.hidden)
        .fixedSize(horizontal: false, vertical: true)
        .contentShape(Rectangle())
        .mask {
            HStack(spacing: 0) {
                Rectangle()
                LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing)
                    .frame(width: 14)
            }
        }
    }

    @ViewBuilder private var choices: some View {
        ForEach(["What waits for me?", "What is stuck?"], id: \.self) { words in
            Button { conversation.suggest(words) } label: {
                Text(words).phoneSans(14).foregroundStyle(PhoneColor.secondary)
                    .padding(.horizontal, 14).frame(minHeight: 44)
                    .background(PhoneColor.surface,
                                in: RoundedRectangle(cornerRadius: PhoneRadius.quiet, style: .continuous))
            }
            .buttonStyle(.plain)
        }
    }
}

struct PhoneComposer: View {
    let conversation: PhoneChat
    var focused: FocusState<Bool>.Binding
    let capture: Int?
    var name = "Manager"
    var identifier = "manager"
    var source: Page? = nil
    let sent: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    private var chat: ChatModel { conversation.chat }
    private var keyboardCapture: Bool { capture == 35 || capture == 37 }
    private var active: Bool { chat.canSend && !conversation.posting }

    var body: some View {
        field
            .padding(.horizontal, 16)
            .padding(.bottom, focused.wrappedValue ? 8 : 0)
            .onChange(of: focused.wrappedValue, initial: true) { conversation.inputFocused = focused.wrappedValue }
            .onDisappear { conversation.inputFocused = false }
            .onChange(of: conversation.focusRequest) { focused.wrappedValue = true }
            .task(id: capture) {
                if keyboardCapture {
                    try? await Task.sleep(for: .milliseconds(350))
                    if !Task.isCancelled { focused.wrappedValue = true }
                }
            }
            .phoneCaptureReady(keyboardCapture && focused.wrappedValue && chat.thread != nil ? capture : nil)
            .onChange(of: chat.actionFailure) { _, failure in
                if let failure { AccessibilityNotification.Announcement(failure).post() }
            }
    }

    private var field: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let warning = conversation.draftWarning {
                Text(warning).phoneSans(14).foregroundStyle(PhoneColor.warn).phoneWrap()
            }
            if let failure = chat.actionFailure {
                Text(failure).phoneSans(14).foregroundStyle(PhoneColor.warn)
                    .phoneWrap().accessibilityAddTraits(.isStaticText)
            }
            // At the largest text the placeholder is cut off, so the line says it too.
            let place = PhoneRecipient.place(focused: focused.wrappedValue, draft: chat.draft)
            if place == .line || (place == .placeholder && typeSize.isAccessibilitySize) {
                Text(PhoneRecipient.words(name)).phoneSans(14).foregroundStyle(PhoneColor.muted).phoneWrap()
                    .padding(.leading, 12)
            }
            HStack(alignment: .bottom, spacing: 6) {
                input
                send
            }
            .padding(5)
            .background(PhoneColor.field,
                        in: RoundedRectangle(cornerRadius: PhoneRadius.primary, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: PhoneRadius.primary, style: .continuous)
                .strokeBorder(PhoneColor.rim))
        }
    }

    private var input: some View {
        @Bindable var writer = conversation
        let placeholder = PhoneRecipient.placeholder(name)
        return TextField(placeholder, text: $writer.draft,
                         prompt: Text(placeholder).foregroundStyle(PhoneColor.secondary), axis: .vertical)
            .phoneSans(17)
            .lineLimit(1...5)
            .focused(focused)
            .accessibilityIdentifier("\(identifier)-draft")
            .frame(minHeight: 44)
            .padding(.leading, 12)
            .privacySensitive()
            .onChange(of: chat.draft) {
                if !conversation.posting { chat.dismissFailure() }
            }
    }

    private var send: some View {
        Button {
            Task {
                if await conversation.send(from: source) {
                    if chat.draft.isEmpty { focused.wrappedValue = false }
                    sent()
                }
            }
        } label: {
            IconView(name: "arrow-up", size: 20)
                .foregroundStyle(active ? PhoneColor.inkForeground : PhoneColor.secondary)
                .frame(width: 44, height: 44)
                .background(active ? PhoneColor.ink : PhoneColor.fill,
                            in: RoundedRectangle(cornerRadius: PhoneRadius.quiet, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(!active)
        .accessibilityLabel("Send to \(name)")
        .accessibilityIdentifier("\(identifier)-send")
    }
}

struct PhoneChatArrows: Equatable {
    enum Direction { case earlier, newest }
    struct Request: Equatable {
        let id = UUID()
        let direction: Direction
    }

    var up = false
    var earlier = false
    var down = false
    var loading = false
    var visible: Bool { up || down || loading }
}

/// Shared by the suggestion row and the plain composer.
struct PhoneArrowButtons: View {
    let conversation: PhoneChat
    let state: PhoneChatArrows

    var body: some View {
        HStack(spacing: 8) {
            if state.loading {
                ProgressView().frame(width: 44, height: 44).accessibilityLabel("Reading earlier messages")
            } else if state.up {
                let label = state.earlier ? "Jump to your message before that" : "Jump to your last message"
                control(label, icon: "arrow.up", direction: .earlier)
            }
            if state.down { control("Newest message", icon: "arrow.down", direction: .newest) }
        }
        .fixedSize()
        .accessibilityElement(children: .contain)
    }

    private func control(_ title: String, icon: String, direction: PhoneChatArrows.Direction) -> some View {
        Button {
            conversation.navigationRequest = .init(direction: direction)
        } label: {
            Image(systemName: icon)
                .font(.system(size: 18, weight: .medium))
                .frame(width: 44, height: 44)
                .background(PhoneColor.field, in: Circle())
                .overlay(Circle().strokeBorder(PhoneColor.rim))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
    }
}
