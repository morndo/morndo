import Foundation

struct LaneTranscript {
    struct Entry: Identifiable, Equatable, Sendable {
        enum Kind: Equatable, Sendable {
            case user, assistant, thinking, tool(SessionAPI.ItemToolUse), result(SessionAPI.ItemToolResult), notice, compaction
        }

        var id: String
        var kind: Kind
        var text: String
        var parent: String? = nil
        var truncated = false
        /// The client that sent a user message. A subagent's prompt has none.
        var by: String? = nil
        /// Set on the latest resolved request, so that line carries `lane.action.resolvedBy` and older ones do not.
        var marker: String? = nil
        /// On a resolved request's line: the tool call the request was about, so the line is drawn on that call.
        var answers: String? = nil
        /// A turn's closing words that the conversation did not show yet: the agent's words, not a note.
        var turnResult = false
        var managerMessage: Cockpit.Message? = nil
        var managerReceiptTag: String? = nil

        init(id: String, kind: Kind, text: String, parent: String? = nil, truncated: Bool? = nil, by: String? = nil) {
            self.id = id
            self.kind = kind
            self.text = text
            self.parent = parent
            self.truncated = truncated == true
            self.by = by
        }

        init?(_ item: SessionAPI.Item) {
            switch item {
            case .user(let value):
                self.init(id: value.itemId, kind: .user, text: value.text, parent: value.parentToolUseId, truncated: value.truncated, by: value.by)
                managerReceiptTag = value.managerReceiptTag
            case .assistant(let value):
                self.init(id: value.itemId, kind: .assistant, text: value.text, parent: value.parentToolUseId, truncated: value.truncated)
            case .thinking(let value):
                self.init(id: value.itemId, kind: .thinking, text: value.text, parent: value.parentToolUseId, truncated: value.truncated)
            case .toolUse(let value):
                self.init(id: value.itemId, kind: .tool(value), text: LaneApproval.json(value.input),
                          parent: value.parentToolUseId, truncated: value.truncated)
            case .toolResult(let value):
                self.init(id: value.itemId, kind: .result(value), text: value.text, parent: value.parentToolUseId, truncated: value.truncated)
            case .notice(let value):
                self.init(id: value.itemId, kind: .notice, text: value.text, parent: value.parentToolUseId, truncated: value.truncated)
            case .compaction(let value):
                self.init(id: value.itemId, kind: .compaction, text: value.text, parent: value.parentToolUseId, truncated: value.truncated)
            case .unknown: return nil
            }
        }
    }

    static let outcomeMarker = "lane.action.resolvedBy"

    private(set) var items: [Entry] = [] { didSet { revision &+= 1 } }
    /// Bumped by every change to the items: a build made from them is still good while it stands.
    private(set) var revision = 0
    private var indices: [String: Int] = [:]
    private var noticeNumber = 0

    /// The resolution belongs to the conversation. The marker stays on the latest one only. `about` is the tool call
    /// the request was about, when known: the conversation draws the line on that call.
    mutating func recordOutcome(_ words: String, marker: String, about: String? = nil) {
        let trimmed = words.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        for index in items.indices { items[index].marker = nil }
        noticeNumber += 1
        var entry = Entry(id: "outcome-\(noticeNumber)", kind: .notice, text: trimmed)
        entry.marker = marker
        entry.answers = about
        insert(entry)
    }

    /// A fresh snapshot drops these lines; put the ones this session already recorded back at the end.
    mutating func restoreOutcomes(_ lines: [String], marker: String) {
        restoreOutcomes(lines.map { (words: $0, about: String?.none) }, marker: marker)
    }

    mutating func restoreOutcomes(_ lines: [(words: String, about: String?)], marker: String) {
        items.removeAll { $0.id.hasPrefix("outcome-") }
        indices = Dictionary(uniqueKeysWithValues: items.enumerated().map { ($0.element.id, $0.offset) })
        for line in lines { recordOutcome(line.words, marker: marker, about: line.about) }
    }

    mutating func replace(with items: [SessionAPI.Item]) {
        self.items.removeAll(keepingCapacity: true)
        indices.removeAll(keepingCapacity: true)
        for item in items { update(item) }
    }

    mutating func prepend(_ previous: [SessionAPI.Item]) {
        var seen = Set(indices.keys)
        let added = previous.compactMap(Entry.init).filter { seen.insert($0.id).inserted }
        guard !added.isEmpty else { return }
        items.insert(contentsOf: added, at: 0)
        indices = Dictionary(uniqueKeysWithValues: items.enumerated().map { ($0.element.id, $0.offset) })
    }

    mutating func update(_ item: SessionAPI.Item) {
        if let entry = Entry(item) { insert(entry) }
    }

    mutating func apply(_ event: SessionAPI.Event, at: SessionAPI.Timestamp) {
        switch event {
        case .itemStarted(let start):
            if indices[start.itemId] == nil {
                insert(Entry(id: start.itemId, kind: start.kind == .thinking ? .thinking : .assistant, text: ""))
            }
        case .itemDelta(let delta):
            if let index = indices[delta.itemId] { items[index].text += delta.text }
            else { insert(Entry(id: delta.itemId, kind: .assistant, text: delta.text)) }
        case .itemCompleted(let completed):
            update(completed.item)
        case .notice(let notice):
            noticeNumber += 1
            insert(Entry(id: "notice-\(at.rawValue)-\(noticeNumber)", kind: .notice, text: notice.text))
        case .turnCompleted(let done):
            // The turn's final text, when the conversation does not already show those words.
            let text = done.result?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !text.isEmpty, !items.contains(where: { $0.text == text }) else { break }
            noticeNumber += 1
            var entry = Entry(id: "turn-\(at.rawValue)-\(noticeNumber)", kind: .notice, text: text)
            entry.turnResult = true
            insert(entry)
        default: break
        }
    }

    func agentLabel(for action: SessionAPI.PendingAction) -> String? {
        let tool = items.first {
            if case .tool(let call) = $0.kind { return call.toolUseId == action.toolUseId }
            return false
        }
        if let parent = tool?.parent,
           let entry = items.first(where: {
               if case .tool(let call) = $0.kind { return call.toolUseId == parent }
               return false
           }),
           case .tool(let call) = entry.kind {
            return LaneApproval.target(in: call.input, keys: ["description", "prompt"]) ?? action.agentId
        }
        return action.agentId
    }

    private mutating func insert(_ entry: Entry) {
        if let index = indices[entry.id] { items[index] = entry }
        else {
            indices[entry.id] = items.count
            items.append(entry)
        }
    }
}
