import SwiftUI

struct PhoneTabs {
    enum Tab: String, CaseIterable {
        case brief = "Brief", manager = "Manager", agents = "Agents", usage = "Usage"

        var icon: String {
            switch self {
            case .brief: "sun"
            case .manager: "chat"
            case .agents: "elbow"
            case .usage: "usage"
            }
        }
    }

    enum Route: Hashable, ExpressibleByStringLiteral {
        case decision(Cockpit.DecisionId)
        case agent(Cockpit.LaneId)

        init(stringLiteral value: String) { self = .decision(.init(value)) }

        var agent: Cockpit.LaneId? {
            if case .agent(let id) = self { return id }
            return nil
        }
    }

    mutating func open(_ row: PhoneAgents.Row) {
        path.append(.agent(row.lane.id))
    }

    var inBrief = false
    var projectID: String?
    var selected: Tab = .brief
    var path: [Route] = []
    private var returnToAgent: Route?

    mutating func showBriefList() {
        if selected == .agents, let page = path.dropLast().last, page.agent != nil {
            returnToAgent = page
        }
        path.removeAll()
        select(.brief)
        inBrief = true
        projectID = nil
    }

    private(set) var topRequest = 0
    var barVisible: Bool { path.isEmpty }
    var showsManager: Bool { selected == .manager && path.isEmpty }

    mutating func select(_ tab: Tab, readingList: Bool = false) {
        if selected == tab {
            if tab == .brief && !readingList && (inBrief || projectID != nil) {
                inBrief = false
                projectID = nil
            } else {
                topRequest += 1
            }
        }
        selected = tab
        if tab == .agents, let returnToAgent {
            path = [returnToAgent]
            self.returnToAgent = nil
        }
    }
}

/// Keep the word within a quarter of the capsule on a 375-point phone.
/// The large content viewer belongs to the button, outside this cap.
struct PhoneTabWord: View {
    let word: String
    let selected: Bool

    var body: some View {
        Text(word).phoneSans(12, weight: selected ? 600 : 500, relativeTo: .caption)
            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
            .lineLimit(1)
            .fixedSize()
    }
}

struct PhoneHome: View {
    let workspace: PhoneWorkspace
    let session: PhoneSession
    @State private var tabs = PhoneTabs()
    @FocusState private var writing: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        NavigationStack(path: $tabs.path) {
            GeometryReader { geometry in
                ZStack {
                    PhoneManagerPage(workspace: workspace, tabs: $tabs, capture: session.captureScreen,
                                     writing: writing, done: { writing = false })
                        .page(.manager, in: tabs)
                    PhoneBrief(workspace: workspace, session: session, tabs: $tabs).page(.brief, in: tabs)
                    PhonePage(workspace: workspace, tabs: $tabs, page: .agents, capture: session.captureScreen)
                        .page(.agents, in: tabs)
                    PhonePage(workspace: workspace, tabs: $tabs, page: .usage, capture: session.captureScreen)
                        .page(.usage, in: tabs)
                }
                .onTapGesture { writing = false }
                .simultaneousGesture(DragGesture(minimumDistance: 12).onChanged { _ in
                    if writing { writing = false }
                })
                .background(PhoneColor.background.ignoresSafeArea())
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    // Preserve the roster's viewport while its page covers the tab bar.
                    if tabs.barVisible || tabs.selected == .agents {
                        VStack(spacing: 10) {
                            if workspace.manager.canWrite && tabs.selected == .manager {
                                if PhoneChat.offersPrompts(manager: true, loaded: workspace.manager.chat.thread != nil,
                                                           draft: workspace.manager.draft, focused: writing) {
                                    PhonePrompts(conversation: workspace.manager)
                                }
                                PhoneComposer(conversation: workspace.manager, focused: $writing, capture: session.captureScreen) {
                                    tabs.selected = .manager
                                }
                            }
                            if !writing { bar(bottomInset: geometry.safeAreaInsets.bottom) }
                        }
                        .background {
                            VStack(spacing: 0) {
                                LinearGradient(colors: [.clear, PhoneColor.background], startPoint: .top, endPoint: .bottom)
                                    .frame(height: 44)
                                PhoneColor.background
                            }
                            .padding(.top, -14) // The fade ends at the middle of the topmost control.
                            .ignoresSafeArea(edges: .bottom)
                            .allowsHitTesting(false)
                        }
                        .opacity(tabs.barVisible ? 1 : 0)
                        .accessibilityHidden(!tabs.barVisible)
                        .allowsHitTesting(tabs.barVisible)
                    }
                }
            }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: PhoneTabs.Route.self) { route in
                switch route {
                case .decision(let id):
                    PhoneDecision(workspace: workspace, id: id, captureScreen: session.captureScreen,
                                  origin: tabs.selected.rawValue, showList: { tabs.showBriefList() })
                case .agent(let id):
                    if let agent = workspace.currentAgent, agent.id == id {
                        PhoneAgentPage(workspace: workspace, agent: agent, capture: session.captureScreen) {
                            workspace.questions.show($0)
                            tabs.path.append(.decision($0))
                        } askManager: {
                            tabs.path.removeAll()
                            tabs.select(.manager)
                        }
                    }
                }
            }
        }
        .frame(maxWidth: captureWidth)
        .tint(PhoneColor.white)
        .transaction { transaction in
            if reduceMotion { transaction.animation = nil }
        }
        .onChange(of: tabs.showsManager, initial: true) { showChats() }
        .onChange(of: workspace.currentAgent?.showsManager) { showChats() }
        .onChange(of: workspace.manager.canWrite) {
            if !workspace.manager.canWrite { writing = false }
        }
        .onChange(of: tabs.path) { _, path in
            showChats()
            if !path.contains(where: { if case .decision = $0 { true } else { false } }) { workspace.closeDecision() }
            if !path.isEmpty && tabs.selected == .brief { workspace.leaveBrief() }
        }
        .onChange(of: tabs.selected) { old, _ in
            if old == .brief { workspace.leaveBrief() }
        }
        .onAppear {
            guard tabs.path.isEmpty else { return }
            switch session.captureScreen {
            case 15, 25, 35: tabs.selected = .manager
            case 16, 26, 17, 27, 37, 47, 57: tabs.selected = .agents
            case 18, 28: tabs.selected = .usage
            default: break
            }
        }
    }

    /// Screenshots of a narrower phone than any simulator of this system has.
    private var captureWidth: CGFloat? {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        return arguments.firstIndex(of: "--capture-width")
            .flatMap { arguments.dropFirst($0 + 1).first }.flatMap(Double.init).map { CGFloat($0) }
        #else
        nil
        #endif
    }

    private func showChats() {
        workspace.showChats(agent: tabs.path.last?.agent, manager: tabs.showsManager)
    }

    private func button(_ tab: PhoneTabs.Tab) -> some View {
        let selected = tabs.selected == tab
        return Button {
            tabs.select(tab, readingList: workspace.questions.page == .list)
        } label: {
            VStack(spacing: 4) {
                IconView(name: tab.icon, size: 24)
                PhoneTabWord(word: tab.rawValue, selected: selected)
            }
            .foregroundStyle(selected ? PhoneColor.sun : PhoneColor.secondary)
            .frame(maxWidth: .infinity, minHeight: 54)
            .background(.white.opacity(selected ? 0.12 : 0),
                        in: RoundedRectangle(cornerRadius: PhoneRadius.quiet, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityShowsLargeContentViewer {
            Label { Text(tab.rawValue) } icon: { IconView(name: tab.icon, size: 64) }
        }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func bar(bottomInset: CGFloat) -> some View {
        HStack(spacing: 2) {
            ForEach(PhoneTabs.Tab.allCases, id: \.self) { tab in
                button(tab)
            }
        }
        .padding(5)
        .background(PhoneColor.field.opacity(0.9), in: RoundedRectangle(cornerRadius: PhoneRadius.bar, style: .continuous))
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: PhoneRadius.bar, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: PhoneRadius.bar, style: .continuous).strokeBorder(PhoneColor.rim))
        .padding(.horizontal, 16)
        // Lower the capsule by eight points while keeping the design's minimum clearance.
        .padding(.bottom, max(0, 24 - bottomInset))
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isTabBar)
    }
}

private extension View {
    // All four scroll views stay mounted, including their scroll anchors and pending jumps.
    func page(_ tab: PhoneTabs.Tab, in tabs: PhoneTabs) -> some View {
        opacity(tabs.selected == tab ? 1 : 0)
            .allowsHitTesting(tabs.selected == tab)
            .accessibilityHidden(tabs.selected != tab)
            .scrollDisabled(tabs.selected != tab)
    }
}

struct PhonePage: View {
    let workspace: PhoneWorkspace
    @Binding var tabs: PhoneTabs
    let page: PhoneTabs.Tab
    let capture: Int?
    @State private var position = ScrollPosition()

    private var loaded: Bool {
        page == .agents ? workspace.agentsRoster != nil : workspace.usage.view != nil
    }

    private var failure: String? {
        guard page == .agents else { return workspace.usage.failure }
        guard !workspace.agentQuestionsPending else { return nil }
        return workspace.agentQuestionsFailure ?? workspace.sidebar.failure
    }

    var body: some View {
        VStack(spacing: 0) {
            PhoneOfficeHeader(workspace: workspace)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text(page.rawValue).phoneSerif(38).foregroundStyle(PhoneColor.white)
                        .accessibilityAddTraits(.isHeader)
                    if let failure {
                        Text(failure).phoneSans(15).phoneWrap()
                        Button("Try again") { Task { await workspace.refresh() } }.frame(minHeight: 44)
                    } else if !loaded {
                        PhoneLoading(label: "Reading \(page.rawValue.lowercased())").padding(.top, 24)
                    }
                    if page == .agents, let roster = workspace.agentsRoster {
                        TimelineView(.everyMinute) { tick in
                            let now = workspace.brief.hubTime(at: tick.date) ?? tick.date
                            PhoneAgents(view: roster, decisions: workspace.decisionRows, zone: workspace.officeZone, now: now,
                                        receipts: workspace.agentReceipts) {
                                openAgent($0)
                            }
                        }
                    } else if page == .usage, let usage = workspace.usage.view {
                        PhoneUsage(view: usage, zone: workspace.officeZone)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 22)
                .padding(.top, 18)
                .padding(.bottom, 28)
                .phoneCaptureReady(loaded && tabs.selected == page && workspace.office != nil ? capture : nil)
            }
            .scrollPosition($position)
            .onChange(of: tabs.topRequest) {
                if tabs.selected == page { position.scrollTo(edge: .top) }
            }
            .refreshable { await workspace.refresh() }
        }
        .foregroundStyle(PhoneColor.text)
        .task(id: captureAgent?.lane.id) {
            if let captureAgent { openAgent(captureAgent) }
        }
    }

    private var captureAgent: PhoneAgents.Row? {
        guard page == .agents, let roster = workspace.agentsRoster, tabs.path.isEmpty, tabs.selected == .agents else {
            return nil
        }
        let name = switch capture {
        case 17, 37, 47: "Site builder"
        case 27: "Labels"
        case 57: "Help desk"
        default: ""
        }
        return PhoneAgents.sections(roster, decisions: workspace.decisionRows)
            .flatMap(\.rows).first { $0.lane.title == name }
    }

    private func openAgent(_ row: PhoneAgents.Row) {
        workspace.openAgent(row)
        tabs.open(row)
    }

    static func stamp(_ date: Date, zone: TimeZone) -> String {
        var format = Date.FormatStyle(locale: Locale(identifier: "en_GB"), timeZone: zone)
        format = format.day().month(.abbreviated)
        return "\(date.formatted(format)), \(Clock.localTime(date, zone: zone))"
    }

}

struct PhoneOfficeHeader: View {
    let workspace: PhoneWorkspace

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                name.fixedSize()
                Spacer(minLength: 8)
                date.fixedSize()
            }
            VStack(alignment: .leading, spacing: 4) {
                name
                date
            }
        }
        .padding(.horizontal, 22)
        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
        .background(PhoneColor.background.ignoresSafeArea(edges: .top))
    }

    private var name: some View {
        HStack(alignment: .center, spacing: 10) {
            IconView(name: "mark", size: 21).foregroundStyle(PhoneColor.sun).accessibilityHidden(true)
            if let office = workspace.office {
                Text(office.workspace.name).phoneSans(16, weight: 600).foregroundStyle(PhoneColor.white)
                Text(office.module.name).phoneSans(14).foregroundStyle(PhoneColor.muted)
            }
        }
    }

    private var date: some View {
        TimelineView(.everyMinute) { tick in
            let now = workspace.brief.hubTime(at: tick.date) ?? tick.date
            var style = Date.FormatStyle(locale: Locale(identifier: "en_GB"), timeZone: workspace.officeZone)
            style = style.day().month(.abbreviated).year()
            return Text(now.formatted(style)).phoneSans(14).foregroundStyle(PhoneColor.muted)
        }
    }
}
