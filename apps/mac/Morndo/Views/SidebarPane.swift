import AppKit
import SwiftUI

/// The left frame: the workspace, the pins, the tree and the account (docs/design/cockpit/README.md, "The sidebar").
/// A row is one icon and one name; a colour mark says where you are needed, once, at the deepest visible level.
struct SidebarPane: View {
    let model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            workspaceRow
            if model.sidebar.view != nil {
                pinGrid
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
                ScrollView {
                    tree.padding(.vertical, 2).padding(.horizontal, 4)
                        .background(NoBounce())
                }
                .scrollIndicators(.never)
                .padding(.horizontal, -4)
                Spacer(minLength: 0)
                AccountRow(model: model)
            } else {
                Spacer(minLength: 0)
                Text(model.sidebar.failure ?? "Loading\u{2026}")
                    .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.coolMuted)
                    .padding(.horizontal, 8)
                Spacer(minLength: 0)
                AccountRow(model: model)
            }
        }
        .padding(.horizontal, 8)
        .padding(.bottom, 6)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(Palette.frame)
        .foregroundStyle(Palette.coolText)
        .landmark("shell.sidebar", label: "Workspace")
    }

    // MARK: Workspace

    private var workspaceRow: some View {
        HStack(spacing: 0) {
            // The window's traffic lights sit here.
            Color.clear.frame(width: 70, height: 48)
            WorkspaceMenu(model: model)
        }
        .frame(height: 48)
        .background(WindowDragArea())
        .padding(.horizontal, -8)
        .padding(.leading, 8)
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

    private var tree: some View {
        VStack(alignment: .leading, spacing: 2) {
            SidebarRow(id: "sidebar.manager", icon: "mark", name: "Manager", word: "Always here", current: model.page == .manager) { model.navigate(to: .manager) }
            ForEach(model.sidebar.view?.managerLanes ?? [], id: \.id) { lane in
                laneRow(lane, in: nil)
                    .padding(.leading, 14)
            }
            SidebarRow(id: "sidebar.newLane", icon: "plus", name: "New lane", trailing: "\u{2318}K", muted: true) { model.openNewLane() }
            ForEach(model.sidebar.view?.groups ?? [], id: \.id) { group in
                groupRow(group)
                if model.sidebar.isExpanded(group.id) {
                    ForEach(group.lanes, id: \.id) { lane in
                        laneRow(lane, in: group.id)
                            .padding(.leading, 14)
                    }
                }
            }
        }
    }

    private func groupRow(_ group: Cockpit.SidebarGroup) -> some View {
        ZStack(alignment: .trailing) {
            SidebarRow(id: "sidebar.group.\(group.id)", icon: group.icon, name: group.name, word: group.stateWord, value: model.sidebar.isExpanded(group.id) ? "expanded" : "collapsed", muted: false) {
                model.sidebar.toggle(group.id)
            }
            .contextMenu { Button("Open \(group.name)") { model.navigate(to: .topic(group.id)) } }
            MarkDot(mark: model.sidebar.mark(forGroup: group.id), id: group.id.rawValue, word: group.stateWord)
        }
    }

    private func laneRow(_ lane: Cockpit.SidebarLane, in group: Cockpit.TopicId?) -> some View {
        let mark = group.map { model.sidebar.mark(forLane: lane.id, in: $0) } ?? model.sidebar.mark(forManagerLane: lane)
        return ZStack(alignment: .trailing) {
            SidebarRow(id: "sidebar.lane.\(lane.id)", icon: "elbow", name: lane.title, word: lane.stateWord, current: model.page == .lane(lane.id), muted: true) {
                model.navigate(to: .lane(lane.id))
            }
            MarkDot(mark: mark, id: lane.id.rawValue, word: lane.stateWord)
        }
    }
}

/// One pin: an icon over its label. Only the Decide pin carries a count.
private struct PinTile: View {
    let pin: Cockpit.Pin
    let current: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HoverReader { hovering in
                VStack(spacing: 5) {
                    SafeIcon(name: pin.icon, size: 16)
                    Text(pin.label)
                        .font(Fonts.sans(Tokens.FontSize.fs2xs, weight: 500))
                        .lineLimit(1)
                }
                .foregroundStyle(current ? Palette.coolText : Palette.coolText2)
                .frame(maxWidth: .infinity)
                .frame(height: 54)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rMd).fill(current ? Palette.tileOn : (hovering ? Palette.tileOn.opacity(0.45) : Palette.tile)))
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

/// A row of the tree: one icon, one name. The state word shows on hover and is read aloud; nothing else is on the row.
struct SidebarRow: View {
    let id: String
    let icon: String
    let name: String
    var word: String?
    var value: String?
    var trailing: String?
    var current = false
    var muted = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HoverReader { hovering in
                HStack(spacing: 9) {
                    SafeIcon(name: icon, size: 16)
                    Text(name)
                        .font(Fonts.sans(Tokens.FontSize.fsUi, weight: current ? 600 : (muted ? 400 : 500)))
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 4)
                    if hovering, let word {
                        Text(word)
                            .font(Fonts.sans(Tokens.FontSize.fs2xs))
                            .foregroundStyle(Palette.coolText2)
                            .lineLimit(1)
                            .padding(.trailing, 16)
                    } else if let trailing {
                        Text(trailing).font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.coolMuted)
                    }
                }
                .foregroundStyle(current ? Palette.coolText : (muted && !hovering ? Palette.coolText2 : Palette.coolText2))
                .padding(.horizontal, Tokens.Space.sp2)
                .frame(height: Tokens.Size.hRow)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(current ? Palette.rowOn : (hovering ? Palette.rowHover : .clear)))
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(name)
        .accessibilityValue(value ?? "")
        .accessibilityIdentifier(id)
    }
}

/// The colour mark of a row: stuck, waiting or working. Its own element, so a screen reader reads what it means: it is
/// an AppKit view because only that gives the mark's words as its value, which is what assistive tools read.
private struct MarkDot: View {
    let mark: SidebarModel.Mark?
    let id: String
    let word: String

    var body: some View {
        if let mark {
            MarkIndicator(color: NSColor(StatusColor.color(for: mark)), word: word, value: mark.rawValue, id: "sidebar.mark.\(id)")
                .frame(width: 7, height: 7)
                .padding(.trailing, 12)
                .allowsHitTesting(false)
        }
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

/// The workspace's name, and the menu that switches between the modules.
private struct WorkspaceMenu: View {
    let model: AppModel

    var body: some View {
        Menu {
            Section("Workspace") {
                ForEach(AppModel.Module.allCases, id: \.self) { module in
                    Button {
                        Task { await model.switchModule(to: module) }
                    } label: {
                        if module == model.module { Label(module.name, systemImage: "checkmark") } else { Text(module.name) }
                    }
                    .disabled(!model.availableModules.contains(module))
                }
            }
            Button("Hub Address\u{2026}") { model.addressSheetOpen = true }
        } label: {
            HStack(spacing: 8) {
                IconView(name: "mark", size: 18)
                Text(model.workspace?.workspace.name ?? "Morndo")
                    .font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600))
                    .lineLimit(1)
                IconView(name: "down", size: 11).foregroundStyle(Palette.coolMuted)
                Spacer(minLength: 0)
            }
            .foregroundStyle(Palette.textHi)
            .contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .accessibilityLabel("Workspace \(model.workspace?.workspace.name ?? "Morndo"), \(model.module.name). Switch module")
        .accessibilityIdentifier("toolbar.workspace")
    }
}

/// The account at the bottom: who you are, and the hub's address.
private struct AccountRow: View {
    let model: AppModel

    var body: some View {
        Menu {
            Button("Hub Address\u{2026}") { model.addressSheetOpen = true }
            Divider()
            Button("Quit Morndo") { NSApplication.shared.terminate(nil) }
        } label: {
            HoverReader { hovering in
                HStack(spacing: 9) {
                    Text(initial)
                        .font(Fonts.sans(Tokens.FontSize.fsXs, weight: 600))
                        .frame(width: 24, height: 24)
                        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(Palette.tileOn))
                    Text(name).font(Fonts.sans(Tokens.FontSize.fsUi, weight: 500)).lineLimit(1)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(Palette.coolText2)
                .padding(.horizontal, Tokens.Space.sp2)
                .frame(height: 40)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(hovering ? Palette.rowHover : .clear))
                .contentShape(Rectangle())
            }
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .accessibilityLabel("Account \(name)")
        .accessibilityIdentifier("sidebar.account")
    }

    private var name: String { model.workspace?.me.name ?? "Account" }
    private var initial: String { String(name.prefix(1)) }
}
