import SwiftUI

/// Where the person is in this sitting: one question at a time, a list beside
/// it, and the done page once nothing is left. Positions never move while the
/// brief is open.
struct PhonePath: Equatable {
    enum Page: Equatable {
        case question(Cockpit.DecisionId)
        case list
        case done
    }

    private(set) var order: [Cockpit.DecisionId] = []
    private(set) var current: Cockpit.DecisionId?
    private var listed = false
    private var open: Set<Cockpit.DecisionId> = []
    private var answeredHere: Set<Cockpit.DecisionId> = []
    /// The place a question first took. It picks its painting, also after others leave.
    private var slots: [Cockpit.DecisionId: Int] = [:]

    var page: Page {
        if listed { return .list }
        return current.map(Page.question) ?? .done
    }

    var count: Int { order.count }
    var otherOpen: Int { open.count - (current.map(open.contains) == true ? 1 : 0) }
    func isOpen(_ id: Cockpit.DecisionId) -> Bool { open.contains(id) }
    var position: Int { current.flatMap(order.firstIndex).map { $0 + 1 } ?? 0 }
    /// Past eight questions the segments would be too short to see.
    var segmented: Bool { count <= 8 }
    var lit: [Bool] { order.map { $0 == current || answeredHere.contains($0) } }
    func contains(_ id: Cockpit.DecisionId) -> Bool { order.contains(id) }

    /// A new question joins at the end. One answered elsewhere leaves, except
    /// the one on screen, which stays until the person moves on.
    mutating func update(_ rows: [Cockpit.BriefDecision]) {
        let mine = PhoneBriefRows.byDeadline(rows.filter { $0.state == .open && $0.canDecide })
        open = Set(mine.map(\.id))
        answeredHere.subtract(open)
        prune()
        for row in mine where !order.contains(row.id) {
            order.append(row.id)
            if slots[row.id] == nil { slots[row.id] = slots.count }
        }
        if current == nil { current = order.first(where: open.contains) }
    }

    mutating func later() {
        guard current != nil else { return }
        if let next = neighbour(1) {
            current = next
            prune()
        } else {
            listed = true
        }
    }

    mutating func previous() {
        guard let next = neighbour(-1) else { return }
        current = next
        prune()
    }

    mutating func openList() { listed = true }
    mutating func closeList() { listed = false }

    mutating func show(_ id: Cockpit.DecisionId) {
        guard order.contains(id) else { return }
        current = id
        prune()
    }

    mutating func answered(_ id: Cockpit.DecisionId) {
        guard order.contains(id) else { return }
        answeredHere.insert(id)
        open.remove(id)
    }

    /// On to the next open question, or to the done page.
    mutating func advance() {
        current = neighbour(1)
        listed = false
        prune()
    }

    mutating func retireReceipt(_ id: Cockpit.DecisionId) {
        answeredHere.remove(id)
        prune()
    }

    /// The detail can close before the brief drops its row.
    mutating func skipClosed(_ id: Cockpit.DecisionId) {
        guard contains(id) else { return }
        show(id)
        open.remove(id)
        answeredHere.remove(id)
        advance()
    }

    mutating func reopen(_ id: Cockpit.DecisionId) {
        answeredHere.remove(id)
        open.insert(id)
        if !order.contains(id) { order.append(id) }
        current = id
        listed = false
    }

    /// The brief's own painting for the first question, the next ones after it.
    /// A brief without artwork starts on the seaport.
    @MainActor func painting(_ id: Cockpit.DecisionId, briefIndex: Int) -> Int {
        let first = briefIndex > 0 ? briefIndex : PhonePainting.seaport
        return (first - 1 + (slots[id] ?? 0)) % PhonePainting.count + 1
    }

    private func neighbour(_ step: Int) -> Cockpit.DecisionId? {
        guard let current, let start = order.firstIndex(of: current) else { return order.first(where: open.contains) }
        for distance in 1..<max(1, order.count) {
            let index = ((start + step * distance) % order.count + order.count) % order.count
            if open.contains(order[index]) { return order[index] }
        }
        return nil
    }

    private mutating func prune() {
        order.removeAll { $0 != current && !open.contains($0) && !answeredHere.contains($0) }
    }
}

/// A cover turns only on a clear sideways move, so that scrolling never does.
enum PhoneSwipe: Equatable {
    case later, back

    init?(_ translation: CGSize) {
        guard abs(translation.width) >= 65, abs(translation.height) < 40 else { return nil }
        self = translation.width < 0 ? .later : .back
    }
}

/// How long a confirmation stays before the next question.
struct PhoneSavedClock: Equatable {
    static let seconds = 3.2
    static let longestSeconds = 7.0
    private(set) var runs: Bool

    init(voiceOver: Bool, reduceMotion: Bool) {
        runs = !voiceOver && !reduceMotion
    }

    /// A longer answer takes longer to read: 0.05 s for every character beyond 20.
    static func seconds(showing words: String) -> Double {
        min(longestSeconds, seconds + 0.05 * Double(max(0, words.count - 20)))
    }

    mutating func stop() { runs = false }
}

/// How the reading page sets its words (still p2): the lead and the suggestion follow the title, centred while they
/// are one short paragraph. Everything else is left-aligned.
@MainActor enum PhoneReadingAlignment {
    static let size: CGFloat = 17

    /// Whether the words are plain and fit in three lines of this width at the normal text size.
    static func centres(_ words: String, width: CGFloat) -> Bool {
        let blocks = LaneMarkdownParser.blocks(words)
        guard blocks.count == 1, case .prose(let paragraph) = blocks[0], !paragraph.contains("\n") else { return false }
        let font = Fonts.nsFont(Fonts.sansRegular, size: size, weight: 400, optical: false)
        let plain = String(DecisionLinks.attributed(paragraph).characters)
        let height = (plain as NSString).boundingRect(
            with: CGSize(width: width, height: .greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: [.font: font], context: nil).height
        return (height / font.lineHeight).rounded() <= 3
    }

    /// A heading stands centred above a pair of pictures or of numbers.
    static func headsPair(_ section: DecisionModel.Section, comparison: Bool, figures: Int) -> Bool {
        switch section {
        case .examples: comparison
        case .numbers, .proof: figures >= 2
        default: false
        }
    }

    static func order(_ sections: [DecisionModel.Section]) -> [DecisionModel.Section] {
        sections.filter { $0 == .suggestion } + sections.filter { $0 != .suggestion }
    }
}

enum PhoneAnswer: Hashable {
    case option(String)
    case approve, decline, words
}

/// The answers a question offers, in the hub's order. Nothing is preselected.
struct PhoneChoices {
    struct Row: Equatable {
        let choice: PhoneAnswer
        let label: String
        var detail: String? = nil
        var suggested = false

        var identifier: String {
            switch choice {
            case .option(let key): "answer-option-\(key)"
            case .approve: "answer-approve"
            case .decline: "answer-decline"
            case .words: "answer-words"
            }
        }
    }

    let rows: [Row]

    @MainActor init(model: DecisionModel) {
        guard model.view?.state == .open, model.canDecide else {
            rows = []
            return
        }
        func named(_ words: String) -> Bool { !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        var rows = model.options.filter { named($0.label) }.map {
            Row(choice: .option($0.key), label: $0.label, detail: $0.detail, suggested: $0.recommended)
        }
        if model.options.isEmpty {
            if model.actions.contains(.approve), named(model.approveLabel) {
                rows.append(Row(choice: .approve, label: model.approveLabel))
            }
            if model.actions.contains(.decline) { rows.append(Row(choice: .decline, label: "Decline")) }
        }
        if model.actions.contains(.change) { rows.append(Row(choice: .words, label: model.changeLabel)) }
        self.rows = rows
    }

    var writesOnly: Bool { rows.map(\.choice) == [.words] }
    var openTitle: String { writesOnly ? "Write an answer" : "Choose an answer" }

    func commitTitle(_ selected: PhoneAnswer?) -> String {
        rows.first { $0.choice == selected }?.label ?? "Select an answer"
    }
}

/// An answer the hub has just accepted.
struct PhoneSaved: Equatable {
    let id: Cockpit.DecisionId
    let topic: String
    let words: String
}

struct PhoneSittingAnswer: Identifiable, Equatable {
    let id: Cockpit.DecisionId
    let topic: String
    let words: String
    let canUndo: Bool
}

/// The done page holds only what this sitting answered and what the hub sent.
struct PhoneDonePage {
    let answers: [PhoneSittingAnswer]
    let overnight: [PhoneBriefRows.Overnight]
    let nextBrief: String?

    init(brief: Cockpit.BriefView, answers: [PhoneSittingAnswer], zone: TimeZone) {
        self.answers = answers
        overnight = PhoneBriefRows(decisions: [], overnight: brief.overnight, zone: zone).overnight
        if let at = brief.at.date, let next = brief.nextBriefAt.date, next > at,
           let wall = Clock.wall(next, in: zone), let hour = Clock.hourMinute(brief.nextBriefAt, zone: zone) {
            nextBrief = "\(Clock.weekday(wall)) \u{B7} \(hour)"
        } else {
            nextBrief = nil
        }
    }
}

enum PhoneScrim {
    /// The least of the page colour under any word drawn over a painting.
    static let underWords = 0.86
}

enum PhoneContrast {
    /// The WCAG contrast ratio of two opaque colours.
    static func ratio(_ first: RGBA, _ second: RGBA) -> Double {
        func luminance(_ color: RGBA) -> Double {
            let linear = [color.red, color.green, color.blue].map { channel in
                let value = channel / 255
                return value <= 0.04045 ? value / 12.92 : pow((value + 0.055) / 1.055, 2.4)
            }
            return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
        }
        let pair = [luminance(first), luminance(second)].sorted()
        return (pair[1] + 0.05) / (pair[0] + 0.05)
    }
}
