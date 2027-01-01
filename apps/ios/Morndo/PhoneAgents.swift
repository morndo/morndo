import SwiftUI

struct PhoneAgents: View {
    struct Row {
        let lane: Cockpit.SidebarLane
        let project: String?
        let ask: Cockpit.BriefDecision?
        /// What was just answered here, until the hub's next read of the brief.
        var receipt: String? = nil

        var decision: Cockpit.DecisionId? { ask?.id }
        var stuck: Bool { lane.state == .bad }
        var needsYou: Bool { lane.state == .warn || ask != nil || receipt != nil }

        var words: String {
            if let receipt, ask == nil, !stuck { return receipt }
            let line = lane.doing?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if let ask, lane.state != .warn || line.isEmpty { return ask.title }
            if lane.state == .parked { return "offline" }
            return line.isEmpty ? lane.stateWord : line
        }

        var spokenWords: String {
            let status = needsYou ? "needs you" : lane.stateWord
            let offline = lane.state == .parked && needsYou ? ", offline" : ""
            return words == status ? status : "\(status)\(offline), \(words)"
        }
    }

    struct Section {
        let name: String
        let rows: [Row]
    }

    static func sections(_ view: Cockpit.SidebarView, decisions: [Cockpit.BriefDecision],
                         receipts: [Cockpit.LaneId: String] = [:]) -> [Section] {
        var firstAsk: [Cockpit.LaneId: Cockpit.BriefDecision] = [:]
        for decision in decisions where decision.state == .open {
            if let lane = decision.laneId, firstAsk[lane] == nil { firstAsk[lane] = decision }
        }
        var seen = Set<Cockpit.LaneId>()
        var stuck: [Row] = [], waiting: [Row] = [], working: [Row] = [], quiet: [Row] = []
        func add(_ lane: Cockpit.SidebarLane, project: String?) {
            guard lane.id != view.manager?.laneId, seen.insert(lane.id).inserted else { return }
            let row = Row(lane: lane, project: project, ask: firstAsk[lane.id], receipt: receipts[lane.id])
            if row.stuck { stuck.append(row) }
            else if row.needsYou { waiting.append(row) }
            else if lane.state == .ok { working.append(row) }
            else { quiet.append(row) }
        }
        for group in view.groups {
            for lane in group.lanes { add(lane, project: group.name) }
        }
        for lane in view.managerLanes { add(lane, project: nil) }
        return [("Stuck", stuck), ("Needs you", waiting), ("Working", working), ("Quiet", quiet)].compactMap { name, rows in
            guard !rows.isEmpty else { return nil }
            let sorted = rows.sorted {
                ($0.lane.changedAt?.date ?? .distantPast) > ($1.lane.changedAt?.date ?? .distantPast)
            }
            return Section(name: name, rows: sorted)
        }
    }

    let view: Cockpit.SidebarView
    let decisions: [Cockpit.BriefDecision]
    let zone: TimeZone
    let now: Date
    var receipts: [Cockpit.LaneId: String] = [:]
    let open: (Row) -> Void

    static func tone(_ section: String) -> Color {
        switch section {
        case "Stuck": PhoneColor.bad
        case "Needs you": PhoneColor.warn
        case "Working": PhoneColor.ok
        default: PhoneColor.white
        }
    }

    var body: some View {
        let groups = Self.sections(view, decisions: decisions, receipts: receipts)
        if groups.isEmpty {
            Text("No agents in this office yet.").phoneSans(16).padding(.top, 16)
        }
        ForEach(groups, id: \.name) { group in
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .firstTextBaseline) {
                    Text(group.name).phoneSerif(26.5, italic: true).foregroundStyle(Self.tone(group.name))
                        .phoneWrap().accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 8)
                    Text("\(group.rows.count)").phoneSans(14).foregroundStyle(PhoneColor.muted)
                }
                ForEach(group.rows, id: \.lane.id) { row in
                    if row.lane.id != group.rows.first?.lane.id {
                        Rectangle().fill(PhoneColor.line2).frame(height: 1)
                    }
                    Button { open(row) } label: { PhoneAgentRow(row: row, zone: zone, now: now) }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("agent-row-\(row.lane.id)")
                        .accessibilityHint("Opens the agent")
                }
            }
            .padding(.top, 24)
        }
    }
}

struct PhoneAgentStamp: View {
    let time: String

    var body: some View {
        // Tabular figures in the bundled face also widen punctuation.
        let parts = time.split(separator: ":")
        HStack(spacing: 0) {
            if parts.count == 2 {
                Text(parts[0]).monospacedDigit()
                Text(":")
                Text(parts[1]).monospacedDigit()
            } else {
                Text(time)
            }
        }
        .phoneSans(13)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(time)
    }
}

private struct PhoneAgentRow: View {
    let row: PhoneAgents.Row
    let zone: TimeZone
    let now: Date
    @Environment(\.dynamicTypeSize) private var size
    @ScaledMetric(relativeTo: .body) private var avatar: CGFloat = 42

    private var tone: Color {
        if row.stuck { return PhoneColor.bad }
        if row.needsYou { return PhoneColor.warn }
        return row.lane.state == .ok ? PhoneColor.ok : PhoneColor.muted
    }

    /// A quiet agent with nothing to say is one line: its name and its state.
    private var bare: String? {
        guard !row.needsYou, !row.stuck, row.lane.state != .ok,
              row.lane.doing?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false else { return nil }
        let word = row.words
        return word.prefix(1).uppercased() + word.dropFirst()
    }

    private var due: String? {
        guard row.needsYou, let ask = row.ask else { return nil }
        let label = Clock.dueDisplay(ask.dueAt, now: now, zone: zone).words
        return label == "No deadline" ? nil : label
    }

    var body: some View {
        HStack(spacing: 14) {
            mark
            VStack(alignment: .leading, spacing: 2) {
                // Name and project share a line only while both fit whole.
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) { name.fixedSize() }
                        VStack(alignment: .leading, spacing: 2) { name }
                    }
                    Spacer(minLength: 0)
                    if size < .xxLarge { stamp }
                }
                if size >= .xxLarge { stamp }
                if bare == nil {
                    Text(row.words).phoneSans(15).foregroundStyle(PhoneColor.secondary)
                        .lineLimit(size > .large ? nil : 1)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityLabel(row.spokenWords)
                }
                if let due {
                    Text(due).phoneSans(14).foregroundStyle(PhoneColor.warn).phoneWrap()
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            IconView(name: "right", size: 18).foregroundStyle(PhoneColor.muted).accessibilityHidden(true)
        }
        .padding(.vertical, 15)
        .frame(maxWidth: .infinity, minHeight: 66, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var name: some View {
        Text(row.lane.title).phoneSans(17, weight: 600).foregroundStyle(PhoneColor.white).phoneWrap()
        if let project = row.project {
            Text(project).phoneSerif(16, italic: true).foregroundStyle(PhoneColor.secondary).phoneWrap()
        }
        if let bare {
            Text(bare).phoneSans(13).foregroundStyle(PhoneColor.secondary)
                .accessibilityLabel(row.spokenWords)
        }
    }

    @ViewBuilder private var stamp: some View {
        if let changed = row.lane.changedAt, let time = Clock.agentChange(changed, now: now, zone: zone) {
            PhoneAgentStamp(time: time).foregroundStyle(PhoneColor.muted).fixedSize().layoutPriority(1)
        }
    }

    /// The initial, filled while the agent waits for the person or is stuck, with a square mark while it works.
    private var mark: some View {
        let loud = row.needsYou || row.stuck
        let side = min(avatar, 60)
        return Text(row.lane.title.prefix(1).uppercased()).phoneSans(15, weight: 600)
            .foregroundStyle(loud ? PhoneColor.inkForeground : PhoneColor.text)
            .frame(width: side, height: side)
            .background(loud ? tone : PhoneColor.surface,
                        in: RoundedRectangle(cornerRadius: 13, style: .continuous))
            .overlay(alignment: .bottomTrailing) {
                if row.lane.state == .ok && !loud { PhoneStatusMark(color: PhoneColor.ok).offset(x: 2, y: 2) }
            }
            .accessibilityHidden(true)
    }
}

/// The one status mark of the phone: a small continuous square.
struct PhoneStatusMark: View {
    let color: Color

    var body: some View {
        RoundedRectangle(cornerRadius: 3, style: .continuous).fill(color)
            .frame(width: 10, height: 10)
            .background(RoundedRectangle(cornerRadius: 5, style: .continuous).fill(PhoneColor.background).padding(-2))
    }
}
