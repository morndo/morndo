import SwiftUI

struct PhoneAgentPage: View {
    let workspace: PhoneWorkspace
    let agent: PhoneAgent
    let capture: Int?
    let openDecision: (Cockpit.DecisionId) -> Void
    var askManager: () -> Void = {}
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize
    @FocusState private var writing: Bool
    @State private var asksToStop = false

    private var row: PhoneAgents.Row? {
        guard let roster = workspace.agentsRoster else { return workspace.currentAgentRow }
        return PhoneAgents.sections(roster, decisions: workspace.decisionRows, receipts: workspace.agentReceipts)
            .lazy.flatMap(\.rows).first { $0.lane.id == agent.id } ?? workspace.currentAgentRow
    }
    private var name: String { row?.lane.title ?? agent.lane?.title ?? "" }
    static func offersManager(kind: PhoneAgent.Kind, managerWritable: Bool) -> Bool {
        kind == .window && managerWritable
    }

    private var canSwitch: Bool { Self.offersManager(kind: agent.kind, managerWritable: workspace.manager.canWrite) }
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
            if writing {
                PhoneWritingBar(title: PhoneRecipient.words(managerSelected ? "Manager" : name)) { writing = false }
            }
            PhoneChatView(conversation: conversation, zone: workspace.officeZone, me: workspace.office?.me.id,
                          office: workspace.office?.workspace.id ?? "",
                          capture: captureReady, source: .lane(agent.id),
                          refresh: {
                              if managerSelected { await workspace.manager.refresh(.thread) }
                              else { await agent.refresh() }
                          }) {
                if !writing {
                    heading
                    if let ask { decisionCard(ask) }
                    if canSwitch { chooseConversation }
                }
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
                case .loading: if agent.readFailure == nil { PhoneLoading(label: "Reading the agent") }
                case .session: noChat
                case .gone: Text("That agent is not there any more.").phoneSans(17).phoneWrap()
                case .window:
                    if !managerSelected, let notice = conversation.chat.thread?.sub, !notice.isEmpty {
                        Text(verbatim: notice).phoneSans(15).foregroundStyle(PhoneColor.muted).phoneWrap()
                    }
                }
            } footer: {
                EmptyView()
            }
            .id(managerSelected)
            .onTapGesture { writing = false }
            .simultaneousGesture(DragGesture(minimumDistance: 12).onChanged { _ in
                if writing { writing = false }
            })
            if conversation.canWrite {
                PhoneComposer(conversation: conversation, focused: $writing, capture: capture,
                              name: managerSelected ? "Manager" : name,
                              identifier: managerSelected ? "manager" : "agent", source: .lane(agent.id), sent: {})
                    .id(managerSelected)
                    .padding(.bottom, writing ? 0 : 6)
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
        // An agent that is not there any more has no page.
        .onChange(of: agent.kind) { if agent.kind == .gone { dismiss() } }
    }

    private var bar: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                back
                title.fixedSize().padding(.leading, 6)
                Spacer(minLength: 0)
                stop
            }
            // At large text the name gets a line of its own.
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 8) {
                    back
                    Spacer(minLength: 0)
                    stop
                }
                title.padding(.bottom, 8)
            }
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 52)
        .overlay(alignment: .bottom) { Rectangle().fill(PhoneColor.line).frame(height: 1) }
    }

    private var back: some View {
        Button { writing = false; dismiss() } label: {
            HStack(spacing: 4) {
                IconView(name: "left", size: 25).accessibilityHidden(true)
                Text("Agents").phoneSans(16).fixedSize()
            }
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Back to Agents")
        .accessibilityIdentifier("agent-back")
    }

    private var title: some View {
        Text(verbatim: name).phoneSans(17, weight: 600).foregroundStyle(PhoneColor.white).phoneWrap()
    }

    @ViewBuilder private var stop: some View {
        if agent.stopQuestion != nil {
            Button { writing = false; asksToStop = true } label: {
                PhoneActionButton(title: "Stop", tone: .quiet, wide: false, small: true).fixedSize()
            }
            .buttonStyle(.plain)
            .disabled(agent.stopping)
        }
    }

    private var heading: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let lane = agent.lane {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 6) { metadata(lane) }.fixedSize()
                    VStack(alignment: .leading, spacing: 4) { metadata(lane) }
                }
                // The name is in the bar; a work title of its own stands here.
                if !lane.title.isEmpty && lane.title != name {
                    Text(verbatim: lane.title).phoneSerif(32).foregroundStyle(PhoneColor.white).phoneWrap()
                        .accessibilityAddTraits(.isHeader)
                }
            }
        }
    }

    @ViewBuilder private func metadata(_ lane: Cockpit.LaneView) -> some View {
        let needsYou = ask != nil && lane.state != .parked && lane.state != .bad
        let word = needsYou ? "needs you" : lane.stateWord
        let stateWord = word.prefix(1).uppercased() + word.dropFirst()
        let showsState = !workspace.agentQuestionsPending && !stateWord.isEmpty
        let project = row?.project ?? ""
        if !project.isEmpty {
            Text(verbatim: project).phoneSans(14).foregroundStyle(PhoneColor.muted)
        }
        if showsState {
            let tone = lane.state == .bad ? PhoneColor.bad
                : needsYou || lane.state == .warn ? PhoneColor.warn
                : lane.state == .ok ? PhoneColor.ok : PhoneColor.muted
            HStack(spacing: 6) {
                if !project.isEmpty { Text("\u{B7}").foregroundStyle(PhoneColor.muted).accessibilityHidden(true) }
                Text(verbatim: stateWord).foregroundStyle(tone)
            }
            .phoneSans(14)
        }
        if let date = lane.openedAt.date, date.timeIntervalSince1970 > 0 {
            let format = Date.FormatStyle(locale: Locale(identifier: "en_GB"), timeZone: workspace.officeZone)
                .weekday(.wide)
            HStack(spacing: 6) {
                if showsState || !project.isEmpty { Text("\u{B7}").accessibilityHidden(true) }
                Text("Opened \(date.formatted(format))")
            }
            .phoneSans(14).foregroundStyle(PhoneColor.muted)
        }
    }

    private var chooseConversation: some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 4))
            : AnyLayout(HStackLayout(spacing: 4))
        return layout {
            segment(name, manager: false)
            segment("Manager", manager: true)
        }
        .padding(4)
        .background(PhoneColor.surface,
                    in: RoundedRectangle(cornerRadius: PhoneRadius.primary, style: .continuous))
    }

    private func segment(_ title: String, manager: Bool) -> some View {
        let active = manager == managerSelected
        return Button {
            writing = false
            Task { await agent.selectManager(manager) }
        } label: {
            Text(title).phoneSans(15, weight: active ? 600 : 500).phoneWrap()
                .frame(maxWidth: .infinity, minHeight: 44)
                .foregroundStyle(active ? PhoneColor.white : PhoneColor.secondary)
                .background(active ? PhoneColor.fill : .clear,
                            in: RoundedRectangle(cornerRadius: PhoneRadius.quiet, style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(manager ? "agent-segment-manager" : "agent-segment-agent")
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private var noChat: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let doing = row?.lane.doing, !doing.isEmpty {
                Text(verbatim: doing).phoneSerif(19, relativeTo: .body).foregroundStyle(PhoneColor.secondary)
                    .phoneWrap().padding(.bottom, 10)
            }
            Text("Chat unavailable").phoneSerif(26.5, italic: true).foregroundStyle(PhoneColor.white).phoneWrap()
                .accessibilityAddTraits(.isHeader)
            if workspace.manager.canWrite {
                Text("You can ask the Manager about this agent.").phoneSans(16)
                    .foregroundStyle(PhoneColor.secondary).phoneWrap()
                Button { askManager() } label: {
                    PhoneActionButton(title: "Ask the Manager", tone: .quiet, wide: false)
                }
                .buttonStyle(.plain)
            } else {
                Text("This agent's chat comes in a later version.").phoneSans(16)
                    .foregroundStyle(PhoneColor.secondary).phoneWrap()
            }
        }
        .padding(.top, 12)
    }

    private func decisionCard(_ ask: Cockpit.BriefDecision) -> some View {
        Button { writing = false; openDecision(ask.id) } label: {
            HStack(spacing: 14) {
                IconView(name: "decide", size: 20).foregroundStyle(PhoneColor.warn).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    let now = workspace.brief.hubTime(at: .now) ?? .now
                    let due = Clock.dueDisplay(ask.dueAt, now: now, zone: workspace.officeZone).words
                    Text(due == "No deadline" ? "Decision" : "Decision \u{B7} \(due)")
                        .phoneSans(13).foregroundStyle(PhoneColor.warn).phoneWrap()
                    Text(verbatim: ask.title).phoneSans(17, weight: 600).foregroundStyle(PhoneColor.white)
                        .multilineTextAlignment(.leading).phoneWrap()
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                IconView(name: "right", size: 18).foregroundStyle(PhoneColor.secondary).accessibilityHidden(true)
            }
            .padding(18)
            .background(PhoneColor.surface,
                        in: RoundedRectangle(cornerRadius: PhoneRadius.primary, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("agent-open-decision")
    }
}
