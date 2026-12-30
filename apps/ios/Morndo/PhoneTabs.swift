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

    var selected: Tab = .brief
    var path: [Cockpit.DecisionId] = []
    private(set) var topRequest = 0
    var barVisible: Bool { path.isEmpty }
    var showsManager: Bool { selected == .manager && path.isEmpty }

    mutating func select(_ tab: Tab) {
        if selected == tab { topRequest += 1 }
        selected = tab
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
                    PhoneManagerPage(workspace: workspace, tabs: $tabs, capture: session.captureScreen)
                        .page(.manager, in: tabs)
                    PhoneBrief(workspace: workspace, session: session, tabs: $tabs).page(.brief, in: tabs)
                    PhonePage(workspace: workspace, tabs: $tabs, page: .agents, capture: session.captureScreen)
                        .page(.agents, in: tabs)
                    PhonePage(workspace: workspace, tabs: $tabs, page: .usage, capture: session.captureScreen)
                        .page(.usage, in: tabs)
                }
                .simultaneousGesture(TapGesture().onEnded { writing = false })
                .simultaneousGesture(DragGesture(minimumDistance: 12).onChanged { _ in
                    if writing { writing = false }
                })
                .background(PhoneColor.background.ignoresSafeArea())
                .safeAreaInset(edge: .bottom, spacing: 0) {
                    if tabs.barVisible {
                        VStack(spacing: 10) {
                            if workspace.manager.canWrite && (tabs.selected == .brief || tabs.selected == .manager) {
                                PhoneComposer(manager: workspace.manager, onManager: tabs.showsManager, focused: $writing, capture: session.captureScreen) {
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
                    }
                }
            }
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: Cockpit.DecisionId.self) { id in
                PhoneDecision(workspace: workspace, id: id, captureScreen: session.captureScreen,
                              origin: tabs.selected.rawValue)
            }
        }
        .tint(PhoneColor.white)
        .transaction { transaction in
            if reduceMotion { transaction.animation = nil }
        }
        .onChange(of: tabs.showsManager, initial: true) {
            let visible = tabs.showsManager
            Task { await workspace.manager.setVisible(visible) }
        }
        .onChange(of: workspace.manager.canWrite) {
            if !workspace.manager.canWrite { writing = false }
        }
        .onChange(of: tabs.path) { _, path in
            if path.isEmpty { workspace.closeDecision() }
            else if tabs.selected == .brief { workspace.leaveBrief() }
        }
        .onChange(of: tabs.selected) { old, _ in
            if old == .brief { workspace.leaveBrief() }
        }
        .onAppear {
            guard tabs.path.isEmpty else { return }
            switch session.captureScreen {
            case 15, 25, 35: tabs.selected = .manager
            case 16, 26: tabs.selected = .agents
            case 18, 28: tabs.selected = .usage
            default: break
            }
        }
    }

    private func button(_ tab: PhoneTabs.Tab) -> some View {
        let selected = tabs.selected == tab
        return Button {
            tabs.select(tab)
        } label: {
            VStack(spacing: 2) {
                IconView(name: tab.icon, size: 22)
                PhoneTabWord(word: tab.rawValue, selected: selected)
            }
            .foregroundStyle(selected ? PhoneColor.white : PhoneColor.secondary)
            .frame(maxWidth: .infinity, minHeight: 50)
            .background(.white.opacity(selected ? 0.14 : 0), in: Capsule())
            .contentShape(Capsule())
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
        .background(PhoneColor.field.opacity(0.9), in: Capsule())
        .background(.ultraThinMaterial, in: Capsule())
        .overlay(Capsule().strokeBorder(PhoneColor.rim))
        .padding(.horizontal, 16)
        // Lower the capsule by eight points while keeping the design's minimum clearance.
        .padding(.bottom, max(-4, 24 - bottomInset))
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
        page == .agents ? workspace.sidebar.view != nil : workspace.usage.view != nil
    }

    private var failure: String? {
        page == .agents ? workspace.sidebar.failure : workspace.usage.failure
    }

    var body: some View {
        VStack(spacing: 0) {
            PhoneOfficeHeader(workspace: workspace)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text(page.rawValue).phoneSerif(36).foregroundStyle(PhoneColor.white)
                        .accessibilityAddTraits(.isHeader)
                    if let failure {
                        Text(failure).phoneSans(15).phoneWrap()
                        Button("Try again") { Task { await workspace.refresh() } }.frame(minHeight: 44)
                    } else if !loaded {
                        ProgressView().padding()
                    }
                    if page == .agents, let roster = workspace.sidebar.view {
                        TimelineView(.everyMinute) { tick in
                            let now = workspace.brief.hubTime(at: tick.date) ?? tick.date
                            PhoneAgents(view: roster, decisions: workspace.decisionRows, zone: workspace.officeZone, now: now) {
                                tabs.path.append($0)
                            }
                        }
                    } else if page == .usage, let usage = workspace.usage.view {
                        PhoneUsage(view: usage, zone: workspace.officeZone)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
                .phoneCaptureReady(loaded && tabs.selected == page && workspace.office != nil ? capture : nil)
            }
            .scrollPosition($position)
            .onChange(of: tabs.topRequest) {
                if tabs.selected == page { position.scrollTo(edge: .top) }
            }
            .refreshable { await workspace.refresh() }
        }
        .foregroundStyle(PhoneColor.text)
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
        HStack(spacing: 8) {
            IconView(name: "mark", size: 20)
            if let office = workspace.office {
                Text(office.workspace.name).phoneSans(16, weight: 600).phoneWrap()
                Text(office.module.name).phoneSans(14).foregroundStyle(PhoneColor.muted).phoneWrap()
            }
            Spacer(minLength: 0)
            TimelineView(.everyMinute) { tick in
                let date = workspace.brief.hubTime(at: tick.date) ?? tick.date
                Text(PhonePage.stamp(date, zone: workspace.officeZone))
                    .phoneSerif(17, weight: 500, italic: true).phoneWrap()
            }
        }
        .padding(.horizontal, 16)
        .frame(minHeight: 46)
        .overlay(alignment: .bottom) { Rectangle().fill(PhoneColor.line).frame(height: 1) }
        .background(PhoneColor.background.ignoresSafeArea(edges: .top))
    }
}
