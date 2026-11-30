import SwiftUI

// The workspace colour's controls (mac-foundation-theming), as docs/design/cockpit/src/shell.html draws them: the themes grid
// and the Strength control of the Settings page, and the quick picker under the workspace's name. Every control applies at
// once and sends through `AppModel.setTheme`.

/// The start and end of CSS's `linear-gradient(<degrees>deg, ...)` over a box: the line through the centre at that angle,
/// as long as the corners need.
enum CSSGradient {
    static func points(degrees: Double, in size: CGSize) -> (start: CGPoint, end: CGPoint) {
        let angle = degrees * Double.pi / 180
        let dx = sin(angle), dy = -cos(angle)
        let length = abs(size.width * dx) + abs(size.height * dy)
        let centre = CGPoint(x: size.width / 2, y: size.height / 2)
        return (CGPoint(x: centre.x - dx * length / 2, y: centre.y - dy * length / 2), CGPoint(x: centre.x + dx * length / 2, y: centre.y + dy * length / 2))
    }
}

/// The window's frame colour: Ink's one slate, or a colour theme's gradient (`--frame-bg`: 168 degrees, to its end at 70%).
struct FrameGround: View {
    var body: some View {
        let from = Palette.frameFrom, to = Palette.frameTo, plain = Palette.frame
        if Palette.isColour {
            Canvas { context, size in
                let line = CSSGradient.points(degrees: 168, in: size)
                context.fill(Path(CGRect(origin: .zero, size: size)),
                             with: .linearGradient(Gradient(stops: [.init(color: from, location: 0), .init(color: to, location: 0.7), .init(color: to, location: 1)]),
                                                   startPoint: line.start, endPoint: line.end))
            }
        } else {
            plain
        }
    }
}

/// A slider with a point under its track at the default (`.strength`, `.track`, `.tick`): Off and Strong over a track from the
/// light fill to the accent (grey in Ink), the thumb in ink. The thumb settles on the point when it comes close, and a click
/// on the point goes back to it. Dragging is followed at once (`follow`); letting go sends (`change`).
struct TickSlider: View {
    let value: Int
    let standard: Int
    /// The words at the track's two ends, above it; nil when the caller sets its own above.
    var ends: (low: String, high: String)?
    let label: String
    let id: String
    var disabled = false
    /// While dragging: the value under the pointer.
    var follow: (Int) -> Void = { _ in }
    /// On letting go: the settled value, and whether it is the default.
    let change: (SliderRule.Settled) -> Void
    @State private var dragging: Int?
    @State private var width: CGFloat = 360

    var body: some View {
        let low = Palette.fillHover, high = Palette.accent ?? Palette.muted, tickColor = Palette.text2, raised = Palette.raised, ink = Palette.ink
        VStack(alignment: .leading, spacing: 6) {
            if let ends {
                HStack {
                    Text(ends.low)
                    Spacer()
                    Text(ends.high)
                }
                .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
            }
            Canvas { context, size in
                let shown = CGFloat(dragging ?? value) / 100, mark = CGFloat(standard) / 100
                let travel = size.width - 18
                let track = CGRect(x: 0, y: 7, width: size.width, height: 6)
                context.fill(Path(roundedRect: track, cornerRadius: 3),
                             with: .linearGradient(Gradient(colors: [low, high]), startPoint: CGPoint(x: 0, y: 0), endPoint: CGPoint(x: size.width, y: 0)))
                let tick = CGRect(x: 9 + travel * mark - 2.5, y: size.height - 8.5, width: 5, height: 5)
                context.fill(Path(ellipseIn: tick), with: .color(tickColor))
                let thumb = CGRect(x: travel * shown, y: 1, width: 18, height: 18)
                var shadowed = context
                shadowed.addFilter(.shadow(color: .black.opacity(0.5), radius: 2, x: 0, y: 1))
                shadowed.fill(Path(ellipseIn: thumb), with: .color(raised))
                context.fill(Path(ellipseIn: thumb.insetBy(dx: 2, dy: 2)), with: .color(ink))
            }
            .frame(height: 30)
            .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0)
                .onChanged { drag in
                    let now = settled(drag.location.x).value
                    guard dragging != now else { return }
                    dragging = now
                    follow(now)
                }
                .onEnded { drag in
                    let final = settled(drag.location.x)
                    dragging = nil
                    change(final)
                })
        }
        .opacity(disabled ? 0.4 : 1)
        .allowsHitTesting(!disabled)
        .accessibilityElement()
        .accessibilityLabel(label)
        .accessibilityValue("\(value)")
        .accessibilityAdjustableAction { direction in
            guard !disabled else { return }
            switch direction {
            case .increment: change(SliderRule.settled(value + 5, standard: standard))
            case .decrement: change(SliderRule.settled(value - 5, standard: standard))
            @unknown default: break
            }
        }
        .accessibilityIdentifier(id)
    }

    /// The value under the pointer; it settles on the default when it comes close.
    private func settled(_ x: CGFloat) -> SliderRule.Settled {
        let travel = max(1, width - 18)
        return SliderRule.settled(Int(((x - 9) / travel * 100).rounded()), standard: standard)
    }
}

/// A theme's preview (`.pv`): the frame with its sidebar's three bars and the page set into it, in the theme's own colours.
struct ThemePreviewView: View {
    let choice: ThemeChoice

    var body: some View {
        let colors = choice.hue.map { ThemePreview(hue: $0) } ?? .ink
        Canvas { context, size in
            let line = CSSGradient.points(degrees: 168, in: size)
            context.fill(Path(CGRect(origin: .zero, size: size)),
                         with: .linearGradient(Gradient(colors: [Color(colors.from), Color(colors.to)]), startPoint: line.start, endPoint: line.end))
            let page = CGRect(x: size.width * 0.32, y: 6, width: size.width * 0.68 - 6, height: size.height - 12)
            context.fill(Path(roundedRect: page, cornerRadius: Tokens.Radius.rSm), with: .color(Color(colors.page)))
            let button = CGRect(x: size.width - 13 - 30, y: size.height - 13 - 9, width: 30, height: 9)
            context.fill(Path(roundedRect: button, cornerRadius: Tokens.Radius.rXs), with: .color(Color(colors.accent)))
            let bar = CGSize(width: size.width * 0.17, height: 5)
            for (index, colour) in [colors.accent, colors.line, colors.line].enumerated() {
                let rect = CGRect(origin: CGPoint(x: 8, y: 10 + 11 * CGFloat(index)), size: bar)
                context.fill(Path(roundedRect: rect, cornerRadius: Tokens.Radius.rXs), with: .color(Color(colour)))
            }
        }
        .frame(height: 74)
        .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rSm))
        .accessibilityHidden(true)
    }
}

/// One theme of the Settings page (`.box.theme`): its preview, its name and what it is like; the one in use is ringed.
struct ThemeCard: View {
    let choice: ThemeChoice
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HoverReader { hovering in
                VStack(alignment: .leading, spacing: 3) {
                    ThemePreviewView(choice: choice).padding(.bottom, 6)
                    Text(choice.name).font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600)).foregroundStyle(Palette.text)
                        .cssLine(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
                        .padding(.horizontal, 3)
                    Text(choice.note).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                        .cssLine(size: Tokens.FontSize.fsXs, multiple: Tokens.FontSize.fsUi * Tokens.LineHeight.lhUi / Tokens.FontSize.fsXs)
                        .padding(.horizontal, 3)
                }
                .padding(.top, 9).padding(.horizontal, 9).padding(.bottom, 11)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                .background(BoxGround())
                .overlay {
                    if selected {
                        RoundedRectangle(cornerRadius: Tokens.Radius.rLg).strokeBorder(Palette.text, lineWidth: 1)
                        RoundedRectangle(cornerRadius: Tokens.Radius.rLg + 1).stroke(Palette.text, lineWidth: 1).padding(-0.5)
                    } else if hovering {
                        RoundedRectangle(cornerRadius: Tokens.Radius.rLg).strokeBorder(Palette.edge2, lineWidth: 1)
                    }
                }
                .contentShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(choice.name), \(choice.note)")
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("settings.theme.\(choice.rawValue)")
    }
}

/// The quick picker under the workspace's name (`.pop`): the workspace, its modules, its colour, Strength and Glass.
struct WorkspacePop: View {
    let model: AppModel

    private var theme: Cockpit.Theme? { model.theme }
    private var choice: ThemeChoice { theme.flatMap { ThemeChoice($0.id) } ?? .ink }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            modules
            Text("Colour").font(Fonts.sans(Tokens.FontSize.fs2xs, weight: 600)).foregroundStyle(Palette.muted)
            swatches
            if let theme {
                strength(theme)
                glass(theme)
            }
            Button("All settings") {
                model.closeWorkspaceMenu()
                model.navigate(to: .settings)
            }
            .buttonStyle(PillButtonStyle(kind: .quiet))
            .frame(maxWidth: .infinity)
            .accessibilityIdentifier("workspace.pop.settings")
        }
        .padding(14)
        .frame(width: 272)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).fill(Palette.raised))
        .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rXl).strokeBorder(Palette.rim, lineWidth: 1).allowsHitTesting(false))
        .shadow(color: .black.opacity(0.5), radius: 28, y: 20)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Workspace")
        .accessibilityIdentifier("workspace.pop")
    }

    private var header: some View {
        HStack(spacing: 10) {
            IconView(name: "mark", size: 26).foregroundStyle(Palette.accent ?? Palette.text)
            VStack(alignment: .leading, spacing: 0) {
                Text(model.workspace?.workspace.name ?? "Morndo").font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600)).foregroundStyle(Palette.text)
                    .cssLine(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
                Text("Workspace colour: \(choice.name)").font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                    .cssLine(size: Tokens.FontSize.fsXs, multiple: Tokens.FontSize.fsUi * Tokens.LineHeight.lhUi / Tokens.FontSize.fsXs)
                    .accessibilityIdentifier("workspace.pop.colour")
            }
            Spacer(minLength: 0)
        }
    }

    private var modules: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("Modules").font(Fonts.sans(Tokens.FontSize.fs2xs, weight: 600)).foregroundStyle(Palette.muted).padding(.bottom, 4)
            ForEach(AppModel.Module.allCases, id: \.self) { module in
                let here = module == model.module
                Button {
                    model.closeWorkspaceMenu()
                    Task { await model.switchModule(to: module) }
                } label: {
                    HoverReader { hovering in
                        HStack(spacing: 10) {
                            IconView(name: module == .dev ? "pr" : "horn", size: 16)
                            Text(module.name).font(Fonts.sans(Tokens.FontSize.fsMd, weight: 500))
                            Spacer(minLength: 0)
                            if here { IconView(name: "check", size: 13) }
                        }
                        .foregroundStyle(Palette.text)
                        .padding(.horizontal, 8)
                        .frame(height: 34)
                        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(here || hovering ? Palette.selected : .clear))
                        .contentShape(Rectangle())
                    }
                }
                .buttonStyle(.plain)
                .padding(.horizontal, -8)
                .disabled(!model.availableModules.contains(module))
                .accessibilityLabel(module.name)
                .accessibilityValue(here ? "You are here" : "")
                .accessibilityIdentifier("workspace.module.\(module.rawValue)")
            }
        }
    }

    private var swatches: some View {
        HStack(spacing: 7) {
            ForEach(ThemeChoice.allCases, id: \.self) { item in
                let ends = item.swatch
                Button { Task { await model.setTheme(.choose(item)) } } label: {
                    GeometryReader { proxy in
                        let line = CSSGradient.points(degrees: 135, in: proxy.size)
                        Circle().fill(LinearGradient(colors: [Color(ends.from), Color(ends.to)],
                                                     startPoint: UnitPoint(x: line.start.x / max(1, proxy.size.width), y: line.start.y / max(1, proxy.size.height)),
                                                     endPoint: UnitPoint(x: line.end.x / max(1, proxy.size.width), y: line.end.y / max(1, proxy.size.height))))
                    }
                    .aspectRatio(1, contentMode: .fit)
                    .overlay {
                        if item == choice {
                            // box-shadow: 0 0 0 2px raised, 0 0 0 4px text
                            Circle().stroke(Palette.raised, lineWidth: 2).padding(-1)
                            Circle().stroke(Palette.text, lineWidth: 2).padding(-3)
                        }
                    }
                    .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(item == .ink ? "Ink, monochrome" : item.name)
                .accessibilityAddTraits(item == choice ? .isSelected : [])
                .accessibilityIdentifier("workspace.theme.\(item.rawValue)")
            }
        }
    }

    private func strength(_ theme: Cockpit.Theme) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Strength").font(Fonts.sans(Tokens.FontSize.fsXs, weight: 500)).foregroundStyle(Palette.text)
                Spacer()
                Text("Subtle to bold").font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
            }
            TickSlider(value: theme.shownStrength, standard: ThemeChoice.defaultStrength, label: "Colour strength", id: "workspace.pop.strength",
                       disabled: choice == .ink,
                       follow: { model.previewTheme(.strength($0)) },
                       change: { settled in Task { await model.setTheme(.strength(settled.value)) } })
        }
    }

    private func glass(_ theme: Cockpit.Theme) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Glass").font(Fonts.sans(Tokens.FontSize.fsXs, weight: 500)).foregroundStyle(Palette.text)
                Spacer()
                Text("Off to strong").font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
            }
            TickSlider(value: Int(theme.effectiveGlass), standard: choice.defaultGlass, label: "Glass strength", id: "workspace.pop.glass",
                       follow: { model.previewTheme(.glass($0)) },
                       change: { settled in Task { await model.setTheme(.glass(settled.atDefault ? nil : settled.value)) } })
        }
    }
}

/// The quick picker's place in the window: under the workspace's name, over everything, closed by a click outside it.
struct WorkspacePopLayer: View {
    let model: AppModel

    var body: some View {
        if model.workspaceMenuOpen {
            ZStack(alignment: .topLeading) {
                Color.clear.contentShape(Rectangle()).onTapGesture { model.closeWorkspaceMenu() }
                    .accessibilityHidden(true)
                WorkspacePop(model: model)
                    .padding(.leading, 12)
                    .padding(.top, SidebarFrame.titlebar + 34 + 6)
            }
        }
    }
}

/// The glow under the brief's composer in a colour theme (`.dock::after`): the accent, an ellipse 36 points high and as wide
/// as 62% of the dock (520 at most), blurred by 30. The mock-up lets it breathe between 30% and 13%; here it stands still at
/// the middle, because an animation that never ends would cost the main thread a frame at a time (look round 07's finding for
/// the ring), and Reduce Motion asks for none.
struct DockGlow: View {
    var body: some View {
        if let accent = Palette.accent {
            GeometryReader { proxy in
                Ellipse().fill(accent)
                    .frame(width: min(520, proxy.size.width * 0.62), height: 36)
                    .blur(radius: 30)
                    .opacity(0.215)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                    .padding(.bottom, 2)
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
    }
}
