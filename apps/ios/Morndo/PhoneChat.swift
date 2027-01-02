import SwiftUI

@MainActor @Observable
final class PhoneChat {
    let chat: ChatModel
    private let hub: any Hub
    private var draftFile: PhoneDraftFile?
    private let page: Page
    var isAgent: Bool { if case .lane = page { true } else { false } }
    private(set) var posting = false
    private var agentWindow = false
    @ObservationIgnored private var pendingSave: Task<Void, Never>?
    private(set) var draftWarning: String?
    private var visible = false
    private var stale: FeedRouter.Views = []
    private var reading = false
    private var reference: Cockpit.ManagerRef?
    private var resolved = false
    private(set) var view: Cockpit.ManagerView?
    private(set) var focusRequest = 0
    private(set) var failure: String?

    var followSend = false
    var readyToFollowSend: Bool {
        followSend && !writing && (chat.sentMessage == nil || arrivedSend != nil)
    }

    private func acceptedSend() {
        bookmark = nil
        atBottom = true
        followSend = true
    }

    var arrivedSend: Cockpit.MessageId? {
        guard let id = chat.sentMessage, chat.messages.contains(where: { $0.id == id }) else { return nil }
        return id
    }

    func followsLastRow(me: Cockpit.PersonId?) -> Bool {
        chat.newestIsMine(me: me) || followNewest
    }

    // Shared by the tab and the Manager switch inside an agent's page.
    var openedTranscript = false
    var awaitingRefresh = false
    var inputFocused = false
    var writing: Bool { inputFocused || !draft.isEmpty }
    var searchID: UUID?
    var inlineArrows = false
    var navigationRequest: PhoneChatArrows.Request?
    var refreshCount = 0
    var bookmark: Cockpit.MessageId?

    func readKey(for reader: Cockpit.PersonId, office: String) -> String? {
        guard let draftFile, let thread = chat.thread else { return nil }
        let origin = draftFile.originDigest
        let group = PhoneDraftFile.digest(office + "\0" + reader.rawValue)
        return "phone.read." + origin + "." + group + ":" + PhoneDraftFile.digest(draftFile.url.lastPathComponent + "\0" + thread.id.rawValue)
    }

    var atBottom = true {
        didSet { chat.setNearBottom(atBottom) }
    }
    var followNewest: Bool { !writing && chat.shouldFollowNewest(nearBottom: atBottom) }
    var canWrite: Bool { isAgent ? agentWindow : reference?.kind == .window }
    var messages: [Cockpit.Message] {
        guard isAgent, let failed = chat.failedReceipt, !chat.messages.contains(where: { $0.id == failed.id }) else {
            return chat.messages
        }
        return chat.messages + [failed]
    }
    @ObservationIgnored private var jumpCache: (reader: Cockpit.PersonId?, index: PhoneJumps)?

    func jumps(for reader: Cockpit.PersonId?) -> PhoneJumps {
        // The merged rows change on prepends, edits and receipts, even if
        // the cursor and the last message ID both stay the same.
        if let jumpCache, jumpCache.reader == reader { return jumpCache.index }
        let index = withObservationTracking {
            PhoneJumps(messages, me: reader)
        } onChange: { [weak self] in
            MainActor.assumeIsolated { self?.jumpCache = nil }
        }
        jumpCache = (reader, index)
        return index
    }

    var records: [String] { Self.records(in: view) }

    static func records(in view: Cockpit.ManagerView?) -> [String] {
        view?.since.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? []
    }

    var notice: String? {
        guard resolved else { return nil }
        switch reference?.kind {
        case nil: return "No Manager is running."
        case .window: return nil
        default: return "Chat with this Manager comes in a later version."
        }
    }

    init(hub: any Hub, draftFile: PhoneDraftFile? = nil, page: Page = .manager) {
        self.page = page
        self.draftFile = draftFile
        self.hub = hub
        chat = ChatModel(hub: hub, offersEngines: false, reloadAfterSend: false)
        chat.onDraftAttemptChange = { [weak self] in self?.saveDraft() }
    }

    var draft: String {
        get { chat.draft }
        set {
            chat.draft = newValue
            guard draftFile != nil else { return }
            if newValue.isEmpty || isAgent {
                saveDraft()
            } else {
                pendingSave?.cancel()
                pendingSave = Task { [weak self] in
                    do { try await Task.sleep(for: .milliseconds(500)) }
                    catch { return }
                    self?.flushDraft()
                }
            }
        }
    }

    // The timer and lifecycle callbacks run on the main actor. Read the
    // current field at flush time so no delayed task holds an older edit.
    func flushDraft() {
        if pendingSave != nil { saveDraft() }
    }

    func releaseDraftFile() {
        flushDraft()
        // The workspace releases its Manager once when the office disconnects.
        if !isAgent, let draftFile { PhoneReadHistory.clear(originDigest: draftFile.originDigest) }
        draftFile = nil
    }

    private func saveDraft() {
        pendingSave?.cancel()
        pendingSave = nil
        guard let draftFile else { return }
        do {
            try draftFile.save(chat.draft, attempt: chat.draftAttempt)
            // Completing a send can remove the file even when writing it failed.
            if !posting || chat.draftAttempt != nil { draftWarning = nil }
        } catch {
            draftWarning = "This draft could not be saved on this phone."
        }
    }

    func adopt(_ next: Cockpit.ManagerRef?) {
        resolved = true
        guard next != reference else { return }
        reference = next
        view = nil
        failure = nil
        if canWrite {
            open()
            stale = [.manager, .thread]
        }
    }

    private func open() {
        searchID = nil
        followSend = false
        openedTranscript = false
        bookmark = nil
        chat.open(page)
        if let draftFile, chat.draft.isEmpty, chat.draftAttempt == nil {
            do {
                let saved = try draftFile.load()
                chat.restoreDraft(saved.words, attempt: saved.attempt)
            } catch {
                draftWarning = "The saved draft could not be opened."
            }
        }
        atBottom = true
    }

    func allowAgentWriting(_ enabled: Bool) {
        guard agentWindow != enabled else { return }
        agentWindow = enabled
        if enabled && chat.place == nil { open() }
    }

    func updateVisibility(_ value: Bool) {
        if value && !visible {
            openedTranscript = false
            awaitingRefresh = true
        }
        visible = value
        if !value {
            awaitingRefresh = true
            flushDraft()
        }
    }

    func setVisible(_ value: Bool) async {
        updateVisibility(value)
        if value { await refresh([]) }
    }

    // Consume a dirty bit only when its read starts. A feed event that
    // arrives during the read then requests one further pass.
    func refresh(_ views: FeedRouter.Views) async {
        stale.formUnion(views.intersection(isAgent ? .thread : [.manager, .thread]))
        guard visible, canWrite, !reading else { return }
        reading = true
        defer {
            reading = false
            if visible && chat.readFailure == nil { awaitingRefresh = false }
        }
        while visible && canWrite && !stale.isEmpty {
            if stale.contains(.manager) {
                stale.remove(.manager)
                do {
                    view = try await hub.read(Cockpit.ManagerView.self, "/manager")
                    failure = nil
                } catch {
                    failure = "Could not read the Manager’s page."
                }
            }
            if visible && canWrite && stale.contains(.thread) {
                stale.remove(.thread)
                await chat.load()
                refreshCount += 1
                if visible && chat.readFailure == nil { awaitingRefresh = false }
            }
        }
    }

    static func readsChat(_ body: Cockpit.FeedEventBody) -> Bool {
        switch body {
        case .messagePosted(let event): event.threadId == "manager"
        case .threadChanged(let event): event.threadId == "manager"
        default: true
        }
    }

    func suggest(_ words: String) {
        guard canWrite, chat.draft.isEmpty else { return }
        draft = words
        focusRequest += 1
    }

    func send(from source: Page? = nil) async -> Bool {
        guard canWrite, !posting else { return false }
        searchID = nil
        let lastOwn = isAgent ? chat.messages.last { $0.author.kind == .person } : nil
        let attempted = chat.failedReceipt ?? lastOwn
        let text = chat.draft.trimmingCharacters(in: .whitespacesAndNewlines)
        if chat.draftAttempt?.text != text, let attempted, attempted.delivery?.state == "failed", attempted.text == text {
            return await retry(attempted, from: source)
        }
        posting = true
        defer { posting = false }
        let accepted = await chat.sendReporting(keepFailedDraft: true, source: source?.chatPlace.page)
        if accepted {
            saveDraft()
            acceptedSend()
        } else {
            flushDraft()
        }
        if accepted || chat.failedReceipt != nil || needsNewRead {
            await refresh(.thread)
        }
        return accepted
    }

    @discardableResult
    func retry(_ row: Cockpit.Message, from source: Page? = nil) async -> Bool {
        guard canWrite, !posting else { return false }
        searchID = nil
        posting = true
        defer { posting = false }
        let usesDraft = chat.draftMatches(row)
        let accepted = await chat.retryReporting(row, source: source?.chatPlace.page, deferRefusalRead: isAgent)
        guard accepted else {
            if isAgent { await refresh(.thread) }
            if usesDraft { flushDraft() }
            return false
        }
        acceptedSend()
        await refresh(.thread)
        return true
    }

    private var needsNewRead: Bool {
        isAgent && chat.actionFailure == "This agent has started a new conversation. Read it before you send."
    }

    static func retryTitle(for row: Cockpit.Message) -> String? {
        row.delivery?.state == "failed" ? "Try again" : nil
    }

    /// Neither on its way, arrived nor refused: only the thread can say.
    static func isUnconfirmed(_ state: String) -> Bool { !["waiting", "arrived", "failed"].contains(state) }

    static func checkTitle(for row: Cockpit.Message) -> String? {
        row.delivery.map { isUnconfirmed($0.state) } == true ? "Check status" : nil
    }

    static func offersPrompts(manager: Bool, loaded: Bool, draft: String, focused: Bool) -> Bool {
        manager && loaded && draft.isEmpty && !focused
    }

    static func delivery(_ state: String) -> String {
        switch state {
        case "waiting": "Sending"
        case "arrived": "Arrived"
        case "failed": "Could not be sent"
        default: "Not confirmed"
        }
    }

    static func reply(_ text: String) -> PhoneDecisionMarkdown {
        PhoneDecisionMarkdown(source: text, size: 19, color: PhoneColor.text, serif: true, spacing: 18)
    }
}

// The Brief and the Manager tab share this one conversation.
typealias PhoneManager = PhoneChat
