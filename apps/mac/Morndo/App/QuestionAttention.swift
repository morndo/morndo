import Foundation

/// The open questions this Mac has already seen, including any notice still associated with them.
struct QuestionAttention: Equatable {
    struct Notice {
        let id: String
        let title: String
        let body: String
        let page: Page
    }

    struct Change {
        var notices: [Notice] = []
        var removed: Set<String> = []
    }

    private struct Entry: Codable, Equatable {
        var noticeID: String?
    }

    private var hubs: [String: [String: Entry]]

    init(saved: String? = nil) {
        hubs = saved.flatMap { try? JSONDecoder().decode([String: [String: Entry]].self, from: Data($0.utf8)) } ?? [:]
    }

    var saved: String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return (try? encoder.encode(hubs)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }

    static func enabled(isolated: Bool, signedIn: Bool) -> Bool { !isolated && signedIn }

    func hasMet(address: String) -> Bool { hubs[address] != nil }

    /// The hub appends a version to the stable ask id. The full id still opens that version's page.
    static func identity(_ id: Cockpit.DecisionId) -> String {
        id.rawValue.replacing(/--v[0-9a-f]+$/, with: "")
    }

    static func currentPage(for page: Page, rows: [Cockpit.BriefDecision]) -> Page {
        guard case .decision(let id) = page,
              let current = questions(rows).last(where: { identity($0.id) == identity(id) }) else { return page }
        return .decision(current.id)
    }

    private static func questions(_ rows: [Cockpit.BriefDecision]) -> [Cockpit.BriefDecision] {
        rows.filter { $0.state == .open && $0.canDecide && $0.need != .task && $0.laterUntil == nil }
    }

    static func badgeCount(lanes: Set<Cockpit.LaneId>, rows: [Cockpit.BriefDecision]) -> Int {
        let questions = questions(rows)
        return lanes.subtracting(questions.compactMap(\.laneId)).count + Set(questions.map { identity($0.id) }).count
    }

    /// The brief omits questions put aside for Later. Check those omissions against the full queue.
    func missing(address: String, rows: [Cockpit.BriefDecision]) -> Set<String> {
        Set(hubs[address, default: [:]].keys).subtracting(Self.questions(rows).map { Self.identity($0.id) })
    }

    mutating func update(address: String, rows: [Cockpit.BriefDecision], page: Page, front: Bool,
                         deferred: Set<String> = []) -> Change {
        let previous = hubs[address, default: [:]]
        var active: Set<String> = []
        let questions = Self.questions(rows).filter { active.insert(Self.identity($0.id)).inserted }
        let kept = active.union(deferred)
        let opened: String? = if case .decision(let id) = page { Self.identity(id) } else { nil }
        let activeNotices = previous.filter { active.contains($0.key) }.values.compactMap(\.noticeID)
        var result = Change(removed: Set(previous.values.compactMap(\.noticeID)).subtracting(activeNotices))
        if let opened, let noticeID = previous[opened]?.noticeID { result.removed.insert(noticeID) }

        var next = previous.filter { kept.contains($0.key) }
        for (id, entry) in next where !active.contains(id) || entry.noticeID.map(result.removed.contains) == true {
            next[id] = Entry()
        }
        for id in kept where next[id] == nil { next[id] = Entry() }

        if hasMet(address: address), !front {
            let added = questions.filter {
                let id = Self.identity($0.id)
                return previous[id] == nil && opened != id
            }
            let prefix = "\(address.utf8.count):\(address)/"
            if added.count > 3 {
                let noticeID = "questions/\(prefix)\(UUID().uuidString)"
                result.notices = [Notice(id: noticeID, title: "\(added.count) questions for you", body: "", page: .decide)]
                for row in added { next[Self.identity(row.id)] = Entry(noticeID: noticeID) }
            } else {
                for row in added {
                    let id = Self.identity(row.id)
                    let noticeID = "question/\(prefix)\(id)"
                    next[id] = Entry(noticeID: noticeID)
                    result.notices.append(Notice(id: noticeID, title: "A question for you",
                                                 body: String(LaneApproval.label(row.topicName).prefix(120)),
                                                 page: .decision(row.id)))
                }
            }
        }
        hubs[address] = next
        return result
    }

    func contains(noticeID: String, address: String) -> Bool {
        hubs[address, default: [:]].values.contains { $0.noticeID == noticeID }
    }

    mutating func dismiss(noticeID: String, address: String) {
        for (id, entry) in hubs[address, default: [:]] where entry.noticeID == noticeID {
            hubs[address]?[id] = Entry()
        }
    }

    mutating func dismissNotices(matching matches: (String) -> Bool) -> Set<String> {
        var removed: Set<String> = []
        for (address, entries) in hubs where matches(address) {
            for (id, entry) in entries {
                guard let noticeID = entry.noticeID else { continue }
                removed.insert(noticeID)
                hubs[address]?[id] = Entry()
            }
        }
        return removed
    }
}
