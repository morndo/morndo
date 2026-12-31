import QuickLook
import SwiftUI

struct PhoneManagerPage: View {
    let workspace: PhoneWorkspace
    @Binding var tabs: PhoneTabs
    let capture: Int?
    @State private var position = ScrollPosition()
    @State private var preview = PhoneChatPreview()

    private var manager: PhoneManager { workspace.manager }
    private var chat: ChatModel { manager.chat }
    private var captureReady: Int? {
        guard tabs.selected == .manager, workspace.office != nil, manager.view != nil, chat.thread != nil,
              capture == 15 || capture == 25 else { return nil }
        return capture
    }

    var body: some View {
        @Bindable var preview = preview
        VStack(spacing: 0) {
            PhoneOfficeHeader(workspace: workspace)
            ScrollView {
                VStack(spacing: 0) {
                    VStack(alignment: .leading, spacing: 20) {
                        heading
                        if manager.canWrite {
                            transcript
                        } else if let notice = manager.notice {
                            Text(notice).phoneSans(17).phoneWrap()
                        } else if let failure = workspace.sidebar.failure {
                            Text(failure).phoneSans(16).phoneWrap()
                        } else {
                            ProgressView()
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16)
                    .phoneCaptureReady(captureReady)
                    Color.clear.frame(height: 0).id("conversation-end")
                }
            }
            .scrollPosition($position)
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .defaultScrollAnchor(.top, for: .alignment)
            .defaultScrollAnchor(manager.followNewest ? .bottom : nil, for: .sizeChanges)
            .onScrollGeometryChange(for: Bool.self) { scroll in
                scroll.visibleRect.maxY >= scroll.contentSize.height - 24
            } action: { _, near in
                manager.atBottom = near
            }
            .onChange(of: chat.messages.last?.id) { _, last in
                guard last != nil, manager.followsLastRow(me: workspace.office?.me.id) else { return }
                scrollToEnd()
            }
            .onChange(of: manager.arrivedSend) { _, id in
                guard let id else { return }
                if id == chat.messages.last?.id {
                    scrollToEnd()
                } else {
                    position.scrollTo(id: id, anchor: .bottom)
                }
            }
            .onChange(of: tabs.selected) {
                if tabs.selected == .manager && manager.followNewest { scrollToEnd() }
            }
            .onChange(of: tabs.topRequest) {
                if tabs.selected == .manager { position.scrollTo(edge: .top) }
            }
            .refreshable { await workspace.refresh() }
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

    private var heading: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Manager").phoneSerif(36).foregroundStyle(PhoneColor.white)
                .accessibilityAddTraits(.isHeader)
            if manager.canWrite {
                let intro = manager.view?.intro.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                Text(intro.isEmpty ? "Knows every agent. Comes to you only for decisions." : intro)
                    .phoneSans(17).lineSpacing(5).foregroundStyle(PhoneColor.prose).phoneWrap()
            }
        }
    }

    @ViewBuilder private var transcript: some View {
        if let failure = manager.failure ?? chat.readFailure {
            Text(failure).phoneSans(15).phoneWrap()
            Button("Try again") { Task { await workspace.refresh() } }.frame(minHeight: 44)
        }
        if !manager.records.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 7) {
                    Text("Since its last turn").fontWeight(.semibold)
                    Text("from the records").foregroundStyle(PhoneColor.muted)
                }
                .phoneSans(14).phoneWrap()
                ForEach(Array(manager.records.enumerated()), id: \.offset) { _, line in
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
                    let first = chat.messages.first?.id
                    await chat.loadEarlier()
                    if let first, chat.messages.first?.id != first {
                        position.scrollTo(id: first, anchor: .top)
                    }
                }
            }
            .disabled(chat.paging)
            .frame(minHeight: 44)
        }
        let newest = chat.messages.last { $0.author.kind == .person }?.id
        LazyVStack(alignment: .leading, spacing: 17) {
            ForEach(chat.messages, id: \.id) { message in
                PhoneManagerRow(manager: manager, message: message, newestOwn: newest, zone: workspace.officeZone,
                                preview: preview)
            }
        }
        .scrollTargetLayout()
        if chat.thread != nil && chat.draft.isEmpty {
            suggestions
                .opacity(manager.followNewest ? 1 : 0)
                .allowsHitTesting(manager.followNewest)
                .accessibilityHidden(!manager.followNewest)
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

private struct PhoneManagerRow: View {
    let manager: PhoneManager
    private var chat: ChatModel { manager.chat }
    let message: Cockpit.Message
    let newestOwn: Cockpit.MessageId?
    let zone: TimeZone
    let preview: PhoneChatPreview
    private var own: Bool { message.author.kind == .person }

    var body: some View {
        VStack(alignment: own ? .trailing : .leading, spacing: 5) {
            if let notes = message.notes, !notes.isEmpty {
                noteGroup(notes)
            } else {
                if let words = ChatMessageCopy.words(message.text, fileName: message.attachment?.name) {
                    if own {
                        Text(verbatim: words).phoneSans(16).phoneWrap().lineSpacing(4)
                            .privacySensitive()
                            .padding(.horizontal, 15).padding(.vertical, 10)
                            .background(PhoneColor.fill, in: .rect(cornerRadius: 16))
                            .padding(.leading, 50)
                    } else {
                        PhoneManager.reply(words)
                    }
                }
                if let file = message.attachment, ChatModel.fileId(file) != nil {
                    Button {
                        Task { await chat.openFile(file, present: preview.present) }
                    } label: {
                        Label(file.name, systemImage: "doc").phoneSans(15).frame(minHeight: 44)
                    }
                    .disabled(preview.url != nil)
                }
                receipt
            }
        }
        .frame(maxWidth: .infinity, alignment: own ? .trailing : .leading)
        .privacySensitive()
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
            if let time = Clock.hourMinute(message.at, zone: zone) { Text(time) }
            if let delivery = message.delivery,
               ChatMessageCopy.showsDelivery(delivery.state, for: message.id, newestOwn: newestOwn) {
                Text(PhoneManager.delivery(delivery.state))
                if delivery.state == "failed" {
                    Button("Try again") { Task { await manager.retry(message) } }
                        .disabled(chat.sending).frame(minHeight: 44)
                }
            }
        }
        .phoneSans(13, relativeTo: .caption)
        .foregroundStyle(PhoneColor.muted)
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
