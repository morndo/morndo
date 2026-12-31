import SwiftUI

/// A project's page (look round 09; the development mock-up's `#v-area`, `.doc.wide`): its name and what it is about this
/// week, what stops it (the stuck box: the checks, the failing test, the ways on), the lanes' agents, and the tasks this
/// week; its history closed at the foot, as a topic's.
struct ProjectPage: View {
    let model: AppModel
    let topic: TopicModel
    let view: Cockpit.TopicView
    @State private var historyOpen = false

    var body: some View {
        PageColumn(width: nil, spacing: 28, id: "topic.page", label: view.name) {
            PageHead(title: view.name, intro: view.intro, titleID: "topic.title")
            if let stuck = view.stuck { StuckBox(model: model, topic: topic, stuck: stuck) }
            if !view.lanes.isEmpty {
                VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                    PageSectionHead(title: "Lanes", standalone: true, comments: model.comments, section: CommentAnchors.sectionKey("crew"))
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(view.lanes, id: \.id) { lane in
                            HStack(spacing: 11) {
                                LaneStateMark(state: lane.state)
                                    .frame(width: 28, height: 28)
                                    .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(Palette.fill))
                                RowText(title: lane.title, line: TopicWords.laneLine(lane, now: topic.hubNow))
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                Text(lane.stateWord).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.text2).fixedSize()
                                Button("Open") { model.navigate(to: .lane(lane.id)) }
                                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                                    .accessibilityIdentifier("topic.lane.\(lane.id).open")
                            }
                            .padding(.horizontal, 15)
                            .frame(minHeight: 52)
                            .commentSpot(CommentAnchors.itemKey(.lane, lane.id.rawValue), model.comments)
                        }
                    }
                    .padding(.vertical, 5)
                    .background(BoxGround())
                }
                .landmark("topic.crew", label: "Lanes")
                .commentSpot(CommentAnchors.sectionKey("crew"), model.comments)
            }
            if !view.tasks.isEmpty {
                VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                    PageSectionHead(title: "Tasks this week", standalone: true, comments: model.comments, section: CommentAnchors.sectionKey("tasks"))
                    TasksTable(model: model, tasks: view.tasks, now: topic.hubNow)
                }
                .landmark("topic.tasks", label: "Tasks this week")
                .commentSpot(CommentAnchors.sectionKey("tasks"), model.comments)
            }
            if let history = view.history, history.days.contains(where: { !$0.entries.isEmpty }) {
                Fold(title: "History", note: TopicWords.history(history, now: topic.hubNow), id: "topic.history", open: $historyOpen) {
                    HistoryBody(model: model, history: history)
                }
            }
        }
    }
}

/// What stops a project (`.box.stuck`): the flame, since when and what it blocks, the serif title and the story, the
/// checks, the failing test as the run logged it, and the ways on with the note at the row's end.
private struct StuckBox: View {
    let model: AppModel
    let topic: TopicModel
    let stuck: Cockpit.StuckReport

    var body: some View {
        let section = CommentAnchors.sectionKey("stuck")
        VStack(alignment: .leading, spacing: Tokens.Space.sp4) {
            HStack(alignment: .top, spacing: 14) {
                IconView(name: "flame", size: 18).foregroundStyle(Palette.bad)
                    .frame(width: 36, height: 36)
                    .background(RoundedRectangle(cornerRadius: Tokens.Radius.rMd).fill(Color(Tokens.Color.badBg)))
                VStack(alignment: .leading, spacing: 0) {
                    Text(TopicWords.stuckMeta(stuck)).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                        .cssLine(size: Tokens.FontSize.fsXs, multiple: Tokens.LineHeight.lhUi)
                    CommentHeadRow(section: section, comments: model.comments) {
                        Text(stuck.title).font(Fonts.serif(Tokens.FontSize.fsXl, weight: 500)).foregroundStyle(Palette.text).tracking(-0.17)
                            .cssLine(size: Tokens.FontSize.fsXl, multiple: 1.25, serif: true)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("topic.stuck.title")
                        CommentCountSlot(section: section, comments: model.comments)
                    }
                    .commentHead(section)
                    CommentWordsText(text: stuck.detail, item: CommentAnchors.storyItem(stuck), field: CommentAnchors.storyWords,
                                     comments: model.comments, size: Tokens.FontSize.fsUi, color: Palette.text2,
                                     multiple: Tokens.LineHeight.lhUi, clickKey: section)
                        .frame(maxWidth: 620, alignment: .leading)
                        .padding(.top, 4)
                }
            }
            if !stuck.checks.isEmpty {
                FlowLayout(spacing: 6) {
                    ForEach(Array(stuck.checks.enumerated()), id: \.offset) { index, check in
                        HStack(spacing: 6) {
                            IconView(name: check.passed ? "check" : "x", size: 13).foregroundStyle(check.passed ? Palette.ok : Palette.bad)
                            Text(check.name).lineLimit(1)
                        }
                        .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(check.passed ? Palette.text2 : Palette.text)
                        .padding(.leading, 8).padding(.trailing, 11)
                        .frame(height: 26)
                        .background(Capsule().fill(check.passed ? Palette.fill : Color(Tokens.Color.badBg)))
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel("\(check.name), \(check.passed ? "passed" : "failed")")
                        .commentSpot(CommentAnchors.itemKey(.check, "check-\(index + 1)"), model.comments)
                    }
                }
                .landmark("topic.stuck.checks")
            }
            if let log = stuck.log {
                let lines = TopicWords.stuckLog(log)
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
                        Text(line).font(Fonts.mono(Tokens.FontSize.fsXs))
                            .foregroundStyle(index == 0 ? Palette.bad : (index == lines.count - 1 ? Palette.muted : Palette.text2))
                            .cssLine(size: Tokens.FontSize.fsXs, multiple: 1.65)
                            .lineLimit(1)
                    }
                }
                .padding(.horizontal, 14).padding(.vertical, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rMd).fill(Palette.bg))
                .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rMd).strokeBorder(Palette.line, lineWidth: 1))
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("topic.stuck.log")
            }
            // The ways on with the note at the row's end; where the page is too narrow for that, the buttons wrap and the
            // note stands under them.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: Tokens.Space.sp2) {
                    ways
                    Spacer(minLength: Tokens.Space.sp2)
                    if let note = stuck.note { noteText(note).multilineTextAlignment(.trailing) }
                }
                VStack(alignment: .leading, spacing: Tokens.Space.sp2) {
                    FlowLayout(spacing: Tokens.Space.sp2) { ways }
                    if let note = stuck.note { noteText(note).multilineTextAlignment(.leading) }
                }
            }
            PageFailure(words: topic.actionFailure, id: "topic.failure") { topic.dismissFailure() }
        }
        .padding(19)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(BoxGround())
        .landmark("topic.stuck", label: stuck.title)
        .commentSpot(CommentAnchors.sectionKey("stuck"), model.comments)
    }

    private var ways: some View {
        ForEach(Array(stuck.actions.enumerated()), id: \.offset) { _, action in
            Button(action.label) { act(action) }
                .buttonStyle(PillButtonStyle(kind: action.tone == .ink ? .ink : .quiet))
                .disabled(topic.acting)
                .accessibilityIdentifier("topic.stuck.\(action.id)")
        }
    }

    private func noteText(_ note: String) -> some View {
        Text(note).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
            .fixedSize(horizontal: false, vertical: true)
    }

    /// A way on: a place opens; anything else is the lane's act, which the hub does.
    private func act(_ action: Cockpit.StuckAction) {
        if let target = action.target {
            model.navigate(to: Page(target: target))
        } else {
            Task { await topic.act(action) }
        }
    }
}

/// A task row as a comment target, when it names its lane (the hub knows a task by its lane).
private struct TaskSpot: ViewModifier {
    let laneId: Cockpit.LaneId?
    let comments: CommentModel

    func body(content: Content) -> some View {
        if let laneId { content.commentSpot(CommentAnchors.itemKey(.task, laneId.rawValue), comments) } else { content }
    }
}

/// The tasks this week (`table.jobs` in a box): Task, Lane, State, Next report; a task's reason under its name. The columns
/// are CSS's automatic table layout's (`TableColumns`): each as wide as its widest cell and the rest of the width shared
/// by those widths.
private struct TasksTable: View {
    let model: AppModel
    let tasks: [Cockpit.TaskRow]
    let now: Date
    @State private var width: CGFloat = 0

    private var natural: [CGFloat] {
        let ui = Tokens.FontSize.fsUi, xs = Tokens.FontSize.fsXs
        let first = tasks.map { max(TableColumns.width($0.task, size: ui, weight: 500), TableColumns.width($0.reason ?? "", size: xs)) }
        let lanes = tasks.map { TableColumns.width($0.lane, size: ui) }
        let states = tasks.map { TableColumns.markHeight($0.state) + 7 + TableColumns.width($0.stateWord, size: ui) }
        let nexts = tasks.map { TableColumns.width(TopicWords.taskNext($0, now: now), size: ui) }
        let heads = ["Task", "Lane", "State", "Next report"].map { TableColumns.width($0, size: xs, weight: 500) }
        return [first, lanes, states, nexts].enumerated().map { index, cells in max(heads[index], cells.max() ?? 0) + 32 }
    }

    var body: some View {
        let widths = TableColumns.widths(total: max(0, width - 2), natural: natural)
        let squeezed = TableColumns.squeezed(total: max(0, width - 2), natural: natural)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                ForEach(Array(["Task", "Lane", "State", "Next report"].enumerated()), id: \.offset) { index, words in
                    head(words, wrap: squeezed).frame(width: widths[index], alignment: .leading)
                }
            }
            Rectangle().fill(Palette.line).frame(height: 1)
            ForEach(Array(tasks.enumerated()), id: \.offset) { index, task in
                HStack(alignment: .center, spacing: 0) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(PageLinkWords.plain(task.task)).font(Fonts.sans(Tokens.FontSize.fsUi, weight: 500)).foregroundStyle(Palette.text)
                            .cssLine(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
                            .fixedSize(horizontal: false, vertical: true)
                        if let reason = task.reason, !reason.isEmpty {
                            Text(PageLinkWords.plain(reason)).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                                .cssLine(size: Tokens.FontSize.fsXs, multiple: Tokens.LineHeight.lhUi)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .padding(.horizontal, 16).padding(.vertical, 11)
                    .frame(width: widths[0], alignment: .leading)
                    cell(Text(task.lane), wrap: squeezed).frame(width: widths[1], alignment: .leading)
                    state(task, wrap: squeezed).frame(width: widths[2], alignment: .leading)
                    cell(Text(TopicWords.taskNext(task, now: now)), wrap: squeezed).frame(width: widths[3], alignment: .leading)
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("topic.task.\(index)")
                .modifier(TaskSpot(laneId: task.laneId, comments: model.comments))
                if index < tasks.count - 1 {
                    Rectangle().fill(Palette.lineSoft).frame(height: 1)
                }
            }
        }
        .padding(1)
        // The table takes the page's width, never more: what its columns need beyond that is theirs to wrap (`widths`).
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .background(BoxGround())
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }

    /// With `wrap` (the page is narrower than the words need) a cell's words wrap in their column instead of running past it.
    private func head(_ words: String, wrap: Bool) -> some View {
        Text(words).font(Fonts.sans(Tokens.FontSize.fsXs, weight: 500)).foregroundStyle(Palette.muted)
            .modifier(OneLineOrWrap(wrap: wrap))
            .cssLine(size: Tokens.FontSize.fsXs, multiple: Tokens.LineHeight.lhUi)
            .padding(.horizontal, 16).padding(.vertical, 10)
    }

    private func cell(_ text: Text, wrap: Bool) -> some View {
        text.font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
            .modifier(OneLineOrWrap(wrap: wrap))
            .cssLine(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
            .padding(.horizontal, 16).padding(.vertical, 11)
    }

    /// The state (`td .st`): its mark and word, 7 apart, set on the mark's baseline as CSS does (`TableColumns.stateDrop`).
    private func state(_ task: Cockpit.TaskRow, wrap: Bool) -> some View {
        let drop = TableColumns.stateDrop(markHeight: TableColumns.markHeight(task.state))
        return HStack(spacing: 7) {
            LaneStateMark(state: task.state)
            Text(task.stateWord).cssLine(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
        }
        .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
        .modifier(OneLineOrWrap(wrap: wrap))
        .padding(.top, max(0, drop)).padding(.bottom, max(0, -drop))
        .padding(.horizontal, 16).padding(.vertical, 11)
    }
}

/// A table cell's words on one line, as wide as they are (CSS's `white-space: nowrap`), or, where the page is narrower than
/// that, wrapped in the column they are given.
struct OneLineOrWrap: ViewModifier {
    let wrap: Bool

    func body(content: Content) -> some View {
        if wrap {
            content.fixedSize(horizontal: false, vertical: true)
        } else {
            content.lineLimit(1).fixedSize()
        }
    }
}
