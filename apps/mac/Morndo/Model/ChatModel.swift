import AppKit
import Foundation
import Observation

@MainActor @Observable
final class ChatModel {
    private let hub: any Hub
    private(set) var place: ChatPlace?
    private(set) var thread: Cockpit.ThreadView?
    private var expandedNotes: [Cockpit.ThreadId: Set<Cockpit.MessageId>] = [:]
    private var expandedNoteIds: [Cockpit.ThreadId: Set<String>] = [:]
    private struct PageStart { let cursor: String? }
    private var kept: [Cockpit.Message] = []
    private var pageStarts: [Cockpit.MessageId: PageStart] = [:]
    private var historyEpoch = 0
    private var nearBottom = true
    private var notesByGroup: [Cockpit.MessageId: Set<String>] = [:]
    private var openGroups = Set<Cockpit.MessageId>()
    private(set) var messages: [Cockpit.Message] = []
    #if DEBUG
    private(set) var mergeCount = 0
    #endif
    private(set) var paging = false
    private(set) var sentMessage: Cockpit.MessageId?
    private var sendAttempts: [Cockpit.ThreadId: (text: String, key: String)] = [:]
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

    init(hub: any Hub) {
        self.hub = hub
    }

    /// The draft's key: per thread, and a change request's apart from a question's.
    private var key: String { (place?.threadId.rawValue ?? "") + (changing == nil ? "" : "#change") }

    var draft: String {
        get { drafts[key] ?? "" }
        set { drafts[key] = newValue }
    }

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
        await loadEngines()
        do {
            let loaded = try await hub.read(Cockpit.ThreadView.self, "/threads/\(place.threadId)")
            // The answer may arrive after the person moved on.
            if self.place == place {
                if !touchesKept(loaded.messages) { resetHistory() }
                thread = loaded
                keep(loaded, earlier: false)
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

    var nextCursor: String? { kept.first.flatMap { pageStarts[$0.id]?.cursor } ?? (kept.isEmpty ? thread?.nextCursor : nil) }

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
        pageStarts = [:]
        messages = []
        notesByGroup = [:]
        openGroups = []
    }

    private func touchesKept(_ incoming: [Cockpit.Message]) -> Bool {
        let ids = Set(kept.map(\.id))
        let notes = Set(kept.flatMap { $0.notes?.compactMap(\.id) ?? [] })
        return incoming.contains { ids.contains($0.id) || !notes.isDisjoint(with: $0.notes?.compactMap(\.id) ?? []) }
    }

    func setNearBottom(_ value: Bool) {
        guard nearBottom != value else { return }
        nearBottom = value
        if trimKept() { rebuildRows() }
    }

    private func keep(_ page: Cockpit.ThreadView, earlier: Bool) {
        if let first = page.messages.first {
            pageStarts[first.id] = PageStart(cursor: page.nextCursor)
        } else if earlier, let first = kept.first {
            pageStarts[first.id] = PageStart(cursor: page.nextCursor)
        }
        let before = kept
        let first = earlier ? page.messages : kept
        let last = earlier ? kept : page.messages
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
        guard nearBottom, kept.count > 500,
              let start = kept.indices.dropFirst(kept.count - 500).first(where: { pageStarts[kept[$0].id] != nil }) else { return false }
        kept.removeFirst(start)
        let remaining = Set(kept.map(\.id))
        pageStarts = pageStarts.filter { remaining.contains($0.key) }
        return true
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

    func retry(_ message: Cockpit.Message) async {
        guard let place, message.delivery?.state == "failed", !sending else { return }
        sending = true
        defer { sending = false }
        actionFailure = nil
        let key = retryKeys[message.id] ?? hub.actionKeys.fresh()
        retryKeys[message.id] = key
        do {
            try await hub.send(.messageSend(.init(page: place.page, retryMessageId: message.id, text: message.text, threadId: place.threadId)), key: key)
            retryKeys[message.id] = nil
        } catch {
            if self.place == place { actionFailure = (error as? HubFailure)?.words() ?? "The hub cannot be reached." }
        }
        if self.place == place { await load() }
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

    func openFile(_ file: Cockpit.Attachment) async {
        guard let url = URL(string: file.url), url.path.hasPrefix("/api/files/") else { return }
        let id = url.lastPathComponent
        guard id.count == 32, id.allSatisfy({ $0.isASCII && $0.isHexDigit }) else { return }
        do {
            let data = try await hub.get("/files/\(id)")
            let used = try HubChatFiles.shared.present(data, named: file.name,
                open: { NSWorkspace.shared.open($0) },
                reveal: { NSWorkspace.shared.activateFileViewerSelecting([$0]) })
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
    func send() async { _ = await sendReporting() }

    /// `send`, saying whether the words went out (the Manager's session thread then shows them as waiting).
    func sendReporting() async -> Bool {
        guard canSend, !sending, let place else { return false }
        sending = true
        defer { sending = false }
        actionFailure = nil
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let wentOut = draft
        let key = self.key
        let decision = changing
        let isManager = place.threadId.rawValue == "manager" || place.threadId.rawValue == "general"
        let attempt = isManager && decision == nil ? (sendAttempts[place.threadId].flatMap { $0.text == text ? $0.key : nil } ?? hub.actionKeys.fresh()) : nil
        if let attempt { sendAttempts[place.threadId] = (text, attempt) }
        do {
            if let decision {
                try await hub.send(.decisionChange(.init(decisionId: decision, text: text)))
            } else {
                let result = try await hub.send(.messageSend(.init(model: engine, page: place.page, text: text, threadId: place.threadId)), key: attempt)
                if self.place == place { sentMessage = result?.message?.id }
                sendAttempts[place.threadId] = nil
            }
        } catch {
            if self.place == place {
                actionFailure = (error as? HubFailure).map { decision == nil ? $0.words() : $0.words(record: "decision") }
                    ?? "The hub cannot be reached."
                await load()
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
        if self.place == place, changing == decision, decision != nil { changing = nil }
        if self.place == place { await load(allowMissingDecisionThread: decision != nil) }
        return true
    }
}
