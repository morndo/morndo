import SwiftUI

struct PhoneComposer: View {
    let manager: PhoneManager
    let onManager: Bool
    var focused: FocusState<Bool>.Binding
    let capture: Int?
    let sent: () -> Void
    private var chat: ChatModel { manager.chat }
    private var active: Bool { chat.canSend && !chat.sending }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            // These buttons are siblings of the composer, outside the page's
            // tap-to-dismiss gesture. Keep their height stable while scrolling.
            if onManager && chat.thread != nil && chat.draft.isEmpty {
                suggestions
                    .opacity(manager.followNewest ? 1 : 0)
                    .allowsHitTesting(manager.followNewest)
                    .accessibilityHidden(!manager.followNewest)
            }
            field
        }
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

    private var suggestions: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 7) { choices.fixedSize() }
            VStack(alignment: .leading, spacing: 7) { choices }
        }
    }

    @ViewBuilder private var choices: some View {
        ForEach(["What waits for me?", "What is stuck?"], id: \.self) { words in
            Button { manager.suggest(words) } label: {
                Text(words).phoneSans(15).foregroundStyle(PhoneColor.secondary)
                    .padding(.horizontal, 16).frame(minHeight: 44)
                    .overlay(Capsule().strokeBorder(PhoneColor.line2))
            }.buttonStyle(.plain)
        }
    }
}
