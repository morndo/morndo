import Foundation
import Observation

@MainActor @Observable
final class ChatModel {
    private let hub: any Hub
    private(set) var place: ChatPlace?
    private(set) var thread: Cockpit.ThreadView?
    private var expandedNotes: [Cockpit.ThreadId: Set<Cockpit.MessageId>] = [:]
    private var olderMessages: [Cockpit.Message] = []
    private var olderCursor: String?
    private var loadedOlder = false
    private(set) var paging = false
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
            olderMessages = []
            olderCursor = nil
            loadedOlder = false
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
                thread = loaded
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
                    readFailure = nil
                } else if place.page.kind == .manager, failure?.isNotFound == true {
                    readFailure = "The Manager is not running."
                } else {
                    readFailure = failure?.words(record: "conversation") ?? "The hub cannot be reached."
                }
            }
        }
    }

    var nextCursor: String? { loadedOlder ? olderCursor : thread?.nextCursor }

    func loadEarlier() async {
        guard let place, let cursor = nextCursor, !paging else { return }
        paging = true
        defer { paging = false }
        do {
            var query = URLComponents()
            query.queryItems = [URLQueryItem(name: "cursor", value: cursor)]
            let earlier = try await hub.read(Cockpit.ThreadView.self, "/threads/\(place.threadId)\(query.string ?? "")")
            guard self.place == place else { return }
            olderMessages = earlier.messages + olderMessages
            loadedOlder = true
            olderCursor = earlier.nextCursor
        } catch {
            if self.place == place { readFailure = (error as? HubFailure)?.words(record: "conversation") ?? "Earlier messages could not be loaded." }
        }
    }

    private var openNotes: Set<Cockpit.MessageId> {
        guard let threadId = place?.threadId else { return [] }
        return expandedNotes[threadId, default: []]
    }

    func notesOpen(_ id: Cockpit.MessageId) -> Bool { openNotes.contains(id) }

    func toggleNotes(_ id: Cockpit.MessageId) {
        guard let threadId = place?.threadId else { return }
        if notesOpen(id) { expandedNotes[threadId]?.remove(id) }
        else { expandedNotes[threadId, default: []].insert(id) }
    }

    func shouldFollowNewest(nearBottom: Bool) -> Bool {
        nearBottom && (openNotes.isEmpty || !messages.contains { notesOpen($0.id) })
    }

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

    /// Oldest first.
    var messages: [Cockpit.Message] {
        guard let thread else { return [] }
        let current = Set(thread.messages.map(\.id))
        var seen = Set<Cockpit.MessageId>()
        let combined = olderMessages.filter { !current.contains($0.id) && seen.insert($0.id).inserted } + thread.messages
        return combined.enumerated().sorted { left, right in
            if let a = left.element.at.date, let b = right.element.at.date, a != b { return a < b }
            return left.offset < right.offset
        }.map(\.element)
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
                try await hub.send(.messageSend(.init(model: engine, page: place.page, text: text, threadId: place.threadId)), key: attempt)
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
