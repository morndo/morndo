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
    let refresh: () async -> Void
    @ViewBuilder let header: () -> Header
    @ViewBuilder let footer: () -> Footer
    @State private var position = ScrollPosition()
    @State private var preview = PhoneChatPreview()

    private var chat: ChatModel { conversation.chat }
    private var managerPage: Bool { source == nil }

    var body: some View {
        @Bindable var preview = preview
        VStack(spacing: 0) {
            ScrollView {
                VStack(spacing: 0) {
                    VStack(alignment: .leading, spacing: 20) {
                        header()
                        if conversation.canWrite { transcript }
                        footer()
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16)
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
        if managerPage, !conversation.records.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 7) {
                    Text("Since its last turn").fontWeight(.semibold)
                    Text("from the records").foregroundStyle(PhoneColor.muted)
                }
                .phoneSans(14).phoneWrap()
                ForEach(Array(conversation.records.enumerated()), id: \.offset) { _, line in
                    HStack(alignment: .firstTextBaseline, spacing: 9) {
                        Text("•").foregroundStyle(PhoneColor.muted)
                        Text(line).phoneWrap()
                    }.phoneSans(15).foregroundStyle(PhoneColor.prose)
                }
            }
            .padding(.horizontal, 15).padding(.vertical, 13)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(PhoneColor.fill, in: .rect(cornerRadius: 12))
        }
        if chat.thread == nil && chat.readFailure == nil { ProgressView() }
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
        LazyVStack(alignment: .leading, spacing: 17) {
            ForEach(conversation.messages, id: \.id) { message in
                PhoneChatRow(conversation: conversation, message: message, newestOwn: newest, zone: zone,
                             showsAuthor: conversation.isAgent, preview: preview, source: source)
            }
        }
        .scrollTargetLayout()
        if managerPage && chat.thread != nil && chat.draft.isEmpty {
            suggestions
                .opacity(conversation.followNewest ? 1 : 0)
                .allowsHitTesting(conversation.followNewest)
                .accessibilityHidden(!conversation.followNewest)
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
            Button { conversation.suggest(words) } label: {
                Text(words).phoneSans(15).foregroundStyle(PhoneColor.secondary)
                    .padding(.horizontal, 16).frame(minHeight: 44)
                    .overlay(Capsule().strokeBorder(PhoneColor.line2))
            }.buttonStyle(.plain)
        }
    }
}

private struct PhoneChatRow: View {
    let conversation: PhoneChat
    private var chat: ChatModel { conversation.chat }
    let message: Cockpit.Message
    let newestOwn: Cockpit.MessageId?
    let zone: TimeZone
    let showsAuthor: Bool
    let preview: PhoneChatPreview
    let source: Page?
    private var own: Bool { message.author.kind == .person }

    var body: some View {
        VStack(alignment: own ? .trailing : .leading, spacing: 5) {
            if let notes = message.notes, !notes.isEmpty {
                noteGroup(notes)
            } else if showsAuthor && !own {
                HStack(alignment: .top, spacing: 11) {
                    Text(message.author.name.prefix(1).uppercased()).phoneSans(13, weight: 700)
                        .foregroundStyle(PhoneColor.inkForeground)
                        .frame(width: 28, height: 28)
                        .background(PhoneColor.secondary, in: .rect(cornerRadius: 8))
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(verbatim: message.author.name).phoneSans(15, weight: 600).phoneWrap()
                            if let time = Clock.hourMinute(message.at, zone: zone) {
                                Text(time).phoneSans(13).foregroundStyle(PhoneColor.muted).fixedSize()
                            }
                        }
                        if let words = ChatMessageCopy.words(message.text, fileName: message.attachment?.name) {
                            PhoneChat.reply(words)
                        }
                        attachment
                    }
                }
            } else {
                if let words = ChatMessageCopy.words(message.text, fileName: message.attachment?.name) {
                    if own {
                        Text(verbatim: words).phoneSans(16).phoneWrap().lineSpacing(4)
                            .privacySensitive()
                            .padding(.horizontal, 15).padding(.vertical, 10)
                            .background(PhoneColor.fill, in: .rect(cornerRadius: 16))
                            .padding(.leading, 50)
                    } else {
                        PhoneChat.reply(words)
                    }
                }
                attachment
                receipt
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
                    Image(systemName: open ? "chevron.down" : "chevron.right")
                    Text(message.text).phoneWrap()
                }
                .frame(minHeight: 44)
            }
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
        .foregroundStyle(PhoneColor.muted)
    }

    private var receipt: some View {
        HStack(spacing: 7) {
            if !showsAuthor || message.delivery != nil, let time = Clock.hourMinute(message.at, zone: zone) { Text(time) }
            if let delivery = message.delivery,
               ChatMessageCopy.showsDelivery(delivery.state, for: message.id, newestOwn: newestOwn) {
                Text(PhoneChat.delivery(delivery.state))
                if let title = PhoneChat.retryTitle(for: message) {
                    Button(title) { Task { await conversation.retry(message, from: source) } }
                        .disabled(conversation.posting).frame(minHeight: 44)
                }
            }
        }
        .phoneSans(13, relativeTo: .caption)
        .foregroundStyle(PhoneColor.muted)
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
