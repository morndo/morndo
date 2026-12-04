import SwiftUI

/// The Manager (look round 07, the mock-up's `#v-manager`): its serif title and what it does, "Everything in motion" (every
/// open lane, the most urgent first, with its topic, lead, state and next report), "What lanes share" and "What you told
/// it last", in the mock-up's 760-point column; "Tell the Manager what to do" stands at the page's foot (`ManagerDock`).
/// Everything is the hub's `/manager` view.
struct ManagerPage: View {
    let model: AppModel

    private var manager: ManagerModel { model.manager }

    var body: some View {
        VStack(alignment: .leading, spacing: 26) {
            VStack(alignment: .leading, spacing: 6) {
                PageTitle(text: "Manager").accessibilityIdentifier("manager.title")
                if let intro = manager.view?.intro, !intro.isEmpty {
                    Prose(text: intro).frame(maxWidth: Tokens.Size.wRead, alignment: .leading)
                        .accessibilityIdentifier("manager.intro")
                }
            }
            if let failure = manager.failure, manager.view == nil {
                Prose(text: failure)
            }
            if let view = manager.view {
                if !view.lanes.isEmpty {
                    VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                        HeadRow(title: "Everything in motion", note: view.summary)
                        LanesTable(model: model, lanes: view.lanes, kindWord: model.module == .dev ? "Project" : "Topic", now: manager.hubNow)
                    }
                    .landmark("manager.lanes", label: "Everything in motion")
                }
                if !view.sharedResources.isEmpty {
                    VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                        HeadRow(title: "What lanes share", note: "Each gets its turn, so they never collide")
                        ListBox {
                            ForEach(Array(view.sharedResources.enumerated()), id: \.offset) { _, resource in
                                SharedRow(resource: resource)
                            }
                        }
                    }
                    .landmark("manager.shared", label: "What lanes share")
                }
                if !view.asks.isEmpty {
                    VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                        HeadRow(title: "What you told it last", note: "and where each ask went")
                        ListBox {
                            ForEach(view.asks, id: \.id) { ask in
                                AskRow(ask: ask, when: ManagerWords.asked(ask, now: manager.hubNow)) {
                                    model.navigate(to: Page(target: ask.target))
                                }
                            }
                        }
                    }
                    .landmark("manager.asks", label: "What you told it last")
                }
            }
        }
        .frame(maxWidth: DecisionLayout.column, alignment: .leading)
        .padding(.horizontal, DecisionLayout.side)
        .padding(.top, Tokens.Space.sp8)
        .padding(.bottom, Tokens.Space.sp7)
        .frame(maxWidth: .infinity)
        .landmark("manager.page", label: "Manager")
    }
}

/// A section's head on the Manager's page (`.headrow`): its serif italic name and a quiet line beside it.
private struct HeadRow: View {
    let title: String
    let note: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title).style(Styles.label).padding(.horizontal, 2)
            if !note.isEmpty { Text(note).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted) }
        }
        .padding(.vertical, Fonts.lineSpacing(size: Tokens.FontSize.fsXl, multiple: Tokens.LineHeight.lhTight, serif: true) / 2)
        .padding(.horizontal, 2)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// A box of rows (`.box.list`): 4 points above and below, no rule between the rows.
private struct ListBox<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) { content }
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
    }
}

/// "Everything in motion" (`table.jobs` in a box): Lane, Topic (Project), Lead, State, Next report; the lane's title and
/// its topic open their pages. The columns after the first keep their words on one line; the lane's title takes what is
/// left and wraps, as the mock-up's table does.
private struct LanesTable: View {
    let model: AppModel
    let lanes: [Cockpit.ManagerLane]
    let kindWord: String
    let now: Date

    @State private var width: CGFloat = 0

    /// The room the table's columns after the lane's need: each as wide as its widest words (they keep one line each), 32
    /// points of side padding included.
    private var fixedRoom: CGFloat {
        let ui = Tokens.FontSize.fsUi, xs = Tokens.FontSize.fsXs
        let topics = lanes.map { TableColumns.width($0.topicId == nil && $0.topicName.isEmpty ? "Manager" : $0.topicName, size: ui) }
        let leads = lanes.map { TableColumns.width($0.leadName, size: ui) }
        let states = lanes.map { TableColumns.markHeight($0.state) + 7 + TableColumns.width($0.stateWord, size: ui) }
        let nexts = lanes.map { TableColumns.width(ManagerWords.next($0, now: now), size: ui) }
        let heads = [kindWord, "Lead", "State", "Next report"].map { TableColumns.width($0, size: xs, weight: 500) }
        return zip(heads, [topics, leads, states, nexts]).map { max($0, $1.max() ?? 0) + 32 }.reduce(0, +)
    }

    /// The narrowest the lane's own column wraps to: its widest word with the cell's padding.
    private var laneRoom: CGFloat {
        let words = lanes.flatMap { lane in
            [TableColumns.longestWord(lane.title, size: Tokens.FontSize.fsUi, weight: 500),
             TableColumns.longestWord(ManagerWords.reason(lane) ?? "", size: Tokens.FontSize.fsXs)]
        }
        return (words.max() ?? 0) + 32
    }

    /// Narrower than the columns need, each lane stacks: its title and reason, then where it belongs, who leads it, its
    /// state and its next report, so the page never runs past its window.
    private var stacked: Bool { width > 0 && width < fixedRoom + laneRoom }

    var body: some View {
        Group {
            if stacked { stackedLanes } else { table }
        }
        // The page's width, never more: what the columns need beyond it is theirs to stack (`stacked`).
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }

    private var stackedLanes: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(lanes.enumerated()), id: \.element.id) { index, lane in
                VStack(alignment: .leading, spacing: 4) {
                    laneCell(lane, padded: false)
                    HStack(spacing: 6) {
                        topicWords(lane)
                        Text("\u{B7}")
                        Text(lane.leadName).lineLimit(1)
                    }
                    HStack(spacing: 7) {
                        ManagerMark(mark: ManagerWords.mark(lane.state))
                        Text(lane.stateWord).lineLimit(1)
                        Text("\u{B7}")
                        Text(ManagerWords.next(lane, now: now)).lineLimit(1)
                    }
                }
                .font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                .padding(.horizontal, 16).padding(.vertical, 11)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("manager.lane.\(lane.id)")
                .laneCloseMenu(model, id: lane.id, title: lane.title, state: lane.state)
                if index < lanes.count - 1 {
                    Rectangle().fill(Palette.lineSoft).frame(height: 1)
                }
            }
        }
    }

    private func topicWords(_ lane: Cockpit.ManagerLane) -> some View {
        Group {
            if let topic = lane.topicId {
                Button { model.navigate(to: .topic(topic)) } label: {
                    Text(lane.topicName).underline(true, color: Palette.edge2)
                }
                .buttonStyle(.plain)
            } else {
                Text(lane.topicName.isEmpty ? "Manager" : lane.topicName)
            }
        }
        .lineLimit(1)
    }

    private var table: some View {
        Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
            GridRow {
                head("Lane").frame(maxWidth: .infinity, alignment: .leading)
                head(kindWord)
                head("Lead")
                head("State")
                head("Next report")
            }
            Rectangle().fill(Palette.line).frame(height: 1).gridCellUnsizedAxes(.horizontal)
            ForEach(Array(lanes.enumerated()), id: \.element.id) { index, lane in
                GridRow(alignment: .center) {
                    laneCell(lane).frame(maxWidth: .infinity, alignment: .leading)
                    topicCell(lane)
                    cell(Text(lane.leadName))
                    stateCell(lane)
                    cell(Text(ManagerWords.next(lane, now: now)))
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("manager.lane.\(lane.id)")
                .laneCloseMenu(model, id: lane.id, title: lane.title, state: lane.state)
                if index < lanes.count - 1 {
                    Rectangle().fill(Palette.lineSoft).frame(height: 1).gridCellUnsizedAxes(.horizontal)
                }
            }
        }
    }

    /// A head (`th`): 12 points on the page's 1.45 line, 10 above and below.
    private func head(_ words: String) -> some View {
        Text(words).font(Fonts.sans(Tokens.FontSize.fsXs, weight: 500)).foregroundStyle(Palette.muted)
            .lineLimit(1).fixedSize()
            .lineBox(size: Tokens.FontSize.fsXs, multiple: Tokens.LineHeight.lhUi)
            .padding(.horizontal, 16).padding(.vertical, 10)
    }

    /// A cell (`td`): 13 points on the page's 1.45 line, 11 above and below.
    private func cell(_ text: Text) -> some View {
        text.font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
            .lineLimit(1).fixedSize()
            .lineBox(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
            .padding(.horizontal, 16).padding(.vertical, 11)
    }

    /// The lane's title, which opens it, and the hub's reason under it (`td small`, 2 points down: a parked lane's).
    private func laneCell(_ lane: Cockpit.ManagerLane, padded: Bool = true) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Button { model.navigate(to: .lane(lane.id)) } label: {
                Text(lane.title)
                    .font(Fonts.sans(Tokens.FontSize.fsUi, weight: 500)).foregroundStyle(Palette.text)
                    .underline(true, color: Palette.edge2)
                    .multilineTextAlignment(.leading)
                    .lineBox(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("manager.lane.\(lane.id).open")
            if let reason = ManagerWords.reason(lane) {
                Text(reason).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                    .lineBox(size: Tokens.FontSize.fsXs, multiple: Tokens.LineHeight.lhUi)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, padded ? 16 : 0).padding(.vertical, padded ? 11 : 0)
    }

    private func topicCell(_ lane: Cockpit.ManagerLane) -> some View {
        Group {
            if let topic = lane.topicId {
                Button { model.navigate(to: .topic(topic)) } label: {
                    Text(lane.topicName).underline(true, color: Palette.edge2)
                }
                .buttonStyle(.plain)
            } else {
                Text(lane.topicName.isEmpty ? "Manager" : lane.topicName)
            }
        }
        .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
        .lineLimit(1).fixedSize()
        .lineBox(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
        .padding(.horizontal, 16).padding(.vertical, 11)
    }

    /// The state (`td .st`): its mark and its word, 7 points apart and centred on each other. CSS sets that box on the
    /// mark's baseline (its bottom edge) against the cell's line, so a dot's row stands a point taller than a plain one,
    /// its words that much lower (`LanesTable.stateDrop`).
    private func stateCell(_ lane: Cockpit.ManagerLane) -> some View {
        let mark = ManagerWords.mark(lane.state)
        let drop = Self.stateDrop(markHeight: ManagerMark.height(mark))
        return HStack(spacing: 7) {
            ManagerMark(mark: mark)
            Text(lane.stateWord).lineBox(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
        }
        .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
        .lineLimit(1).fixedSize()
        .padding(.top, max(0, drop)).padding(.bottom, max(0, -drop))
        .padding(.horizontal, 16).padding(.vertical, 11)
    }

    /// How far CSS sets the state's box below the cell's line (above it when negative): the box's baseline is the mark's
    /// bottom edge, half the mark's height below the box's middle, and it sits on the line's baseline, which is the
    /// half-leading and the face's ascent below the line's top.
    static func stateDrop(markHeight: CGFloat) -> CGFloat {
        let size = Tokens.FontSize.fsUi, line = size * Tokens.LineHeight.lhUi
        let font = Fonts.nsFont(Fonts.sansRegular, size: size, weight: 400, optical: false)
        let baseline = (line - (font.ascender - font.descender)) / 2 + font.ascender
        return baseline - (line + markHeight) / 2
    }
}

/// The state's mark in the table (`sign`).
private struct ManagerMark: View {
    let mark: ManagerWords.Mark

    var body: some View {
        Group {
            switch mark {
            case .flame: IconView(name: "flame", size: 13).foregroundStyle(Palette.bad)
            case .check: IconView(name: "check", size: 13).foregroundStyle(Palette.ok)
            case .dot(let tone): Dot(color: StateMark.color(tone))
            case .hollow: Circle().strokeBorder(Palette.muted, lineWidth: 1.5).frame(width: 7, height: 7)
            case .pause: IconView(name: "pause", size: 13).foregroundStyle(Palette.muted)
            case .ring: Spinner(color: Palette.muted)
            }
        }
        .accessibilityHidden(true)
    }

    /// Its height (`.i.sm` 13, `.spin` 9, `.dot` 7).
    static func height(_ mark: ManagerWords.Mark) -> CGFloat {
        switch mark {
        case .flame, .check, .pause: 13
        case .ring: 9
        case .dot, .hollow: 7
        }
    }
}

/// What lanes share (`.list li`): its icon in a small tile, its name and rule, how many lanes share it.
private struct SharedRow: View {
    let resource: Cockpit.SharedResource

    var body: some View {
        HStack(spacing: 11) {
            SafeIcon(name: resource.icon, size: 13)
                .foregroundStyle(Palette.text2)
                .frame(width: 28, height: 28)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(Palette.fill))
            RowWords(title: resource.name, line: resource.rule)
            .frame(maxWidth: .infinity, alignment: .leading)
            Text(ManagerWords.lanes(resource.lanes)).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.text2)
        }
        .padding(.horizontal, 14)
        .frame(minHeight: 52)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("manager.shared.\(resource.id ?? resource.name)")
    }
}

/// A row's words (`.list li > div`): its name in a block of its own, then the quiet line, each on the row's 13-point line
/// at the page's 1.45 (the quiet line's 12 points stand on the 13-point line, as an inline span does).
private struct RowWords: View {
    let title: String
    let line: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(title).font(Fonts.sans(Tokens.FontSize.fsUi, weight: 500)).foregroundStyle(Palette.text)
                .lineBox(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
                .fixedSize(horizontal: false, vertical: true)
            Text(line).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                .lineBox(size: Tokens.FontSize.fsXs, multiple: Tokens.FontSize.fsUi * Tokens.LineHeight.lhUi / Tokens.FontSize.fsXs)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// An ask the reader gave (`.asks li`): its words in quotes, when and where it went, and Open.
private struct AskRow: View {
    let ask: Cockpit.Ask
    let when: String
    let open: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 11) {
            RowWords(title: "\u{201C}\(ask.quote)\u{201D}", line: when)
            .frame(maxWidth: .infinity, alignment: .leading)
            Button("Open", action: open)
                .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                .accessibilityIdentifier("manager.ask.\(ask.id).open")
        }
        .padding(.horizontal, 14).padding(.vertical, 12)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("manager.ask.\(ask.id)")
    }
}

/// "Tell the Manager what to do" at the Manager page's foot (`.dock`): the brief's composer, its words filed as a lane.
struct ManagerDock: View {
    let model: AppModel

    var body: some View {
        BriefComposer(model: model, placeholder: "Tell the Manager what to do", addWords: nil, prefix: "manager")
            .padding(.horizontal, DecisionLayout.side)
            .padding(.top, 48).padding(.bottom, 16)
            .background {
                // Clear at its top, the page's ground 44 points down (`.dock`'s gradient).
                VStack(spacing: 0) {
                    LinearGradient(colors: [Palette.bg.opacity(0), Palette.bg], startPoint: .top, endPoint: .bottom).frame(height: 44)
                    Palette.bg
                }
                .allowsHitTesting(false)
            }
            // `.dock{margin-top:8px}`: the page's end stops that much above the dock's gradient.
            .padding(.top, 8)
    }
}
