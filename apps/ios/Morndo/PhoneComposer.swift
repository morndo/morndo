import SwiftUI

struct PhoneComposer: View {
    let conversation: PhoneChat
    var focused: FocusState<Bool>.Binding
    let capture: Int?
    var placeholder = "Ask or tell Morndo anything"
    var identifier = "manager"
    var source: Page? = nil
    let sent: () -> Void
    private var chat: ChatModel { conversation.chat }
    private var keyboardCapture: Bool { capture == 35 || capture == 37 }
    private var active: Bool { chat.canSend && !conversation.posting }

    var body: some View {
        field
            .padding(.horizontal, 16)
            .padding(.bottom, focused.wrappedValue ? 8 : 0)
            .onChange(of: conversation.focusRequest) { focused.wrappedValue = true }
            .task(id: capture) {
                if keyboardCapture {
                    try? await Task.sleep(for: .milliseconds(350))
                    if !Task.isCancelled { focused.wrappedValue = true }
                }
            }
            .phoneCaptureReady(keyboardCapture && focused.wrappedValue && chat.thread != nil ? capture : nil)
    }

    private var field: some View {
        VStack(spacing: 6) {
            if let warning = conversation.draftWarning {
                Text(warning).phoneSans(14).foregroundStyle(PhoneColor.warn).phoneWrap()
            }
            if let failure = chat.actionFailure {
                Text(failure).phoneSans(14).foregroundStyle(PhoneColor.warn)
                    .phoneWrap().accessibilityAddTraits(.isStaticText)
            }
            Group {
                if source != nil {
                    VStack(alignment: .trailing, spacing: 4) {
                        input
                        send
                    }
                    .padding(5)
                } else {
                    HStack(alignment: .bottom, spacing: 6) {
                        input
                        send
                    }
                }
            }
            .padding(6)
            .background(PhoneColor.field.opacity(0.94), in: .rect(cornerRadius: 16))
            .background(.ultraThinMaterial, in: .rect(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(PhoneColor.rim))
            .shadow(color: .black.opacity(0.45), radius: 18, y: 10)
        }
    }

    private var input: some View {
        @Bindable var writer = conversation
        return TextField(placeholder, text: $writer.draft, axis: .vertical)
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
                .background(active ? PhoneColor.ink : PhoneColor.fill, in: Circle())
        }
        .buttonStyle(.plain)
        .disabled(!active)
        .accessibilityLabel("Send")
        .accessibilityIdentifier("\(identifier)-send")
    }
}
