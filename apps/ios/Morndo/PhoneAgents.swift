import SwiftUI

struct PhoneAgents: View {
    struct Row {
        let lane: Cockpit.SidebarLane
        let project: String?
        let ask: Cockpit.BriefDecision?

        var decision: Cockpit.DecisionId? { ask?.id }
        var needsYou: Bool { lane.state == .warn || ask != nil }

        var words: String {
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

    static func sections(_ view: Cockpit.SidebarView, decisions: [Cockpit.BriefDecision]) -> [Section] {
        var firstAsk: [Cockpit.LaneId: Cockpit.BriefDecision] = [:]
        for decision in decisions where decision.state == .open {
            if let lane = decision.laneId, firstAsk[lane] == nil { firstAsk[lane] = decision }
        }
        var seen = Set<Cockpit.LaneId>()
        var waiting: [Row] = [], working: [Row] = [], quiet: [Row] = []
        func add(_ lane: Cockpit.SidebarLane, project: String?) {
            guard lane.id != view.manager?.laneId, seen.insert(lane.id).inserted else { return }
            let row = Row(lane: lane, project: project, ask: firstAsk[lane.id])
            if row.needsYou { waiting.append(row) }
            else if lane.state == .ok { working.append(row) }
            else { quiet.append(row) }
        }
        for group in view.groups {
            for lane in group.lanes { add(lane, project: group.name) }
        }
        for lane in view.managerLanes { add(lane, project: nil) }
        return [("Needs you", waiting), ("Working", working), ("Quiet", quiet)].compactMap { name, rows in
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
    let open: (Cockpit.DecisionId) -> Void

    var body: some View {
        let groups = Self.sections(view, decisions: decisions)
        if groups.isEmpty {
            Text("No agents in this office yet.").phoneSans(16).padding(.top, 16)
        }
        ForEach(groups, id: \.name) { group in
            let card = group.name == "Needs you"
            VStack(alignment: .leading, spacing: 6) {
                Text(group.name).phoneSerif(28, italic: true).accessibilityAddTraits(.isHeader)
                VStack(spacing: 0) {
                    ForEach(group.rows, id: \.lane.id) { row in
                        if let decision = row.decision {
                            Button { open(decision) } label: { PhoneAgentRow(row: row, zone: zone, now: now) }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("agent-decision")
                                .accessibilityHint("Opens the decision")
                        } else {
                            PhoneAgentRow(row: row, zone: zone, now: now)
                        }
                    }
                }
            }
            .padding(.leading, card ? 20 : 0)
            .padding(.trailing, card ? 16 : 0)
            .padding(.top, card ? 17 : 0)
            .padding(.bottom, card ? 8 : 0)
            .background(card ? PhoneColor.surface : .clear, in: RoundedRectangle(cornerRadius: 12))
            .padding(.top, card ? 16 : 24)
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

    private var dot: Color {
        if row.needsYou { return PhoneColor.warn }
        return row.lane.state == .ok ? PhoneColor.ok : PhoneColor.muted
    }

    var body: some View {
        HStack(spacing: 13) {
            Text(row.lane.title.prefix(1).uppercased()).phoneSans(15, weight: 700)
                .foregroundStyle(PhoneColor.inkForeground)
                .frame(minWidth: 36, minHeight: 36)
                .background(PhoneColor.secondary, in: RoundedRectangle(cornerRadius: 10))
                .overlay(alignment: .bottomTrailing) {
                    Circle().fill(row.needsYou || row.lane.state == .ok ? dot : PhoneColor.background)
                        .strokeBorder(dot, lineWidth: 2)
                        .frame(width: 11, height: 11)
                        .background(Circle().fill(PhoneColor.background).padding(-2))
                        .offset(x: 3, y: 3)
                }
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    let layout = size >= .xxLarge ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
                        : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
                    layout {
                        Text(row.lane.title).phoneSans(16, weight: 600).foregroundStyle(PhoneColor.white).phoneWrap()
                        if let project = row.project {
                            Text(project).phoneSerif(16, italic: true).foregroundStyle(PhoneColor.secondary).phoneWrap()
                        }
                    }
                    Spacer(minLength: 0)
                    if let stamp = row.lane.changedAt, let time = Clock.agentChange(stamp, now: now, zone: zone) {
                        PhoneAgentStamp(time: time).foregroundStyle(PhoneColor.muted)
                            .fixedSize().layoutPriority(1)
                    }
                }
                Text(row.words).phoneSans(15).foregroundStyle(PhoneColor.prose)
                    .lineLimit(size > .large ? nil : 1)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityLabel(row.spokenWords)
            }
        }
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, minHeight: 60, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}
