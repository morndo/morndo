import CoreGraphics
import Foundation

// What a page lets the person comment on, named as the hub names it (docs/design/cockpit/comments.md): an item by its
// kind and the id on its page, words in one of its text fields, or a section by its id and heading. The pure rules of
// the comment mode live here too: where words are found again after their text changed, which one target is named,
// and where its badge and the box may stand.

/// What moved last: the pointer or the keyboard. The one badge names what that one is on.
enum CommentInput: Equatable, Sendable {
    case pointer, keyboard
}

/// Something on a page a comment can point at: an item as the hub names it, or a section.
struct CommentSpot: Hashable, Sendable, Identifiable {
    enum Kind: Hashable, Sendable {
        case item(Cockpit.CommentItem)
        case section(id: String, label: String)
    }

    let kind: Kind
    /// What it is, in a word, as its badge says: "Deal", "Chart", "Check", "Task", "Section".
    let type: String
    /// The agent that answers by default, as the page shows it: the agent that leads the item's lane. Nil: the Manager.
    let owner: Cockpit.Actor?
    /// The lane the item belongs to, when the page names it: the lane whose lead answers by default. The To menu names an
    /// agent "<agent> \u{B7} <lane title>" and its entry's id is the lane's, so this is what finds the default's entry.
    var lane: Cockpit.LaneId? = nil

    var id: String { key }

    var key: String {
        switch kind {
        case .item(let item): CommentAnchors.itemKey(item.kind, item.id)
        case .section(let id, _): CommentAnchors.sectionKey(id)
        }
    }

    var name: String {
        switch kind {
        case .item(let item): item.label
        case .section(_, let label): label
        }
    }

    var isSection: Bool {
        if case .section = kind { return true }
        return false
    }

    var item: Cockpit.CommentItem? {
        if case .item(let item) = kind { return item }
        return nil
    }

    var target: Cockpit.CommentTarget {
        switch kind {
        case .item(let item): .item(.init(item: item))
        case .section(let id, let label): .section(.init(label: label, sectionId: id))
        }
    }

    /// "Deal · Brightmoor Retail", "Section · Funnel".
    var what: String { "\(type) \u{B7} \(name)" }
}

enum CommentAnchors {
    /// The field of the chart's record that holds the words over it (`goal.insight`).
    static let chartWords = "insight"
    /// The field of the stuck box's record that holds its story (`stuck.detail`).
    static let storyWords = "detail"
    /// The stuck box as an item, for words in its story.
    static func storyItem(_ stuck: Cockpit.StuckReport) -> Cockpit.CommentItem {
        Cockpit.CommentItem(kind: .blocker, id: "stuck", label: stuck.title)
    }

    /// The chart as an item.
    static func chartItem(_ goal: Cockpit.Goal) -> Cockpit.CommentItem {
        Cockpit.CommentItem(kind: .chart, id: "forecast", label: goal.trajectory.title)
    }

    /// The Manager as the To menu names it; the hub addresses it as `manager`.
    static let manager = Cockpit.Actor(kind: .agent, id: "manager", avatar: nil, engine: nil, name: "Manager", record: nil, role: nil,
                                       shortName: "Manager", skill: nil, state: nil, text: nil, word: nil)

    static func itemKey(_ kind: Cockpit.CommentItemKind, _ id: String) -> String { "item.\(name(kind)).\(id)" }
    static func sectionKey(_ id: String) -> String { "section.\(id)" }

    /// The key of the spot a comment points at; words point at their item.
    static func key(of target: Cockpit.CommentTarget) -> String {
        switch target {
        case .item(let value): itemKey(value.item.kind, value.item.id)
        case .words(let value): itemKey(value.item.kind, value.item.id)
        case .section(let value): sectionKey(value.sectionId)
        }
    }

    /// The contract's word for an item's kind.
    static func name(_ kind: Cockpit.CommentItemKind) -> String {
        switch kind {
        case .deal: "deal"
        case .task: "task"
        case .decision: "decision"
        case .draft: "draft"
        case .step: "step"
        case .chart: "chart"
        case .pull: "pull"
        case .briefLine: "briefLine"
        case .lane: "lane"
        case .check: "check"
        case .blocker: "blocker"
        case .unknown(let value): value
        }
    }

    // MARK: The page

    /// The comment page of a page the mode works on; nil for a page it does not work on yet.
    static func page(_ page: Page) -> Cockpit.CommentPage? {
        if case .topic(let id) = page { return .topic(.init(id: id)) }
        return nil
    }

    /// The read of a page's comments, open first (`GET /comments?kind=…&id=…`).
    static func query(_ page: Cockpit.CommentPage) -> String {
        func encoded(_ value: String) -> String {
            var allowed = CharacterSet.urlQueryAllowed
            allowed.remove(charactersIn: "&=+?#")
            return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
        }
        return switch page {
        case .brief: "/comments?kind=brief"
        case .manager: "/comments?kind=manager"
        case .drafts: "/comments?kind=drafts"
        case .pulls: "/comments?kind=pulls"
        case .decisions: "/comments?kind=decisions"
        case .topic(let topic): "/comments?kind=topic&id=\(encoded(topic.id.rawValue))"
        case .lane(let lane): "/comments?kind=lane&id=\(encoded(lane.id.rawValue))"
        case .decision(let decision): "/comments?kind=decision&id=\(encoded(decision.id.rawValue))"
        }
    }

    /// What a topic's or a project's page offers, in the order it shows them: each section before its items.
    #if os(macOS)
    static func spots(_ view: Cockpit.TopicView) -> [CommentSpot] {
        func section(_ id: String, _ label: String) -> CommentSpot {
            CommentSpot(kind: .section(id: id, label: label), type: "Section", owner: nil)
        }
        var spots: [CommentSpot] = []
        if let goal = view.goal {
            spots.append(section("chart", goal.trajectory.title))
            spots.append(CommentSpot(kind: .item(chartItem(goal)), type: "Chart", owner: nil))
            spots.append(section("deals", TopicWords.rowsHeading(goal).title))
            for deal in goal.deals {
                let item = Cockpit.CommentItem(kind: .deal, id: deal.name, label: deal.name)
                spots.append(CommentSpot(kind: .item(item), type: "Deal", owner: owner(lane: deal.laneId, in: view), lane: deal.laneId))
            }
            spots.append(section("needs", "Needs you"))
            if let funnel = goal.funnel, !funnel.steps.isEmpty { spots.append(section("funnel", funnel.title)) }
            if !TopicWords.meters(goal, spend: view.spend).isEmpty { spots.append(section("guardrails", "Guardrails")) }
        } else if view.kind == .project {
            if let stuck = view.stuck {
                spots.append(section("stuck", stuck.title))
                let lane = firstLane(of: stuck) ?? view.focusLaneId
                for (index, check) in stuck.checks.enumerated() {
                    let item = Cockpit.CommentItem(kind: .check, id: "check-\(index + 1)", label: check.name)
                    spots.append(CommentSpot(kind: .item(item), type: "Check", owner: owner(lane: lane, in: view), lane: lane))
                }
            }
            // The page's Lanes are the project's lanes (the real hub sends no crew), each a row a comment can point at.
            if !view.lanes.isEmpty {
                spots.append(section("crew", "Lanes"))
                for lane in view.lanes {
                    let item = Cockpit.CommentItem(kind: .lane, id: lane.id.rawValue, label: lane.title)
                    spots.append(CommentSpot(kind: .item(item), type: "Lane", owner: owner(lane: lane.id, in: view), lane: lane.id))
                }
            }
            if !view.tasks.isEmpty {
                spots.append(section("tasks", "Tasks this week"))
                for task in view.tasks {
                    guard let lane = task.laneId else { continue }
                    let item = Cockpit.CommentItem(kind: .task, id: lane.rawValue, label: task.task)
                    spots.append(CommentSpot(kind: .item(item), type: "Task", owner: owner(lane: lane, in: view), lane: lane))
                }
            }
        }
        return spots
    }
    #endif

    /// The lane of the stuck box's first action that names one, as the hub's `commentItemSource` takes it.
    static func firstLane(of stuck: Cockpit.StuckReport) -> Cockpit.LaneId? {
        stuck.actions.map(\.laneId).first { !$0.rawValue.isEmpty }
    }

    /// Items whose words can be commented on without being targets of their own: a project's stuck box, whose story
    /// belongs to the stuck lane's agent.
    static func wordSpots(_ view: Cockpit.TopicView) -> [CommentSpot] {
        guard view.goal == nil, view.kind == .project, let stuck = view.stuck else { return [] }
        let lane = firstLane(of: stuck) ?? view.focusLaneId
        return [CommentSpot(kind: .item(storyItem(stuck)), type: "Blocker", owner: owner(lane: lane, in: view), lane: lane)]
    }

    /// The agent that works on a lane of the page: its lead when an agent leads it, else the agent the page's plan shows
    /// working on it, as the stand-in and the hub decide. Nil (the Manager): no agent works on it, or the page does not
    /// list the lane.
    static func owner(lane id: Cockpit.LaneId?, in view: Cockpit.TopicView) -> Cockpit.Actor? {
        guard let id, let lane = view.lanes.first(where: { $0.id == id }) else { return nil }
        func agent(named name: String) -> Cockpit.Actor? {
            view.crew.first { $0.kind == .agent && ($0.name == name || $0.shortName == name) }
        }
        if let lead = agent(named: lane.leadName) { return lead }
        let rows = (view.plan?.stages ?? []).flatMap(\.rows)
        return rows.lazy.filter { $0.kind == .agent && $0.laneId == id }.compactMap { agent(named: $0.who) }.first
    }

    /// Who a comment on the page may go to, as the hub takes it: the Manager, then each lane an agent leads, named by the
    /// agent and its lane (an agent who leads two lanes can be picked for either). The hub refuses a recipient on a
    /// terminal (pty) lane, whose lead is the person, and on a conflicted lane, which a page does not list; a lane a
    /// person leads is not offered, whatever agent its plan shows. The hub's recipient is `manager` or a lane's cockpit
    /// id, so an entry's id is its lane's, never the agent's own.
    static func recipients(_ view: Cockpit.TopicView) -> [Cockpit.Actor] {
        var list = [manager]
        for lane in view.lanes {
            guard var agent = view.crew.first(where: { $0.kind == .agent && ($0.name == lane.leadName || $0.shortName == lane.leadName) }),
                  agent.id != manager.id else { continue }
            agent.id = Cockpit.PersonId(lane.id.rawValue)
            agent.name = "\(agent.name) \u{B7} \(lane.title)"
            list.append(agent)
        }
        return list
    }

    // MARK: Words

    /// The words a selection in a field takes, without the spaces at its edges; nil when only spaces are selected or
    /// the selection is not in the text. Offsets are UTF-16, as the contract counts them.
    static func words(item: Cockpit.CommentItem, field: String, text: String, selection: NSRange) -> Cockpit.CommentWords? {
        let whole = text as NSString
        guard selection.location != NSNotFound, selection.length > 0, NSMaxRange(selection) <= whole.length else { return nil }
        var start = selection.location, end = NSMaxRange(selection)
        let spaces = CharacterSet.whitespacesAndNewlines
        func isSpace(_ index: Int) -> Bool {
            guard let scalar = Unicode.Scalar(whole.character(at: index)) else { return false }
            return spaces.contains(scalar)
        }
        while start < end, isSpace(start) { start += 1 }
        while end > start, isSpace(end - 1) { end -= 1 }
        guard end > start else { return nil }
        let quote = whole.substring(with: NSRange(location: start, length: end - start))
        return Cockpit.CommentWords(end: UInt32(end), field: field, quote: quote, start: UInt32(start))
    }

    /// Where the words are in the field's text now: where they were if they still say the same there, else the place
    /// with the same words nearest to where they were, else nowhere.
    static func locate(_ words: Cockpit.CommentWords, in text: String) -> NSRange? {
        let whole = text as NSString
        let length = (words.quote as NSString).length
        guard length > 0, whole.length >= length else { return nil }
        let start = Int(words.start)
        let kept = NSRange(location: start, length: length)
        if start + length <= whole.length, whole.substring(with: kept) == words.quote { return kept }
        var best: NSRange?
        var from = 0
        while from <= whole.length - length {
            let found = whole.range(of: words.quote, options: [.literal], range: NSRange(location: from, length: whole.length - from))
            guard found.location != NSNotFound else { break }
            if best == nil || abs(found.location - start) < abs(best!.location - start) { best = found }
            from = found.location + 1
        }
        return best
    }
}

/// The one badge that names a target in the mode, and where it stands.
enum CommentBadge {
    /// How far in from the ring's left edge the badge stands.
    static let inset: CGFloat = 10
    /// The room kept between the badge and the edge of what shows, or a pill.
    static let gap: CGFloat = 4

    /// The target the badge names, and the ring is on: the pointer's or the keyboard's, whichever moved last; one, or none.
    /// Where the pointer moved last it names only what it is over: the target a click left the keyboard on is not the
    /// pointer's.
    static func named(pointed: String?, keyed: String?, last: CommentInput) -> String? {
        switch last {
        case .pointer: pointed
        case .keyboard: keyed ?? pointed
        }
    }

    /// The target under the pointer: the innermost of those whose frames hold the point (an item before the section
    /// around it), whatever order the page reported their frames in; none where the pointer is on no target.
    static func target(at point: CGPoint, spots: [CommentSpot], frames: [String: CGRect]) -> String? {
        spots.compactMap { spot -> (key: String, area: CGFloat)? in
            guard let frame = frames["spot.\(spot.key)"], frame.contains(point) else { return nil }
            return (spot.key, frame.width * frame.height)
        }
        .min { $0.area < $1.area }?.key
    }

    /// The badge's frame for a ring: on the ring's top edge at its left; where that leaves what shows of the page or
    /// meets a section's pill, inside the ring's top, then on its bottom edge, then under the ring; always inside what
    /// shows, and never on a pill.
    static func place(ring: CGRect, size: CGSize, visible: CGRect, avoiding pills: [CGRect]) -> CGRect {
        let room = visible.insetBy(dx: gap, dy: gap)
        func clamped(_ origin: CGPoint) -> CGRect {
            let x = min(max(origin.x, room.minX), max(room.minX, room.maxX - size.width))
            let y = min(max(origin.y, room.minY), max(room.minY, room.maxY - size.height))
            return CGRect(origin: CGPoint(x: x, y: y), size: size)
        }
        let left = ring.minX + inset
        let tries = [
            CGPoint(x: left, y: ring.minY - size.height / 2),
            CGPoint(x: left, y: ring.minY + gap),
            CGPoint(x: left, y: ring.maxY - size.height / 2),
            CGPoint(x: left, y: ring.maxY + gap),
            CGPoint(x: left, y: ring.minY - size.height - gap),
        ]
        func fits(_ frame: CGRect) -> Bool {
            room.contains(frame) && !pills.contains { $0.insetBy(dx: -gap / 2, dy: -gap / 2).intersects(frame) }
        }
        for origin in tries {
            let frame = CGRect(origin: origin, size: size)
            if fits(frame) { return frame }
        }
        // Nothing fits as it is: the first place moved inside what shows, then clear of the pills along the page.
        var frame = clamped(tries[0])
        for _ in 0..<8 {
            guard let pill = pills.first(where: { $0.insetBy(dx: -gap / 2, dy: -gap / 2).intersects(frame) }) else { break }
            let below = clamped(CGPoint(x: frame.minX, y: pill.maxY + gap))
            let above = clamped(CGPoint(x: frame.minX, y: pill.minY - size.height - gap))
            frame = !pills.contains(where: { $0.intersects(below) }) ? below : above
        }
        return frame
    }
}

/// Where the box opens for its item: under it, or above it when there is no room under it in what shows; at the item's
/// left, kept inside the page.
enum CommentBoxPlacement {
    /// The room kept between the box and the item, and the box and the edge of the page.
    static let margin: CGFloat = 8

    static func place(anchor: CGRect, size: CGSize, visible: CGRect) -> CGRect {
        let x = min(max(anchor.minX, visible.minX + margin), max(visible.minX + margin, visible.maxX - margin - size.width))
        let under = anchor.maxY + margin
        let over = anchor.minY - margin - size.height
        let y: CGFloat
        if under + size.height <= visible.maxY - margin || over < visible.minY + margin {
            y = under
        } else {
            y = over
        }
        return CGRect(x: x, y: y, width: size.width, height: size.height)
    }
}

/// Where the page scrolls to when the keyboard lands on a target that is not in view.
enum CommentScroll {
    /// The room kept between the target and the edge of what shows.
    static let margin: CGFloat = 24

    /// The scroll offset that brings a target into view, or nil when it already is (with its badge's room at its top). A
    /// target below what shows comes up to the foot of it; one above it comes down to its top; one taller than what shows
    /// is shown from its top, where its badge stands.
    static func offset(toShow frame: CGRect, in shown: CGRect) -> CGFloat? {
        guard !shown.isEmpty else { return nil }
        let above = frame.minY < shown.minY + margin / 2
        let below = frame.maxY > shown.maxY - margin / 2
        guard above || below else { return nil }
        if above || frame.height + 2 * margin > shown.height { return max(0, frame.minY - margin) }
        return max(0, frame.maxY + margin - shown.height)
    }
}
