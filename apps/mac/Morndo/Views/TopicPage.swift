import SwiftUI

/// A topic's or a project's page (look round 09, the mock-up's `#v-area`): the hub's `/topics/<id>` view. A topic with a
/// goal is read the way its owner is asked about it (`goalGlance`): the verdict and three numbers, the trajectory, the rows
/// beside what needs the reader, the funnel, the guardrails, then the recovery plan, the details and the history, closed
/// until asked for. A project is the development mock-up's page (`ProjectPage`); a topic without a goal its glance.
struct TopicPage: View {
    let model: AppModel

    var body: some View {
        if let topic = model.topic {
            if let view = topic.view {
                if let goal = view.goal {
                    GoalTopicPage(model: model, topic: topic, view: view, goal: goal)
                } else if view.kind == .project {
                    ProjectPage(model: model, topic: topic, view: view)
                } else {
                    PlainTopicPage(model: model, topic: topic, view: view)
                }
            } else {
                PageColumn(width: DecisionLayout.column, id: "topic.page", label: model.breadcrumb.first) {
                    PageHead(title: model.breadcrumb.first ?? "Topic", intro: topic.failure)
                }
            }
        }
    }
}

/// The goal's overview (`.doc.wide.topic`, 908 points wide, 32 between its parts).
private struct GoalTopicPage: View {
    let model: AppModel
    let topic: TopicModel
    let view: Cockpit.TopicView
    let goal: Cockpit.Goal
    @State private var recoveryOpen = false
    @State private var detailsOpen = false
    @State private var historyOpen = false

    var body: some View {
        let meters = TopicWords.meters(goal, spend: view.spend)
        PageColumn(width: 908, spacing: Tokens.Space.sp7, id: "topic.page", label: view.name) {
            GoalHead(view: view, goal: goal)
            VStack(alignment: .leading, spacing: Tokens.Space.sp2) {
                PageSectionHead(title: goal.trajectory.title, note: goal.insight, noteSize: Tokens.FontSize.fsMd, noteColor: Palette.text2,
                                comments: model.comments, section: CommentAnchors.sectionKey("chart"),
                                noteWords: (CommentAnchors.chartItem(goal), CommentAnchors.chartWords))
                TrajectoryFigure(trajectory: goal.trajectory).padding(.top, Tokens.Space.sp2)
                    .commentSpot(CommentAnchors.itemKey(.chart, CommentAnchors.chartItem(goal).id), model.comments)
            }
            .landmark("topic.chart", label: goal.trajectory.title)
            .commentSpot(CommentAnchors.sectionKey("chart"), model.comments)
            RatioColumns(first: 1.3, second: 1, spacing: Tokens.Space.sp7, stackBelow: 760) {
                DealsSection(model: model, goal: goal)
                NeedsYouBox(model: model, topic: topic, view: view, goal: goal)
            }
            if let funnel = goal.funnel, !funnel.steps.isEmpty { FunnelSection(funnel: funnel, comments: model.comments, zone: model.workspaceZone) }
            if !meters.isEmpty {
                VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                    PageSectionHead(title: "Guardrails", note: TopicWords.guardrailsSub(goal, meters: meters),
                                    comments: model.comments, section: CommentAnchors.sectionKey("guardrails"))
                    AutoFillGrid(minimum: 140, hSpacing: Tokens.Space.sp5, vSpacing: Tokens.Space.sp6) {
                        ForEach(Array(meters.enumerated()), id: \.offset) { _, meter in GuardrailMeter(meter: meter) }
                    }
                }
                .landmark("topic.guardrails", label: "Guardrails")
                .commentSpot(CommentAnchors.sectionKey("guardrails"), model.comments)
            }
            let recovery = TopicWords.recovery(goal)
            Fold(title: recovery.title, note: recovery.note, id: "topic.recovery", open: $recoveryOpen) {
                RecoveryBody(goal: goal)
            }
            Fold(title: "Details", note: TopicWords.details(view), id: "topic.details", open: $detailsOpen) {
                TopicDetails(model: model, view: view, now: topic.hubNow)
            }
            if let history = view.history, history.days.contains(where: { !$0.entries.isEmpty }) {
                Fold(title: "History", note: TopicWords.history(history, now: topic.hubNow), id: "topic.history", open: $historyOpen) {
                    HistoryBody(model: model, history: history)
                }
            }
        }
    }
}

// MARK: - The head

/// The line over the verdict, the verdict with its dot and what it asks, and the three numbers (`.gh`).
private struct GoalHead: View {
    let view: Cockpit.TopicView
    let goal: Cockpit.Goal

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp2) {
            Text(TopicWords.eyebrow(view, goal: goal))
                .font(Fonts.sans(Tokens.FontSize.fsXs, weight: 600)).foregroundStyle(Palette.muted)
                .cssLine(size: Tokens.FontSize.fsXs, multiple: Tokens.LineHeight.lhUi)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("topic.eyebrow")
            HStack(alignment: .center, spacing: 14) {
                Dot(color: StatusColor.color(forState: Self.state(goal.verdict.state)), size: 12)
                Text(goal.verdict.word)
                    .font(Fonts.serif(Tokens.FontSize.fs4xl)).foregroundStyle(Palette.textHi).tracking(-0.8)
                    .cssLine(size: Tokens.FontSize.fs4xl, multiple: 1.1, serif: true)
                    .fixedSize()
                if !goal.verdict.action.isEmpty {
                    Text(goal.verdict.action)
                        .font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600))
                        .foregroundStyle(TopicWords.actionIsUrgent(goal.verdict.state) ? Palette.warn : Palette.text2)
                        .fixedSize()
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel("\(view.name): \(goal.verdict.word), \(goal.verdict.action)")
            .accessibilityIdentifier("topic.verdict")
            HStack(alignment: .top, spacing: Tokens.Space.sp8) {
                ForEach(Array(goal.figures.prefix(3).enumerated()), id: \.offset) { index, figure in
                    let words = TopicWords.figure(figure)
                    HStack(spacing: 0) {
                        if index == 1 {
                            // The forecast's numbers stand apart: a hairline 40 points before the first of them.
                            Rectangle().fill(Palette.line).frame(width: 1).padding(.trailing, Tokens.Space.sp8)
                        }
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(alignment: .firstTextBaseline, spacing: 0) {
                                Text(words.value)
                                    .font(Fonts.serif(Tokens.FontSize.fs6xl, italic: index > 0))
                                    .foregroundStyle(index > 0 ? Palette.text2 : Palette.textHi)
                                    .tracking(-1.92)
                                if let of = words.of {
                                    Text(of).font(Fonts.serif(Tokens.FontSize.fs6xl / 2, italic: index > 0)).foregroundStyle(Palette.muted)
                                }
                            }
                            .cssLine(size: Tokens.FontSize.fs6xl, multiple: 0.9, serif: true)
                            Text(figure.label).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted)
                                .cssLine(size: Tokens.FontSize.fsSm, multiple: Tokens.LineHeight.lhUi)
                        }
                        .fixedSize()
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("topic.figure.\(index)")
                }
            }
            .padding(.top, Tokens.Space.sp4)
        }
        .landmark("topic.head", label: view.name)
    }

    /// The verdict's state as a status colour's name.
    static func state(_ state: Cockpit.HealthState) -> String {
        switch state {
        case .ok: "ok"
        case .warn: "warn"
        case .bad: "bad"
        default: "idle"
        }
    }
}

// MARK: - The trajectory

/// The trajectory's drawing (`trajectory()` in shell.html): a 900 by 170 drawing scaled to the column, its plan as a
/// dashed step line, what happened in the second text colour, the forecast in blue over its range, today's line and dot,
/// the labels at the right end and the dates under it.
struct TrajectoryGeometry: Equatable, Sendable {
    static let width: CGFloat = 900, height: CGFloat = 170, left: CGFloat = 22, right: CGFloat = 120, top: CGFloat = 12, bottom: CGFloat = 24
    let trajectory: Cockpit.Trajectory

    func x(_ day: Int64) -> CGFloat {
        Self.left + CGFloat(day) / CGFloat(max(1, trajectory.days)) * (Self.width - Self.left - Self.right)
    }

    func y(_ value: Int64) -> CGFloat {
        Self.top + (1 - CGFloat(value) / CGFloat(max(1, trajectory.goal))) * (Self.height - Self.top - Self.bottom)
    }

    /// A series as steps: each point holds until the next day it changes.
    static func steps(_ points: [Cockpit.SeriesPoint]) -> [(Int64, Int64)] {
        points.enumerated().flatMap { index, point in
            index == 0 ? [(point.day, point.value)] : [(point.day, points[index - 1].value), (point.day, point.value)]
        }
    }

    func path(_ points: [Cockpit.SeriesPoint]) -> [CGPoint] { Self.steps(points).map { CGPoint(x: x($0.0), y: y($0.1)) } }

    /// The forecast's range: the high steps forward, the low steps back.
    var band: [CGPoint] {
        guard !trajectory.expected.isEmpty else { return [] }
        return path(trajectory.high) + path(trajectory.low).reversed()
    }

    /// The grid's values, from 0 to the goal in the trajectory's steps.
    var gridValues: [Int64] {
        let step = max(1, trajectory.step ?? 1)
        return Array(stride(from: Int64(0), through: trajectory.goal, by: Int(step)))
    }

    static func end(_ points: [Cockpit.SeriesPoint]) -> Int64? { points.last?.value }

    /// Where the forecast's label stands: under the plan's when the two would touch.
    var forecastLabelY: CGFloat? {
        guard let expected = Self.end(trajectory.expected) else { return nil }
        return abs(y(expected) - y(trajectory.goal)) < 18 ? y(trajectory.goal) + 22 : y(expected) + 4
    }

    /// The day under a point of the drawing `width` points wide, or nil outside the days it shows.
    func day(atX x: CGFloat, width: CGFloat) -> Int64? {
        guard width > 0 else { return nil }
        let span = Self.width - Self.left - Self.right
        let day = (((x / (width / Self.width)) - Self.left) / span * CGFloat(trajectory.days)).rounded()
        guard day >= 0, day <= CGFloat(trajectory.days) else { return nil }
        return Int64(day)
    }

    /// A series' value on a day: the last point at or before it.
    static func value(_ points: [Cockpit.SeriesPoint], on day: Int64) -> Int64 {
        points.reduce(points.first?.value ?? 0) { $1.day <= day ? $1.value : $0 }
    }

    /// The tip's lines for a day: its date ("Mon 16 Nov"), the plan, and what happened by then or the forecast with its
    /// range (the mock-up's pointer handler).
    func tip(day: Int64) -> [String] {
        let t = trajectory
        var lines = [Self.date(t.start, plus: day), "Plan \(Self.value(t.plan, on: day))"]
        if day <= t.now {
            lines.append("\(t.key ?? "Signed") \(Self.value(t.actual, on: day))")
        } else if !t.expected.isEmpty {
            lines.append("Forecast \(Self.value(t.expected, on: day)), range \(Self.value(t.low, on: day)) to \(Self.value(t.high, on: day))")
        } else {
            lines.append(t.noForecast ?? "No forecast yet")
        }
        return lines
    }

    /// The date `days` after the trajectory's start: "Mon 16 Nov".
    static func date(_ start: String, plus days: Int64) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        let parts = start.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3, let first = calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2], hour: 12)),
              let date = calendar.date(byAdding: .day, value: Int(days), to: first) else { return start }
        return date.formatted(Date.FormatStyle(locale: Locale(identifier: "en_GB"), calendar: calendar, timeZone: .gmt).weekday(.abbreviated).day().month(.abbreviated))
    }

    /// What the drawing says to someone who cannot see it.
    var summary: String {
        let unit = trajectory.unit ?? "Signed partners"
        let last = trajectory.ticks.last?.label ?? ""
        let forecast = Self.end(trajectory.expected).map { expected in
            "forecast \(expected) by \(last), range \(Self.end(trajectory.low) ?? 0) to \(Self.end(trajectory.high) ?? 0)"
        } ?? (trajectory.noForecast ?? "no forecast yet")
        return "\(unit) against the plan: \(Self.end(trajectory.actual) ?? 0) so far; \(forecast); plan \(trajectory.goal)."
    }
}

/// The drawing and its legend (`figure.traj`): 8 points apart.
private struct TrajectoryFigure: View {
    let trajectory: Cockpit.Trajectory
    /// The day the pointer is over, and the chart's width then (`.tr-x` and `.tr-tip`).
    @State private var pointed: Int64?
    @State private var chartWidth: CGFloat = 0

    var body: some View {
        let geometry = TrajectoryGeometry(trajectory: trajectory)
        VStack(alignment: .leading, spacing: Tokens.Space.sp2) {
            TrajectoryChart(geometry: geometry, pointed: pointed)
                .aspectRatio(TrajectoryGeometry.width / TrajectoryGeometry.height, contentMode: .fit)
                .frame(maxWidth: .infinity)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { chartWidth = $0 }
                .onContinuousHover { phase in
                    switch phase {
                    case .active(let location): pointed = geometry.day(atX: location.x, width: chartWidth)
                    case .ended: pointed = nil
                    }
                }
                .overlay(alignment: .topLeading) {
                    if let day = pointed { TrajectoryTip(lines: geometry.tip(day: day), x: geometry.x(day) * chartWidth / TrajectoryGeometry.width, width: chartWidth) }
                }
                .accessibilityElement()
                .accessibilityLabel(geometry.summary)
                .accessibilityIdentifier("topic.trajectory")
            HStack(spacing: Tokens.Space.sp4) {
                legend(trajectory.key ?? "Signed") { Capsule().fill(Palette.text2).frame(width: 14, height: 2) }
                legend("Plan") { DottedRule().frame(width: 14, height: 2) }
                if !trajectory.expected.isEmpty {
                    legend("Forecast and its range") {
                        Capsule().fill(Palette.best.opacity(0.3))
                            .overlay(alignment: .bottom) { Rectangle().fill(Palette.best).frame(height: 2) }
                            .clipShape(Capsule())
                            .frame(width: 14, height: 8)
                    }
                }
            }
            .font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
            .cssLine(size: Tokens.FontSize.fs2xs, multiple: Tokens.LineHeight.lhUi)
            .accessibilityElement(children: .combine)
        }
    }

    private func legend<Swatch: View>(_ words: String, @ViewBuilder swatch: () -> Swatch) -> some View {
        HStack(spacing: 6) {
            swatch()
            Text(words)
        }
    }
}

/// The plan's swatch: a 2-point dotted border on 14 points as the mock-up's Chromium draws it (measured on its frame at
/// 2x): a 2-point dash, then 3.5-point dashes half a point apart.
private struct DottedRule: View {
    static let dashes: [(CGFloat, CGFloat)] = [(0, 2), (2.5, 6), (6.5, 10), (10.5, 14)]

    var body: some View {
        Canvas { context, size in
            let scale = size.width / 14
            for (start, end) in Self.dashes {
                context.fill(Path(CGRect(x: start * scale, y: 0, width: (end - start) * scale, height: size.height)), with: .color(Palette.muted))
            }
        }
    }
}

/// A day's numbers where the pointer is (`.tr-tip`): the date in bold, the plan, and what happened or the forecast with
/// its range; 12 points right of the day's line, kept inside the chart.
private struct TrajectoryTip: View {
    let lines: [String]
    let x: CGFloat
    let width: CGFloat
    @State private var size: CGSize = .zero

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
                Text(line).font(Fonts.sans(Tokens.FontSize.fsXs, weight: index == 0 ? 600 : 400))
                    .foregroundStyle(index == 0 ? Palette.textHi : Palette.text2)
            }
        }
        .fixedSize()
        .padding(.horizontal, 10).padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(Palette.raised))
        .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).strokeBorder(Palette.rim, lineWidth: 1))
        .shadow(color: .black.opacity(0.5), radius: 28, y: 20)
        .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
        .padding(.leading, max(0, min(x + 12, width - size.width)))
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

private struct TrajectoryChart: View {
    let geometry: TrajectoryGeometry
    /// The day the pointer is over: a line on it from top to bottom (`.tr-x`).
    var pointed: Int64?

    var body: some View {
        Canvas { context, size in
            let scale = size.width / TrajectoryGeometry.width
            let g = geometry, t = g.trajectory
            func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x * scale, y: y * scale) }
            func line(_ points: [CGPoint]) -> Path {
                var path = Path()
                for (index, p) in points.enumerated() {
                    if index == 0 { path.move(to: point(p.x, p.y)) } else { path.addLine(to: point(p.x, p.y)) }
                }
                return path
            }
            /// SVG text stands on its baseline at `y`; `end` sets it to the left of `x`.
            func text(_ words: String, x: CGFloat, y: CGFloat, size fontSize: CGFloat, weight: CGFloat = 400, color: Color, end: Bool = false) {
                let resolved = context.resolve(Text(words).font(Fonts.sans(fontSize * scale, weight: weight)).foregroundStyle(color))
                let measured = resolved.measure(in: CGSize(width: 1000, height: 100))
                let baseline = resolved.firstBaseline(in: measured)
                let origin = CGPoint(x: x * scale - (end ? measured.width : 0), y: y * scale - baseline)
                context.draw(resolved, in: CGRect(origin: origin, size: measured))
            }
            let left = TrajectoryGeometry.left, right = TrajectoryGeometry.width - TrajectoryGeometry.right
            for value in g.gridValues {
                let y = g.y(value)
                context.stroke(line([CGPoint(x: left, y: y), CGPoint(x: right, y: y)]), with: .color(Palette.line), lineWidth: scale)
                text("\(value)", x: left - 8, y: y + 3.5, size: Tokens.FontSize.fs2xs, color: Palette.muted, end: true)
            }
            if !g.band.isEmpty {
                var band = line(g.band)
                band.closeSubpath()
                context.fill(band, with: .color(Palette.best.opacity(0.16)))
            }
            context.stroke(line(g.path(t.plan)), with: .color(Palette.muted),
                           style: StrokeStyle(lineWidth: 1.5 * scale, lineCap: .round, dash: [3 * scale, 4 * scale]))
            context.stroke(line(g.path(t.actual)), with: .color(Palette.text2),
                           style: StrokeStyle(lineWidth: 2 * scale, lineCap: .round, lineJoin: .round))
            if !t.expected.isEmpty {
                context.stroke(line(g.path(t.expected)), with: .color(Palette.best),
                               style: StrokeStyle(lineWidth: 2 * scale, lineCap: .round, lineJoin: .round))
            }
            let nowX = g.x(t.now)
            context.stroke(line([CGPoint(x: nowX, y: TrajectoryGeometry.top), CGPoint(x: nowX, y: TrajectoryGeometry.height - TrajectoryGeometry.bottom)]),
                           with: .color(Palette.edge2), lineWidth: scale)
            if let actual = TrajectoryGeometry.end(t.actual) {
                let center = point(nowX, g.y(actual)), radius = 4 * scale
                let dot = Path(ellipseIn: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
                context.fill(dot, with: .color(Palette.text2))
                context.stroke(dot, with: .color(Palette.bg), lineWidth: 2 * scale)
            }
            let labelX = right + 8
            text("Plan \(t.goal)", x: labelX, y: g.y(t.goal) + 4, size: Tokens.FontSize.fsSm, weight: 600, color: Palette.text)
            if let y = g.forecastLabelY, let expected = TrajectoryGeometry.end(t.expected) {
                text("Forecast \(expected)", x: labelX, y: y, size: Tokens.FontSize.fsSm, weight: 600, color: Palette.text)
                text("range \(TrajectoryGeometry.end(t.low) ?? 0) to \(TrajectoryGeometry.end(t.high) ?? 0)", x: labelX, y: y + 14,
                     size: Tokens.FontSize.fs2xs, color: Palette.muted)
            } else {
                text(t.noForecast ?? "No forecast yet", x: labelX, y: g.y(t.goal) + 22, size: Tokens.FontSize.fs2xs, color: Palette.muted)
            }
            for tick in t.ticks {
                text(tick.label, x: g.x(tick.day), y: TrajectoryGeometry.height - 6, size: Tokens.FontSize.fs2xs, color: Palette.muted)
            }
            if let day = pointed {
                let x = g.x(day)
                context.stroke(line([CGPoint(x: x, y: TrajectoryGeometry.top), CGPoint(x: x, y: TrajectoryGeometry.height - TrajectoryGeometry.bottom)]),
                               with: .color(Palette.muted), lineWidth: scale)
            }
        }
    }
}

// MARK: - Rows and what needs you

extension ProposedViewSize {
    /// The width offered, when it is a number: a stack asking for an ideal size offers none, or an endless one.
    var finiteWidth: CGFloat? { width.flatMap { $0.isFinite ? $0 : nil } }
}

/// Two columns in shares of the width (`.g2`: 1.3 to 1, 32 apart), their tops aligned. Narrower than `stackBelow` they
/// stack, each as wide as the page, so a name or a button never has to break inside a word.
struct RatioColumns: Layout {
    var first: CGFloat
    var second: CGFloat
    var spacing: CGFloat
    var stackBelow: CGFloat = 0

    private func stacked(_ total: CGFloat) -> Bool { total < stackBelow }

    private func widths(_ total: CGFloat) -> (CGFloat, CGFloat) {
        if stacked(total) { return (total, total) }
        let room = max(0, total - spacing)
        return (room * first / (first + second), room * second / (first + second))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard subviews.count == 2 else { return .zero }
        let total = proposal.finiteWidth ?? 908
        let (a, b) = widths(total)
        let heights = [subviews[0].sizeThatFits(ProposedViewSize(width: a, height: nil)).height,
                       subviews[1].sizeThatFits(ProposedViewSize(width: b, height: nil)).height]
        return CGSize(width: total, height: stacked(total) ? heights[0] + spacing + heights[1] : heights.max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard subviews.count == 2 else { return }
        let (a, b) = widths(bounds.width)
        subviews[0].place(at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(width: a, height: nil))
        if stacked(bounds.width) {
            let top = subviews[0].sizeThatFits(ProposedViewSize(width: a, height: nil)).height + spacing
            subviews[1].place(at: CGPoint(x: bounds.minX, y: bounds.minY + top), anchor: .topLeading, proposal: ProposedViewSize(width: b, height: nil))
        } else {
            subviews[1].place(at: CGPoint(x: bounds.minX + a + spacing, y: bounds.minY), anchor: .topLeading, proposal: ProposedViewSize(width: b, height: nil))
        }
    }
}

/// A grid of equal columns as wide as fit at a minimum (`repeat(auto-fill, minmax(140px, 1fr))`); with `fit`, the columns
/// no item fills fold away and the items share the width (`auto-fit`).
struct AutoFillGrid: Layout {
    var minimum: CGFloat
    var hSpacing: CGFloat
    var vSpacing: CGFloat
    var fit = false
    /// Each item is offered its row's height, so the boxes in a row end together (a grid's rows stretch their items).
    var stretch = false

    private func columns(_ width: CGFloat, items: Int) -> Int {
        let room = max(1, Int((width + hSpacing) / (minimum + hSpacing)))
        return fit ? max(1, min(room, items)) : room
    }

    private func rows(_ width: CGFloat, _ subviews: Subviews) -> (column: CGFloat, heights: [CGFloat], count: Int) {
        let count = columns(width, items: subviews.count)
        let column = (width - CGFloat(count - 1) * hSpacing) / CGFloat(count)
        let heights = stride(from: 0, to: subviews.count, by: count).map { start in
            subviews[start..<min(start + count, subviews.count)].map { $0.sizeThatFits(ProposedViewSize(width: column, height: nil)).height }.max() ?? 0
        }
        return (column, heights, count)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.finiteWidth ?? 908
        let (_, heights, _) = rows(width, subviews)
        return CGSize(width: width, height: heights.reduce(0, +) + CGFloat(max(0, heights.count - 1)) * vSpacing)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let (column, heights, count) = rows(bounds.width, subviews)
        var y = bounds.minY
        for (row, height) in heights.enumerated() {
            for index in (row * count)..<min(row * count + count, subviews.count) {
                let x = bounds.minX + CGFloat(index - row * count) * (column + hSpacing)
                subviews[index].place(at: CGPoint(x: x, y: y), anchor: .topLeading, proposal: ProposedViewSize(width: column, height: stretch ? height : nil))
            }
            y += height + vSpacing
        }
    }
}

/// The rows the result comes from (`.dl`): a deal, a sequence, a channel or a page each, with its next step, its track
/// of milestones (or its value) and its forecast in a word; each opens its lane.
private struct DealsSection: View {
    let model: AppModel
    let goal: Cockpit.Goal

    var body: some View {
        let heading = TopicWords.rowsHeading(goal)
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            PageSectionHead(title: heading.title, note: heading.sub, comments: model.comments, section: CommentAnchors.sectionKey("deals"))
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(goal.deals.enumerated()), id: \.offset) { index, deal in
                    if index > 0 { Rectangle().fill(Palette.line).frame(height: 1) }
                    Button { model.navigate(to: Page(target: deal.target)) } label: {
                        DealRow(goal: goal, deal: deal,
                                countRoom: model.comments.messageCount(for: CommentAnchors.itemKey(.deal, deal.name)))
                    }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("topic.deal.\(index)")
                        .commentSpot(CommentAnchors.itemKey(.deal, deal.name), model.comments)
                }
            }
        }
        .landmark("topic.deals", label: heading.title)
        .commentSpot(CommentAnchors.sectionKey("deals"), model.comments)
    }
}

private struct DealRow: View {
    let goal: Cockpit.Goal
    let deal: Cockpit.Deal
    /// How many messages the deal's open thread has: its count stands in the row's end, which then keeps the room.
    var countRoom = 0

    var body: some View {
        HoverReader { hovering in
            DealColumns {
                Text(deal.name).font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600)).foregroundStyle(Palette.textHi)
                    .underline(hovering, color: Palette.textHi)
                    .cssLine(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
                    .fixedSize(horizontal: false, vertical: true)
                Text(deal.short).font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.text2)
                    .cssLine(size: Tokens.FontSize.fsMd, multiple: Tokens.LineHeight.lhUi)
                    .fixedSize(horizontal: false, vertical: true)
                if let track = TopicWords.milestones(goal, deal: deal) {
                    MilestoneDots(track: track, names: goal.milestones)
                } else {
                    Text(deal.value.map(MeasuredWords.text) ?? "").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted).fixedSize()
                }
                ConfidencePill(confidence: TopicWords.confidence(deal))
            }
            .padding(.vertical, 8)
            .padding(.trailing, countRoom > 0 ? CommentPin.rowRoom(countRoom) : 0)
            .frame(minHeight: 48)
            .contentShape(Rectangle())
        }
        .accessibilityElement(children: .combine)
    }
}

/// The row's four columns (`grid-template-columns: minmax(0,1.1fr) minmax(0,1fr) auto 84px`, 16 apart), centred.
private struct DealColumns: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let total = proposal.finiteWidth ?? 495
        let widths = columns(total, subviews)
        let height = zip(subviews, widths).map { $0.sizeThatFits(ProposedViewSize(width: $1, height: nil)).height }.max() ?? 0
        return CGSize(width: total, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let widths = columns(bounds.width, subviews)
        var x = bounds.minX
        for (index, (subview, width)) in zip(subviews, widths).enumerated() {
            let size = subview.sizeThatFits(ProposedViewSize(width: width, height: nil))
            // The forecast word stands at the column's end (`justify-self: end`).
            let left = index == 3 ? x + width - size.width : x
            subview.place(at: CGPoint(x: left, y: bounds.midY), anchor: .leading, proposal: ProposedViewSize(width: width, height: nil))
            x += width + 16
        }
    }

    private func columns(_ total: CGFloat, _ subviews: Subviews) -> [CGFloat] {
        guard subviews.count == 4 else { return subviews.map { _ in total / CGFloat(max(1, subviews.count)) } }
        let track = subviews[2].sizeThatFits(.unspecified).width
        let room = max(0, total - track - 84 - 3 * 16)
        return [room * 1.1 / 2.1, room / 2.1, track, 84]
    }
}

/// A row's milestones (`.ms.dots`): 8-point rings 9 apart, joined; those done filled, the one it is at ringed in light.
private struct MilestoneDots: View {
    let track: [TopicWords.Milestone]
    let names: [String]

    var body: some View {
        HStack(spacing: 0) {
            ForEach(Array(track.enumerated()), id: \.offset) { index, mark in
                if index > 0 { MilestoneLink(after: track[index - 1]) }
                MilestoneDot(mark: mark)
            }
        }
        .fixedSize()
        .accessibilityElement()
        .accessibilityLabel(label)
    }

    private var label: String {
        zip(names, track).map { name, mark -> String in
            switch mark {
            case .done: name + ": done"
            case .now: name + ": now"
            case .later: name
            }
        }.joined(separator: ", ")
    }
}

/// The line that joins two milestones: in the second text colour after one that is done.
private struct MilestoneLink: View {
    let after: TopicWords.Milestone

    var body: some View {
        Rectangle().fill(after == .done ? Palette.text2 : Palette.edge).frame(width: 9, height: 1.5)
    }
}

private struct MilestoneDot: View {
    let mark: TopicWords.Milestone

    private var ring: Color {
        switch mark {
        case .done: Palette.text2
        case .now: Palette.textHi
        case .later: Palette.edge2
        }
    }

    var body: some View {
        Circle()
            .fill(mark == .done ? Palette.text2 : Color.clear)
            .overlay(Circle().strokeBorder(ring, lineWidth: 1.5))
            .frame(width: 8, height: 8)
            .background {
                if mark == .now { Circle().fill(Palette.text.opacity(0.18)).frame(width: 14, height: 14) }
            }
    }
}

/// The forecast in a word (`.cf`): Likely in ink, Possible ringed, Early quiet, other words plain.
private struct ConfidencePill: View {
    let confidence: (word: String, kind: TopicWords.Confidence)?

    var body: some View {
        if let confidence {
            let plain = confidence.kind == .words
            Text(confidence.word)
                .font(Fonts.sans(Tokens.FontSize.fsXs, weight: plain ? 500 : 600))
                .foregroundStyle(color(confidence.kind))
                .lineLimit(1).fixedSize()
                .padding(.horizontal, plain ? 0 : 9)
                .frame(height: 22)
                .background {
                    switch confidence.kind {
                    case .likely: Capsule().fill(Palette.ink)
                    case .possible: Capsule().strokeBorder(Palette.edge2, lineWidth: 1)
                    default: EmptyView()
                    }
                }
        } else {
            Color.clear.frame(width: 0, height: 22)
        }
    }

    private func color(_ kind: TopicWords.Confidence) -> Color {
        switch kind {
        case .likely: Palette.inkFg
        case .possible: Palette.text
        case .early: Palette.muted
        case .done, .words: Palette.text2
        }
    }
}

/// What needs the reader (`.box.ny`): the one decision in a row with its buttons, then the team's blockers, two at most.
private struct NeedsYouBox: View {
    let model: AppModel
    let topic: TopicModel
    let view: Cockpit.TopicView
    let goal: Cockpit.Goal

    var body: some View {
        let section = CommentAnchors.sectionKey("needs")
        VStack(alignment: .leading, spacing: Tokens.Space.sp4) {
            CommentHeadRow(section: section, comments: model.comments) {
                Text("Needs you").font(Fonts.serif(Tokens.FontSize.fsXl, italic: true)).foregroundStyle(Palette.text)
                    .cssLine(size: Tokens.FontSize.fsXl, multiple: 1.1, serif: true)
                    .accessibilityAddTraits(.isHeader)
                CommentCountSlot(section: section, comments: model.comments)
            }
            .commentHead(section)
            decision
            PageFailure(words: topic.actionFailure, id: "topic.failure") { topic.dismissFailure() }
            blockers
        }
        .padding(Tokens.Space.sp5 + 1)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(BoxGround())
        .landmark("topic.needs", label: "Needs you")
        .commentSpot(CommentAnchors.sectionKey("needs"), model.comments)
    }

    private var focusState: Cockpit.LaneState? {
        view.lanes.first { $0.id == view.focusLaneId }?.state
    }

    /// The decision's buttons, each with its whole label: they stand in a row, or one under the other where the box is too
    /// narrow for the row.
    @ViewBuilder private func offers(_ decision: Cockpit.GoalDecision) -> some View {
        switch TopicWords.offer(decision) {
        case .undo(let id):
            // Approved: Undo takes it back (the mock-up's `data-undo-id`).
            Button { Task { await topic.undo(id) } } label: { Text("Undo").lineLimit(1).fixedSize() }
                .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                .disabled(topic.acting)
                .accessibilityIdentifier("topic.decision.undo")
        case .approve(let id, let label):
            Button { Task { await topic.approve(id) } } label: {
                HStack(spacing: 7) {
                    IconView(name: "check", size: 13)
                    Text(label).lineLimit(1).fixedSize()
                }
            }
            .buttonStyle(PillButtonStyle(kind: .ink, small: true))
            .disabled(topic.acting)
            .accessibilityIdentifier("topic.decision.approve")
        case .nothing:
            if let id = decision.decisionId, case .approve = TopicWords.offer(decision) {
                Button("Open") { model.navigate(to: .decision(id)) }
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
            }
        }
        if let lane = decision.laneId {
            Button { model.navigate(to: .lane(lane)) } label: { Text(decision.why ?? "Why").lineLimit(1).fixedSize() }
                .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                .accessibilityIdentifier("topic.decision.why")
        }
    
    }

    @ViewBuilder private var decision: some View {
        if let decision = goal.decision {
            let settled = TopicWords.settled(decision)
            HStack(alignment: .top, spacing: Tokens.Space.sp3) {
                Group {
                    if settled {
                        IconView(name: "check", size: 16).foregroundStyle(Palette.ok).padding(.top, 2)
                    } else if focusState == .bad {
                        IconView(name: "flame", size: 16).foregroundStyle(Palette.bad).padding(.top, 2)
                    } else {
                        Dot(color: Palette.warn).padding(.top, 7)
                    }
                }
                .frame(width: 14, alignment: .leading)
                VStack(alignment: .leading, spacing: 0) {
                    Text(decision.title).font(Fonts.sans(Tokens.FontSize.fsLg, weight: 600)).foregroundStyle(Palette.textHi)
                        .cssLine(size: Tokens.FontSize.fsLg, multiple: Tokens.LineHeight.lhUi)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("topic.decision")
                    Text(decision.detail).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted)
                        .cssLine(size: Tokens.FontSize.fsSm, multiple: Tokens.FontSize.fsUi * Tokens.LineHeight.lhUi / Tokens.FontSize.fsSm)
                        .fixedSize(horizontal: false, vertical: true)
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: Tokens.Space.sp2) { offers(decision) }
                        VStack(alignment: .leading, spacing: Tokens.Space.sp2) { offers(decision) }
                    }
                    .padding(.top, Tokens.Space.sp2)
                }
            }
        } else {
            HStack(alignment: .top, spacing: Tokens.Space.sp3) {
                IconView(name: "check", size: 16).foregroundStyle(Palette.ok).padding(.top, 2).frame(width: 14, alignment: .leading)
                VStack(alignment: .leading, spacing: 0) {
                    Text(goal.calm ?? "Nothing needs you").font(Fonts.sans(Tokens.FontSize.fsLg, weight: 600)).foregroundStyle(Palette.textHi)
                        .cssLine(size: Tokens.FontSize.fsLg, multiple: Tokens.LineHeight.lhUi)
                    if let sub = goal.calmSub, !sub.isEmpty {
                        Text(sub).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted)
                            .cssLine(size: Tokens.FontSize.fsSm, multiple: Tokens.FontSize.fsUi * Tokens.LineHeight.lhUi / Tokens.FontSize.fsSm)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
        }
    }

    private var blockers: some View {
        let (shown, more) = TopicWords.blockers(goal)
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: Tokens.Space.sp2) {
                Text("Team blockers").font(Fonts.sans(Tokens.FontSize.fsSm, weight: 600)).foregroundStyle(Palette.text2)
                Text("\(goal.blockers.count)").font(Fonts.sans(Tokens.FontSize.fs2xs, weight: 600)).foregroundStyle(Palette.text2)
                    .padding(.horizontal, 6).frame(minWidth: 20, minHeight: 20)
                    .background(Capsule().fill(Palette.fill))
            }
            .frame(minHeight: 20)
            if shown.isEmpty {
                Text("None. Everything else is on schedule.").font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted)
            }
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(shown.enumerated()), id: \.offset) { index, blocker in
                    Button { model.navigate(to: Page(target: blocker.target)) } label: { BlockerLine(blocker: blocker) }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("topic.blocker.\(index)")
                }
            }
            if more > 0, let next = goal.blockers.dropFirst(2).first {
                Button("+\(more) more") { model.navigate(to: Page(target: next.target)) }
                    .buttonStyle(QuietLinkStyle())
                    .accessibilityIdentifier("topic.blockers.more")
            }
        }
        .padding(.top, Tokens.Space.sp4)
        .overlay(alignment: .top) { Rectangle().fill(Palette.line).frame(height: 1) }
    }
}

/// A blocker: who in bold, what stops them after it, on one line when both fit, else the words on their own line.
private struct BlockerLine: View {
    let blocker: Cockpit.Blocker

    var body: some View {
        HoverReader { hovering in
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: Tokens.Space.sp2) { who; short(hovering).fixedSize() }
                VStack(alignment: .leading, spacing: 0) { who; short(hovering).fixedSize(horizontal: false, vertical: true) }
            }
            .font(Fonts.sans(Tokens.FontSize.fsMd))
            .padding(.vertical, 3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .accessibilityElement(children: .combine)
    }

    private var who: some View {
        Text(blocker.who).font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600)).foregroundStyle(Palette.textHi).fixedSize()
            .cssLine(size: Tokens.FontSize.fsMd, multiple: Tokens.LineHeight.lhUi)
    }

    private func short(_ hovering: Bool) -> some View {
        Text(blocker.short).foregroundStyle(hovering ? Palette.text : Palette.text2)
            .cssLine(size: Tokens.FontSize.fsMd, multiple: Tokens.LineHeight.lhUi)
    }
}

/// A quiet link: 12.5 points in the quiet grey, the text colour when pointed at (`.ny-more`).
struct QuietLinkStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        HoverReader { hovering in
            configuration.label
                .font(Fonts.sans(Tokens.FontSize.fsSm))
                .foregroundStyle(hovering ? Palette.text : Palette.muted)
                .cssLine(size: Tokens.FontSize.fsSm, multiple: Tokens.LineHeight.lhUi)
                .contentShape(Rectangle())
        }
    }
}

// MARK: - Funnel and guardrails

/// The funnel in one strip (`.fn`): each step's bar a share of the first, its count and this week's change, what it
/// counts, and its rate against the plan.
private struct FunnelSection: View {
    let funnel: Cockpit.Funnel
    let comments: CommentModel
    let zone: TimeZone

    var body: some View {
        let shares = TopicWords.funnelShares(funnel.steps)
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            PageSectionHead(title: funnel.title, note: TopicWords.funnelSince(funnel), comments: comments, section: CommentAnchors.sectionKey("funnel"))
            HStack(alignment: .top, spacing: Tokens.Space.sp3) {
                ForEach(Array(funnel.steps.enumerated()), id: \.offset) { index, step in
                    let warn = step.state == .warn
                    VStack(alignment: .leading, spacing: 3) {
                        Canvas { context, size in
                            let width = size.width * shares[index]
                            context.fill(Path(roundedRect: CGRect(x: 0, y: 0, width: width, height: size.height), cornerRadius: min(width, size.height) / 2),
                                         with: .color(warn ? Palette.warn : Palette.edge2))
                        }
                        .frame(height: 6)
                        .padding(.bottom, 6)
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text("\(step.count)").font(Fonts.serif(Tokens.FontSize.fs2xl)).foregroundStyle(Palette.textHi)
                            if let change = TopicWords.change(step) {
                                Text(change).font(Fonts.sans(Tokens.FontSize.fsXs, weight: 600)).foregroundStyle(Palette.ok)
                            }
                        }
                        .cssLine(size: Tokens.FontSize.fs2xl, multiple: 1, serif: true)
                        Text(step.what).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                            .cssLine(size: Tokens.FontSize.fsSm, multiple: Tokens.LineHeight.lhUi)
                            .fixedSize(horizontal: false, vertical: true)
                        if let rate = TopicWords.rate(step, zone: zone) {
                            HStack(spacing: 5) {
                                if warn { Dot(color: Palette.warn) }
                                Text(rate)
                            }
                            .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(warn ? Palette.warn : Palette.muted)
                            .cssLine(size: Tokens.FontSize.fsXs, multiple: Tokens.LineHeight.lhUi)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityElement(children: .combine)
                }
            }
        }
        .landmark("topic.funnel", label: funnel.title)
        .commentSpot(CommentAnchors.sectionKey("funnel"), comments)
    }
}

/// A guardrail (`.gt`): what it guards, its reading, the meter against its limit (or Held), and the limit in words.
private struct GuardrailMeter: View {
    let meter: TopicWords.Meter

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(meter.what).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                .cssLine(size: Tokens.FontSize.fsSm, multiple: Tokens.LineHeight.lhUi)
            Text(meter.value).font(Fonts.serif(Tokens.FontSize.fs2xl)).foregroundStyle(meter.over ? Palette.warn : Palette.textHi)
                .cssLine(size: Tokens.FontSize.fs2xl, multiple: 1, serif: true)
                .lineLimit(1).minimumScaleFactor(0.8)
            if meter.ratio != nil {
                // The track is 6 high with 6 above it and 2 under it (`.gt-bar{margin:6px 0 2px}`); the limit's mark stands
                // 4 over it above and below.
                Canvas { context, size in
                    let track = CGRect(x: 0, y: 4, width: size.width, height: 6)
                    context.fill(Path(roundedRect: track, cornerRadius: 3), with: .color(Palette.fill))
                    let fill = CGRect(x: 0, y: track.minY, width: size.width * meter.fill, height: 6)
                    context.fill(Path(roundedRect: fill, cornerRadius: 3), with: .color(meter.over ? Palette.warn : Palette.text2))
                    let mark = CGRect(x: size.width * meter.mark - 1, y: 0, width: 2, height: 14)
                    context.fill(Path(roundedRect: mark, cornerRadius: 1), with: .color(Palette.textHi))
                }
                .frame(height: 14)
                .padding(.top, 2).padding(.bottom, -2)
            } else {
                HStack(spacing: 6) {
                    if meter.over { Dot(color: Palette.warn) } else { IconView(name: "check", size: 13).foregroundStyle(Palette.ok) }
                    Text(meter.over ? "Breached" : "Held").font(Fonts.sans(Tokens.FontSize.fsSm, weight: 600)).foregroundStyle(Palette.text2)
                        .cssLine(size: Tokens.FontSize.fsSm, multiple: Tokens.LineHeight.lhUi)
                }
                .frame(minHeight: 14)
            }
            Text(meter.limit).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(meter.over ? Palette.warn : Palette.muted)
                .cssLine(size: Tokens.FontSize.fsXs, multiple: Tokens.LineHeight.lhUi)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

// MARK: - The folds

/// The recovery plan: what has to happen to reach the goal, and what each row's forecast rests on.
private struct RecoveryBody: View {
    let goal: Cockpit.Goal

    var body: some View {
        VStack(alignment: .leading, spacing: 28) {
            if let gap = goal.gap {
                VStack(alignment: .leading, spacing: 6) {
                    Text(gap.says).font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600)).foregroundStyle(Palette.textHi)
                    ForEach(Array(gap.steps.enumerated()), id: \.offset) { index, step in
                        HStack(alignment: .firstTextBaseline, spacing: 0) {
                            Text(String(format: "%02d", index + 1)).font(Fonts.mono(Tokens.FontSize.fsXs)).foregroundStyle(Palette.faint)
                                .frame(width: 24, alignment: .leading)
                            Text(step).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.prose)
                .lineSpacing(Fonts.lineSpacing(size: Tokens.FontSize.fsMd, multiple: Tokens.LineHeight.lhBody))
            }
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                PageSectionHead(title: "What each forecast rests on", standalone: true)
                ForEach(Array(goal.deals.enumerated()), id: \.offset) { _, deal in
                    EvidenceRow(name: deal.name, words: "\(deal.stage). \(deal.evidence)" + (deal.next.map { " Next: \($0)" } ?? ""))
                }
                if let outside = goal.outside { Text(outside).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted) }
            }
            if !goal.ladder.isEmpty {
                VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                    PageSectionHead(title: "How a forecast is set", standalone: true)
                    ForEach(Array(goal.ladder.enumerated()), id: \.offset) { _, rung in EvidenceRow(name: rung.word, words: rung.fact) }
                    if let calibration = goal.calibration { Text(calibration).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted) }
                }
            }
        }
    }
}

/// A row of evidence (`.evl li`): the name in bold in its own column, then what it rests on.
private struct EvidenceRow: View {
    let name: String
    let words: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: Tokens.Space.sp4) {
            Text(name).font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600)).foregroundStyle(Palette.textHi).frame(width: 200, alignment: .leading)
            Text(words).foregroundStyle(Palette.prose).fixedSize(horizontal: false, vertical: true)
        }
        .font(Fonts.sans(Tokens.FontSize.fsMd))
        .lineSpacing(Fonts.lineSpacing(size: Tokens.FontSize.fsMd, multiple: Tokens.LineHeight.lhBody))
    }
}

/// The details: who asked and who owns it, what the topic is, its lanes and who works on it.
struct TopicDetails: View {
    let model: AppModel
    let view: Cockpit.TopicView
    let now: Date

    var body: some View {
        VStack(alignment: .leading, spacing: 28) {
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                if let parts = view.meta?.parts, !parts.isEmpty {
                    Text(parts.joined(separator: " \u{B7} ")).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                }
                if !view.intro.isEmpty { Prose(text: view.intro).frame(maxWidth: Tokens.Size.wRead, alignment: .leading) }
            }
            if !view.lanes.isEmpty {
                let open = view.lanes.filter { $0.state != .done }.count, done = view.lanes.count - open
                VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                    PageSectionHead(title: "Lanes", note: (open > 0 ? "\(open) open" : "None open") + (done > 0 ? " \u{B7} \(done) done" : ""))
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(view.lanes, id: \.id) { lane in
                            HStack(spacing: 11) {
                                LaneStateMark(state: lane.state)
                                    .frame(width: 28, height: 28)
                                    .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(Palette.fill))
                                RowText(title: lane.title, line: TopicWords.laneLine(lane, now: now))
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                Text(lane.stateWord).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.text2).fixedSize()
                                Button("Open") { model.navigate(to: .lane(lane.id)) }
                                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                                    .accessibilityIdentifier("topic.lane.\(lane.id).open")
                            }
                            .padding(.horizontal, 15)
                            .frame(minHeight: 52)
                            .laneCloseMenu(model, id: lane.id, title: lane.title, state: lane.state)
                        }
                    }
                    .padding(.vertical, 5)
                    .background(BoxGround())
                }
            }
            if !view.crew.isEmpty {
                VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                    PageSectionHead(title: view.crew.contains { $0.kind == .person } ? "People and agents" : "Agents", standalone: true)
                    AutoFillGrid(minimum: 200, hSpacing: 10, vSpacing: 10, fit: true) {
                        ForEach(view.crew, id: \.id) { actor in ActorCard(actor: actor) }
                    }
                }
            }
        }
    }
}

/// Someone on a topic, as a card (`.box.agent`): who, their state, what they do now, and their skill and engine (or a
/// person's role).
struct ActorCard: View {
    let actor: Cockpit.Actor

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 9) {
                ConversationAvatar(author: actor.kind == .person ? .person(actor.name) : .agent(actor.name), size: 26)
                Text(actor.name).font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600)).foregroundStyle(Palette.text).lineLimit(1)
                Spacer(minLength: 6)
                if let word = actor.word {
                    HStack(spacing: 6) {
                        if let state = actor.state { LaneStateMark(state: state) }
                        Text(word).lineLimit(1)
                    }
                    .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.text2)
                }
            }
            if let text = actor.text {
                Text(text).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
                    .cssLine(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
                    .fixedSize(horizontal: false, vertical: true)
            }
            footer
        }
        // `.agent{padding:14px 16px}` inside the box's 1-point border.
        .padding(.horizontal, 17).padding(.vertical, 15)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(BoxGround())
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("topic.who.\(actor.id)")
    }

    @ViewBuilder private var footer: some View {
        if actor.kind == .person {
            if let role = actor.role {
                Text(role).font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
                    .cssLine(size: Tokens.FontSize.fs2xs, multiple: Tokens.LineHeight.lhUi)
            }
        } else if actor.skill != nil || actor.engine != nil {
            HStack(spacing: 6) {
                if let skill = actor.skill { Text(skill).font(Fonts.mono(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.text2) }
                if actor.skill != nil, actor.engine != nil { Text("\u{B7}").foregroundStyle(Palette.muted) }
                if let engine = actor.engine { Text(engine).foregroundStyle(Palette.muted) }
            }
            .font(Fonts.sans(Tokens.FontSize.fs2xs))
            .cssLine(size: Tokens.FontSize.fs2xs, multiple: Tokens.LineHeight.lhUi)
        }
    }
}

/// The history: who did what and when, newest first, by day; each line opens the lane it happened in.
struct HistoryBody: View {
    let model: AppModel
    let history: Cockpit.HistoryPage

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(history.days.enumerated()), id: \.offset) { _, day in
                let events = day.entries.compactMap { entry -> Cockpit.HistoryEntryEvent? in
                    if case .event(let event) = entry { return event } else { return nil }
                }
                if !events.isEmpty {
                    HStack(spacing: 10) {
                        Text(day.label).font(Fonts.sans(Tokens.FontSize.fsXs, weight: 600)).foregroundStyle(Palette.muted).fixedSize()
                        Rectangle().fill(Palette.line).frame(height: 1)
                    }
                    .padding(.top, 14).padding(.bottom, 4)
                    ForEach(events, id: \.id) { event in
                        HStack(spacing: 11) {
                            Text(Clock.hourMinute(event.at) ?? "").font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                                .monospacedDigit().frame(width: 44, alignment: .leading)
                            ConversationAvatar(author: event.actor.kind == .person ? .person(event.actor.name) : .agent(event.actor.name), size: 20)
                            Text("\(Text(event.actor.name).font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600)).foregroundStyle(Palette.text)) \(event.text)")
                                .font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.text2)
                                .strikethrough(event.undone)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            if let lane = event.laneId {
                                Button("Open") { model.navigate(to: .lane(lane)) }
                                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                            }
                        }
                        .frame(minHeight: 36)
                        .accessibilityElement(children: .combine)
                    }
                }
            }
            if !history.since.isEmpty {
                Text(history.since).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted).padding(.top, 12)
            }
        }
    }
}

// MARK: - A topic without a goal

/// A topic without a goal (`drawTopic`'s glance): its head, its numbers with its health, what waits for the reader, the
/// line that says there is no goal, then the details.
private struct PlainTopicPage: View {
    let model: AppModel
    let topic: TopicModel
    let view: Cockpit.TopicView
    @State private var detailsOpen = false
    @State private var historyOpen = false

    var body: some View {
        PageColumn(width: 908, spacing: 22, id: "topic.page", label: view.name) {
            VStack(alignment: .leading, spacing: 6) {
                if let parts = view.meta?.parts, !parts.isEmpty {
                    Text(parts.joined(separator: " \u{B7} ")).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                }
                PageTitle(text: view.name).accessibilityIdentifier("topic.title")
            }
            HStack(alignment: .bottom, spacing: 44) {
                ForEach(Array(view.facts.prefix(3).enumerated()), id: \.offset) { _, fact in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(MeasuredWords.text(fact.value)).font(Fonts.serif(Tokens.FontSize.fs4xl)).foregroundStyle(Palette.text)
                            .cssLine(size: Tokens.FontSize.fs4xl, multiple: 1, serif: true)
                        Text(fact.label).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                    }
                }
                Spacer(minLength: 0)
                if let health = view.health {
                    HStack(spacing: 7) {
                        Dot(color: StatusColor.color(forState: GoalHead.state(health.state)))
                        Text(health.word).font(Fonts.sans(Tokens.FontSize.fsSm, weight: 600))
                        if let when = TopicWords.when(view.when) {
                            Text(when).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                        }
                    }
                    .padding(.horizontal, 12).frame(height: 28)
                    .background(Capsule().fill(Palette.fill))
                }
            }
            .padding(.horizontal, 22).padding(.top, 20).padding(.bottom, 18)
            .background(BoxGround())
            if let noGoal = view.noGoal {
                HStack(spacing: 14) {
                    Circle().strokeBorder(Palette.muted, lineWidth: 1.5).frame(width: 7, height: 7)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("No goal set").font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600))
                        Text(noGoal).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2).fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.leading, 22)
            }
            Fold(title: "Details", note: TopicWords.details(view), id: "topic.details", open: $detailsOpen) {
                TopicDetails(model: model, view: view, now: topic.hubNow)
            }
            if let history = view.history, history.days.contains(where: { !$0.entries.isEmpty }) {
                Fold(title: "History", note: TopicWords.history(history, now: topic.hubNow), id: "topic.history", open: $historyOpen) {
                    HistoryBody(model: model, history: history)
                }
            }
        }
    }
}
