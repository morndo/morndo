import Foundation
import Observation

struct LocalManagerSend: Hashable {
    let id: Cockpit.MessageId
    let arrivalSeenAt: ContinuousClock.Instant?
}

/// The phone saves this with its draft before submitting the command.
struct ChatDraftAttempt: Codable, Equatable {
    let text: String
    let key: String
    let page: Cockpit.TargetInput
    let retryMessageId: Cockpit.MessageId?
    var uncertainMessageId: Cockpit.MessageId? = nil
}

@MainActor @Observable
final class ChatModel {
    private let hub: any Hub
    private(set) var place: ChatPlace?
    private(set) var thread: Cockpit.ThreadView?
    private var expandedNotes: [Cockpit.ThreadId: Set<Cockpit.MessageId>] = [:]
    private var expandedNoteIds: [Cockpit.ThreadId: Set<String>] = [:]
    private struct TrimBoundary {
        let cursor: String?
        let echoes: Set<Cockpit.MessageId>
    }
    private var kept: [Cockpit.Message] = []
    private var trimBoundaries: [Cockpit.MessageId: TrimBoundary] = [:]
    private var historyEpoch = 0
    private var nearBottom = true
    private var notesByGroup: [Cockpit.MessageId: Set<String>] = [:]
    private var openGroups = Set<Cockpit.MessageId>()
    private(set) var messages: [Cockpit.Message] = []
    #if DEBUG
    private(set) var mergeCount = 0
    #endif
    /// The cursor of the oldest retained page, independent of the order the rows are drawn in.
    private(set) var nextCursor: String?
    private(set) var paging = false
    private(set) var failedReceipt: Cockpit.Message?
    private(set) var sentMessage: Cockpit.MessageId?
    private struct SessionSend {
        let session: String
        var message: Cockpit.Message
        var arrivalSeenAt: ContinuousClock.Instant?

        mutating func update(_ message: Cockpit.Message) {
            self.message = message
            arrivalSeenAt = message.delivery?.state == "arrived" ? arrivalSeenAt ?? .now : nil
        }
    }
    private var localSessionSends: [Cockpit.MessageId: SessionSend] = [:]
    @ObservationIgnored var onDraftAttemptChange: (() -> Void)?
    private(set) var draftAttempt: ChatDraftAttempt?
    private var sendAttempts: [Cockpit.ThreadId: (text: String, key: String)] = [:]
    private var refusedRetry: Cockpit.MessageId?
    private var retryKeys: [Cockpit.MessageId: String] = [:]
    private(set) var readFailure: String?
    private(set) var actionFailure: String?
    var failure: String? { actionFailure ?? readFailure }
    /// Unsent words, kept per thread.
    private var drafts: [String: String] = [:]
    /// The engines the composer offers, and the one picked (nil is Auto).
    private(set) var engines: [Cockpit.Model] = []
    var engine: Cockpit.ModelId?
    /// The decision whose change request the composer writes (its Change something), or nil while it asks.
    private(set) var changing: Cockpit.DecisionId?
    /// Bumped when the composer should take the keyboard (Change something opened it).
    private(set) var focusRequest = 0

    private let offersEngines: Bool

    private let reloadAfterSend: Bool

    init(hub: any Hub, offersEngines: Bool = true, reloadAfterSend: Bool = true) {
        self.reloadAfterSend = reloadAfterSend
        self.offersEngines = offersEngines
        self.hub = hub
    }

    /// The draft's key: per thread, and a change request's apart from a question's.
    private var key: String { (place?.threadId.rawValue ?? "") + (changing == nil ? "" : "#change") }

    var draft: String {
        get { drafts[key] ?? "" }
        set {
            drafts[key] = newValue
            if let attempt = draftAttempt, attempt.text != newValue.trimmingCharacters(in: .whitespacesAndNewlines) {
                finishDraftAttempt(attempt)
            }
        }
    }

    func restoreDraft(_ words: String, attempt: ChatDraftAttempt?) {
        drafts[key] = words
        draftAttempt = attempt
    }

    private func prepareDraftAttempt(text: String, page: Cockpit.TargetInput,
                                     retry: Cockpit.MessageId? = nil) -> ChatDraftAttempt? {
        guard let onDraftAttemptChange else { return nil }
        if let attempt = draftAttempt, attempt.text == text,
           retry == nil || attempt.retryMessageId == nil || attempt.retryMessageId == retry {
            return attempt
        }
        let attempt = ChatDraftAttempt(text: text, key: hub.actionKeys.fresh(), page: page, retryMessageId: retry)
        draftAttempt = attempt
        onDraftAttemptChange()
        return attempt
    }

    private func finishDraftAttempt(_ attempt: ChatDraftAttempt?) {
        guard let attempt, attempt == draftAttempt else { return }
        draftAttempt = nil
        onDraftAttemptChange?()
    }

    private func keepUncertainDraftAttempt(_ attempt: ChatDraftAttempt?, message: Cockpit.Message?) -> Bool {
        guard var attempt, let message, message.delivery?.state == "uncertain" else { return false }
        if draftAttempt == attempt, attempt.uncertainMessageId != message.id {
            attempt.uncertainMessageId = message.id
            draftAttempt = attempt
            onDraftAttemptChange?()
        }
        return true
    }

    private func confirmDraftAttempt(in messages: [Cockpit.Message]) {
        guard let attempt = draftAttempt, let id = attempt.uncertainMessageId,
              messages.contains(where: { $0.id == id && $0.delivery?.state == "arrived" }) else { return }
        if draft.trimmingCharacters(in: .whitespacesAndNewlines) == attempt.text { draft = "" }
        finishDraftAttempt(attempt)
    }

    private static func refusedDraftAttempt(_ error: any Error) -> Bool {
        switch error as? HubFailure {
        case .stepUp: return true
        case .http(let status, let problem):
            return [400, 403, 404, 422].contains(status) || problem?.code == .idempotencyKeyReused
        default: return false
        }
    }

    var hasUnsentInput: Bool { drafts.values.contains { !$0.isEmpty } }

    var canSend: Bool {
        place != nil && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Puts the chat on a page's thread. The messages follow with `load`.
    func open(_ page: Page) {
        let next = page.chatPlace
        if next != place {
            place = next
            thread = nil
            sentMessage = nil
            localSessionSends = [:]
            nearBottom = true
            resetHistory()
            readFailure = nil
            actionFailure = nil
            changing = nil
        }
    }

    /// Change something on a decision: the composer writes the decision's change request and takes the keyboard.
    func startChange(_ decision: Cockpit.DecisionId) {
        changing = decision
        actionFailure = nil
        focusRequest += 1
    }

    /// Back to asking about the decision; with `focus`, the composer keeps the keyboard.
    func stopChange(focus: Bool = true) {
        guard changing != nil else { return }
        changing = nil
        actionFailure = nil
        if focus { focusRequest += 1 }
    }

    /// The decision's change request as the hub holds it (`DecisionView.changeRequest`), for its chat to show after the
    /// messages: none on another thread, or when the thread already carries those words from this reader.
    func changeRequest(of decision: Cockpit.DecisionView?, me: Cockpit.PersonId?) -> String? {
        guard let decision, place?.page.kind == .decision, place?.page.id == decision.id.rawValue,
              let request = decision.changeRequest?.trimmingCharacters(in: .whitespacesAndNewlines), !request.isEmpty
        else { return nil }
        let said = messages.contains { $0.author.id == me && $0.text.trimmingCharacters(in: .whitespacesAndNewlines) == request }
        return said ? nil : request
    }

    /// The composer's placeholder: "What should change?" for a change request, else the thread's own.
    var placeholder: String {
        changing == nil ? (thread?.placeholder ?? "Tell Morndo what to do") : "What should change?"
    }

    func dismissFailure() { actionFailure = nil }

    /// The engines the workspace connected, for the composers' engine menus.
    func loadEngines() async {
        if engines.isEmpty, let models = try? await hub.read(Cockpit.ModelsView.self, "/models") { engines = models.items }
    }

    func load(allowMissingDecisionThread: Bool = false) async {
        guard let place else { return }
        let isAnswering = changing != nil || allowMissingDecisionThread
        if offersEngines { await loadEngines() }
        do {
            let loaded = try await hub.read(Cockpit.ThreadView.self, "/threads/\(place.threadId)")
            // The answer may arrive after the person moved on.
            if self.place == place {
                let complete = loaded.nextCursor == nil
                let replacesHistory = complete || !touchesKept(loaded.messages)
                thread = loaded
                // A refusal rules out retrying a row missing from this page.
                // Kept history may still show its old failed receipt.
                if let id = refusedRetry {
                    refusedRetry = nil
                    let state = loaded.messages.first(where: { $0.id == id })?.delivery?.state
                    if state != "failed" {
                        if failedReceipt?.id == id { failedReceipt = nil }
                        switch state {
                        case "arrived":
                            actionFailure = "This message was already sent."
                        case "waiting", "uncertain":
                            actionFailure = "This message is not confirmed yet. Look at the Manager page before you send it again."
                        default:
                            actionFailure = "This message may already be sent. Look at the Manager page before you send it again."
                        }
                    }
                }
                keep(loaded, earlier: false, replacing: replacesHistory)
                confirmDraftAttempt(in: loaded.messages)
                readFailure = nil
            }
        } catch {
            if self.place == place {
                let failure = error as? HubFailure
                // The Manager has no conversation to read while it is not running (the hub answers 404): say what is true.
                // A conversation that ended keeps its own words.
                if place.page.kind == .decision, failure?.isNotFound == true, isAnswering {
                    // Standalone asks accept written answers even if the hub has no thread for them.
                    thread = nil
                    resetHistory()
                    readFailure = nil
                } else if place.page.kind == .manager, failure?.isNotFound == true {
                    readFailure = "The Manager is not running."
                } else {
                    readFailure = failure?.words(record: "conversation") ?? "The hub cannot be reached."
                }
            }
        }
    }

    func loadEarlier() async {
        guard let place, let cursor = nextCursor, !paging else { return }
        paging = true
        defer { paging = false }
        let epoch = historyEpoch
        do {
            var query = URLComponents()
            query.queryItems = [URLQueryItem(name: "cursor", value: cursor)]
            let earlier = try await hub.read(Cockpit.ThreadView.self, "/threads/\(place.threadId)\(query.string ?? "")")
            guard self.place == place, historyEpoch == epoch, nextCursor == cursor else { return }
            keep(earlier, earlier: true)
            readFailure = nil
        } catch {
            guard self.place == place, historyEpoch == epoch, nextCursor == cursor else { return }
            if (place.threadId.rawValue == "manager" || place.threadId.rawValue == "general"),
               case .http(status: 400, problem: _) = error as? HubFailure {
                resetHistory()
                thread = nil
                readFailure = nil
                await load()
            } else {
                readFailure = (error as? HubFailure)?.words(record: "conversation") ?? "Earlier messages could not be loaded."
            }
        }
    }

    private func resetHistory() {
        historyEpoch += 1
        kept = []
        trimBoundaries = [:]
        nextCursor = nil
        messages = []
        notesByGroup = [:]
        openGroups = []
    }

    private func touchesKept(_ incoming: [Cockpit.Message]) -> Bool {
        let ids = Set(kept.lazy.filter { $0.delivery == nil }.map(\.id))
        let notes = Set(kept.flatMap { $0.notes?.compactMap(\.id) ?? [] })
        return incoming.contains { ($0.delivery == nil && ids.contains($0.id)) || !notes.isDisjoint(with: $0.notes?.compactMap(\.id) ?? []) }
    }

    func setNearBottom(_ value: Bool) {
        guard nearBottom != value else { return }
        nearBottom = value
        if trimKept() { rebuildRows() }
    }

    private func keep(_ page: Cockpit.ThreadView, earlier: Bool, replacing: Bool = false) {
        let before = kept
        let previous = replacing ? [] : kept
        if replacing {
            historyEpoch += 1
            trimBoundaries = [:]
        }
        if earlier || previous.isEmpty { nextCursor = page.nextCursor }

        // A send record can be attached to a page independently of where it falls in the transcript.
        if let first = page.messages.first(where: { $0.delivery == nil }) {
            let echoes = Set(page.messages.lazy.filter { $0.delivery?.echoId != nil }.map(\.id))
            trimBoundaries[first.id] = TrimBoundary(cursor: page.nextCursor, echoes: echoes)
        }
        for message in page.messages where message.delivery != nil {
            localSessionSends[message.id]?.update(message)
        }

        let first = earlier ? page.messages : previous
        let last = earlier ? previous : page.messages
        let fresh = Set(last.map(\.id))
        let unordered = first.filter { !fresh.contains($0.id) } + last
        kept = unordered.enumerated().map { (index: $0, message: $1, date: $1.at.date) }.sorted { left, right in
            if let a = left.date, let b = right.date, a != b { return a < b }
            return left.index < right.index
        }.map(\.message)
        _ = trimKept()
        if kept != before { rebuildRows() }
    }

    /// Keep a full page boundary so its cursor always reaches the rows being trimmed.
    private func trimKept() -> Bool {
        guard nearBottom, kept.count > 500 else { return false }
        for start in kept.indices.dropFirst(kept.count - 500) {
            let row = kept[start]
            guard row.delivery == nil, let boundary = trimBoundaries[row.id] else { continue }
            // The cursor skips this page's echoes as well, even when their send time puts them before its anchor.
            let echoes = kept[..<start].filter { boundary.echoes.contains($0.id) }
            guard kept.count - start + echoes.count <= 500 else { continue }
            nextCursor = boundary.cursor
            kept = echoes + kept[start...]
            let remaining = Set(kept.map(\.id))
            trimBoundaries = trimBoundaries.filter { remaining.contains($0.key) }
            return true
        }
        return false
    }

    func notesOpen(_ id: Cockpit.MessageId) -> Bool { openGroups.contains(id) }

    func toggleNotes(_ id: Cockpit.MessageId) {
        guard let threadId = place?.threadId, let notes = notesByGroup[id] else { return }
        if notesOpen(id) {
            expandedNotes[threadId]?.remove(id)
            expandedNoteIds[threadId]?.subtract(notes)
        } else {
            expandedNotes[threadId, default: []].insert(id)
            expandedNoteIds[threadId, default: []].formUnion(notes)
        }
        refreshOpenGroups()
    }

    private func refreshOpenGroups() {
        guard let threadId = place?.threadId else { return }
        let rows = expandedNotes[threadId, default: []]
        let notes = expandedNoteIds[threadId, default: []]
        openGroups = Set(notesByGroup.compactMap { id, group in
            (group.isEmpty ? rows.contains(id) : !notes.isDisjoint(with: group)) ? id : nil
        })
    }

    func shouldFollowNewest(nearBottom: Bool) -> Bool { nearBottom && openGroups.isEmpty }

    var managerMessages: [Cockpit.Message] { messages.filter { $0.delivery != nil } }

    func managerSends(for session: String?) -> (messages: [Cockpit.Message], local: Set<LocalManagerSend>) {
        let local = localSessionSends.filter { $0.value.session == session }
        let observed = managerMessages
        let observedIds = Set(observed.map(\.id))
        return (observed + local.values.map(\.message).filter { !observedIds.contains($0.id) },
                Set(local.map { LocalManagerSend(id: $0.key, arrivalSeenAt: $0.value.arrivalSeenAt) }))
    }

    private func rememberSessionSend(_ message: Cockpit.Message?, session: String?) {
        guard let session, let message, message.delivery != nil else { return }
        let arrived = thread?.messages.first { $0.id == message.id && $0.delivery?.state == "arrived" }
        let latest = arrived ?? message
        var send = SessionSend(session: session, message: latest)
        send.update(latest)
        localSessionSends[message.id] = send
    }

    func retry(_ message: Cockpit.Message, managerSession: String? = nil) async {
        _ = await retryReporting(message, managerSession: managerSession)
    }

    func retryReporting(_ message: Cockpit.Message, managerSession: String? = nil,
                        source: Cockpit.TargetInput? = nil, deferRefusalRead: Bool = false) async -> Bool {
        guard let place, message.delivery?.state == "failed", !sending else { return false }
        sending = true
        defer { sending = false }
        actionFailure = nil
        refusedRetry = nil
        let page = source ?? place.page
        let attempt = prepareDraftAttempt(text: message.text, page: page, retry: message.id)
        let key = attempt?.key ?? retryKeys[message.id] ?? hub.actionKeys.fresh()
        if attempt == nil { retryKeys[message.id] = key }
        let before = draft
        var accepted = false
        do {
            let retry = if let attempt { attempt.retryMessageId } else { Optional(message.id) }
            let command = Cockpit.CommandMessageSend(page: attempt?.page ?? page, retryMessageId: retry,
                                                      text: message.text, threadId: place.threadId)
            let result = try await hub.send(.messageSend(command), key: key)
            if self.place == place { rememberSessionSend(result?.message, session: managerSession) }
            retryKeys[message.id] = nil
            if keepUncertainDraftAttempt(attempt, message: result?.message) { return false }
            accepted = result?.message?.delivery?.state != "failed"
            if accepted {
                if failedReceipt?.id == message.id { failedReceipt = nil }
                if attempt != nil, draft == before, before.trimmingCharacters(in: .whitespacesAndNewlines) == message.text {
                    draft = ""
                }
            } else if !reloadAfterSend, self.place == place {
                // The Mac already shows the failure under the outgoing row.
                actionFailure = "The message could not be sent."
            }
            finishDraftAttempt(attempt)
        } catch {
            if Self.refusedDraftAttempt(error) { finishDraftAttempt(attempt) }
            if self.place == place {
                actionFailure = (error as? HubFailure)?.words() ?? "The hub cannot be reached."
                // A refusal is definite. A lost response must keep the same
                // idempotency key and retry the original attempt.
                if !reloadAfterSend, case .http(let status, _) = error as? HubFailure, status == 400 || status == 409 {
                    retryKeys[message.id] = nil
                    refusedRetry = message.id
                }
            }
        }
        // Even a hidden composer needs the current receipt after a refusal.
        if self.place == place, reloadAfterSend || (!deferRefusalRead && refusedRetry == message.id) { await load() }
        return accepted
    }

    /// Rebuild once per history change, including the indexes a row needs when it draws.
    private func rebuildRows() {
        #if DEBUG
        mergeCount += 1
        #endif
        var rows: [Cockpit.Message] = []
        var noteIds = Set<String>()
        for message in kept {
            guard let notes = message.notes, !notes.isEmpty else {
                rows.append(message)
                continue
            }
            let unique = notes.filter { note in
                guard let id = note.id else { return true }
                return noteIds.insert(id).inserted
            }
            guard !unique.isEmpty else { continue }
            if var previous = rows.last, let preceding = previous.notes, preceding.allSatisfy({ $0.id != nil }),
               unique.allSatisfy({ $0.id != nil }) {
                let combined = preceding + unique
                previous.notes = combined
                previous.text = "\(combined.count) notes between agents"
                rows[rows.count - 1] = previous
            } else {
                var row = message
                row.notes = unique
                if unique.count != notes.count {
                    row.text = "\(unique.count) \(unique.count == 1 ? "note" : "notes") between agents"
                }
                rows.append(row)
            }
        }
        messages = rows
        notesByGroup = Dictionary(uniqueKeysWithValues: rows.compactMap { row in
            row.notes.map { (row.id, Set($0.compactMap(\.id))) }
        })
        refreshOpenGroups()
    }

    var pointsToManager: Bool { place?.threadId.rawValue == "general" && thread?.sub == "The Manager answers on its page." }

    static func fileId(_ file: Cockpit.Attachment) -> String? {
        guard let url = URL(string: file.url), url.path.hasPrefix("/api/files/") else { return nil }
        let id = url.lastPathComponent
        guard id.count == 32, id.allSatisfy({ $0.isASCII && $0.isHexDigit }) else { return nil }
        return id
    }

    func openFile(_ file: Cockpit.Attachment, present: (Data, String) throws -> Bool) async {
        guard let id = Self.fileId(file) else { return }
        do {
            let data = try await hub.get("/files/\(id)")
            let used = try present(data, file.name)
            if !used { actionFailure = "The file could not be opened." }
        } catch {
            actionFailure = "The file could not be opened."
        }
    }

    /// Whether the newest message is the reader's own: the chat is at it at once (LD7).
    func newestIsMine(me: Cockpit.PersonId?) -> Bool {
        guard let me, let newest = messages.last else { return false }
        return newest.author.id == me
    }

    /// True from Send until the hub has answered: a second press in between is the same press.
    private(set) var sending = false

    /// Sends the composer's words: to the decision as its change request (`decision.change`) after Change something,
    /// else to the thread (`message.send`). A change request sent, the composer asks again.
    func send(managerSession: String? = nil) async { _ = await sendReporting(managerSession: managerSession) }

    /// `send`, saying whether the words went out (the Manager's session thread then shows them as waiting).
    func sendReporting(managerSession: String? = nil, keepFailedDraft: Bool = false,
                       source: Cockpit.TargetInput? = nil) async -> Bool {
        guard canSend, !sending, let place else { return false }
        sending = true
        defer { sending = false }
        actionFailure = nil
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        failedReceipt = nil
        refusedRetry = nil
        let wentOut = draft
        let key = self.key
        let decision = changing
        let page = source ?? place.page
        let draftAttempt = decision == nil ? prepareDraftAttempt(text: text, page: page) : nil
        let isManager = place.threadId.rawValue == "manager" || place.threadId.rawValue == "general"
        let legacyKey = draftAttempt == nil && isManager && decision == nil
            ? (sendAttempts[place.threadId].flatMap { $0.text == text ? $0.key : nil } ?? hub.actionKeys.fresh()) : nil
        if let legacyKey { sendAttempts[place.threadId] = (text, legacyKey) }
        do {
            if let decision {
                try await hub.send(.decisionChange(.init(decisionId: decision, text: text)))
            } else {
                let command = Cockpit.CommandMessageSend(
                    model: draftAttempt == nil ? engine : nil, page: draftAttempt?.page ?? page,
                    retryMessageId: draftAttempt?.retryMessageId,
                    text: text, threadId: place.threadId
                )
                let result = try await hub.send(.messageSend(command), key: draftAttempt?.key ?? legacyKey)
                if self.place == place {
                    sentMessage = result?.message?.id
                    rememberSessionSend(result?.message, session: managerSession)
                }
                sendAttempts[place.threadId] = nil
                if keepUncertainDraftAttempt(draftAttempt, message: result?.message) { return false }
                // A failed receipt is still a successful HTTP response. The phone
                // keeps its single draft available for a retry from either tab.
                if keepFailedDraft, let row = result?.message, row.delivery?.state == "failed" {
                    failedReceipt = row
                    actionFailure = "The message could not be sent."
                    finishDraftAttempt(draftAttempt)
                    if reloadAfterSend, self.place == place { await load() }
                    return false
                }
            }
        } catch {
            if Self.refusedDraftAttempt(error) { finishDraftAttempt(draftAttempt) }
            if self.place == place {
                actionFailure = (error as? HubFailure).map { decision == nil ? $0.words() : $0.words(record: "decision") }
                    ?? "The hub cannot be reached."
                if reloadAfterSend { await load() }
            }
            return false
        }
        // Only the words that went out leave the field: what was typed while it sent stays.
        let now = drafts[key] ?? ""
        if now == wentOut {
            drafts[key] = ""
        } else if now.hasPrefix(wentOut) {
            drafts[key] = String(now.dropFirst(wentOut.count)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        finishDraftAttempt(draftAttempt)
        if self.place == place, changing == decision, decision != nil { changing = nil }
        if reloadAfterSend, self.place == place { await load(allowMissingDecisionThread: decision != nil) }
        return true
    }
}

/// The words and grouping shown in Manager chat, independently of layout and appearance.
enum ChatMessageCopy {
    static func showsDelivery(_ state: String, for id: Cockpit.MessageId, newestOwn: Cockpit.MessageId?) -> Bool {
        state != "arrived" || id == newestOwn
    }

    static func words(_ text: String, fileName: String?) -> String? {
        guard let fileName else { return text }
        if text == fileName { return nil }
        let separator = fileName + " — "
        let caption = text.hasPrefix(separator) ? String(text.dropFirst(separator.count)) : text
        return caption.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : caption
    }

    struct NoteSection {
        let heading: String
        var lines: [String]
    }

    static func noteSections(_ notes: [Cockpit.ManagerChatNote]) -> [NoteSection] {
        var sections: [NoteSection] = []
        var previousSender: String?
        var previousMinute: Clock.Wall?
        var index = 0
        while index < notes.count {
            let note = notes[index]
            index += 1
            var words = note.text
            if note.kind == "activity" {
                var tools = [note.text]
                var counts = [note.text: 1]
                while index < notes.count, notes[index].kind == "activity", notes[index].sender == note.sender {
                    let tool = notes[index].text
                    if counts[tool] == nil { tools.append(tool) }
                    counts[tool, default: 0] += 1
                    index += 1
                }
                let names = tools.map { tool in
                    let count = counts[tool, default: 1]
                    return count == 1 ? tool : "\(tool) \(count) times"
                }
                words = "Used " + names.joined(separator: ", ")
            }

            let minute = Clock.wall(note.at)
            if previousSender == note.sender, previousMinute == minute, !sections.isEmpty {
                sections[sections.count - 1].lines.append(words)
            } else {
                let heading = Clock.hourMinute(note.at).map { "\(note.sender) · \($0)" } ?? note.sender
                sections.append(NoteSection(heading: heading, lines: [words]))
            }
            previousSender = note.sender
            previousMinute = minute
        }
        return sections
    }
}
