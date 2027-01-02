import SwiftUI

struct PhoneBriefRows {
    struct Overnight {
        let id: Cockpit.ActionId
        let number: String
        let project: String
        let text: String
        let time: String
    }

    let decisions: [Cockpit.BriefDecision]
    let overnight: [Overnight]

    init(decisions: [Cockpit.BriefDecision], overnight: [Cockpit.OvernightAction], zone: TimeZone = .current) {
        self.decisions = Self.byDeadline(decisions)
        self.overnight = overnight.enumerated().map { index, row in
            Overnight(id: row.id, number: String(format: "%02d", index + 1), project: row.topicName,
                      text: row.text, time: Clock.hourMinute(row.at, zone: zone) ?? row.at.rawValue)
        }
    }

    /// Due time first, undated last, otherwise the hub's order.
    static func byDeadline(_ rows: [Cockpit.BriefDecision]) -> [Cockpit.BriefDecision] {
        func deadline(_ row: Cockpit.BriefDecision) -> Date {
            guard let date = row.dueAt.date, date.timeIntervalSince1970 != 0 else { return .distantFuture }
            return date
        }
        return rows.enumerated()
            .sorted { (deadline($0.element), $0.offset) < (deadline($1.element), $1.offset) }
            .map(\.element)
    }
}

struct PhoneBriefMasthead {
    let title: String
    let article: String?
    let name: String
    let nextBriefLine: String?

    init(_ brief: Cockpit.BriefView, zone: TimeZone = .current) {
        let supplied = brief.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if supplied.isEmpty {
            let day = brief.at.date.flatMap { Clock.wall($0, in: zone) }.map(Clock.weekday)
            title = day.map { "The \($0) Brief" } ?? "Brief"
        } else {
            title = supplied
        }
        let words = title.split(maxSplits: 1, whereSeparator: \.isWhitespace)
        article = words.count == 2 && words[0].lowercased() == "the" ? String(words[0]) : nil
        name = article == nil ? title : String(words[1])

        if let at = brief.at.date, let next = brief.nextBriefAt.date, next > at,
           let hour = Clock.hourMinute(brief.nextBriefAt, zone: zone) {
            let cadence = brief.cadence.trimmingCharacters(in: .whitespacesAndNewlines)
            nextBriefLine = cadence.isEmpty ? "Next brief at \(hour)." : "Next brief at \(hour). \(cadence)"
        } else {
            nextBriefLine = nil
        }
    }
}

/// The overview is the entrance to the existing question path.
struct PhoneBrief: View {
    let workspace: PhoneWorkspace
    let session: PhoneSession
    @Binding var tabs: PhoneTabs
    @State private var capturePositioned = false

    var body: some View {
        Group {
            if session.captureScreen == 12 {
                calm(nil)
            } else if session.captureScreen == 19, let brief = workspace.brief.view {
                // The page of a brief that asks nothing.
                PhoneDone(workspace: workspace, brief: brief, tabs: $tabs, captureScreen: 19)
            } else if let brief = workspace.brief.view {
                page(brief)
                    .safeAreaInset(edge: .top, spacing: 0) {
                        if let failure = workspace.brief.readFailure { savedDataNotice(failure) }
                    }
            } else {
                calm(workspace.brief.readFailure)
            }
        }
        .background(PhoneColor.background.ignoresSafeArea())
        .onChange(of: workspace.questions.page) {
            if workspace.questions.page == .list { tabs.inBrief = true }
        }
        .onChange(of: workspace.brief.view?.at, initial: true) { _, at in
            guard at != nil, !capturePositioned else { return }
            capturePositioned = true
            prepareCapture()
        }
    }

    @ViewBuilder private func page(_ brief: Cockpit.BriefView) -> some View {
        if tabs.inBrief || (session.captureScreen ?? 60) < 60 {
            path(brief)
        } else {
            PhoneOverview(workspace: workspace, brief: brief, tabs: $tabs)
        }
    }

    @ViewBuilder private func path(_ brief: Cockpit.BriefView) -> some View {
        switch workspace.questions.page {
        case .question(let id):
            PhoneCover(workspace: workspace, brief: brief, id: id, tabs: $tabs,
                       captureScreen: session.captureScreen)
        case .list:
            PhoneQuestionList(workspace: workspace, brief: brief, tabs: $tabs,
                              captureScreen: session.captureScreen)
        case .done:
            PhoneDone(workspace: workspace, brief: brief, tabs: $tabs, captureScreen: session.captureScreen)
        }
    }

    /// Loading, failed and offline: the same look, and nothing invented.
    private func calm(_ failure: HubFailure?) -> some View {
        ZStack {
            PhoneBackdrop(painting: PhonePainting(index: PhonePainting.seaport, artwork: nil, hub: workspace.hub),
                          height: 420)
            ScrollView {
                VStack(spacing: 14) {
                    Color.clear.frame(height: 250)
                    if let failure {
                        PhoneCoverTitle(title: "Can’t read the brief", size: 36)
                        Group {
                            if case .unreachable = failure { Text(session.unreachableMessage) }
                            else { Text(failure.words(record: "brief")) }
                        }
                        .phoneSans(17).multilineTextAlignment(.center).phoneWrap()
                        Button { Task { await workspace.refresh() } } label: {
                            PhoneActionButton(title: "Try again", tone: .ink)
                        }
                        .buttonStyle(.plain)
                        Button { session.changeAddress() } label: {
                            PhoneActionButton(title: "Change address", tone: .quiet, wide: false)
                        }
                        .buttonStyle(.plain)
                    } else {
                        PhoneCoverTitle(title: "Reading the brief", size: 36)
                        ProgressView()
                    }
                }
                .foregroundStyle(PhoneColor.text)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 24)
                .phoneScrim()
                .phoneCaptureReady([12, 13].contains(session.captureScreen ?? 0) ? session.captureScreen : nil)
            }
            .refreshable { await workspace.refresh() }
        }
    }

    private func savedDataNotice(_ failure: HubFailure) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Group {
                if case .unreachable = failure { Text(session.unreachableMessage) }
                else { Text(failure.words(record: "brief")) }
            }
            .phoneSans(14).phoneWrap()
            HStack(spacing: 18) {
                Button("Try again") { Task { await workspace.refresh() } }.frame(minHeight: 44)
                Button("Change address") { session.changeAddress() }.frame(minHeight: 44)
            }
            .phoneSans(14, weight: 600)
        }
        .foregroundStyle(PhoneColor.text)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 22)
        .padding(.top, 8)
        .background(PhoneColor.surface)
    }

    private func prepareCapture() {
        #if DEBUG
        guard let screen = session.captureScreen else { return }
        let first = workspace.questions.order.first
        switch screen {
        case 2: workspace.questions.openList()
        case 3, 4, 6, 7, 8, 9, 10, 20:
            if let first { tabs.path = [.decision(first)] }
        case 14: workspace.questions.later()
        case 11: Task { await answerEverything() }
        default: break
        }
        #endif
    }

    #if DEBUG
    private func answerEverything() async {
        for _ in workspace.questions.order {
            guard case .question(let id) = workspace.questions.page else { return }
            let model = DecisionModel(hub: workspace.hub, id: id)
            await model.load()
            guard let row = PhoneChoices(model: model).rows.first else { return }
            _ = await workspace.answer(id, row.choice, shownLabel: row.label)
            workspace.finishSaved()
        }
        await workspace.refresh()
    }
    #endif
}

/// One question, full screen.
private struct PhoneCover: View {
    let workspace: PhoneWorkspace
    let brief: Cockpit.BriefView
    let id: Cockpit.DecisionId
    @Binding var tabs: PhoneTabs
    let captureScreen: Int?
    @Environment(\.dynamicTypeSize) private var typeSize

    private var row: Cockpit.BriefDecision? { workspace.row(id) }
    private var stillOpen: Bool { workspace.decisionRows.contains { $0.id == id && $0.state == .open } }
    private var large: Bool { typeSize.isAccessibilitySize }

    var body: some View {
        GeometryReader { screen in
            ZStack {
                PhoneBackdrop(painting: PhonePainting(
                    index: workspace.questions.painting(id, briefIndex: Int(brief.artwork.index)),
                    artwork: brief.artwork, hub: workspace.hub
                ), height: (screen.size.height + screen.safeAreaInsets.top) * (large ? 0.4 : 0.82))
                VStack(spacing: 0) {
                    PhonePathHeader(title: PhoneBriefMasthead(brief, zone: workspace.officeZone).name) {
                        PhoneWorkspaceName(workspace: workspace)
                    } trailing: {
                        PhoneCountButton(path: workspace.questions) { workspace.questions.openList() }
                    }
                    PhoneSegments(path: workspace.questions).padding(.top, 4)
                    GeometryReader { room in
                        ScrollView {
                            VStack(spacing: 0) {
                                Spacer(minLength: large ? 24 : 96)
                                words.phoneScrim().id(id).phoneArrives()
                                if large { actions.padding(.top, 20) }
                            }
                            .frame(maxWidth: .infinity, minHeight: room.size.height)
                        }
                        .scrollBounceBehavior(.basedOnSize)
                        .refreshable { await workspace.refresh() }
                    }
                    if !large { actions }
                }
            }
            .contentShape(Rectangle())
            .simultaneousGesture(DragGesture(minimumDistance: 30).onEnded { drag in
                switch PhoneSwipe(drag.translation) {
                case .later: workspace.questions.later()
                case .back: workspace.questions.previous()
                case nil: break
                }
            })
        }
        .phoneCaptureReady([1, 5, 14].contains(captureScreen ?? 0) && tabs.path.isEmpty ? captureScreen : nil)
    }

    private var words: some View {
        VStack(spacing: 14) {
            if let row {
                TimelineView(.periodic(from: .now, by: 30)) { tick in
                    PhoneTopicLine(topic: row.topicName, due: row.dueAt,
                                   now: workspace.brief.hubTime(at: tick.date) ?? tick.date,
                                   zone: workspace.officeZone)
                }
                PhoneCoverTitle(title: row.title, size: 42.5)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("cover-title")
                if !stillOpen {
                    Text("This question is no longer open.").phoneSans(18).phoneWrap()
                        .foregroundStyle(PhoneColor.text)
                } else if !row.context.isEmpty {
                    Text(row.context)
                        .phoneSans(18)
                        .foregroundStyle(PhoneColor.text)
                        .lineSpacing(5)
                        .multilineTextAlignment(.center)
                        .phoneWrap()
                }
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 24)
        .padding(.bottom, 22)
    }

    private var actions: some View {
        VStack(spacing: 6) {
            if stillOpen {
                Button { workspace.questions.later() } label: {
                    HStack(spacing: 6) {
                        Text("Later").phoneSans(16)
                        IconView(name: "right", size: 18).accessibilityHidden(true)
                    }
                    .foregroundStyle(PhoneColor.secondary)
                    .frame(minWidth: 88, minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("later")
                Button { tabs.path.append(.decision(id)) } label: {
                    let minutes = row?.minutes ?? 0
                    PhoneActionButton(title: minutes > 0 ? "Read the brief \u{B7} \(minutes) min" : "Read the brief",
                                      arrow: true)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("read-brief")
            } else {
                Button { workspace.questions.advance() } label: {
                    PhoneActionButton(title: "Next", arrow: true)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("next-question")
            }
        }
        .padding(.horizontal, 22)
        .padding(.bottom, 12)
    }
}

/// The seaport head of the list and the done page.
struct PhoneDayHead: View {
    let workspace: PhoneWorkspace
    let brief: Cockpit.BriefView
    let title: AnyView
    let spoken: String
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 10) {
                    workspaceName.fixedSize()
                    Spacer(minLength: 8)
                    date.fixedSize()
                }
                VStack(alignment: .leading, spacing: 4) {
                    workspaceName
                    date
                }
            }
            .frame(minHeight: 52)
            Spacer(minLength: typeSize.isAccessibilitySize ? 24 : 150)
            title
                .phoneSerif(45.5, relativeTo: .largeTitle)
                .foregroundStyle(PhoneColor.white)
                .tracking(-1.3)
                .phoneWrap()
                .dynamicTypeSize(...DynamicTypeSize.accessibility1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityLabel(spoken)
                .accessibilityAddTraits(.isHeader)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 22)
        .background {
            PhoneBackdrop(painting: PhonePainting(index: PhonePainting.seaport, artwork: nil, hub: workspace.hub),
                          height: typeSize.isAccessibilitySize ? 180 : 306,
                          veil: typeSize.isAccessibilitySize ? .cover : .title)
        }
    }

    private var workspaceName: some View {
        HStack(spacing: 10) {
            IconView(name: "mark", size: 21).foregroundStyle(PhoneColor.sun).accessibilityHidden(true)
            Text(workspace.office?.workspace.name ?? "").phoneSans(16, weight: 600).phoneWrap()
        }
        .foregroundStyle(PhoneColor.white)
    }

    private var date: some View {
        let zone = workspace.officeZone
        let now = workspace.hub.hubNow ?? .now
        let year = Clock.wall(now, in: zone)?.year ?? 0
        let label = Clock.dayMonthYear(brief.at, zone: zone) ?? ""
        let day = label.hasSuffix(" \(year)") ? String(label.dropLast(5)) : label
        let hour = Clock.hourMinute(brief.at, zone: workspace.officeZone) ?? ""
        return Text("\(day) \u{B7} \(hour)").phoneSans(15).monospacedDigit()
            .foregroundStyle(PhoneColor.text)
    }
}

/// The italic sun word of a large title, scaled with the title.
struct PhoneSunTitle: View {
    let plain: String
    let sun: String
    @ScaledMetric(relativeTo: .largeTitle) private var size: CGFloat = 45.5

    var body: some View {
        let word = Text(sun).font(Fonts.serif(size, italic: true)).foregroundStyle(PhoneColor.sun)
        Text("\(plain) \(word)")
    }
}

@MainActor func phoneSection(_ title: String) -> some View {
    Text(title).phoneSerif(26.5, italic: true).foregroundStyle(PhoneColor.white)
        .phoneWrap().accessibilityAddTraits(.isHeader)
}

@MainActor var phoneRule: some View {
    Rectangle().fill(PhoneColor.line2).frame(height: 1).accessibilityHidden(true)
}

/// What this sitting answered, with Take back while the hub allows it.
private struct PhoneReceipts: View {
    let workspace: PhoneWorkspace
    let answers: [PhoneSittingAnswer]
    @State private var sending: Set<Cockpit.DecisionId> = []
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(answers) { answer in
                if answer.id != answers.first?.id { phoneRule }
                let layout = typeSize >= .xxLarge
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 12))
                layout {
                    VStack(alignment: .leading, spacing: 5) {
                        Text(answer.topic).phoneSans(14).foregroundStyle(PhoneColor.secondary).phoneWrap()
                        Text(answer.words).phoneSans(17, weight: 600).foregroundStyle(PhoneColor.white)
                            .lineLimit(3)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityElement(children: .combine)
                    if answer.canUndo {
                        Button {
                            guard sending.insert(answer.id).inserted else { return }
                            Task {
                                _ = await workspace.takeBack(answer.id)
                                sending.remove(answer.id)
                            }
                        } label: {
                            PhoneActionButton(title: "Take back", tone: .quiet, wide: false, small: true)
                        }
                        .buttonStyle(.plain)
                        .disabled(sending.contains(answer.id))
                        .accessibilityIdentifier("brief-take-back")
                    }
                }
                .padding(.vertical, 14)
                if let failure = workspace.quickAnswerFailure(answer.id) {
                    Text(failure).phoneSans(14).foregroundStyle(PhoneColor.secondary).phoneWrap()
                }
            }
        }
    }
}

/// Every question of the brief, also those the person cannot decide.
private struct PhoneQuestionList: View {
    let workspace: PhoneWorkspace
    let brief: Cockpit.BriefView
    @Binding var tabs: PhoneTabs
    let captureScreen: Int?
    @State private var position = ScrollPosition()
    @Environment(\.dynamicTypeSize) private var typeSize

    @ViewBuilder private var oneAtATime: some View {
        Button { workspace.questions.closeList() } label: {
            PhoneActionButton(title: workspace.questions.current == nil ? "All done" : "One at a time",
                              tone: .ink, arrow: true)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("one-at-a-time")
        .padding(.horizontal, 22)
        .padding(.vertical, 12)
        .background(PhoneColor.background)
    }

    var body: some View {
        let rows = PhoneBriefRows(decisions: workspace.decisionRows, overnight: []).decisions
        let mine = rows.filter { $0.state == .open && $0.canDecide }
        let answers = workspace.answers
        let others = rows.filter { row in
            !(row.state == .open && row.canDecide) && !answers.contains { $0.id == row.id }
        }
        let masthead = PhoneBriefMasthead(brief, zone: workspace.officeZone)
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                PhoneDayHead(workspace: workspace, brief: brief, title: title(masthead.name), spoken: masthead.name)
                VStack(alignment: .leading, spacing: 0) {
                    heading(mine)
                        .padding(.top, 18)
                        .padding(.bottom, 12)
                    ForEach(Array((mine + others).enumerated()), id: \.element.id) { index, row in
                        if index > 0 { phoneRule }
                        question(row, emphasized: index == 0 && !mine.isEmpty)
                    }
                    if !answers.isEmpty {
                        phoneSection("Your answers").padding(.top, 24)
                        PhoneReceipts(workspace: workspace, answers: answers)
                    }
                    if typeSize.isAccessibilitySize { oneAtATime.padding(.horizontal, -22) }
                }
                .padding(.horizontal, 22)
                .padding(.bottom, 20)
            }
        }
        .scrollPosition($position)
        .onChange(of: tabs.topRequest) {
            if tabs.selected == .brief { position.scrollTo(edge: .top) }
        }
        .refreshable { await workspace.refresh() }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if !typeSize.isAccessibilitySize { oneAtATime }
        }
        .phoneCaptureReady(captureScreen == 2 ? captureScreen : nil)
    }

    @MainActor private func title(_ name: String) -> AnyView {
        guard name.hasSuffix(" Brief") else { return AnyView(Text(name)) }
        return AnyView(PhoneSunTitle(plain: String(name.dropLast(6)), sun: "Brief"))
    }

    private func heading(_ mine: [Cockpit.BriefDecision]) -> some View {
        let minutes = mine.reduce(0) { $0 + $1.minutes }
        return ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline) {
                phoneSection("\(mine.count) to decide").fixedSize()
                Spacer(minLength: 8)
                if minutes > 0 { about(minutes).fixedSize() }
            }
            VStack(alignment: .leading, spacing: 4) {
                phoneSection("\(mine.count) to decide")
                if minutes > 0 { about(minutes) }
            }
        }
    }

    private func about(_ minutes: Int64) -> some View {
        Text("About \(minutes) min").phoneSans(15).foregroundStyle(PhoneColor.muted)
    }

    private func question(_ row: Cockpit.BriefDecision, emphasized: Bool) -> some View {
        Button {
            workspace.questions.show(row.id)
            tabs.path.append(.decision(row.id))
        } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 5) {
                    meta(row)
                    if emphasized {
                        Text(row.title).phoneSerif(25, relativeTo: .title2).foregroundStyle(PhoneColor.white)
                            .phoneWrap()
                    } else {
                        Text(row.title).phoneSans(17, weight: 600).foregroundStyle(PhoneColor.white).phoneWrap()
                    }
                    if !row.context.isEmpty {
                        Text(row.context).phoneSerif(17, relativeTo: .body).foregroundStyle(PhoneColor.secondary)
                            .lineSpacing(6).phoneWrap()
                    }
                    if let note = note(row) {
                        Text(note).phoneSans(14).foregroundStyle(PhoneColor.muted).phoneWrap()
                    }
                }
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                IconView(name: "right", size: 20).foregroundStyle(PhoneColor.muted).accessibilityHidden(true)
            }
            .padding(.vertical, emphasized ? 20 : 16)
            .padding(.horizontal, emphasized ? 16 : 0)
            .background(PhoneColor.surface.opacity(emphasized ? 1 : 0),
                        in: RoundedRectangle(cornerRadius: 22, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("open-decision")
    }

    private func meta(_ row: Cockpit.BriefDecision) -> some View {
        TimelineView(.periodic(from: .now, by: 30)) { tick in
            let due = PhoneDue(due: row.dueAt, now: workspace.brief.hubTime(at: tick.date) ?? tick.date,
                               zone: workspace.officeZone)
            let when = Clock.dueDisplay(row.dueAt, now: workspace.brief.hubTime(at: tick.date) ?? tick.date,
                                        zone: workspace.officeZone).words
            let layout = AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
            let line = layout {
                Text(row.topicName).phoneSerif(18, italic: true, relativeTo: .body)
                    .foregroundStyle(PhoneColor.secondary)
                if when != "No deadline" {
                    Text("\u{B7}")
                    Text(when).foregroundStyle(due.showsWarning ? PhoneColor.warn : PhoneColor.muted)
                        .accessibilityLabel(due.words)
                }
                if row.minutes > 0 {
                    Text("\u{B7}")
                    Text("\(row.minutes) min")
                }
            }
            ViewThatFits(in: .horizontal) {
                line.fixedSize()
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.topicName).phoneSerif(18, italic: true, relativeTo: .body)
                        .foregroundStyle(PhoneColor.secondary).phoneWrap()
                    Text(PhoneDue.line(when == "No deadline" ? "" : when, compact: false, minutes: row.minutes))
                        .foregroundStyle(due.showsWarning ? PhoneColor.warn : PhoneColor.muted).phoneWrap()
                }
            }
            .phoneSans(14)
            .foregroundStyle(PhoneColor.muted)
        }
    }

    /// Why a row is not on the question path.
    private func note(_ row: Cockpit.BriefDecision) -> String? {
        if row.state == .expired { return "Expired" }
        if row.state != .open { return row.doneNote.isEmpty ? "Answered" : row.doneNote }
        if !row.canDecide { return row.whyYours.isEmpty ? "Someone else decides this." : row.whyYours }
        return nil
    }
}

private struct PhoneDone: View {
    let workspace: PhoneWorkspace
    let brief: Cockpit.BriefView
    @Binding var tabs: PhoneTabs
    let captureScreen: Int?
    @State private var position = ScrollPosition()

    var body: some View {
        let done = PhoneDonePage(brief: brief, answers: workspace.answers, zone: workspace.officeZone)
        let waiting = workspace.decisionRows.filter { $0.state == .open && !$0.canDecide }.count
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                PhoneDayHead(workspace: workspace, brief: brief, title: AnyView(PhoneSunTitle(plain: "All", sun: "done")),
                             spoken: "All done")
                VStack(alignment: .leading, spacing: 0) {
                    if !done.answers.isEmpty {
                        phoneSection("Your answers").padding(.top, 18).padding(.bottom, 4)
                        PhoneReceipts(workspace: workspace, answers: done.answers)
                    }
                    if !done.overnight.isEmpty {
                        phoneSection("Overnight").padding(.top, 24).padding(.bottom, 8)
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(done.overnight, id: \.id) { row in
                                Text(row.text).phoneSerif(19, relativeTo: .body).foregroundStyle(PhoneColor.text)
                                    .phoneWrap()
                            }
                        }
                    }
                    if waiting > 0 {
                        Button { workspace.questions.openList() } label: {
                            PhoneActionButton(title: "\(waiting) waiting for others", tone: .quiet, wide: false)
                        }
                        .buttonStyle(.plain)
                        .padding(.top, 24)
                    }
                    if let next = done.nextBrief {
                        phoneRule.padding(.vertical, 20)
                        ViewThatFits(in: .horizontal) {
                            HStack {
                                Text("Next brief").phoneSans(16, weight: 600).fixedSize()
                                Spacer(minLength: 8)
                                Text(next).phoneSans(16).fixedSize()
                            }
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Next brief").phoneSans(16, weight: 600)
                                Text(next).phoneSans(16)
                            }
                        }
                        .foregroundStyle(PhoneColor.text)
                        .accessibilityElement(children: .combine)
                    }
                }
                .padding(.horizontal, 22)
                .padding(.bottom, 24)
            }
        }
        .scrollPosition($position)
        .onChange(of: tabs.topRequest) {
            if tabs.selected == .brief { position.scrollTo(edge: .top) }
        }
        .refreshable { await workspace.refresh() }
        .phoneCaptureReady(captureScreen == 19 || (captureScreen == 11 && done.answers.count == 3)
                           ? captureScreen : nil)
    }
}

/// The workspace's name at the left of a header.
struct PhoneWorkspaceName: View {
    let workspace: PhoneWorkspace

    var body: some View {
        Text(workspace.office?.workspace.name ?? "").phoneSans(16, weight: 600)
            .lineLimit(1).minimumScaleFactor(0.7)
    }
}
