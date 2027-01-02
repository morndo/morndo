import QuickLook
import SwiftUI
import Synchronization

struct PhoneChatView<Header: View, Footer: View>: View {
    let conversation: PhoneChat
    let zone: TimeZone
    let me: Cockpit.PersonId?
    var office: String = ""
    var capture: Int? = nil
    var selected = true
    var topRequest = 0
    var source: Page? = nil
    var collapsed = false
    let refresh: () async -> Void
    @ViewBuilder let header: () -> Header
    @ViewBuilder let footer: () -> Footer
    #if DEBUG
    var createdRow: ((Cockpit.MessageId) -> Void)?
    var measuredRows: (([Cockpit.MessageId: CGFloat]) -> Void)?
    var visibleArea: ((CGRect) -> Void)?
    #endif
    @State private var position = ScrollPosition()
    @State private var preview = PhoneChatPreview()
    @State private var showsRecords = true

    private typealias ID = Cockpit.MessageId
    private var jump: ID? {
        get { conversation.bookmark }
        nonmutating set { conversation.bookmark = newValue }
    }
    private var search: UUID? {
        get { conversation.searchID }
        nonmutating set { conversation.searchID = newValue }
    }
    @State private var visited = Set<String>()
    @State private var pausedAt: Int?
    @State private var pendingUnread: String?
    @State private var failedLookup = false
    @State private var userMoved = false
    @State private var measuredAround: ID?
    @State private var answerFrame: AnswerEnd?
    @State private var origins: [ID: CGFloat] = [:]
    @State private var viewport = CGRect.zero
    @State private var height: CGFloat = 0
    @State private var seekingEnd = true
    @State private var scrollHeight: CGFloat = 0
    @AccessibilityFocusState private var focus: ID?
    @Environment(\.scenePhase) private var phase

    private var jumps: PhoneJumps { PhoneJumps(conversation.messages, me: me) }
    private var active: Bool { selected && phase == .active && !conversation.awaitingRefresh }

    private var seenAnswer: AnswerEnd? {
        guard active, conversation.openedTranscript, !conversation.writing, search == nil,
              pendingUnread == nil, !conversation.messages.isEmpty else { return nil }
        guard jumps.answer != nil else {
            return conversation.atBottom ? AnswerEnd(version: "waiting", rect: .zero) : nil
        }
        guard let answerFrame, answerFrame.version == jumps.mark else { return nil }
        let frame = answerFrame.rect
        guard frame.height > 0, viewport.height > 0,
              viewport.minY < frame.maxY, viewport.maxY >= frame.maxY - 1 else { return nil }
        return answerFrame
    }
    private var readKey: String? { me.flatMap { conversation.readKey(for: $0, office: office) } }

    // A short answer still needs enough room to put the question at the top.
    private var tail: CGFloat {
        guard let jump, let start = origins[jump] else { return 0 }
        return max(0, viewport.height - (height - start))
    }

    private struct Layout: Equatable {
        let viewport: CGRect
        let height: CGFloat
    }

    private struct Destination: Equatable {
        let id: ID?
        let y: CGFloat
        let window: CGFloat
    }

    // During a prepend, or when adding room under a short answer, the row
    // can exist before the scroll view accepts its new range of offsets.
    private var destination: Destination? {
        guard active, viewport.height > 0, search == nil else { return nil }
        if let jump, let y = origins[jump] {
            guard scrollHeight >= y + viewport.height - 1 else { return nil }
            return Destination(id: jump, y: y, window: viewport.height)
        }
        guard conversation.followNewest, jump == nil else { return nil }
        return Destination(id: nil, y: height, window: viewport.height)
    }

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
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
                    Color.clear.frame(height: 0).id("conversation-end")
                    Color.clear.frame(height: tail)
                }
                .coordinateSpace(name: "transcript")
                .onPreferenceChange(RowOrigins.self) { values in
                    origins = values
                    #if DEBUG
                    measuredRows?(values)
                    #endif
                }
            }
            .scrollPosition($position)
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .defaultScrollAnchor(.top, for: .alignment)
            .defaultScrollAnchor(conversation.followNewest && jump == nil ? .bottom : nil, for: .sizeChanges)
            .onScrollGeometryChange(for: Layout.self) {
                Layout(viewport: $0.visibleRect, height: $0.contentSize.height)
            } action: { _, layout in
                viewport = layout.viewport
                #if DEBUG
                visibleArea?(layout.viewport)
                #endif
                scrollHeight = layout.height
                updateBottom()
            }
            .onScrollPhaseChange { _, next in
                if next == .tracking || next == .interacting {
                    stopSearch()
                    // Changing stacks under a drag would disturb its starting point.
                    if let jump { measuredAround = jump }
                    userMoved = true
                    seekingEnd = false
                    jump = nil
                }
            }
            // The first pass can still have the loading row's bounds. Wait for
            // the scroll view to adopt the new rows and any short-answer space.
            .task(id: destination) {
                guard let destination else { return }
                await Task.yield()
                guard !Task.isCancelled else { return }
                if let id = destination.id {
                    position.scrollTo(y: destination.y)
                    focus = id
                } else {
                    scrollToEnd()
                }
            }
            .onChange(of: arrows.visible, initial: true) {
                if managerPage && selected { conversation.inlineArrows = arrows.visible }
            }
            .onChange(of: conversation.navigationRequest) { _, request in
                if selected, let request { navigate(request.direction) }
            }
            .onChange(of: active, initial: true) {
                if active {
                    if managerPage { conversation.inlineArrows = arrows.visible }
                    openConversation()
                } else {
                    conversation.openedTranscript = false
                    stopSearch()
                }
            }
            .onChange(of: conversation.awaitingRefresh) { if !active { conversation.openedTranscript = false } }
            .onChange(of: conversation.refreshCount) {
                if active && failedLookup && pendingUnread != nil { openConversation() }
            }
            .onChange(of: conversation.writing) {
                if conversation.writing {
                    stopSearch()
                    seekingEnd = false
                } else if active { openConversation() }
            }
            .task(id: seenAnswer) {
                guard let witness = seenAnswer else { return }
                await Task.yield()
                guard !Task.isCancelled, witness == seenAnswer, let readKey else { return }
                PhoneReadHistory.remember(witness.version, key: readKey)
            }
            .onChange(of: chat.messages.last?.id) {
                // Invalidate a programmatic row anchor after a merge even
                // if the row kept its old measured position in the content.
                if selected, !conversation.writing, let jump, let y = origins[jump] { position.scrollTo(y: y) }
            }
            .onChange(of: jumps, initial: true) {
                if active { openConversation() }
            }
            .onChange(of: readKey) { if active { openConversation() } }
            .onChange(of: conversation.arrivedSend) { _, id in
                guard selected, !conversation.writing, let id else { return }
                stopSearch()
                jump = nil
                if id == conversation.messages.last?.id {
                    scrollToEnd()
                } else {
                    position.scrollTo(id: id, anchor: .bottom)
                }
            }
            .onChange(of: topRequest) {
                if selected {
                    stopSearch()
                    userMoved = true
                    seekingEnd = false
                    jump = nil
                    position.scrollTo(edge: .top)
                }
            }
            .refreshable { await refresh() }
            .quickLookPreview($preview.url)
            .onChange(of: preview.url) { old, _ in preview.remove(old) }
            .onDisappear {
                stopSearch()
                preview.dismiss()
            }
            if let pausedAt {
                HStack {
                    Text("No message from you in the last \(pausedAt) messages")
                        .phoneSans(14).foregroundStyle(PhoneColor.secondary).phoneWrap()
                    if let cursor = chat.nextCursor, !visited.contains(cursor) {
                        Button("Keep looking") { findQuestion(unread: pendingUnread) }.frame(minHeight: 44)
                    }
                }
                .padding(.horizontal, 16)
            }
            if conversation.canWrite { navigation }
        }
        .foregroundStyle(PhoneColor.text)
    }

    private var above: Bool {
        guard let first = jumps.own.first else { return chat.nextCursor != nil }
        guard let y = origins[first] else { return viewport.minY > 1 }
        return y < viewport.minY - 1
    }

    private var inline: Bool {
        PhoneChat.offersPrompts(manager: managerPage, loaded: chat.thread != nil,
                                draft: conversation.draft, focused: collapsed)
    }

    private var arrows: PhoneChatArrows {
        let show = above || !conversation.atBottom || jump != nil || search != nil
        let up = show && pausedAt == nil && (!jumps.own.isEmpty || chat.nextCursor != nil)
        return PhoneChatArrows(up: up, earlier: jump != nil, down: !conversation.atBottom, loading: search != nil)
    }

    @ViewBuilder private var navigation: some View {
        if inline && arrows.visible {
            PhonePromptRow(conversation: conversation, arrows: arrows)
                .padding(.bottom, 8)
                .background(PhoneColor.background)
        } else if arrows.visible {
            PhoneArrowButtons(conversation: conversation, state: arrows)
                .frame(maxWidth: .infinity, alignment: .trailing)
                .padding(.horizontal, 16)
                .padding(.vertical, 4)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func navigate(_ direction: PhoneChatArrows.Direction) {
        switch direction {
        case .earlier:
            findQuestion()
        case .newest:
            returnToEnd()
            focus = conversation.messages.last?.id
        }
    }

    private func updateBottom() {
        if conversation.writing && !userMoved {
            if conversation.atBottom && viewport.maxY < height - 2 { conversation.atBottom = false }
            return
        }
        guard active, conversation.openedTranscript, search == nil, height > 0, viewport.height > 0 else { return }
        let bottom = viewport.maxY >= height - 2
        guard jump == nil else { return }
        if bottom { seekingEnd = false }
        if seekingEnd && !bottom && conversation.atBottom { return }
        if conversation.atBottom != bottom { conversation.atBottom = bottom }
        if bottom { userMoved = false }
    }

    private func openConversation() {
        guard active, !conversation.writing, chat.thread != nil, !office.isEmpty,
              let readKey, !conversation.messages.isEmpty else { return }
        if !conversation.openedTranscript || failedLookup {
            guard search == nil else { return }
            if jump != nil || userMoved || (!conversation.atBottom && pendingUnread == nil) {
                conversation.openedTranscript = true
                return
            }
            let seen = pendingUnread ?? UserDefaults.standard.string(forKey: readKey)
            if let question = jumps.unread(since: seen) {
                pendingUnread = nil
                conversation.openedTranscript = true
                move(to: question)
                return
            }
            if let seen, seen != jumps.mark && jumps.own.isEmpty && jumps.answer != nil && chat.nextCursor != nil {
                if pausedAt == nil { findQuestion(unread: seen) }
                return
            }
            conversation.openedTranscript = true
        }
        if conversation.followNewest && jump == nil && search == nil { scrollToEnd() }
    }

    private func stopSearch() {
        search = nil
        pendingUnread = nil
        pausedAt = nil
        visited.removeAll()
        failedLookup = false
    }

    private func findQuestion(unread: String? = nil) {
        let current = jump
        if let target = jumps.previous(current) {
            move(to: target)
            return
        }
        guard chat.nextCursor != nil, search == nil else { return }
        conversation.atBottom = false
        let request = UUID()
        pendingUnread = unread
        failedLookup = false
        pausedAt = nil
        search = request
        // The shared model keeps its epoch private. Only a fresh latest
        // page or a reset assigns thread. A replacement can reuse every ID.
        let replaced = Mutex(false)
        withObservationTracking {
            _ = chat.thread
        } onChange: {
            replaced.withLock { $0 = true }
        }
        Task {
            defer { if search == request { search = nil } }
            for _ in 0..<10 {
                guard search == request, let cursor = chat.nextCursor, visited.insert(cursor).inserted else { break }
                await chat.loadEarlier()
                guard search == request else { return }
                guard !replaced.withLock({ $0 }) else {
                    stopSearch()
                    return
                }
                if chat.readFailure != nil {
                    visited.remove(cursor)
                    failedLookup = true
                    return
                }
                if let target = jumps.previous(current) {
                    if let unread, jumps.unread(since: unread) == nil {
                        returnToEnd()
                    } else {
                        move(to: target)
                    }
                    return
                }
            }
            pausedAt = conversation.messages.count
            if chat.nextCursor == nil { conversation.openedTranscript = true }
        }
    }

    private func returnToEnd() {
        stopSearch()
        jump = nil
        measuredAround = nil
        conversation.atBottom = true
        conversation.openedTranscript = true
        scrollToEnd()
    }

    private func move(to id: ID) {
        stopSearch()
        conversation.openedTranscript = true
        conversation.atBottom = false
        jump = id
        focus = nil
        if let destination {
            position.scrollTo(y: destination.y)
            focus = id
        }
    }

    private func scrollToEnd() {
        // A bound bottom edge counts the keyboard inset twice. Target the mark below the suggestions.
        seekingEnd = true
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
        let messages = conversation.messages
        // Lazy stacks estimate the height of distant rows. Measure the target
        // and its neighbors together so the jump uses real row positions.
        if messages.count <= 13 {
            VStack(alignment: .leading, spacing: 18) { rows(messages[...]) }
        } else if let center = jump ?? measuredAround, let index = messages.firstIndex(where: { $0.id == center }) {
            let lower = max(0, index - 6)
            let upper = min(messages.count, index + 7)
            if lower > 0 {
                LazyVStack(alignment: .leading, spacing: 18) { rows(messages[..<lower]) }
            }
            VStack(alignment: .leading, spacing: 18) { rows(messages[lower..<upper]) }
            if upper < messages.count {
                LazyVStack(alignment: .leading, spacing: 18) { rows(messages[upper...]) }
            }
        } else {
            LazyVStack(alignment: .leading, spacing: 18) { rows(messages[...]) }
                .scrollTargetLayout()
        }
    }

    private func rows(_ messages: ArraySlice<Cockpit.Message>) -> some View {
        let latest = jumps
        let reply = latest.answer?.id
        let version = latest.mark
        let newest = conversation.messages.last { $0.author.kind == .person }?.id
        return ForEach(messages, id: \.id) { message in
            #if DEBUG
            let _ = createdRow?(message.id)
            #endif
            let isAnswer = message.id == reply
            PhoneChatRow(conversation: conversation, message: message, newestOwn: newest, zone: zone,
                         preview: preview, source: source, refresh: refresh, focus: $focus)
                .onGeometryChange(for: AnswerEnd?.self) { proxy in
                    guard isAnswer else { return nil }
                    return AnswerEnd(version: version, rect: proxy.frame(in: .named("transcript")))
                } action: { frame in
                    if let frame { answerFrame = frame }
                }
                .background {
                    GeometryReader { proxy in
                        Color.clear.preference(key: RowOrigins.self, value: [
                            message.id: proxy.frame(in: .named("transcript")).minY
                        ])
                    }
                }
        }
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
    let focus: AccessibilityFocusState<Cockpit.MessageId?>.Binding
    @ScaledMetric(relativeTo: .body) private var avatar: CGFloat = 31
    private var own: Bool { message.author.kind == .person }

    var body: some View {
        VStack(alignment: own ? .trailing : .leading, spacing: 5) {
            if let notes = message.notes, !notes.isEmpty {
                noteGroup(notes)
                    .accessibilityFocused(focus, equals: message.id)
            } else if own {
                if let words = ChatMessageCopy.words(message.text, fileName: message.attachment?.name) {
                    Text(verbatim: words).phoneSans(16).phoneWrap().lineSpacing(4)
                        .privacySensitive()
                        .padding(.horizontal, 16).padding(.vertical, 12)
                        .background(PhoneColor.field, in: UnevenRoundedRectangle(
                            topLeadingRadius: 22, bottomLeadingRadius: 22, bottomTrailingRadius: 6,
                            topTrailingRadius: 22, style: .continuous))
                        .padding(.leading, 50)
                        .accessibilityFocused(focus, equals: message.id)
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
                                .accessibilityFocused(focus, equals: message.id)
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
            if ChatMessageCopy.words(message.text, fileName: file.name) == nil {
                PhoneChatFile(file: file, chat: chat, preview: preview)
                    .accessibilityFocused(focus, equals: message.id)
            } else {
                PhoneChatFile(file: file, chat: chat, preview: preview)
            }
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

private struct AnswerEnd: Equatable {
    let version: String
    let rect: CGRect
}

private struct RowOrigins: PreferenceKey {
    static let defaultValue: [Cockpit.MessageId: CGFloat] = [:]

    static func reduce(value: inout [Cockpit.MessageId: CGFloat], nextValue: () -> [Cockpit.MessageId: CGFloat]) {
        value.merge(nextValue(), uniquingKeysWith: { _, next in next })
    }
}
