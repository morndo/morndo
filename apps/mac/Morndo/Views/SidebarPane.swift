import AppKit
import SwiftUI

/// Where the sidebar's frame sits in the window (docs/design/cockpit/src/shell.html, `.app` and `.pane`): the window
/// keeps 8 points of frame at its left edge and 4 between the sidebar and the page, so at the standard width the frame
/// is 248 points wide and the sidebar 236 of them. The window's buttons stand in the strip at the top, where macOS puts
/// them; the mock-up, drawn in a browser, has none.
enum SidebarFrame {
    static let leading = Tokens.Space.sp2
    static let trailing = Tokens.Space.sp1
    /// The frame's width beyond the sidebar's own.
    static let inset = leading + trailing
    /// The strip the window's buttons stand in.
    static let titlebar = 32.0
}

/// The left frame: the workspace, the pins, the tree and the account (docs/design/cockpit/README.md, "The sidebar").
/// It stands on the system's sidebar material under a veil of the frame's slate, as Dia's sidebar does (LD1). A row is
/// one sign and one name; a colour mark says where you are needed, once, at the deepest visible level.
struct SidebarPane: View {
    let model: AppModel

    private var ink: SidebarInk { model.sidebarInk }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Color.clear.frame(height: SidebarFrame.titlebar)
            side
                .padding(.horizontal, Tokens.Space.sp1)
                .padding(.bottom, 2)
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .landmark("shell.sidebar", label: "Workspace")
        .padding(.leading, SidebarFrame.leading)
        .padding(.trailing, SidebarFrame.trailing)
        .padding(.bottom, Tokens.Space.sp2)
        .background(alignment: .top) {
            ZStack(alignment: .top) {
                SidebarGlass(ink: ink)
                // The strip with the window's buttons moves the window, as a title bar does.
                WindowDragArea().frame(height: SidebarFrame.titlebar)
            }
        }
        .foregroundStyle(Palette.coolText)
        .environment(\.sidebarInk, ink)
    }

    /// The sidebar proper (`.side`): its parts 14 points apart, the tree the only part that scrolls.
    private var side: some View {
        VStack(alignment: .leading, spacing: 14) {
            WorkspaceMenu(model: model)
            if model.sidebar.view != nil {
                pinGrid
                if let failure = model.laneCloseFailure(at: .sidebar) {
                    FailureLine(words: failure, id: "sidebar.lane-close.failure") { model.dismissLaneCloseFailure() }
                }
                if let failure = model.sidebar.actionFailure {
                    // A command that failed (unpin): said here, and the tree is what the hub holds.
                    Button { model.sidebar.dismissFailure() } label: {
                        Text(failure).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.coolText2)
                            .multilineTextAlignment(.leading).padding(.horizontal, 8)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(failure)
                    .accessibilityIdentifier("sidebar.failure")
                }
                ScrollViewReader { proxy in
                    ScrollView {
                        tree.padding(.vertical, 2).padding(.horizontal, Tokens.Space.sp1)
                            .background(NoBounce())
                    }
                    // Opening a project brings it, with its lanes, to the top of the tree: many lanes the Manager has not
                    // placed sit above the projects (as in the design) and would hide them below the fold.
                    .onChange(of: model.page) { _, page in
                        if case .topic(let id) = page { proxy.scrollTo(id, anchor: .top) }
                    }
                }
                .scrollIndicators(.never)
                .padding(.horizontal, -Tokens.Space.sp1)
                AccountRow(model: model)
            } else {
                Spacer(minLength: 0)
                Text(model.sidebar.failure ?? "Loading\u{2026}")
                    .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(ink.muted)
                    .padding(.horizontal, 8)
                Spacer(minLength: 0)
                AccountRow(model: model)
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
    }

    // MARK: Pins

    private var pinGrid: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: 4), spacing: 6) {
            ForEach(model.sidebar.pins, id: \.id) { pin in
                PinTile(pin: pin, current: isCurrent(pin)) { model.open(pin: pin) }
                    .contextMenu {
                        Button("Unpin") { Task { await model.sidebar.unpin(pin.id) } }
                            .disabled(model.sidebar.acting)
                    }
            }
        }
        .landmark("sidebar.pins", label: "Pins")
    }

    private func isCurrent(_ pin: Cockpit.Pin) -> Bool {
        guard let target = pin.target else { return false }
        if pin.kind == .page && target.kind == .decision { return model.page == .decide || { if case .decision = model.page { return true } else { return false } }() }
        return Page(target: target) == model.page
    }

    // MARK: Tree

    /// The Manager on top with the lanes it has not placed yet, New lane, then the topics (projects in development),
    /// each with its lanes when it is open (`#tree`).
    private var tree: some View {
        VStack(alignment: .leading, spacing: 2) {
            ManagerRow(current: model.page == .manager) { model.navigate(to: .manager) }
            if !model.sidebar.visibleManagerLanes.isEmpty {
                kids(model.sidebar.visibleManagerLanes, in: nil)
            }
            SidebarRow(id: "sidebar.newLane", icon: "plus", name: "New lane", style: .quiet, trailing: .keys("\u{2318}K")) { model.openPalette() }
            if let view = model.sidebar.view, !view.groups.isEmpty {
                SectionHead(title: SidebarModel.sectionTitle(kindWord: view.kindWord, module: model.module))
            }
            ForEach(model.sidebar.view?.groups ?? [], id: \.id) { group in
                VStack(alignment: .leading, spacing: 1) {
                    groupRow(group)
                    if model.sidebar.isExpanded(group.id), !group.lanes.isEmpty {
                        kids(group.lanes, in: group.id)
                    }
                }
                .id(group.id)
            }
        }
    }

    /// A topic's lanes (`.kids`): every lane starts in the same column, under the first letter of the topic's name.
    private func kids(_ lanes: [Cockpit.SidebarLane], in group: Cockpit.TopicId?) -> some View {
        VStack(alignment: .leading, spacing: 1) {
            ForEach(lanes, id: \.id) { lane in laneRow(lane, in: group) }
        }
        .padding(.leading, 25)
        .padding(.bottom, Tokens.Space.sp2)
    }

    private func groupRow(_ group: Cockpit.SidebarGroup) -> some View {
        let mark = model.sidebar.mark(forGroup: group.id)
        return SidebarRow(
            id: "sidebar.group.\(group.id)", icon: group.icon, name: group.name, word: group.stateWord,
            value: model.sidebar.isExpanded(group.id) ? "expanded" : "collapsed",
            trailing: mark.map { .mark($0, id: group.id.rawValue, word: group.stateWord) },
            // Its page open, the row is lit as the mock-up lights it.
            current: model.page == .topic(group.id),
            expanded: model.sidebar.isExpanded(group.id)
        ) {
            model.sidebar.toggle(group.id)
        }
        .contextMenu { Button("Open \(group.name)") { model.navigate(to: .topic(group.id)) } }
    }

    private func laneRow(_ lane: Cockpit.SidebarLane, in group: Cockpit.TopicId?) -> some View {
        let mark = group.map { model.sidebar.mark(forLane: lane.id, in: $0) } ?? model.sidebar.mark(forManagerLane: lane)
        return LaneRow(lane: lane, mark: mark, current: model.page == .lane(lane.id)) {
            model.navigate(to: .lane(lane.id))
        }
        .laneCloseMenu(model, id: lane.id, title: lane.title, state: lane.state, source: .sidebar)
    }
}

/// The frame behind the sidebar: the system's sidebar material with a light tint of the frame's colour over it, or the
/// plain frame when Glass is off (Glass 0, Reduce Transparency, Increase Contrast).
struct SidebarGlass: View {
    let ink: SidebarInk

    var body: some View {
        ZStack {
            if ink.isOn { SidebarMaterial() }
            Palette.frame.opacity(ink.isOn ? ink.veil : 1)
        }
        .accessibilityHidden(true)
    }
}

/// AppKit's material for the background of window sidebars, blended with what lies behind the window (the desktop or
/// other windows), and dimmed with the window when it is not active (NSVisualEffectView: `material` `.sidebar`,
/// `blendingMode` `.behindWindow`, `state` `.followsWindowActiveState`).
struct SidebarMaterial: NSViewRepresentable {
    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = .sidebar
        view.blendingMode = .behindWindow
        view.state = .followsWindowActiveState
        return view
    }

    func updateNSView(_ view: NSVisualEffectView, context: Context) {}
}

/// One pin: an 18-point icon over its label, in a tile 54 points high. Only the Decide pin carries a count.
private struct PinTile: View {
    let pin: Cockpit.Pin
    let current: Bool
    let action: () -> Void
    @Environment(\.sidebarInk) private var ink

    var body: some View {
        Button(action: action) {
            HoverReader { hovering in
                VStack(spacing: 5) {
                    // What is selected is marked in the colour theme's accent: its icon and a ring (`.tile[aria-current]`).
                    SafeIcon(name: pin.icon, size: 18)
                        .foregroundStyle(current ? (Palette.accent ?? Palette.coolText) : Palette.coolText2)
                    // A long name takes a second line before it is cut ("Sample web app" is not "Sample...").
                    Text(pin.label)
                        .font(Fonts.sans(Tokens.FontSize.fs2xs, weight: 500))
                        .tracking(-0.012 * Tokens.FontSize.fs2xs)
                        .lineLimit(2)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 1)
                }
                .foregroundStyle(current ? Palette.coolText : Palette.coolText2)
                .frame(maxWidth: .infinity)
                .frame(height: 54)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rMd).fill(current ? ink.tileOn : (hovering ? ink.tileHover : ink.tile)))
                .overlay {
                    if current, let accent = Palette.accent {
                        RoundedRectangle(cornerRadius: Tokens.Radius.rMd).strokeBorder(accent.opacity(0.42), lineWidth: 1).allowsHitTesting(false)
                    }
                }
                .overlay(alignment: .topTrailing) {
                    if pin.badge, let count = pin.badgeCount, count > 0 {
                        Text("\(count)")
                            .font(Fonts.sans(Tokens.FontSize.fs3xs, weight: 700))
                            .foregroundStyle(Palette.inkFg)
                            .padding(.horizontal, 4)
                            .frame(minWidth: 15, minHeight: 15)
                            .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(Palette.ink))
                            .padding(.top, 3).padding(.trailing, 2)
                            .accessibilityHidden(true)
                    }
                }
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(pin.badge && (pin.badgeCount ?? 0) > 0 ? "\(pin.label), \(pin.badgeCount ?? 0) waiting" : pin.label)
        .accessibilityIdentifier("sidebar.pin.\(pin.id)")
    }
}

/// An icon the hub names, or a quiet dot where this app has none of that name.
struct SafeIcon: View {
    let name: String
    var size: CGFloat = 16

    var body: some View {
        if Icon.image(named: name) != nil {
            IconView(name: name, size: size)
        } else {
            Circle().frame(width: 5, height: 5).frame(width: size, height: size).accessibilityHidden(true)
        }
    }
}

/// A row of the tree (`.row`): one icon, one name, 32 points high. The state word shows when the row is pointed at and
/// is read aloud; at the right end only the mark of a closed topic, or a key hint.
struct SidebarRow: View {
    enum Style { case normal, quiet }
    enum Trailing {
        case keys(String)
        case mark(SidebarModel.Mark, id: String, word: String)
    }

    let id: String
    let icon: String
    let name: String
    var word: String?
    var value: String?
    var style = Style.normal
    var trailing: Trailing?
    var current = false
    /// A topic's row folds its lanes: pointed at, its icon turns into the arrow that says so (open or folded).
    var expanded: Bool?
    let action: () -> Void
    @Environment(\.sidebarInk) private var ink

    var body: some View {
        // The mark stays its own element beside the button, so VoiceOver reads what it means.
        ZStack(alignment: .trailing) {
            Button(action: action) {
                HoverReader { hovering in
                    HStack(spacing: 9) {
                        ZStack {
                            SafeIcon(name: icon, size: 16)
                                .foregroundStyle(current ? (Palette.accent ?? foreground(hovering: hovering)) : foreground(hovering: hovering))
                                .opacity(hovering && expanded != nil ? 0 : 1)
                            if hovering, let expanded {
                                IconView(name: "down", size: 13)
                                    .rotationEffect(.degrees(expanded ? 0 : -90))
                                    .foregroundStyle(ink.muted)
                            }
                        }
                        .frame(width: 16, height: 16)
                        Text(name)
                            .font(Fonts.sans(Tokens.FontSize.fsUi, weight: current ? 600 : (style == .quiet ? 400 : 500)))
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if hovering, let word {
                            Text(word)
                                .font(Fonts.sans(Tokens.FontSize.fs2xs))
                                .foregroundStyle(Palette.coolText2)
                                .lineLimit(1)
                        }
                        if case .keys(let keys) = trailing {
                            Text(keys).font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(hovering ? Palette.coolText2 : ink.muted)
                        } else if case .mark = trailing {
                            // Room for the mark drawn beside the button: 9 points after the word, then the 7-point dot.
                            Color.clear.frame(width: 7, height: 7)
                        }
                    }
                    .foregroundStyle(foreground(hovering: hovering))
                    .padding(.horizontal, Tokens.Space.sp2)
                    .frame(height: Tokens.Size.hRow)
                    .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(current ? ink.rowOn : (hovering ? ink.rowHover : .clear)))
                    .overlay {
                        if current, let accent = Palette.accent {
                            RoundedRectangle(cornerRadius: Tokens.Radius.rSm).strokeBorder(accent.opacity(0.42), lineWidth: 1).allowsHitTesting(false)
                        }
                    }
                    .contentShape(Rectangle())
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(name)
            .accessibilityValue(value ?? "")
            .accessibilityIdentifier(id)
            if case .mark(let mark, let markID, let word) = trailing {
                MarkDot(mark: mark, id: markID, word: word)
                    .padding(.trailing, Tokens.Space.sp2)
            }
        }
    }

    private func foreground(hovering: Bool) -> Color {
        if current { return Palette.coolText }
        switch style {
        case .normal: return Palette.coolText2
        case .quiet: return hovering ? Palette.coolText : ink.muted
        }
    }
}

/// The Manager, pinned on top of the tree (`.mgr`): its mark, its name in the bright ink, "Always here" when pointed at,
/// and the pin that says it cannot be moved.
private struct ManagerRow: View {
    let current: Bool
    let action: () -> Void
    @Environment(\.sidebarInk) private var ink

    var body: some View {
        Button(action: action) {
            HoverReader { hovering in
                HStack(spacing: 9) {
                    IconView(name: "mark", size: 16)
                    Text("Manager")
                        .font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600))
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if hovering {
                        Text("Always here")
                            .font(Fonts.sans(Tokens.FontSize.fs2xs))
                            .foregroundStyle(Palette.coolText2)
                            .lineLimit(1)
                    }
                    IconView(name: "pin", size: 13)
                        .foregroundStyle(hovering ? Palette.coolText2 : ink.muted)
                }
                .foregroundStyle(Palette.coolText)
                .padding(.horizontal, Tokens.Space.sp2)
                .frame(height: Tokens.Size.hRow)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(current ? ink.rowOn : (hovering ? ink.rowHover : .clear)))
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Manager")
        .accessibilityValue("Always here")
        .accessibilityIdentifier("sidebar.manager")
    }
}

/// A lane under its topic (`.kid`): 28 points high, its state where the icon would be (stuck, waiting or working in
/// colour, a quiet dot otherwise, a turning ring while it starts), then its title. Pointed at, it says who leads it.
private struct LaneRow: View {
    let lane: Cockpit.SidebarLane
    let mark: SidebarModel.Mark?
    let current: Bool
    let action: () -> Void
    @Environment(\.sidebarInk) private var ink

    var body: some View {
        ZStack(alignment: .leading) {
            Button(action: action) {
                HoverReader { hovering in
                    HStack(spacing: 8) {
                        // The column the sign stands in; the sign itself is drawn beside the button.
                        Color.clear.frame(width: 16, height: 16)
                        // The short title the lane's page shows (look slice, LD2); VoiceOver hears it whole.
                        Text(LaneTitle.short(lane.title))
                            .font(Fonts.sans(Tokens.FontSize.fsSm, weight: current ? 600 : 400))
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if hovering {
                            Text(SidebarModel.leads(lane))
                                .font(Fonts.sans(Tokens.FontSize.fs2xs))
                                .foregroundStyle(Palette.coolText2)
                                .lineLimit(1)
                                .layoutPriority(1)
                        }
                    }
                    // A lane that needs someone is a step brighter, as is one pointed at; a parked one is quiet (`.kid.art`).
                    .foregroundStyle(current || hovering || mark == .stuck || mark == .waiting ? Palette.coolText
                                     : (lane.state == .parked ? ink.muted : Palette.coolText2))
                    .padding(.horizontal, Tokens.Space.sp2)
                    .frame(height: 28)
                    .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(current ? ink.rowOn : (hovering ? ink.rowHover : .clear)))
                    .contentShape(Rectangle())
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel(lane.title)
            .accessibilityIdentifier("sidebar.lane.\(lane.id)")
            LaneSign(lane: lane, mark: mark)
                .frame(width: 16, height: 16)
                .padding(.leading, Tokens.Space.sp2)
        }
    }
}

/// A lane's state in the icon's place: its colour mark where it has one, a turning ring while it starts, a quiet dot
/// otherwise.
private struct LaneSign: View {
    let lane: Cockpit.SidebarLane
    let mark: SidebarModel.Mark?
    @Environment(\.sidebarInk) private var ink

    var body: some View {
        if let mark {
            MarkDot(mark: mark, id: lane.id.rawValue, word: lane.stateWord)
        } else if lane.state == .new {
            Spinner(color: ink.muted)
        } else if lane.state == .parked {
            // A parked lane's sign is the pause mark, as the development mock-up's tree draws it (`#pause`).
            IconView(name: "pause", size: 13).foregroundStyle(ink.muted)
        } else {
            Dot(color: ink.muted)
        }
    }
}

/// A ring turning while a lane starts or a step runs (`.spin`), turned by Core Animation (`MotionRing`).
struct Spinner: View {
    let color: Color

    var body: some View {
        MotionRing(color: color)
            .frame(width: 9, height: 9)
            .accessibilityHidden(true)
    }
}

/// "Topics" (or "Projects"): the tree's section name under a hairline (`.side #tree h2`).
private struct SectionHead: View {
    let title: String
    @Environment(\.sidebarInk) private var ink

    var body: some View {
        Text(title)
            .font(Fonts.sans(Tokens.FontSize.fs2xs, weight: 600))
            .foregroundStyle(ink.muted)
            .frame(height: Tokens.FontSize.fs2xs * Tokens.LineHeight.lhUi)
            .padding(.horizontal, Tokens.Space.sp2)
            .padding(.top, 16)
            .padding(.bottom, Tokens.Space.sp1)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(alignment: .top) {
                Rectangle().fill(Color.white.opacity(0.09)).frame(height: 1).padding(.horizontal, Tokens.Space.sp2)
            }
            .padding(.top, 10)
            .accessibilityAddTraits(.isHeader)
    }
}

/// The colour mark of a row: stuck, waiting or working. Its own element, so a screen reader reads what it means: it is
/// an AppKit view because only that gives the mark's words as its value, which is what assistive tools read.
private struct MarkDot: View {
    let mark: SidebarModel.Mark
    let id: String
    let word: String

    var body: some View {
        MarkIndicator(color: NSColor(StatusColor.color(for: mark)), word: word, value: mark.rawValue, id: "sidebar.mark.\(id)")
            .frame(width: 7, height: 7)
            .allowsHitTesting(false)
    }
}

private struct MarkIndicator: NSViewRepresentable {
    let color: NSColor
    let word: String
    let value: String
    let id: String

    func makeNSView(context: Context) -> MarkView {
        let view = MarkView()
        view.wantsLayer = true
        view.layer?.cornerRadius = 3.5
        return view
    }

    func updateNSView(_ view: MarkView, context: Context) {
        view.layer?.backgroundColor = color.cgColor
        view.setAccessibilityElement(true)
        view.setAccessibilityRole(.staticText)
        view.setAccessibilityIdentifier(id)
        view.setAccessibilityLabel(word)
        view.setAccessibilityValue(value)
    }

    final class MarkView: NSView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
}

/// The workspace's name with the module beside it in grey, and the chevron at the row's right end (`.ws`): it opens the
/// workspace menu (`WorkspacePop`), where the modules are switched and the workspace colour is picked.
private struct WorkspaceMenu: View {
    let model: AppModel
    @Environment(\.sidebarInk) private var ink
    @FocusState private var focused: Bool

    private var name: String { model.workspace?.workspace.name ?? "Morndo" }
    private var moduleName: String { model.workspace?.module.name ?? model.module.name }

    var body: some View {
        Button { model.toggleWorkspaceMenu() } label: {
            HoverReader { hovering in
                HStack(spacing: 9) {
                    // The workspace's mark takes the colour theme's accent (`.ws .mark`).
                    IconView(name: "mark", size: 18)
                        .foregroundStyle(Palette.accent ?? Palette.textHi)
                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        Text(name)
                            .font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600))
                            .tracking(-0.005 * Tokens.FontSize.fsMd)
                            .foregroundStyle(Palette.textHi)
                            .layoutPriority(1)
                        Text(moduleName)
                            .font(Fonts.sans(Tokens.FontSize.fs2xs, weight: 500))
                            .foregroundStyle(ink.muted)
                    }
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    IconView(name: "down", size: 13)
                        .foregroundStyle(ink.muted)
                }
                .padding(.horizontal, Tokens.Space.sp2)
                .frame(height: 34)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(hovering ? ink.rowHover : .clear))
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        // The window's first control: the keyboard lands here when nothing holds it, and only Tab should leave it here.
        .focused($focused)
        .onChange(of: focused) { _, now in
            guard now, !KeyboardFocus.movedByTab else { return }
            DispatchQueue.main.async { if focused { KeyboardFocus.release() } }
        }
        .accessibilityLabel("Workspace \(name), \(moduleName). Modules and colour")
        .accessibilityAddTraits(model.workspaceMenuOpen ? .isSelected : [])
        .accessibilityIdentifier("toolbar.workspace")
    }
}

/// The account at the bottom (`.me`): the person glyph in a rounded square and the name (its menu holds the hub's
/// address), then Usage and Settings.
private struct AccountRow: View {
    let model: AppModel
    @Environment(\.sidebarInk) private var ink

    var body: some View {
        HStack(spacing: 2) {
            Menu {
                Button("Hub Address\u{2026}") { model.addressSheetOpen = true }
                Divider()
                Button("Quit Morndo") { NSApplication.shared.terminate(nil) }
            } label: {
                HoverReader { hovering in
                    HStack(spacing: 9) {
                        IconView(name: "user", size: 13)
                            .foregroundStyle(Palette.inkFg)
                            .frame(width: 24, height: 24)
                            .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(ink.tileOn))
                        Text(name)
                            .font(Fonts.sans(Tokens.FontSize.fsUi, weight: 500))
                            .foregroundStyle(Palette.coolText)
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.horizontal, Tokens.Space.sp2)
                    .frame(height: 40)
                    // On Settings the account's row is lit, as the mock-up lights it (`.me .row[aria-current]`).
                    .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(model.page == .settings ? ink.rowOn : (hovering ? ink.rowHover : .clear)))
                    .contentShape(Rectangle())
                }
            }
            .menuStyle(.button)
            .buttonStyle(.plain)
            .menuIndicator(.hidden)
            .accessibilityLabel("Account \(name)")
            .accessibilityIdentifier("sidebar.account")
            Button { model.navigate(to: .usage) } label: { IconView(name: "usage") }
                .buttonStyle(SidebarIconButtonStyle(ink: ink, active: model.page == .usage))
                .help("Usage")
                .accessibilityLabel("Usage")
                .accessibilityIdentifier("sidebar.usage")
            Button { model.navigate(to: .settings) } label: { IconView(name: "sliders") }
                .buttonStyle(SidebarIconButtonStyle(ink: ink))
                .help("Settings")
                .accessibilityLabel("Settings")
                .accessibilityIdentifier("sidebar.settings")
        }
        .frame(height: 40)
    }

    private var name: String { model.workspace?.me.name ?? "Account" }
}

/// A 30-point icon button on the sidebar (`.ib`): quiet until pointed at, then a light behind it.
private struct SidebarIconButtonStyle: ButtonStyle {
    let ink: SidebarInk
    var active = false

    func makeBody(configuration: Configuration) -> some View {
        HoverReader { hovering in
            configuration.label
                .foregroundStyle(hovering || active ? Palette.coolText : ink.muted)
                .frame(width: 30, height: 30)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(active ? ink.rowOn : (hovering || configuration.isPressed ? Palette.fill : .clear)))
                .contentShape(Rectangle())
        }
    }
}
