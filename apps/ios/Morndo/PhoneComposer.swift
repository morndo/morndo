import SwiftUI

struct PhoneComposer: View {
    let manager: PhoneManager
    var focused: FocusState<Bool>.Binding
    let capture: Int?
    let sent: () -> Void
    private var chat: ChatModel { manager.chat }
    private var active: Bool { chat.canSend && !chat.sending }

    var body: some View {
        field
            .padding(.horizontal, 16)
            .padding(.bottom, focused.wrappedValue ? 8 : 0)
            .onChange(of: manager.focusRequest) { focused.wrappedValue = true }
            .task(id: capture) {
                if capture == 35 {
                    try? await Task.sleep(for: .milliseconds(350))
                    if !Task.isCancelled { focused.wrappedValue = true }
                }
            }
            .phoneCaptureReady(capture == 35 && focused.wrappedValue && chat.thread != nil ? capture : nil)
    }

    private var field: some View {
        @Bindable var writer = manager
        return VStack(spacing: 6) {
            if let warning = manager.draftWarning {
                Text(warning).phoneSans(14).foregroundStyle(PhoneColor.warn).phoneWrap()
            }
            if let failure = chat.actionFailure {
                Text(failure).phoneSans(14).foregroundStyle(PhoneColor.warn)
                    .phoneWrap().accessibilityAddTraits(.isStaticText)
            }
            HStack(alignment: .bottom, spacing: 6) {
                TextField("Ask or tell Morndo anything", text: $writer.draft, axis: .vertical)
                    .phoneSans(17)
                    .lineLimit(1...5)
                    .focused(focused)
                    .accessibilityIdentifier("manager-draft")
                    .frame(minHeight: 44)
                    .padding(.leading, 12)
                    .privacySensitive()
                    .onChange(of: chat.draft) {
                        if !chat.sending { chat.dismissFailure() }
                    }
                Button {
                    Task {
                        if await manager.send() {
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
                .accessibilityIdentifier("manager-send")
            }
            .padding(6)
            .background(PhoneColor.field.opacity(0.94), in: .rect(cornerRadius: 16))
            .background(.ultraThinMaterial, in: .rect(cornerRadius: 16))
            .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(PhoneColor.rim))
            .shadow(color: .black.opacity(0.45), radius: 18, y: 10)
        }
    }
}
