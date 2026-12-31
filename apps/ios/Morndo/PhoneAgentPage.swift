import SwiftUI

struct PhoneAgentPage: View {
    let workspace: PhoneWorkspace
    let agent: PhoneAgent
    let capture: Int?
    let openDecision: (Cockpit.DecisionId) -> Void
    @Environment(\.dismiss) private var dismiss
    @FocusState private var writing: Bool
    @State private var asksToStop = false

    private var row: PhoneAgents.Row? {
        guard let roster = workspace.agentsRoster else { return workspace.currentAgentRow }
        return PhoneAgents.sections(roster, decisions: workspace.decisionRows)
            .lazy.flatMap(\.rows).first { $0.lane.id == agent.id } ?? workspace.currentAgentRow
    }
    private var name: String { row?.lane.title ?? agent.lane?.title ?? "" }
    private var canSwitch: Bool { agent.kind == .window && workspace.manager.canWrite }
    private var managerSelected: Bool { canSwitch && agent.showsManager }
    private var conversation: PhoneChat { managerSelected ? workspace.manager : agent.conversation }
    private var ask: Cockpit.BriefDecision? {
        workspace.decisionRows.first {
            $0.state == .open && ($0.laneId == agent.id || $0.id == agent.lane?.decisionId)
        }
    }

    private var captureReady: Int? {
        switch capture {
        case 17, 27:
            return conversation.chat.thread != nil && ask != nil ? capture : nil
        case 47: return managerSelected && conversation.chat.thread != nil ? capture : nil
        case 57: return agent.kind == .session ? capture : nil
        default: return nil
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            bar
            PhoneChatView(conversation: conversation, zone: workspace.officeZone, me: workspace.office?.me.id,
                          capture: captureReady, source: .lane(agent.id),
                          refresh: {
                              if managerSelected { await workspace.manager.refresh(.thread) }
                              else { await agent.refresh() }
                          }) {
                heading
                if canSwitch { chooseConversation }
                if let failure = workspace.agentQuestionsFailure {
                    Text(failure).phoneSans(15).phoneWrap()
                }
                if let failure = agent.readFailure {
                    Text(failure).phoneSans(15).phoneWrap()
                }
                if workspace.agentQuestionsFailure != nil || agent.readFailure != nil {
                    Button("Try again") {
                        Task {
                            if workspace.agentQuestionsFailure != nil { await workspace.refresh() }
                            else { await agent.refresh() }
                        }
                    }.frame(minHeight: 44)
                }
                if let failure = agent.stopFailure {
                    Text(failure).phoneSans(15).foregroundStyle(PhoneColor.warn).phoneWrap()
                }
                switch agent.kind {
                case .loading: if agent.readFailure == nil { ProgressView() }
                case .session: Text("This agent's chat comes in a later version.").phoneSans(17).phoneWrap()
                case .gone: Text("That agent is not there any more.").phoneSans(17).phoneWrap()
                case .window:
                    if !managerSelected, let notice = conversation.chat.thread?.sub, !notice.isEmpty {
                        Text(verbatim: notice).phoneSans(15).foregroundStyle(PhoneColor.muted).phoneWrap()
                    }
                }
            } footer: {
                if let ask { decisionCard(ask) }
            }
            .id(managerSelected)
            .onTapGesture { writing = false }
            .simultaneousGesture(DragGesture(minimumDistance: 12).onChanged { _ in
                if writing { writing = false }
            })
            if conversation.canWrite {
                PhoneComposer(conversation: conversation, focused: $writing, capture: capture,
                              placeholder: managerSelected ? "Ask or tell Morndo anything" : "Message \(name)",
                              identifier: managerSelected ? "manager" : "agent", source: .lane(agent.id), sent: {})
                    .id(managerSelected)
                    .padding(.bottom, writing ? 0 : 6)
                    .background(alignment: .top) {
                        LinearGradient(colors: [.clear, PhoneColor.background], startPoint: .top, endPoint: .bottom)
                            .frame(height: 32).offset(y: -24).allowsHitTesting(false)
                    }
            }
        }
        .foregroundStyle(PhoneColor.text)
        .background(PhoneColor.background.ignoresSafeArea())
        .background { PhoneBackSwipe().frame(width: 0, height: 0) }
        .toolbar(.hidden, for: .navigationBar)
        .alert(agent.stopQuestion ?? "", isPresented: $asksToStop) {
            Button("Cancel", role: .cancel) {}
            Button("Stop", role: .destructive) { Task { await agent.confirmStop() } }
        }
        .onChange(of: agent.stopQuestion) {
            if agent.stopQuestion == nil { asksToStop = false }
        }
        .onChange(of: canSwitch, initial: true) {
            if !canSwitch && agent.showsManager { Task { await agent.selectManager(false) } }
            if canSwitch && capture == 47 && !agent.showsManager { Task { await agent.selectManager(true) } }
        }
        .onChange(of: conversation.canWrite) { if !conversation.canWrite { writing = false } }
    }

    private var bar: some View {
        HStack(spacing: 7) {
            Button { writing = false; dismiss() } label: {
                HStack(spacing: 12) {
                    Image(systemName: "chevron.left").font(.system(size: 17, weight: .medium))
                        .foregroundStyle(PhoneColor.white)
                    Text("Agents").phoneSans(16).foregroundStyle(PhoneColor.muted)
                }
                .frame(minHeight: 44)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Back to Agents")
            .accessibilityIdentifier("agent-back")
            Text("/").foregroundStyle(PhoneColor.muted).accessibilityHidden(true)
            Text(verbatim: name).phoneSans(16, weight: 600).phoneWrap()
            Spacer(minLength: 0)
            if agent.stopQuestion != nil {
                Button("Stop") { writing = false; asksToStop = true }
                    .buttonStyle(.plain)
                    .phoneSans(15, weight: 500)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 44)
                    .background(PhoneColor.surface, in: .rect(cornerRadius: 10))
                    .disabled(agent.stopping)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 3)
        .overlay(alignment: .bottom) { Rectangle().fill(PhoneColor.line).frame(height: 1) }
    }

    private var heading: some View {
        VStack(alignment: .leading, spacing: 9) {
            if let lane = agent.lane {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 7) { metadata(lane) }.fixedSize()
                    VStack(alignment: .leading, spacing: 6) { metadata(lane) }
                }
                if !lane.title.isEmpty {
                    Text(verbatim: lane.title).phoneSerif(36).foregroundStyle(PhoneColor.white).phoneWrap()
                        .accessibilityAddTraits(.isHeader)
                }
            }
        }
    }

    @ViewBuilder private func metadata(_ lane: Cockpit.LaneView) -> some View {
        if let project = row?.project, !project.isEmpty {
            Text(verbatim: project).phoneSans(14, weight: 500)
                .padding(.horizontal, 11).padding(.vertical, 4)
                .background(PhoneColor.fill, in: Capsule())
        }
        let needsYou = ask != nil && lane.state != .parked
        let word = needsYou ? "needs you" : lane.stateWord
        let stateWord = word.prefix(1).uppercased() + word.dropFirst()
        let showsState = !workspace.agentQuestionsPending && !stateWord.isEmpty
        if showsState {
            let tone = needsYou || lane.state == .warn ? PhoneColor.warn : lane.state == .ok ? PhoneColor.ok : PhoneColor.muted
            HStack(spacing: 6) {
                Circle().fill(tone).frame(width: 7, height: 7).accessibilityHidden(true)
                Text(verbatim: stateWord).phoneSans(14).foregroundStyle(PhoneColor.muted).phoneWrap()
            }
        }
        if let date = lane.openedAt.date, date.timeIntervalSince1970 > 0 {
            let zone = workspace.officeZone
            let format = Date.FormatStyle(locale: Locale(identifier: "en_GB"), timeZone: zone).weekday(.wide)
            HStack(spacing: 7) {
                if showsState { Text("·").accessibilityHidden(true) }
                Text("Opened \(date.formatted(format))")
            }
            .phoneSans(14).foregroundStyle(PhoneColor.muted).phoneWrap()
        }
    }

    private var chooseConversation: some View {
        HStack(spacing: 2) {
            tab("This agent", manager: false)
            tab("The Manager", manager: true)
        }
        .padding(3)
        .background(PhoneColor.fill, in: Capsule())
    }

    private func tab(_ title: String, manager: Bool) -> some View {
        let active = manager == managerSelected
        return Button {
            writing = false
            Task { await agent.selectManager(manager) }
        } label: {
            Text(title).phoneSans(14, weight: active ? 600 : 500).phoneWrap()
                .padding(.horizontal, 14).frame(minHeight: 40)
                .foregroundStyle(active ? PhoneColor.inkForeground : PhoneColor.secondary)
                .background(active ? PhoneColor.ink : .clear, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func decisionCard(_ ask: Cockpit.BriefDecision) -> some View {
        HStack(spacing: 12) {
            IconView(name: "decide", size: 20).foregroundStyle(PhoneColor.secondary)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: ask.title).phoneSans(15, weight: 600).phoneWrap()
                if let now = workspace.brief.hubTime(at: .now) {
                    let due = Clock.dueDisplay(ask.dueAt, now: now, zone: workspace.officeZone).label
                    if !due.isEmpty {
                        Text(due).phoneSans(13).foregroundStyle(PhoneColor.muted).phoneWrap()
                    }
                }
            }
            Spacer(minLength: 0)
            Button("Open") { writing = false; openDecision(ask.id) }
                .buttonStyle(.plain)
                .phoneSans(15, weight: 500)
                .padding(.horizontal, 15).frame(minHeight: 44)
                .background(PhoneColor.fill, in: Capsule())
                .accessibilityIdentifier("agent-open-decision")
        }
        .padding(11)
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(PhoneColor.rim))
    }
}
