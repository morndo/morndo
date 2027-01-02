import SwiftUI

/// Settings (look round 09, the mock-up's `#v-settings`, `.doc`): the modules, when Morndo reports, who decides what, the
/// workspace colour with its Strength and Glass, and where the chat sits. Everything is the hub's `/settings` view; each
/// control sends its command and the page reads the view again. The workspace colour is the app's: a choice applies at once
/// to the whole window and follows the hub's answer (`AppModel.setTheme`).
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
                FlowLayout(spacing: 6, wrapLabels: true) {
                    pane("Workspace", current: !model.lettersSettingsOpen) { model.lettersSettingsOpen = false }
                    pane("Connections") { model.navigate(to: .skills) }
                    pane("Guardrails") { model.navigate(to: .skills) }
                    pane("Letters", current: model.lettersSettingsOpen) { model.lettersSettingsOpen = true }
                }
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Settings sections")
            }
            if model.lettersSettingsOpen {
                LetterSettings(owner: model.ownerKey)
            } else {
                workspace
            }
        }
        .blocksIdleUpdate(confirming != nil)
    }

    @ViewBuilder private var workspace: some View {
        accounts
        if let failure = settings.failure, settings.view == nil { Prose(text: failure) }
        if let view = settings.view {
            modules(view)
            briefs(view)
            whoDecides(view)
            colour(model.theme ?? view.theme)
            strength(model.theme ?? view.theme)
            glass(model.theme ?? view.theme)
            chat
        }
        if model.signedIn { thisMac }
    }

    // MARK: Accounts

    /// The logins on each node. The row opens the Accounts page, the same page Usage's Manage accounts opens.
    private var accounts: some View {
        Button { model.navigate(to: .accounts) } label: {
            SettingRow(title: "Accounts", line: "Claude, ChatGPT Codex, Cursor, Mistral and the API keys, on each node.") {
                Text("Open").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Accounts")
        .accessibilityIdentifier("settings.accounts")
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
            // The hub's identity key this Mac keeps, as the console shows it: to compare with `morndo pair`'s line.
            if let pin = model.pinDisplay {
                SettingRow(title: "This hub's identity key",
                           line: pin) {
                    EmptyView()
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(pin)
                .accessibilityIdentifier("settings.pin")
            }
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
            refusal(at: .briefs)
            SettingRow(title: "Between briefs", line: "Morndo interrupts you only for a decision due before the next brief, or for something stuck that puts a deadline at risk.") {
                OnOffSwitch(on: view.interruptOnlyUrgent, label: "Interrupt only for what cannot wait", id: "settings.interrupt") {
                    Task { await settings.setInterrupt(!view.interruptOnlyUrgent) }
                }
            }
            refusal(at: .interrupt)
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
                    refusal(at: .right(index), inset: 15)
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

    /// A refused change, said under the control that made it, with a way to dismiss it (A28).
    @ViewBuilder private func refusal(at place: SettingsModel.Place, inset: CGFloat = 0) -> some View {
        if let waiting = settings.waiting(at: place) {
            // The hub holds writes (an update): the change is kept and goes through when it takes writes again.
            HStack(spacing: 8) {
                Spinner(color: Palette.muted)
                Text(waiting).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
            }
            .padding(.horizontal, inset > 0 ? inset : 4).padding(.bottom, inset > 0 ? 8 : 0)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("settings.waiting.\(Self.name(of: place))")
        }
        if let words = settings.failure(at: place) {
            FailureLine(words: words, id: "settings.failure.\(Self.name(of: place))") { settings.dismissFailure() }
                .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
                .padding(.horizontal, inset).padding(.bottom, inset > 0 ? 8 : 0)
        }
    }

    private static func name(of place: SettingsModel.Place) -> String {
        switch place {
        case .briefs: "briefs"
        case .interrupt: "interrupt"
        case .right(let index): "right.\(index)"
        }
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
                .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).strokeBorder(Palette.line2, lineWidth: 1))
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

    // MARK: Workspace colour, Strength and Glass

    /// "Workspace colour" (`.sec`): Now: the theme, what it is, and the grid of the eight themes.
    private func colour(_ theme: Cockpit.Theme) -> some View {
        let choice = ThemeChoice(theme.id) ?? .ink
        return VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            PageSectionHead(title: "Workspace colour", note: "Now: \(choice.name)")
            Text("The colour belongs to this workspace, so two workspaces never look alike. It tints the window, marks what is selected and colours the brief.")
                .font(Fonts.sans(13.5)).foregroundStyle(Palette.prose)
                .cssLine(size: 13.5, multiple: Tokens.LineHeight.lhRead)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: Tokens.Size.wRead, alignment: .leading)
            AutoFillGrid(minimum: 150, hSpacing: 10, vSpacing: 10, fit: true, stretch: true) {
                ForEach(ThemeChoice.allCases, id: \.self) { item in
                    ThemeCard(choice: item, selected: item == choice) { Task { await model.setTheme(.choose(item)) } }
                }
            }
        }
        .landmark("settings.colour", label: "Workspace colour")
    }

    /// How much colour the window carries; Ink has none to turn up, so its control rests, dimmed.
    private func strength(_ theme: Cockpit.Theme) -> some View {
        let isInk = (ThemeChoice(theme.id) ?? .ink) == .ink
        return SettingRow(title: "Strength", line: "How much colour the window carries. Ink has no colour to turn up.") {
            TickSlider(value: theme.shownStrength, standard: ThemeChoice.defaultStrength, ends: ("Subtle", "Bold"), label: "Colour strength",
                       id: "settings.strength.slider", disabled: isInk,
                       follow: { model.previewTheme(.strength($0)) },
                       change: { settled in Task { await model.setTheme(.strength(settled.value)) } })
                .frame(minWidth: 260, maxWidth: 360)
        }
        .landmark("settings.strength", label: "Strength")
    }

    /// Glass: its default point is the theme's own (a quarter in Ink, half in a colour) and going back to it clears the
    /// person's own Glass at the hub, so it follows each theme's default again.
    private func glass(_ theme: Cockpit.Theme) -> some View {
        SettingRow(title: "Glass", line: "How much of what is behind the window shows through the sidebar. All the way left turns it off. The point marks this theme's default.") {
            TickSlider(value: Int(theme.effectiveGlass), standard: SettingsWords.defaultGlass(theme), ends: ("Off", "Strong"), label: "Glass",
                       id: "settings.glass.slider",
                       follow: { model.previewTheme(.glass($0)) },
                       change: { settled in Task { await model.setTheme(.glass(settled.atDefault ? nil : settled.value)) } })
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
struct SettingRow<Control: View>: View {
    let title: String
    let line: String
    var lineSize: CGFloat = Tokens.FontSize.fsSm
    var lineLimit: Int? = nil
    @ViewBuilder var control: Control

    var body: some View {
        HStack(spacing: 28) {
            VStack(alignment: .leading, spacing: 0) {
                Text(title).font(Fonts.sans(Tokens.FontSize.fsUi, weight: 500)).foregroundStyle(Palette.text)
                    .cssLine(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
                Text(line).font(Fonts.sans(lineSize)).foregroundStyle(Palette.muted)
                    .cssLine(size: lineSize, multiple: max(lineSize, Tokens.FontSize.fsUi) * Tokens.LineHeight.lhUi / lineSize)
                    .lineLimit(lineLimit)
                    .truncationMode(lineLimit == 1 ? .middle : .tail)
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
