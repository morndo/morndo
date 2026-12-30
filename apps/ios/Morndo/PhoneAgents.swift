import SwiftUI

struct PhoneAgents: View {
    struct Row {
        let lane: Cockpit.SidebarLane
        let project: String?
        let decision: Cockpit.DecisionId?

        var words: String {
            if lane.state == .parked { return "offline" }
            let line = lane.doing?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return line.isEmpty ? lane.stateWord : line
        }
    }

    struct Section {
        let name: String
        let rows: [Row]
    }

    static func sections(_ view: Cockpit.SidebarView, decisions: [Cockpit.BriefDecision]) -> [Section] {
        let open = decisions.filter { $0.state == .open }
        var seen = Set<Cockpit.LaneId>()
        var waiting: [Row] = [], working: [Row] = [], quiet: [Row] = []
        func add(_ lane: Cockpit.SidebarLane, project: String?) {
            guard lane.id != view.manager?.laneId, seen.insert(lane.id).inserted else { return }
            let ask = lane.state == .warn ? open.first { $0.laneId == lane.id } : nil
            let row = Row(lane: lane, project: project, decision: ask?.id)
            switch lane.state {
            case .warn: waiting.append(row)
            case .ok: working.append(row)
            default: quiet.append(row)
            }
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
                            Button { open(decision) } label: { PhoneAgentRow(row: row, zone: zone) }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("agent-decision")
                                .accessibilityHint("Opens the decision")
                        } else {
                            PhoneAgentRow(row: row, zone: zone)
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

private struct PhoneAgentRow: View {
    let row: PhoneAgents.Row
    let zone: TimeZone
    @Environment(\.dynamicTypeSize) private var size

    private var dot: Color {
        switch row.lane.state {
        case .warn: PhoneColor.warn
        case .ok: PhoneColor.ok
        default: PhoneColor.muted
        }
    }

    var body: some View {
        HStack(spacing: 13) {
            Text(row.lane.title.prefix(1).uppercased()).phoneSans(15, weight: 600)
                .frame(minWidth: 36, minHeight: 36)
                .background(PhoneColor.fill, in: RoundedRectangle(cornerRadius: 10))
                .overlay(alignment: .bottomTrailing) {
                    Circle().fill(row.lane.state == .ok || row.lane.state == .warn ? dot : PhoneColor.background)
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
                    if let stamp = row.lane.changedAt, let time = Clock.hourMinute(stamp, zone: zone) {
                        Text(time).phoneSans(13).monospacedDigit().foregroundStyle(PhoneColor.muted)
                            .fixedSize().layoutPriority(1)
                    }
                }
                Text(row.words).phoneSans(15).foregroundStyle(PhoneColor.prose)
                    .lineLimit(size > .large ? nil : 1)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityLabel(row.words == row.lane.stateWord ? row.words : "\(row.lane.stateWord), \(row.words)")
            }
        }
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, minHeight: 60, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}
