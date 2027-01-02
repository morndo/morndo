import Charts
import SwiftUI

/// The hub's queue, with each open Ask in its own group and its original card style.
struct DecidePage: View {
    static let taskConsequenceLineLimit = 2

    let model: AppModel
    @AccessibilityFocusState private var focused: Cockpit.DecisionId?

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp7) {
            if let failure = model.queue.failure, model.queue.view == nil {
                Prose(text: failure)
            }
            BriefCard(first: true, title: title, sub: summary, subId: "decide.summary", icon: "decide", number: "\(model.queue.openCount)") {
                VStack(alignment: .leading, spacing: Tokens.Space.sp6) {
                    if model.queue.view != nil, model.queue.items.isEmpty {
                        Text("Nothing waits for you.").style(Styles.prose)
                    }
                    ForEach(model.queue.groups) { group in
                        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                            if model.queue.showsGroupHeadings {
                                Text("\(group.kind.title) · \(group.count)")
                                    .style(Styles.cardTitle)
                                    .accessibilityAddTraits(.isHeader)
                            }
                            VStack(alignment: .leading, spacing: 0) {
                                ForEach(Array(group.items.enumerated()), id: \.element.id) { index, item in
                                    DecideItem(model: model, item: item, card: model.brief.view?.decisions.first { $0.id == item.id })
                                        .accessibilityFocused($focused, equals: item.id)
                                        .padding(.top, index == 0 ? 0 : Tokens.Space.sp6)
                                        .padding(.bottom, index == group.count - 1 ? 0 : Tokens.Space.sp6)
                                }
                            }
                        }
                        .landmark("decide.group.\(group.kind.rawValue)", label: "\(group.kind.title), \(group.count)")
                    }
                }
            }
        }
        .frame(maxWidth: 940, alignment: .leading)
        .padding(.horizontal, 36)
        .padding(.top, Tokens.Space.sp8)
        .padding(.bottom, Tokens.Space.sp7)
        .frame(maxWidth: .infinity)
        .landmark("decide.page", label: "Decide")
        .modifier(LaterRefresh(at: model.queue.laterRefreshAt(in: model.workspaceZone), model: model, page: .decide))
        .task(id: model.queue.nextFocus) {
            guard let next = model.queue.nextFocus else { return }
            focused = next
            model.queue.nextFocus = nil
        }
    }

    private var title: String {
        let groups = model.queue.groups
        if groups.count == 1, let group = groups.first, group.kind != .decisions { return group.kind.title }
        return "Yours to decide"
    }

    /// "4 open · about 10 minutes" (the brief's reading time of its open decisions), or the all-clear.
    private var summary: String {
        guard model.queue.view != nil else { return "" }
        if model.queue.openCount == 0 { return model.queue.items.isEmpty ? "All decided. Nothing waits for you." : "Nothing waits now." }
        if let brief = model.brief.view, Int(brief.openCount) == model.queue.openCount, brief.minutes > 0 {
            return BriefModel.headline(open: model.queue.openCount, minutes: Int(brief.minutes))
        }
        return "\(model.queue.openCount) open"
    }
}

/// One decision of the list (`.item.decision`): what it is (opening it), then Open brief and Approve while it is open, or
/// where it stands once it is settled.
private struct DecideItem: View {
    let model: AppModel
    let item: Cockpit.QueueItem
    /// The brief's card of the same decision: when it is due, why it is yours, what it is about.
    let card: Cockpit.BriefDecision?

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            if let until = item.laterUntil { laterRow(until) }
            else {
                Button { model.navigate(to: Page(target: item.target)) } label: {
                    VStack(alignment: .leading, spacing: Tokens.Space.sp1) {
                        meta
                        Text(item.title).style(Styles.itemTitle).multilineTextAlignment(.leading)
                            .lineBox(size: Tokens.FontSize.fsTitle, multiple: Tokens.LineHeight.lhSnug)
                            .fixedSize(horizontal: false, vertical: true)
                        if let context = card?.context, !context.isEmpty, item.need != .task {
                            Text(context).style(Styles.prose).multilineTextAlignment(.leading)
                                .lineBox(size: Tokens.FontSize.fsLg, multiple: Tokens.LineHeight.lhRead)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if item.need == .task, let consequence = DecisionModel.taskConsequence(item.ifNoAnswer) {
                            Text(consequence).style(Styles.prose)
                                .lineLimit(DecidePage.taskConsequenceLineLimit)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                    .opacity(item.state == .open ? 1 : 0.5)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(item.title)
                .accessibilityValue(accessibilityTime)
                .accessibilityIdentifier("decide.item.\(item.id)")
                acts.padding(.top, 2)
            }
            if let words = model.brief.failure(at: .decision(item.id)) {
                FailureLine(words: words, id: "decide.item.\(item.id).failure") { model.brief.dismissFailure() }
                    .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
            }
        }
        .accessibilityElement(children: .contain)
    }

    private var accessibilityTime: String {
        guard item.state == .open else { return stateWord }
        let now = model.brief.hubTime(at: .now) ?? .now
        let instant = item.dueAt ?? card?.dueAt
        let due = instant.map { Clock.dueDisplay($0, now: now, zone: model.workspaceZone).label }
        if item.need == .task {
            return [item.topicName, taskMinutes, due ?? "No deadline"].compactMap { $0 }.joined(separator: " · ")
        }
        return [stateWord, due].compactMap { $0 }.joined(separator: ", ")
    }

    private func laterRow(_ until: Cockpit.Timestamp) -> some View {
        let back = Clock.back(until, now: model.brief.hubTime(at: .now) ?? .now, zone: model.workspaceZone)
        return FlowLayout(spacing: 8, wrapLabels: true) {
            Button { model.navigate(to: Page(target: item.target)) } label: {
                HStack(spacing: 8) {
                    Text(item.title).lineLimit(1)
                    Text(back).fixedSize()
                }
                .style(Styles.meta)
                .foregroundStyle(Palette.muted)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(item.title)
            .accessibilityValue(back)
            .accessibilityIdentifier("decide.item.\(item.id)")
            Button("Bring back now") { Task { await model.bringBackFromQueue(item.id) } }
                .buttonStyle(PillButtonStyle(kind: .quiet))
                .disabled(model.brief.acting)
                .accessibilityIdentifier("decision.bringBack")
        }
    }

    private var taskMinutes: String? {
        guard let minutes = item.minutes, minutes > 0 else { return nil }
        return "\(minutes) min"
    }

    /// The topic, when it is due (or who proposed it, without the brief's card), and why it is the reader's.
    private var meta: some View {
        HStack(spacing: 6) {
            Text(item.topicName).style(Styles.source)
            if item.need == .task {
                if let taskMinutes {
                    metaSeparator
                    Text(taskMinutes)
                }
                metaSeparator
                if let due = item.dueAt {
                    DueWords(due: due, zone: model.workspaceZone, hubNow: briefNow)
                } else {
                    Text("No deadline")
                }
            } else if let card {
                if item.state == .open {
                    metaSeparator
                    DueWords(due: item.dueAt ?? card.dueAt, zone: model.workspaceZone, hubNow: briefNow)
                }
                let why = DueWords.why(card)
                if !why.isEmpty {
                    metaSeparator
                    Text(why)
                }
            } else if let proposer = item.proposer {
                metaSeparator
                Text(proposer.name)
            }
            if !item.canDecide {
                metaSeparator
                Text("You may read this one")
            }
        }
        .style(Styles.meta)
        .lineBox(size: Tokens.FontSize.fsSm, multiple: Tokens.LineHeight.lhUi)
    }

    private var metaSeparator: some View {
        Text("·").foregroundStyle(Palette.muted)
    }

    private func briefNow(at device: Date) -> Date { model.brief.hubTime(at: device) ?? device }

    @ViewBuilder private var acts: some View {
        switch item.state {
        case .open:
            FlowLayout(spacing: 8, wrapLabels: true) {
                Button(item.need == .task ? "Open task" : "Open brief") { model.navigate(to: Page(target: item.target)) }
                    .buttonStyle(PillButtonStyle(kind: .quiet))
                    .accessibilityIdentifier("decide.item.\(item.id).open")
                if let target = DecisionModel.laneTarget(canDecide: item.canDecide, laneId: card?.laneId) {
                    Button("Open the lane") { model.navigate(to: target) }
                        .buttonStyle(PillButtonStyle(kind: .quiet))
                        .accessibilityIdentifier("decide.item.\(item.id).lane")
                } else if item.canDecide {
                    let label = model.queue.approveLabel(for: item.id)
                    if !label.isEmpty {
                        Button(label) { Task { await model.approveFromQueue(item.id) } }
                            .buttonStyle(PillButtonStyle(kind: .ink))
                            .disabled(model.brief.acting)
                            .accessibilityIdentifier("decide.item.\(item.id).approve")
                    }
                    if item.need == .task, let detail = model.queue.detail(for: item.id), DecisionModel.offersLater(detail) {
                        LaterMenu(decision: detail, zone: model.workspaceZone, hubNow: briefNow(at:)) {
                            await model.laterFromQueue(item.id, choice: $0)
                        }
                        .disabled(model.brief.acting)
                    }
                }
            }
        default:
            HStack(spacing: 8) {
                if item.letterDelivery?.state == "sent" || (item.letterDelivery == nil && item.state == .approved) {
                    IconView(name: "check", size: 16).foregroundStyle(Palette.ok)
                } else {
                    Dot(color: Palette.muted)
                }
                Text(item.letterDelivery == nil ? (card.map { $0.doneNote.isEmpty ? stateWord : $0.doneNote } ?? stateWord) : stateWord)
                    .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("decide.item.\(item.id).state")
        }
    }

    private var stateWord: String {
        if let status = LetterDeliveryWords.title(item.letterDelivery, state: .open) { return status }
        return switch item.state {
        case .open: "Open"
        case .answered: "Answered"
        case .approved: "Approved"
        case .declined: "Declined"
        case .expired: "Expired"
        case .unknown(let value): value
        }
    }
}

/// One wake-up for the visible page. When it becomes active again, a deadline
/// passed in the background is handled before sleeping for another one.
private struct LaterRefresh: ViewModifier {
    @State private var activation = 0
    let at: Date?
    let model: AppModel
    let page: Page

    private struct Schedule: Equatable {
        let page: Page
        let at: Date?
        let activation: Int
    }

    func body(content: Content) -> some View {
        content
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in activation += 1 }
            .task(id: Schedule(page: page, at: at, activation: activation)) {
                guard let at else { return }
                let device = Date.now
                let now = model.hub.now(at: device) ?? device
                let delay = at.timeIntervalSince(now)
                if delay > 0 {
                    do { try await Task.sleep(for: .seconds(delay)) }
                    catch { return }
                }
                guard !Task.isCancelled else { return }
                await model.refreshLaterOffers(on: page)
            }
    }
}

/// The date bounds and preset instants come from the hub. The picker sends a calendar date in that same zone.
private struct LaterMenu: View {
    let decision: Cockpit.DecisionView
    let zone: TimeZone
    let hubNow: (Date) -> Date
    var height: CGFloat? = nil
    let choose: @MainActor (Cockpit.LaterChoice) async -> Void
    @State private var picking = false
    @State private var selected = Date()

    var body: some View {
        Menu {
            let now = hubNow(.now)
            let offers = (decision.laterChoices ?? []).filter { ($0.until.date ?? .distantPast) > now }
            let cutoff = decision.dueAt.date?.addingTimeInterval(-60 * Double(max(15, decision.minutes)))
            ForEach(offers, id: \.choice) { offer in
                Button(Clock.laterOffer(offer, now: now, zone: zone, cutoff: cutoff)) {
                    Task { await choose(offer.choice) }
                }
            }
            if let range {
                Button("Choose a date…") {
                    selected = range.lowerBound
                    picking = true
                }
            }
        } label: {
            HStack(spacing: 5) {
                Text("Later")
                IconView(name: "down", size: 11)
            }
        }
        .menuStyle(.button)
        .menuIndicator(.hidden)
        .buttonStyle(PillButtonStyle(kind: .quiet, height: height))
        .fixedSize()
        .accessibilityLabel("Later")
        .accessibilityIdentifier("decision.later")
        .blocksIdleUpdate(picking)
        .popover(isPresented: $picking) {
            if let range {
                VStack(alignment: .trailing, spacing: Tokens.Space.sp3) {
                    DatePicker("Choose a date", selection: $selected, in: range, displayedComponents: .date)
                        .environment(\.calendar, calendar)
                        .environment(\.timeZone, zone)
                    Button("Later") {
                        let parts = calendar.dateComponents([.year, .month, .day], from: selected)
                        guard let year = parts.year, let month = parts.month, let day = parts.day else { return }
                        picking = false
                        let date = String(format: "%04d-%02d-%02d", year, month, day)
                        Task { await choose(.date(.init(date: date))) }
                    }
                    .buttonStyle(PillButtonStyle(kind: .ink))
                }
                .padding(Tokens.Space.sp6)
            }
        }
    }

    private var calendar: Calendar {
        var local = Calendar(identifier: .gregorian)
        local.timeZone = zone
        return local
    }

    private var range: ClosedRange<Date>? {
        guard let dates = decision.laterDates, let first = calendarDate(dates.first), let last = calendarDate(dates.last),
              let tomorrow = calendar.dateInterval(of: .day, for: hubNow(.now))?.end else { return nil }
        let start = max(first, tomorrow)
        return start <= last ? start...last : nil
    }

    private func calendarDate(_ date: String) -> Date? {
        let parts = date.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2]))
    }
}

// MARK: - One decision

/// A decision on its own page: why, the numbers, what could happen, what is suggested, what follows. The buttons are in
/// the bar under it (`DecisionBar`).
struct DecisionPage: View {
    let model: AppModel
    let decision: DecisionModel

    var body: some View {
        Group {
            if let review = decision.letterReview {
                LetterPage(model: model, decision: decision, review: review)
            } else if let view = decision.view {
                content(view)
            } else if let failure = decision.failure {
                VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                    Text("Decision").style(Styles.h1)
                    Prose(text: failure)
                }
                .frame(maxWidth: DecisionLayout.column, alignment: .leading).padding(DecisionLayout.side)
            } else {
                Color.clear.frame(height: 400)
            }
        }
        .landmark("decision.page", label: "Decision")
        .modifier(LaterRefresh(at: decision.laterRefreshAt(in: model.workspaceZone), model: model, page: decision.page))
    }

    /// The mock-up's document (`.doc`): 832 points with 36 at each side, so a 760-point column.
    private func content(_ view: Cockpit.DecisionView) -> some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp8) {
            header(view)
            ForEach(Array(decision.sections.enumerated()), id: \.offset) { index, section in
                sectionView(section, view: view, number: index + 1)
            }
            if decision.showsQuestions {
                DecisionQuestionsSection(decision: decision, me: model.workspace?.me.id, number: decision.sections.count + 1)
            }
        }
        .frame(maxWidth: DecisionLayout.column, alignment: .leading)
        .padding(.horizontal, DecisionLayout.side)
        .padding(.top, Tokens.Space.sp8)
        .padding(.bottom, Tokens.Space.sp7)
        .frame(maxWidth: .infinity)
    }

    /// The chips row (`.meta`): the topic, where the decision stands (open: the due time with its dot; settled: its
    /// state), the reading time and its place in the queue. No pill of its own: the state reads in the row.
    private func header(_ view: Cockpit.DecisionView) -> some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            HStack(spacing: 7) {
                Text(view.topicName)
                    .font(Fonts.sans(Tokens.FontSize.fsXs, weight: 500)).foregroundStyle(Palette.text)
                    .padding(.horizontal, 9).frame(height: 22).background(Capsule().fill(Palette.fill))
                DecisionStanding(decision: decision, view: view, zone: model.workspaceZone)
                if view.minutes > 0 {
                    Text("\u{B7}")
                    Text(view.need == .task ? "\(view.minutes) min" : "\(view.minutes) min to read")
                }
                if view.state != .answered {
                    Text("\u{B7}")
                    Text("\(view.position.index) of \(view.position.of)")
                }
            }
            .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
            PageTitle(text: view.title)
                .accessibilityIdentifier("decision.title")
            if let provenance = view.provenance {
                ProvenanceLine(provenance: provenance, checked: view.proof != nil && view.numbers.isEmpty ? "proof" : "numbers")
            }
        }
    }

    @ViewBuilder
    private func sectionView(_ section: DecisionModel.Section, view: Cockpit.DecisionView, number: Int) -> some View {
        switch section {
        case .context:
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                SectionLabel(number: number, title: "Context")
                DecisionContext(view)
            }
            .landmark("decision.section.context", label: "Context")
        case .examples:
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                SectionLabel(number: number, title: "Examples")
                DecisionExamples(blocks: decision.examples, hub: model.hub, decision: view.id)
                    .id(view.id)
            }
            .landmark("decision.examples", label: "Examples")
        case .filed(let index):
            if let part = view.sections?[index] {
                VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                    SectionLabel(number: number, title: part.title)
                    DecisionMarkdown(text: part.text)
                }
                .landmark("decision.section.\(number)", label: part.title)
            }
        case .proof:
            if let proof = view.proof {
                VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                    SectionLabel(number: number, title: "Proof")
                    if !proof.items.isEmpty {
                        StatGrid(minimum: DecisionLayout.statMinimumWidth(labels: proof.items.map(\.label), values: proof.items.map(StatBox.value))) {
                            ForEach(Array(proof.items.enumerated()), id: \.offset) { _, stat in StatBox(stat: stat, id: "decision.proof.item") }
                        }
                    }
                    if !proof.meta.isEmpty { ProofMeta(parts: proof.meta) }
                    if let unchecked = proof.unchecked { NotChecked(text: unchecked) }
                }
                .landmark("decision.section.proof", label: "Proof")
            }
        case .numbers:
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                SectionLabel(number: number, title: "Numbers")
                StatGrid(minimum: DecisionLayout.statMinimumWidth(labels: view.numbers.map(\.label), values: view.numbers.map(StatBox.value))) {
                    ForEach(Array(view.numbers.enumerated()), id: \.offset) { _, stat in StatBox(stat: stat) }
                }
            }
            .landmark("decision.section.numbers", label: "Numbers")
        case .scenarios:
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                SectionLabel(number: number, title: "Opportunity and risk", note: "\u{B7} \(view.opportunity?.unit ?? view.risk?.unit ?? "")")
                HStack(alignment: .top, spacing: 10) {
                    if let opportunity = view.opportunity { ScenarioCard(scenario: opportunity, color: Palette.best) }
                    if let risk = view.risk { ScenarioCard(scenario: risk, color: Palette.worst) }
                }
            }
            .landmark("decision.section.scenarios", label: "Opportunity and risk")
        case .suggestion:
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                SectionLabel(number: number, title: "Suggestion")
                VStack(alignment: .leading, spacing: 12) {
                    Text(view.suggestion ?? "")
                        .font(Fonts.serif(Tokens.FontSize.fsXl)).foregroundStyle(Palette.text)
                        .lineSpacing(Fonts.lineSpacing(size: Tokens.FontSize.fsXl, multiple: 1.34, serif: true))
                        .fixedSize(horizontal: false, vertical: true)
                    if let guardrail = view.guardrail {
                        HStack(alignment: .top, spacing: 9) {
                            IconView(name: "shield", size: 16).foregroundStyle(Palette.muted).padding(.top, 2)
                            Text(guardrail).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("decision.guardrail")
                    }
                }
                .padding(.horizontal, 24).padding(.vertical, 22)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
            }
            .landmark("decision.section.suggestion", label: "Suggestion")
        case .nextSteps:
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                SectionLabel(number: number, title: "Next steps")
                StepsTable(decision: decision, steps: view.nextSteps, zone: model.workspaceZone)
            }
            .landmark("decision.section.nextSteps", label: "Next steps")
        }
    }
}

private extension Cockpit.DecisionSide {
    var pictureCount: Int {
        if case .picture = self { return 1 }
        return 0
    }
}

struct ComparisonFigure: View {
    let figure: Cockpit.DecisionFigure
    let side: String

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            StatBox.amount(figure.value)
            if let note = figure.note { StatBox.detail(note) }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: figure.label(for: side)))
        .accessibilityIdentifier("decision.figure.\(side.lowercased())")
    }
}

struct DecisionExamples: View {
    let blocks: [Cockpit.DecisionBlock]
    let hub: any Hub
    let decision: Cockpit.DecisionId
    private static let gap = Tokens.Space.sp4
    @State private var width: CGFloat = 0

    static let notice = "This part needs a newer version of Morndo."

    enum Side: Equatable {
        case words(String)
        case notice
    }

    static func side(_ value: Cockpit.DecisionSide) -> Side {
        switch value {
        case .text(let text): .words(text.text)
        // A picture draws itself and does not come here.
        case .picture, .unknown: .notice
        }
    }

    static func sideBySide(width: CGFloat) -> Bool { width >= 2 * 280 + gap }

    var body: some View {
        VStack(alignment: .leading, spacing: Self.gap) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                switch block {
                case .example(let example):
                    words(.words(example.text), title: example.title)
                        .landmark("decision.example.\(index)", label: example.title ?? "Example")
                case .copy(let copy):
                    CodeBlock(language: nil, text: copy.text, title: copy.title, literal: true)
                        .landmark("decision.example.\(index)", label: copy.title ?? "Text to copy")
                case .picture(let item):
                    DecisionPicture(item, label: nil, number: number(before: index), hub: hub, decision: decision)
                case .comparison(let pair):
                    let first = number(before: index)
                    VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                        if let title = pair.title { heading(title) }
                        let layout = Self.sideBySide(width: width)
                            ? AnyLayout(HStackLayout(alignment: .top, spacing: Self.gap))
                            : AnyLayout(VStackLayout(alignment: .leading, spacing: Self.gap))
                        let column: CGFloat? = Self.sideBySide(width: width) ? (width - Self.gap) / 2 : nil
                        layout {
                            side(pair.today, label: "Today", number: first).frame(width: column)
                            side(pair.after, label: "After", number: first + pair.today.pictureCount).frame(width: column)
                        }
                    }
                    .landmark("decision.example.\(index)", label: pair.title ?? "Today and After")
                case .unknown:
                    unavailable
                        .landmark("decision.example.\(index)", label: Self.notice)
                }
            }
        }
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .textSelection(.enabled)
    }

    private func number(before index: Int) -> Int {
        blocks.prefix(index).reduce(1) { count, block in
            switch block {
            case .picture: count + 1
            case .comparison(let pair): count + pair.today.pictureCount + pair.after.pictureCount
            default: count
            }
        }
    }

    @ViewBuilder private func side(_ part: Cockpit.DecisionSide, label: String, number: Int) -> some View {
        if case .picture(let item) = part {
            DecisionPicture(item, label: label, figure: part.figure, number: number, hub: hub, decision: decision)
        } else {
            words(Self.side(part), title: label, figure: part.figure)
        }
    }

    private func heading(_ title: String) -> some View {
        Text(verbatim: title).style(Styles.itemTitle)
            .accessibilityAddTraits(.isHeader)
    }

    private var unavailable: some View {
        Text(verbatim: Self.notice).style(Styles.meta)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func words(_ content: Side, title: String?, figure: Cockpit.DecisionFigure? = nil) -> some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            if let title { heading(title) }
            switch content {
            case .words(let text):
                Text(verbatim: text).style(Styles.prose)
                    .lineBox(size: Tokens.FontSize.fsLg, multiple: Tokens.LineHeight.lhRead)
                    .fixedSize(horizontal: false, vertical: true)
            case .notice:
                unavailable
            }
            if let figure, let title { ComparisonFigure(figure: figure, side: title) }
        }
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .padding(Tokens.Space.sp4)
        .background(BoxGround())
        .accessibilityElement(children: .contain)
    }
}

/// A screen can contain commands. Only an explicit markdown tag permits interpreting their punctuation.
enum DecisionContext: View, Equatable {
    case screen(String)
    case markdown(String)

    init(_ view: Cockpit.DecisionView) {
        let words = view.context ?? ""
        self = view.contextKind == .markdown ? .markdown(words) : .screen(words)
    }

    var body: some View {
        switch self {
        case .screen(let words):
            Prose(text: words, placeLinks: true).frame(maxWidth: Tokens.Size.wRead, alignment: .leading)
        case .markdown(let words):
            DecisionMarkdown(text: words)
        }
    }
}

struct DecisionMarkdown: View {
    let text: String

    static func allows(_ url: URL) -> Bool {
        DecisionLinks.allows(url)
    }

    var body: some View {
        LaneMarkdown(source: text, readingWidth: Tokens.Size.wRead, allowsLink: Self.allows)
    }
}

private struct DecisionQuestionsSection: View {
    let decision: DecisionModel
    let me: Cockpit.PersonId?
    let number: Int
    @FocusState private var field: Bool

    var body: some View {
        @Bindable var questions = decision.questions
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            SectionLabel(number: number, title: "Your questions")
            let messages = questions.messages
            if !messages.isEmpty {
                TimelineView(.periodic(from: .now, by: 30)) { context in
                    let now = decision.hubNow(at: context.date)
                    VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                        ForEach(messages, id: \.id) { message in
                            CommentMessageRow(message: message, me: me, now: now)
                        }
                    }
                }
            }
            let prompt = "Ask about this \(decision.questionSubject)"
            CommentComposer(
                placeholder: prompt, draft: $questions.draft, field: $field,
                fieldLabel: prompt, fieldID: "decision.questions.field", onSubmit: send
            ) {
                EmptyView()
            } tools: {
                HStack(spacing: 6) {
                    Spacer(minLength: 4)
                    Text("\u{21B5} to send").font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
                        .accessibilityHidden(true)
                    RoundSendButton(state: .send(enabled: questions.canSend), diameter: 30,
                                    sendID: "decision.questions.send", stopID: "decision.questions.stop",
                                    onSend: send, onStop: {})
                }
            }
            Text("A question is not an answer. The \(decision.questionSubject) stays open.")
                .accessibilityIdentifier("decision.questions.note")
                .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                .fixedSize(horizontal: false, vertical: true)
            if let failure = questions.failure {
                Text(failure).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.warn)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .landmark("decision.questions", label: "Your questions")
    }

    private func send() { Task { await decision.questions.send() } }
}

/// One number (`.box.stat`): its label and value each on one line, the line under them wrapping, each on the mock-up's
/// line box (the page's 1.45, the value's 1.15). Its row's height.
private struct StatBox: View {
    let stat: Cockpit.Stat
    var id = "decision.number"

    /// CSS's half-leading: what a line box adds above and below a face's own line height.
    private static let label = Fonts.lineSpacing(size: Tokens.FontSize.fsXs, multiple: Tokens.LineHeight.lhUi)
    private static let figure = Fonts.lineSpacing(size: Tokens.FontSize.fs2xl, multiple: Tokens.LineHeight.lhTight, serif: true)

    static func amount(_ value: String) -> some View {
        Text(verbatim: value).font(Fonts.serif(Tokens.FontSize.fs2xl, weight: 500)).tracking(-0.4)
            .foregroundStyle(Palette.text)
            .lineSpacing(figure)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.vertical, figure / 2)
    }

    static func detail(_ note: String) -> some View {
        Text(verbatim: note).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
            .lineSpacing(label)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.vertical, label / 2)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(stat.label).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted).lineLimit(1)
                .padding(.vertical, Self.label / 2)
            Self.amount(Self.value(stat)).lineLimit(1)
            if let sub = stat.sub { Self.detail(sub) }
        }
        .padding(.horizontal, 16).padding(.vertical, 15)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(id)
    }

    static func value(_ stat: Cockpit.Stat) -> String {
        if !stat.value.isEmpty { return stat.value }
        return stat.money.map(Money.text) ?? ""
    }
}

/// The numbers row (`.grid`, `repeat(auto-fit, minmax(150px, 1fr))`): as many equal columns as fit at the boxes'
/// minimum width (`DecisionLayout.statMinimumWidth`), never more than there are boxes; a box that does not fit goes to
/// the next row. The boxes of a row share its height, as a grid's do.
private struct StatGrid: Layout {
    let minimum: CGFloat
    var spacing = DecisionLayout.statSpacing

    private func columns(_ width: CGFloat, _ count: Int) -> (count: Int, width: CGFloat) {
        let count = DecisionLayout.statColumns(width: width, minimum: minimum, count: count)
        return (count, max(0, (width - spacing * CGFloat(count - 1)) / CGFloat(count)))
    }

    private func rows(_ subviews: Subviews, width: CGFloat) -> [(range: Range<Int>, height: CGFloat)] {
        let (count, column) = columns(width, subviews.count)
        return stride(from: 0, to: subviews.count, by: count).map { start in
            let range = start..<min(start + count, subviews.count)
            let height = range.map { subviews[$0].sizeThatFits(ProposedViewSize(width: column, height: nil)).height }.max() ?? 0
            return (range, height)
        }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? minimum * CGFloat(max(1, subviews.count))
        let rows = rows(subviews, width: width)
        return CGSize(width: width, height: rows.map(\.height).reduce(0, +) + spacing * CGFloat(max(0, rows.count - 1)))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let (_, column) = columns(bounds.width, subviews.count)
        var y = bounds.minY
        for row in rows(subviews, width: bounds.width) {
            for (offset, index) in row.range.enumerated() {
                let x = bounds.minX + CGFloat(offset) * (column + spacing)
                subviews[index].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(width: column, height: row.height))
            }
            y += row.height + spacing
        }
    }
}

/// The open Ask's due time, or its state after an answer.
private struct DecisionStanding: View {
    let decision: DecisionModel
    let view: Cockpit.DecisionView
    let zone: TimeZone

    var body: some View {
        Group {
            if view.state == .open {
                DueWords(due: view.dueAt, zone: zone, state: decision.stateWord, hubNow: decision.hubNow(at:))
            } else {
                HStack(spacing: 6) {
                    if view.state == .approved || view.state == .answered {
                        IconView(name: "check", size: 13).foregroundStyle(Palette.ok)
                    } else {
                        Dot(color: Palette.muted)
                    }
                    Text(decision.stateWord)
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(decision.stateWord)
            }
        }
        .accessibilityIdentifier("decision.state")
    }
}

/// Where the decision comes from (`p.meta` under the title): "Part of the lane Search budget shift", who wrote it, who
/// checked its numbers (or its proof) and when; the parts 7 points apart around their dots, as the mock-up's flex row.
private struct ProvenanceLine: View {
    let provenance: Cockpit.Provenance
    /// "numbers", or "proof" for a decision that proves itself with tests and checks.
    let checked: String

    var body: some View {
        let time = Clock.hourMinute(provenance.checkedAt).map { " at \($0)" } ?? ""
        let row = HStack(spacing: 7) {
            Text("Part of the lane")
            Text(provenance.laneTitle).font(Fonts.sans(Tokens.FontSize.fsXs, weight: 500)).foregroundStyle(Palette.text).underline(true, color: Palette.text)
            Text("\u{B7}")
            Text("written by \(provenance.writtenBy)")
            Text("\u{B7}")
            Text("\(checked) checked by \(provenance.checkedBy)\(time)")
        }
        .lineLimit(1)
        ViewThatFits(in: .horizontal) {
            row
            Text("Part of the lane \(provenance.laneTitle) \u{B7} written by \(provenance.writtenBy) \u{B7} \(checked) checked by \(provenance.checkedBy)\(time)")
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
        .lineBox(size: Tokens.FontSize.fsXs, multiple: Tokens.LineHeight.lhUi)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("decision.provenance")
    }
}

/// What a decision's proof rests on, under its boxes (`p.meta`): the pull request, the change's size, what else holds;
/// a reference ("#412") and a change count ("+312 −87") in the monospaced face, as the mock-up sets them.
private struct ProofMeta: View {
    let parts: [String]

    var body: some View {
        FlowLayout(spacing: 7) {
            ForEach(Array(parts.enumerated()), id: \.offset) { index, part in
                if index > 0 { Text("\u{B7}") }
                Text(part)
                    .font(DecisionModel.proofPartIsCode(part) ? Fonts.mono(Tokens.FontSize.fsXs * 0.94) : Fonts.sans(Tokens.FontSize.fsXs))
                    .tracking(DecisionModel.proofPartIsCode(part) ? -0.12 : 0)
            }
        }
        .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
        .padding(.vertical, Fonts.lineSpacing(size: Tokens.FontSize.fsXs, multiple: Tokens.LineHeight.lhUi) / 2)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("decision.proof.meta")
    }
}

/// What the proof did not check (`.unchecked`): a hollow dot, then "Not checked:" and the decision's words.
private struct NotChecked: View {
    let text: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 9) {
            Circle().strokeBorder(Palette.muted, lineWidth: 1.5).frame(width: 7, height: 7)
                .alignmentGuide(.firstTextBaseline) { $0[.bottom] + 1 }
                .accessibilityHidden(true)
            Text("\(Text("Not checked:").font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600)).foregroundStyle(Palette.text)) \(text)")
                .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
                .lineBox(size: Tokens.FontSize.fsUi, multiple: 1.5)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: 670, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("decision.proof.unchecked")
    }
}

/// One scenario as a line against the "no change" line.
private struct ScenarioCard: View {
    let scenario: Cockpit.Scenario
    let color: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            // `.fig figcaption`: 3 points apart, each line on its CSS line box (the page's 1.45, the headline's 1.25).
            VStack(alignment: .leading, spacing: 3) {
                Text(scenario.label).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                    .lineBox(size: Tokens.FontSize.fsXs, multiple: Tokens.LineHeight.lhUi)
                Text(scenario.headline).font(Fonts.serif(Tokens.FontSize.fsXl, weight: 500)).tracking(-0.17).foregroundStyle(Palette.text)
                    .lineBox(size: Tokens.FontSize.fsXl, multiple: 1.25, serif: true)
                    .fixedSize(horizontal: false, vertical: true)
                Text(scenario.condition).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.text2)
                    .lineBox(size: Tokens.FontSize.fsSm, multiple: Tokens.LineHeight.lhUi)
                    .fixedSize(horizontal: false, vertical: true)
            }
            chart
                .frame(height: 142)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(scenario.summary)
            HStack(spacing: 16) {
                legend(color: color, dashed: false, text: scenario.seriesLabel)
                legend(color: Palette.muted, dashed: true, text: scenario.baselineLabel)
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
        .accessibilityElement(children: .contain)
    }

    private var chart: some View {
        let low = scenario.axis.first ?? 0
        let high = scenario.axis.last ?? 1
        return Chart {
            ForEach(Array(scenario.baseline.enumerated()), id: \.offset) { _, point in
                LineMark(x: .value("When", point.x), y: .value("Baseline", point.y), series: .value("Series", "baseline"))
                    .foregroundStyle(Palette.muted)
                    .lineStyle(StrokeStyle(lineWidth: 1.5, lineCap: .round, dash: [3, 4]))
            }
            ForEach(Array(scenario.series.enumerated()), id: \.offset) { _, point in
                LineMark(x: .value("When", point.x), y: .value("Value", point.y), series: .value("Series", "series"))
                    .foregroundStyle(color)
                    .lineStyle(StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
            }
            if let marker = scenario.marker, let at = scenario.series.first(where: { $0.x == marker.x }) {
                PointMark(x: .value("When", at.x), y: .value("Value", at.y))
                    .foregroundStyle(color).symbolSize(60)
                    .annotation(position: .top, spacing: 4) { Text(marker.label).font(Fonts.sans(Tokens.FontSize.fs3xs)).foregroundStyle(Palette.muted) }
            } else if let last = scenario.series.last {
                PointMark(x: .value("When", last.x), y: .value("Value", last.y))
                    .foregroundStyle(color).symbolSize(60)
                    .annotation(position: .trailing, spacing: 4) { Text(Self.number(last.y)).font(Fonts.sans(Tokens.FontSize.fs2xs, weight: 600)).foregroundStyle(Palette.text) }
            }
        }
        .chartYScale(domain: low...high)
        .chartYAxis {
            AxisMarks(values: scenario.axis) { value in
                AxisGridLine(stroke: StrokeStyle(lineWidth: 1)).foregroundStyle(Palette.line)
                AxisValueLabel { if let number = value.as(Double.self) { Text(Self.number(number)).font(Fonts.sans(Tokens.FontSize.fs3xs)).foregroundStyle(Palette.muted) } }
            }
        }
        .chartXAxis {
            AxisMarks { _ in
                AxisValueLabel().font(Fonts.sans(Tokens.FontSize.fs3xs)).foregroundStyle(Palette.muted)
            }
        }
        .chartLegend(.hidden)
    }

    private static func number(_ value: Double) -> String {
        value.rounded() == value ? String(Int(value)) : String(format: "%.1f", value)
    }

    private func legend(color: Color, dashed: Bool, text: String) -> some View {
        HStack(spacing: 6) {
            if dashed {
                Rectangle().fill(.clear).frame(width: 14, height: 0).overlay(alignment: .center) { Line().stroke(color, style: StrokeStyle(lineWidth: 2, dash: [2, 2])).frame(width: 14, height: 2) }
            } else {
                Capsule().fill(color).frame(width: 14, height: 2)
            }
            Text(text).font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
        }
    }

    private struct Line: Shape {
        func path(in rect: CGRect) -> Path {
            var path = Path()
            path.move(to: CGPoint(x: rect.minX, y: rect.midY))
            path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
            return path
        }
    }
}

private struct StepsTable: View {
    let decision: DecisionModel
    let steps: [Cockpit.NextStep]
    let zone: TimeZone

    var body: some View {
        // The words follow the hub's clock as time passes.
        TimelineView(.periodic(from: .now, by: 30)) { context in table(now: decision.hubNow(at: context.date)) }
    }

    private func table(now: Date) -> some View {
        VStack(spacing: 0) {
            HStack {
                head("Step").frame(maxWidth: .infinity, alignment: .leading)
                head("Who").frame(width: 130, alignment: .leading)
                head("By when").frame(width: 130, alignment: .leading)
            }
            .padding(.horizontal, 16).padding(.vertical, 10)
            Rectangle().fill(Palette.line).frame(height: 1)
            ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                HStack(alignment: .firstTextBaseline) {
                    Text(step.step).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text)
                        .frame(maxWidth: .infinity, alignment: .leading).fixedSize(horizontal: false, vertical: true)
                    Text(step.who).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
                        .frame(width: 130, alignment: .leading)
                    Text(decision.dueWords(step, now: now, zone: zone)).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
                        .frame(width: 130, alignment: .leading)
                }
                .padding(.horizontal, 16).padding(.vertical, 11)
                if index < steps.count - 1 { Rectangle().fill(Palette.lineSoft).frame(height: 1) }
            }
        }
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
        .accessibilityElement(children: .contain)
    }

    private func head(_ text: String) -> some View {
        Text(text).font(Fonts.sans(Tokens.FontSize.fsXs, weight: 500)).foregroundStyle(Palette.muted)
    }

}

/// The bar under a decision (`.decidebar`): its sentence and buttons, or who decides, or its state with Undo. It stands
/// at the foot of the page's column. While the chat floats open it ends left of the chat (`placement`, the mock-up's
/// room for its chat), and as it narrows the sentence takes a line of its own and then Approve a row of its own, as the
/// mock-up's container rules do: its buttons stay whole and in reach.
struct DecisionBar: View {
    let model: AppModel
    let decision: DecisionModel
    let placement: DecisionLayout.BarPlacement

    var body: some View {
        if let view = decision.view, decision.showsBar {
            VStack(spacing: 8) {
                // A command the hub refused or that failed: said at the bar, and the page is what the hub holds.
                if let failure = decision.actionFailure {
                    FailureLine(words: failure, id: "decision.failure") { decision.dismissFailure() }
                        .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
                }
                bar(view)
            }
            .padding(.trailing, placement.trailing)
            .frame(maxWidth: DecisionLayout.column)
            .padding(.horizontal, DecisionLayout.side)
            .padding(.bottom, 16)
            .frame(maxWidth: .infinity)
            .motionAnimation(.decisionBar, value: placement, by: model.panelTrigger)
        }
    }

    private var actions: [DecisionModel.Action] {
        [DecisionModel.Action.decline, .change, .approve, .undo].filter(decision.actions.contains)
    }

    @ViewBuilder private func bar(_ view: Cockpit.DecisionView) -> some View {
        let words = note(view)
        Group {
            if decision.letterReview != nil {
                LetterActions(model: model, decision: decision, view: view)
            } else if let target = decision.openLaneTarget {
                HStack(spacing: 16) {
                    sentence(words).frame(maxWidth: .infinity, alignment: .leading)
                    FlowLayout(spacing: 8, wrapLabels: true, alignTrailing: true) {
                        laterControl
                        Button("Open the lane") { model.navigate(to: target) }
                            .buttonStyle(PillButtonStyle(kind: .quiet, height: Tokens.Size.hCtlL))
                            .accessibilityIdentifier("decision.lane")
                    }
                }
            } else if decision.options.isEmpty {
                if decision.offersLater || view.laterUntil != nil {
                    VStack(alignment: .leading, spacing: 10) {
                        if !words.isEmpty { sentence(words).padding(.horizontal, 10).padding(.top, 4) }
                        FlowLayout(spacing: 8, wrapLabels: true, alignTrailing: placement.layout != .threeRows) {
                            laterControl
                            ForEach(actions, id: \.self) { button($0) }
                        }
                        .frame(maxWidth: .infinity, alignment: placement.layout == .threeRows ? .leading : .trailing)
                    }
                } else {
                    actionRows(words)
                }
            } else {
                optionRows(words)
            }
        }
        .disabled(decision.acting)
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        // The pill's own radius at one row, so the wide bar looks the same; on two rows or three it reads as a card.
        .background(RoundedRectangle(cornerRadius: Self.radius).fill(Palette.field.opacity(0.94)).allowsHitTesting(false))
        .overlay(RoundedRectangle(cornerRadius: Self.radius).stroke(Palette.rim, lineWidth: 1).allowsHitTesting(false))
        .shadow(color: .black.opacity(0.5), radius: 22, y: 14)
        .landmark("decision.bar")
    }

    @ViewBuilder private func optionRows(_ words: String) -> some View {
        if placement.layout == .oneRow, !words.isEmpty {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 16) {
                    sentence(words).frame(minWidth: 220, idealWidth: 220, maxWidth: .infinity, alignment: .leading)
                        .padding(.leading, 10)
                    optionButtons.fixedSize(horizontal: true, vertical: false)
                }
                wrappedOptions(words)
            }
        } else {
            wrappedOptions(words)
        }
    }

    private func wrappedOptions(_ words: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if !words.isEmpty { sentence(words).padding(.horizontal, 10).padding(.top, 4) }
            optionButtons.frame(maxWidth: .infinity, alignment: placement.layout == .threeRows ? .leading : .trailing)
        }
    }

    private var optionButtons: some View {
        FlowLayout(spacing: 8, wrapLabels: true, alignTrailing: placement.layout != .threeRows) {
            laterControl
            button(.change)
            ForEach(decision.options.filter { !$0.recommended }, id: \.key) { optionButton($0) }
            ForEach(decision.options.filter(\.recommended), id: \.key) { optionButton($0) }
        }
    }

    @ViewBuilder private var laterControl: some View {
        if let view = decision.view, view.state == .open {
            if view.laterUntil != nil {
                Button("Bring back now") { Task { await decision.bringBack() } }
                    .buttonStyle(PillButtonStyle(kind: .quiet, height: Tokens.Size.hCtlL))
                    .accessibilityIdentifier("decision.bringBack")
            } else if decision.offersLater {
                LaterMenu(decision: view, zone: model.workspaceZone, hubNow: decision.hubNow(at:), height: Tokens.Size.hCtlL) {
                    await model.laterFromDecision(decision, choice: $0)
                }
            }
        }
    }

    private func optionButton(_ option: Cockpit.DecisionOption) -> some View {
        Button { Task { await decision.choose(option) } } label: {
            HStack(spacing: 7) {
                if option.recommended { IconView(name: "check") }
                Text(option.label).lineLimit(2).truncationMode(.tail)
            }
        }
        .buttonStyle(PillButtonStyle(kind: option.recommended ? .ink : .quiet, height: Tokens.Size.hCtlL, sides: buttonSides))
        .help(option.label)
        .accessibilityLabel(option.label)
        .accessibilityIdentifier("decision.option.\(option.key)")
    }

    @ViewBuilder private func actionRows(_ words: String) -> some View {
        switch placement.layout {
        case .oneRow:
            // `.decidebar p{flex:1 1 220px}` in a row that wraps: the buttons go under the sentence only when it
            // cannot keep 220 points beside them.
            ViewThatFits(in: .horizontal) {
                oneRow(words)
                twoRows(words)
            }
        case .twoRows:
            twoRows(words)
        case .threeRows:
            VStack(alignment: .leading, spacing: 10) {
                if !words.isEmpty { sentence(words).padding(.horizontal, 10).padding(.top, 4) }
                if actions.contains(.approve) { button(.approve, fill: true) }
                HStack(spacing: 8) {
                    ForEach(actions.filter { $0 != .approve }, id: \.self) { button($0, fill: true) }
                }
            }
        }
    }

    /// `border-radius: 29px`: half the one-row bar's height (38 and 10 at each side, and its border).
    static let radius: CGFloat = 29

    /// The sentence, then Decline, Change something and Approve.
    private func oneRow(_ words: String) -> some View {
        HStack(spacing: 16) {
            sentence(words)
                .frame(minWidth: 220, idealWidth: 220, maxWidth: .infinity, alignment: .leading)
                .padding(.leading, 10)
            HStack(spacing: 8) { ForEach(actions, id: \.self) { button($0) } }
                .fixedSize()
        }
    }

    /// The sentence on its own line, the buttons on the row below with Approve on the right.
    private func twoRows(_ words: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if !words.isEmpty { sentence(words).padding(.horizontal, 10).padding(.top, 4) }
            HStack(spacing: 8) {
                ForEach(actions.filter { $0 != .approve }, id: \.self) { button($0) }
                Spacer(minLength: 0)
                if actions.contains(.approve) { button(.approve) }
            }
        }
    }

    private func sentence(_ words: String) -> some View {
        Text(words)
            .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.muted)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier(decision.canDecide || decision.view?.state == .answered ? "decision.note" : "decision.whoDecides")
    }

    private func note(_ view: Cockpit.DecisionView) -> String {
        if view.state == .answered { return view.doneNote }
        let taskConsequence = view.need == .task ? DecisionModel.taskConsequence(view.ifNoAnswer) : nil
        if view.state == .open, let until = view.laterUntil {
            let back = Clock.back(until, now: decision.hubNow(at: .now), zone: model.workspaceZone)
            return [back, taskConsequence].compactMap { $0 }.joined(separator: "\n")
        }
        if !decision.canDecide { return decision.whoDecides }
        return view.state == .open ? (taskConsequence ?? view.ifNoAnswer ?? "") : ""
    }

    private var buttonSides: CGFloat { placement.layout == .oneRow ? 17 : 14 }

    /// One of the bar's buttons (`.btn`, 38 points high, 17 at the sides, 14 once the bar wraps). With `fill`, it takes
    /// its share of the row.
    @ViewBuilder private func button(_ action: DecisionModel.Action, fill: Bool = false) -> some View {
        let sides = buttonSides
        let quiet = PillButtonStyle(kind: .quiet, height: Tokens.Size.hCtlL, sides: sides)
        switch action {
        case .approve:
            Button { Task { await decision.approve() } } label: {
                HStack(spacing: 7) { IconView(name: "check"); Text(decision.approveLabel).lineLimit(1) }
                    .frame(maxWidth: fill ? .infinity : nil)
            }
            .buttonStyle(PillButtonStyle(kind: .ink, height: Tokens.Size.hCtlL, sides: sides))
            .fixedSize(horizontal: !fill, vertical: false)
            .accessibilityLabel(decision.approveLabel)
            .accessibilityIdentifier("decision.approve")
        case .decline:
            Button { Task { await decision.decline() } } label: { label("Decline", fill: fill) }
                .buttonStyle(quiet)
                .fixedSize(horizontal: !fill, vertical: false)
                .accessibilityIdentifier("decision.decline")
        case .change:
            Button { model.changeSomething(on: decision) } label: {
                label(decision.changeLabel, fill: fill)
            }
                .buttonStyle(quiet)
                .fixedSize(horizontal: !fill, vertical: false)
                .accessibilityIdentifier("decision.change")
        case .undo:
            Button { Task { await decision.undo() } } label: { label("Undo", fill: fill) }
                .buttonStyle(quiet)
                .fixedSize(horizontal: !fill, vertical: false)
                .accessibilityIdentifier("decision.undo")
        }
    }

    private func label(_ words: String, fill: Bool) -> some View {
        Text(words).lineLimit(1).truncationMode(.tail).frame(maxWidth: fill ? .infinity : nil)
    }
}
