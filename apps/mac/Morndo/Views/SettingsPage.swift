import SwiftUI

/// Settings (look round 09, the mock-up's `#v-settings`, `.doc`): the modules, when Morndo reports, who decides what, the
/// glass and where the chat sits. Everything is the hub's `/settings` view; each control sends its command and the page
/// reads the view again. The colour themes are not here: the Mac app draws Ink only (round 01's frame), so a colour
/// picked here could not show in this window.
struct SettingsPage: View {
    let model: AppModel
    /// A risky decision handed to the agent asks for a daily limit first (gtm-cockpit-v2's review fix).
    @State private var confirming: Cockpit.DecisionRight?
    @State private var limit: Cockpit.DailyLimit = .n20

    private var settings: SettingsModel { model.settings }

    var body: some View {
        PageColumn(width: DecisionLayout.column, spacing: 26, id: "settings.page", label: "Settings") {
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                PageTitle(text: "Settings").accessibilityIdentifier("settings.title")
                HStack(spacing: 6) {
                    pane("Workspace", current: true) {}
                    pane("Connections") { model.navigate(to: .skills) }
                    pane("Guardrails") { model.navigate(to: .skills) }
                }
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Settings sections")
            }
            if let failure = settings.failure, settings.view == nil { Prose(text: failure) }
            if let view = settings.view {
                modules(view)
                briefs(view)
                whoDecides(view)
                glass(view)
                chat
                PageFailure(words: settings.actionFailure, id: "settings.failure") { settings.dismissFailure() }
            }
            if model.signedIn { thisMac }
        }
    }

    // MARK: This Mac

    /// This Mac's sign-in to the hub, and Sign out (sign-in part B).
    private var thisMac: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            PageSectionHead(title: "This Mac", note: "Its sign-in to the hub")
            SettingRow(title: "Signed in to \(model.hubName) on this Mac",
                       line: "Sign out ends this Mac's session on the hub and forgets its sign-in here. Your passkey signs it in again.") {
                Button("Sign out") { Task { await model.signOut() } }
                    .buttonStyle(PillButtonStyle(kind: .quiet))
                    .accessibilityIdentifier("settings.signout")
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Signed in to \(model.hubName) on this Mac")
            .accessibilityIdentifier("settings.signedin")
        }
        .landmark("settings.thisMac", label: "This Mac")
    }

    private func pane(_ name: String, current: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HoverReader { hovering in
                Text(name).font(Fonts.sans(Tokens.FontSize.fsUi, weight: 500))
                    .foregroundStyle(current || hovering ? Palette.text : Palette.text2)
                    .padding(.horizontal, 13).frame(height: 30)
                    .background(Capsule().fill(current || hovering ? Palette.fill : .clear))
                    .contentShape(Capsule())
            }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(current ? .isSelected : [])
        .accessibilityIdentifier("settings.pane.\(name.lowercased())")
    }

    // MARK: Modules

    private func modules(_ view: Cockpit.SettingsView) -> some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            PageSectionHead(title: "Modules", note: SettingsWords.modulesNote(view))
            AutoFillGrid(minimum: 260, hSpacing: 10, vSpacing: 10, fit: true, stretch: true) {
                ForEach(view.modules, id: \.id) { module in
                    // The module in use stays bright: pressing it does nothing (it is where the person is).
                    Button { open(module) } label: { ModuleCardView(module: module) }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("settings.module.\(module.id)")
                }
            }
        }
        .landmark("settings.modules", label: "Modules")
    }

    private func open(_ module: Cockpit.ModuleCard) {
        guard !module.here, let next = AppModel.Module(rawValue: module.id) else { return }
        Task { await model.switchModule(to: next) }
    }

    // MARK: Briefs

    private func briefs(_ view: Cockpit.SettingsView) -> some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            PageSectionHead(title: "Briefs", note: "When Morndo reports to you")
            SettingRow(title: "How often", line: "Reports wait for the next brief, so your day is not cut into pieces. Three a day suits most people.") {
                SegmentedPick(options: SettingsWords.briefs, selected: view.briefsPerDay, id: "settings.briefs", label: "Briefs a day") { count in
                    Task { await settings.setBriefs(count) }
                }
            }
            SettingRow(title: "Between briefs", line: "Morndo interrupts you only for a decision due before the next brief, or for something stuck that puts a deadline at risk.") {
                OnOffSwitch(on: view.interruptOnlyUrgent, label: "Interrupt only for what cannot wait", id: "settings.interrupt") {
                    Task { await settings.setInterrupt(!view.interruptOnlyUrgent) }
                }
            }
        }
        .landmark("settings.briefs", label: "Briefs")
    }

    // MARK: Who decides

    private func whoDecides(_ view: Cockpit.SettingsView) -> some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            PageSectionHead(title: "Who decides", note: "What agents decide alone, they tell you in the next brief, with Undo")
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(view.decisionRights.enumerated()), id: \.offset) { index, right in
                    HStack(spacing: 11) {
                        RowText(title: right.title, line: SettingsWords.detail(right))
                            .frame(maxWidth: .infinity, alignment: .leading)
                        SegmentedPick(options: [(Cockpit.KnownDecider.you, "You"), (.agent, "The agent")], selected: SettingsWords.decider(right.who),
                                      id: "settings.right.\(index)", label: "Who decides: \(right.title)") { who in pick(right, who) }
                    }
                    .padding(.horizontal, 15)
                    .frame(minHeight: 52)
                    if confirming == right { confirm(right) }
                }
            }
            .padding(.vertical, 5)
            .background(BoxGround())
            .landmark("settings.rights")
            Text("A decision is worth your time when you know something the agent does not, or when it cannot be taken back. One you would approve without reading is not: the agent takes it and you can undo it.")
                .font(Fonts.sans(13.5)).foregroundStyle(Palette.prose)
                .cssLine(size: 13.5, multiple: Tokens.LineHeight.lhRead)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: Tokens.Size.wRead, alignment: .leading)
        }
        .landmark("settings.whoDecides", label: "Who decides")
    }

    private func pick(_ right: Cockpit.DecisionRight, _ who: Cockpit.KnownDecider) {
        guard SettingsWords.decider(right.who) != who else { return }
        if who == .agent, right.risky {
            limit = .n20
            confirming = right
            return
        }
        confirming = nil
        Task { await settings.setRight(right, who: who, limit: nil) }
    }

    /// Before a risky decision goes to the agent: how many a day it may take, then Allow or Cancel (`.cfm`).
    private func confirm(_ right: Cockpit.DecisionRight) -> some View {
        HStack(spacing: 14) {
            HStack(spacing: 6) {
                Text(SettingsWords.handOver(right))
                Menu {
                    ForEach([Cockpit.DailyLimit.n5, .n20, .n60], id: \.self) { value in
                        Button("\(value.rawValue)") { limit = value }
                    }
                } label: {
                    Text("\(limit.rawValue)").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text)
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
                .padding(.horizontal, 8).frame(height: 30)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(Palette.fill))
                .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).strokeBorder(Color(Tokens.Color.line2), lineWidth: 1))
                .accessibilityLabel("Limit")
                .accessibilityIdentifier("settings.confirm.limit")
                Text("a day. Each one shows in the next brief, with Undo.")
            }
            .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
            .frame(maxWidth: .infinity, alignment: .leading)
            Button("Allow") {
                confirming = nil
                let chosen = limit
                Task { await settings.setRight(right, who: .agent, limit: chosen) }
            }
            .buttonStyle(PillButtonStyle(kind: .ink, small: true))
            .accessibilityIdentifier("settings.confirm.allow")
            Button("Cancel") { confirming = nil }
                .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                .accessibilityIdentifier("settings.confirm.cancel")
        }
        .padding(.horizontal, 16).padding(.vertical, 14)
        .overlay(alignment: .top) { Rectangle().fill(Palette.line).frame(height: 1) }
        .landmark("settings.confirm")
    }

    // MARK: Glass and chat

    private func glass(_ view: Cockpit.SettingsView) -> some View {
        SettingRow(title: "Glass", line: "How much of what is behind the window shows through the sidebar. All the way left turns it off. The point marks this theme's default.") {
            GlassSlider(value: Int(view.theme.effectiveGlass), standard: SettingsWords.defaultGlass(view.theme)) { value in
                Task { await settings.setGlass(value) }
            }
            .frame(minWidth: 260, maxWidth: 360)
        }
        .landmark("settings.glass", label: "Glass")
    }

    private var chat: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            PageSectionHead(title: "Chat", note: "Where it sits")
            SettingRow(title: "Floating or sidebar", line: "Floating opens over the page when you ask for it. A sidebar stays open beside every page; drag its edge to resize it.") {
                SegmentedPick(options: [(false, "Floating"), (true, "Sidebar")], selected: model.chatDocked, id: "settings.chat", label: "Where the chat sits") { docked in
                    if docked != model.chatDocked { model.setChatDocked(docked) }
                }
            }
        }
        .landmark("settings.chat", label: "Chat")
    }
}

/// A module (`.box.modcard`): its icon, its name and what it holds, and You are here or Open; the one in use ringed.
private struct ModuleCardView: View {
    let module: Cockpit.ModuleCard

    var body: some View {
        HoverReader { hovering in
            HStack(spacing: 13) {
                IconView(name: SettingsWords.icon(module), size: 18).foregroundStyle(Palette.text)
                VStack(alignment: .leading, spacing: 0) {
                    Text(module.name).font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600)).foregroundStyle(Palette.text)
                        .cssLine(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
                    Text(module.summary).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted)
                        .cssLine(size: Tokens.FontSize.fsSm, multiple: Tokens.FontSize.fsUi * Tokens.LineHeight.lhUi / Tokens.FontSize.fsSm)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Text(module.here ? "You are here" : "Open").font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.text2).fixedSize()
            }
            .padding(.horizontal, 17).padding(.vertical, 15)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            .background(BoxGround())
            .overlay {
                if module.here {
                    RoundedRectangle(cornerRadius: Tokens.Radius.rLg).strokeBorder(Palette.text, lineWidth: 1)
                    RoundedRectangle(cornerRadius: Tokens.Radius.rLg + 1).stroke(Palette.text, lineWidth: 1).padding(-0.5)
                } else if hovering {
                    RoundedRectangle(cornerRadius: Tokens.Radius.rLg).strokeBorder(Palette.edge2, lineWidth: 1)
                }
            }
            .contentShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
        }
        .accessibilityElement(children: .combine)
        .accessibilityValue(module.here ? "You are here" : "")
    }
}

/// A setting in a box of its own (`.box.setrow`): its name and what it does, and its control at the right.
private struct SettingRow<Control: View>: View {
    let title: String
    let line: String
    @ViewBuilder var control: Control

    var body: some View {
        HStack(spacing: 28) {
            VStack(alignment: .leading, spacing: 0) {
                Text(title).font(Fonts.sans(Tokens.FontSize.fsUi, weight: 500)).foregroundStyle(Palette.text)
                    .cssLine(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
                Text(line).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted)
                    .cssLine(size: Tokens.FontSize.fsSm, multiple: Tokens.FontSize.fsUi * Tokens.LineHeight.lhUi / Tokens.FontSize.fsSm)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            control
        }
        .padding(.horizontal, 19).padding(.vertical, 17)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(BoxGround())
    }
}

/// The glass's slider (`.strength`): Off and Strong over a track from the light fill to grey, the thumb in ink, and under
/// the track a point at the theme's default; dragging sets it, a click on the point goes back to the default.
private struct GlassSlider: View {
    let value: Int
    let standard: Int
    let change: (Int) -> Void
    @State private var dragging: Int?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Off")
                Spacer()
                Text("Strong")
            }
            .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
            Canvas { context, size in
                let shown = CGFloat(dragging ?? value) / 100, mark = CGFloat(standard) / 100
                let travel = size.width - 18
                let track = CGRect(x: 0, y: 7, width: size.width, height: 6)
                context.fill(Path(roundedRect: track, cornerRadius: 3),
                             with: .linearGradient(Gradient(colors: [Palette.fillHover, Palette.muted]), startPoint: CGPoint(x: 0, y: 0), endPoint: CGPoint(x: size.width, y: 0)))
                let tick = CGRect(x: 9 + travel * mark - 2.5, y: size.height - 8.5, width: 5, height: 5)
                context.fill(Path(ellipseIn: tick), with: .color(Palette.text2))
                let thumb = CGRect(x: travel * shown, y: 1, width: 18, height: 18)
                var shadowed = context
                shadowed.addFilter(.shadow(color: .black.opacity(0.5), radius: 2, x: 0, y: 1))
                shadowed.fill(Path(ellipseIn: thumb), with: .color(Palette.raised))
                context.fill(Path(ellipseIn: thumb.insetBy(dx: 2, dy: 2)), with: .color(Palette.ink))
            }
            .frame(height: 30)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0)
                .onChanged { drag in dragging = position(drag.location.x) }
                .onEnded { drag in
                    let final = position(drag.location.x)
                    dragging = nil
                    change(final)
                })
        }
        .accessibilityElement()
        .accessibilityLabel("Glass")
        .accessibilityValue("\(value)")
        .accessibilityAdjustableAction { direction in
            switch direction {
            case .increment: change(min(100, value + 5))
            case .decrement: change(max(0, value - 5))
            @unknown default: break
            }
        }
        .accessibilityIdentifier("settings.glass.slider")
    }

    @State private var width: CGFloat = 360

    /// The value under the pointer; it settles on the default when it comes within 4.
    private func position(_ x: CGFloat) -> Int {
        let travel = max(1, width - 18)
        let raw = Int(((x - 9) / travel * 100).rounded())
        let clamped = min(100, max(0, raw))
        return abs(clamped - standard) <= 4 ? standard : clamped
    }
}
