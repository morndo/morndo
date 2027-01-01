import QuickLook
import SwiftUI

struct PhoneChatView<Header: View, Footer: View>: View {
    let conversation: PhoneChat
    let zone: TimeZone
    let me: Cockpit.PersonId?
    var capture: Int? = nil
    var selected = true
    var topRequest = 0
    var source: Page? = nil
    var collapsed = false
    let refresh: () async -> Void
    @ViewBuilder let header: () -> Header
    @ViewBuilder let footer: () -> Footer
    @State private var position = ScrollPosition()
    @State private var preview = PhoneChatPreview()
    @State private var showsRecords = true

    private var chat: ChatModel { conversation.chat }
    private var managerPage: Bool { source == nil }

    var body: some View {
        @Bindable var preview = preview
        VStack(spacing: 0) {
            ScrollView {
                VStack(spacing: 0) {
                    VStack(alignment: .leading, spacing: 18) {
                        header()
                        if conversation.canWrite { transcript }
                        footer()
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 16)
                    .phoneCaptureReady(capture)
                    Color.clear.frame(height: 0).id("conversation-end")
                }
            }
            .scrollPosition($position)
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .defaultScrollAnchor(.top, for: .alignment)
            .defaultScrollAnchor(conversation.followNewest ? .bottom : nil, for: .sizeChanges)
            .onScrollGeometryChange(for: Bool.self) { scroll in
                scroll.visibleRect.maxY >= scroll.contentSize.height - 24
            } action: { _, near in
                if selected { conversation.atBottom = near }
            }
            .onChange(of: conversation.messages.last?.id) { _, last in
                guard last != nil, conversation.followsLastRow(me: me) else { return }
                scrollToEnd()
            }
            .onChange(of: conversation.arrivedSend) { _, id in
                guard let id else { return }
                if id == conversation.messages.last?.id {
                    scrollToEnd()
                } else {
                    position.scrollTo(id: id, anchor: .bottom)
                }
            }
            .onChange(of: selected) {
                if selected && conversation.followNewest { scrollToEnd() }
            }
            .onChange(of: topRequest) {
                if selected { position.scrollTo(edge: .top) }
            }
            .refreshable { await refresh() }
            .quickLookPreview($preview.url)
            .onChange(of: preview.url) { old, _ in preview.remove(old) }
            .onDisappear { preview.dismiss() }
        }
        .foregroundStyle(PhoneColor.text)
    }

    private func scrollToEnd() {
        // A bound bottom edge counts the keyboard inset twice. Target the mark below the suggestions.
        position.scrollTo(id: "conversation-end", anchor: .bottom)
    }

    @ViewBuilder private var transcript: some View {
        if let failure = (managerPage ? conversation.failure : nil) ?? chat.readFailure {
            Text(failure).phoneSans(15).phoneWrap()
            Button("Try again") { Task { await refresh() } }.frame(minHeight: 44)
        }
        if managerPage, !conversation.records.isEmpty { records }
        if chat.thread == nil && chat.readFailure == nil { PhoneLoading(label: "Reading the conversation") }
        if chat.nextCursor != nil {
            Button("Earlier messages") {
                Task {
                    let first = conversation.messages.first?.id
                    await chat.loadEarlier()
                    if let first, conversation.messages.first?.id != first {
                        position.scrollTo(id: first, anchor: .top)
                    }
                }
            }
            .disabled(chat.paging)
            .frame(minHeight: 44)
        }
        let newest = conversation.messages.last { $0.author.kind == .person }?.id
        LazyVStack(alignment: .leading, spacing: 18) {
            ForEach(conversation.messages, id: \.id) { message in
                PhoneChatRow(conversation: conversation, message: message, newestOwn: newest, zone: zone,
                             preview: preview, source: source, refresh: refresh)
            }
        }
        .scrollTargetLayout()
    }

    /// The keyboard leaves no room for them.
    private var recordsOpen: Bool { showsRecords && !collapsed }

    private var records: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { showsRecords.toggle() } label: {
                HStack {
                    Text("Since the last update").phoneSans(14, weight: 600).phoneWrap()
                    Spacer(minLength: 8)
                    PhoneFold(open: recordsOpen)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(recordsOpen ? "Expanded" : "Collapsed")
            if recordsOpen {
                ForEach(Array(conversation.records.enumerated()), id: \.offset) { _, line in
                    Text(line).phoneSerif(17, relativeTo: .body).foregroundStyle(PhoneColor.text).phoneWrap()
                }
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 4)
        .padding(.bottom, recordsOpen ? 12 : 0)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneColor.surface,
                    in: RoundedRectangle(cornerRadius: PhoneRadius.primary, style: .continuous))
    }
}

/// The plus or minus of something that folds.
private struct PhoneFold: View {
    let open: Bool

    var body: some View {
        Text(open ? "\u{2212}" : "+").phoneSans(20).foregroundStyle(PhoneColor.secondary)
            .accessibilityHidden(true)
    }
}

private struct PhoneChatRow: View {
    let conversation: PhoneChat
    private var chat: ChatModel { conversation.chat }
    let message: Cockpit.Message
    let newestOwn: Cockpit.MessageId?
    let zone: TimeZone
    let preview: PhoneChatPreview
    let source: Page?
    let refresh: () async -> Void
    @ScaledMetric(relativeTo: .body) private var avatar: CGFloat = 31
    private var own: Bool { message.author.kind == .person }

    var body: some View {
        VStack(alignment: own ? .trailing : .leading, spacing: 5) {
            if let notes = message.notes, !notes.isEmpty {
                noteGroup(notes)
            } else if own {
                if let words = ChatMessageCopy.words(message.text, fileName: message.attachment?.name) {
                    Text(verbatim: words).phoneSans(16).phoneWrap().lineSpacing(4)
                        .privacySensitive()
                        .padding(.horizontal, 16).padding(.vertical, 12)
                        .background(PhoneColor.field, in: UnevenRoundedRectangle(
                            topLeadingRadius: 22, bottomLeadingRadius: 22, bottomTrailingRadius: 6,
                            topTrailingRadius: 22, style: .continuous))
                        .padding(.leading, 50)
                }
                attachment
                receipt
            } else {
                HStack(alignment: .top, spacing: 10) {
                    Text(message.author.name.prefix(1).uppercased()).phoneSans(13, weight: 600)
                        .frame(width: avatar, height: avatar)
                        .background(PhoneColor.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(verbatim: message.author.name).phoneSans(15, weight: 600).phoneWrap()
                            if let time = Clock.hourMinute(message.at, zone: zone) {
                                Text(time).phoneSans(13).foregroundStyle(PhoneColor.muted).monospacedDigit().fixedSize()
                            }
                        }
                        if let words = ChatMessageCopy.words(message.text, fileName: message.attachment?.name) {
                            PhoneChat.reply(words)
                        }
                        attachment
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: own ? .trailing : .leading)
        .privacySensitive()
    }

    @ViewBuilder private var attachment: some View {
        if let file = message.attachment {
            PhoneChatFile(file: file, chat: chat, preview: preview)
        }
    }

    private func noteGroup(_ notes: [Cockpit.ManagerChatNote]) -> some View {
        let open = chat.notesOpen(message.id)
        return VStack(alignment: .leading, spacing: 6) {
            Button {
                chat.toggleNotes(message.id)
            } label: {
                HStack {
                    Text(message.text).phoneWrap()
                    Spacer(minLength: 8)
                    PhoneFold(open: open)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(open ? "Expanded" : "Collapsed")
            if open {
                ForEach(Array(ChatMessageCopy.noteSections(notes).enumerated()), id: \.offset) { _, section in
                    Text(section.heading).fontWeight(.semibold).phoneWrap()
                    ForEach(Array(section.lines.enumerated()), id: \.offset) { _, line in
                        Text(line).phoneWrap()
                    }
                }
            }
        }
        .phoneSans(14)
        .foregroundStyle(PhoneColor.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var receipt: some View {
        let delivery = message.delivery.flatMap {
            ChatMessageCopy.showsDelivery($0.state, for: message.id, newestOwn: newestOwn) ? $0 : nil
        }
        return HStack(spacing: 8) {
            if let time = Clock.hourMinute(message.at, zone: zone) { Text(time).monospacedDigit() }
            if let delivery {
                Text(PhoneChat.delivery(delivery.state))
                    .foregroundStyle(delivery.state == "failed" || PhoneChat.isUnconfirmed(delivery.state)
                                     ? PhoneColor.warn : PhoneColor.muted)
                if let title = PhoneChat.retryTitle(for: message) {
                    action(title) { Task { await conversation.retry(message, from: source) } }
                        .disabled(conversation.posting)
                } else if let title = PhoneChat.checkTitle(for: message) {
                    action(title) { Task { await refresh() } }
                }
            }
        }
        .phoneSans(13, relativeTo: .caption)
        .foregroundStyle(PhoneColor.muted)
    }

    private func action(_ title: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) { PhonePill(title: title) }.buttonStyle(.plain)
    }
}

private struct PhoneChatFile: View {
    let file: Cockpit.Attachment
    let chat: ChatModel
    let preview: PhoneChatPreview

    var body: some View {
        if ChatModel.fileId(file) != nil {
            Button {
                Task { await chat.openFile(file, present: preview.present) }
            } label: {
                Label {
                    Text(verbatim: file.name).phoneWrap()
                } icon: {
                    Image(systemName: "doc")
                }
                .phoneSans(15).frame(minHeight: 44)
            }
            .disabled(preview.url != nil)
        } else {
            Text(verbatim: file.name).phoneSans(15).phoneWrap()
        }
    }
}

@MainActor @Observable
private final class PhoneChatPreview {
    var url: URL?

    func present(_ data: Data, _ name: String) throws -> Bool {
        guard url == nil else { return false }
        let directory = FileManager.default.temporaryDirectory.appending(component: UUID().uuidString)
        let leaf = (name as NSString).lastPathComponent
        guard !["", ".", "..", "/"].contains(leaf) else { return false }
        let file = directory.appending(component: leaf)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        do {
            try data.write(to: file, options: [.atomic, .completeFileProtection])
            url = file
            return true
        } catch {
            remove(file)
            throw error
        }
    }

    func dismiss() {
        remove(url)
        url = nil
    }

    func remove(_ file: URL?) {
        guard let file else { return }
        try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
    }
}
