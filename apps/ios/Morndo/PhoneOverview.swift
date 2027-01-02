import SwiftUI

struct PhoneOverview: View {
    let workspace: PhoneWorkspace
    let brief: Cockpit.BriefView
    @Binding var tabs: PhoneTabs
    @State private var position = ScrollPosition()
    @State private var moreBurns = false

    #if DEBUG
    @State private var projectOffset: CGFloat = 0
    #endif

    private var sheet: Cockpit.OverviewSheet? { workspace.sheetRead.sheet }
    private var project: Cockpit.OverviewProject? { tabs.projectID.flatMap { sheet?.project(for: $0) } }

    var body: some View {
        ZStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    head
                    TimelineView(.everyMinute) { tick in
                        let now = workspace.hub.now(at: tick.date) ?? tick.date
                        let queue = PhoneQueue(workspace.previewRows, now: now)
                        VStack(alignment: .leading, spacing: 0) {
                            introduction(now)
                            if let sheet { burns(sheet) }
                            questions(queue)
                            folds(queue.quiet, now: now)
                        }
                        .padding(.horizontal, 22)
                        .padding(.bottom, 24)
                    }
                }
                .coordinateSpace(name: "brief-content")
            }
            .scrollPosition($position)
            .clipped()
            .refreshable { await workspace.refresh() }
            .onChange(of: tabs.topRequest) {
                if tabs.selected == .brief { position.scrollTo(edge: .top) }
            }
            .opacity(project == nil ? 1 : 0)
            .accessibilityHidden(project != nil)
            .allowsHitTesting(project == nil)

            if let project {
                TimelineView(.everyMinute) { tick in
                    let now = workspace.hub.now(at: tick.date) ?? tick.date
                    PhoneProjectPage(project: project, zone: workspace.officeZone, now: now) {
                        tabs.projectID = nil
                    }
                }
                .refreshable { await workspace.refresh() }
            }
        }
        #if DEBUG
        .task(id: sheet?.at) {
            let args = ProcessInfo.processInfo.arguments
            if args.contains("--overview-question"), sheet != nil, tabs.path.isEmpty,
               let row = workspace.decisionRows.first(where: { $0.id.rawValue == "d1" }) {
                workspace.questions.show(row.id)
                tabs.path.append(.decision(row.id))
            }
            if args.contains("--overview-project") { tabs.projectID = sheet?.projects.first?.id }
            if args.contains("--overview-projects") {
                try? await Task.sleep(for: .milliseconds(500))
                position.scrollTo(y: projectOffset)
            }
            if args.contains("--overview-bottom") {
                try? await Task.sleep(for: .milliseconds(500))
                position.scrollTo(edge: .bottom)
            }
        }
        #endif
        .onChange(of: project?.id) { _, value in
            if value == nil { tabs.projectID = nil }
        }
        .foregroundStyle(PhoneColor.text)
    }

    private var head: some View {
        let name = PhoneBriefMasthead(brief, zone: workspace.officeZone).name
        let title = name.hasSuffix(" Brief")
            ? AnyView(PhoneSunTitle(plain: String(name.dropLast(6)), sun: "Brief").lineLimit(1).minimumScaleFactor(0.65)) : AnyView(Text(name))
        return PhoneDayHead(workspace: workspace, brief: brief, title: title, spoken: name)
    }

    @ViewBuilder private func introduction(_ now: Date) -> some View {
        let read = workspace.sheetRead
        let written = brief.written.flatMap { $0.state == .here ? $0.lede : nil }
        let sentence = [sheet?.lede, written, brief.lede].compactMap { $0 }
            .first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? ""
        if !sentence.isEmpty {
            Text(verbatim: together(sentence)).phoneSerif(21, relativeTo: .body).phoneWrap()
                .foregroundStyle(PhoneColor.secondary).padding(.top, 10)
        }
        if let sheet, read.saved || read.old(now) {
            let when = PhoneDates.stamp(sheet.at, now: now, zone: workspace.officeZone)
            Text("From \(when)").phoneSans(15).phoneWrap().padding(.top, 8)
        }
    }

    @ViewBuilder private func questions(_ queue: PhoneQueue) -> some View {
        if !queue.decisions.isEmpty {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                phoneSection("Yours to decide")
                Spacer(minLength: 0)
                Text("\(queue.decisions.count)").phoneSans(15).foregroundStyle(PhoneColor.secondary)
            }
            .padding(.top, sheet?.burns.isEmpty == false ? 30 : 20)
            .padding(.bottom, 3)
            rows(queue.preview)
            if queue.more > 0 {
                Text("and \(queue.more) more").phoneSans(15).foregroundStyle(PhoneColor.secondary)
            }
        }
        Button {
            workspace.questions.closeList()
            tabs.inBrief = true
        } label: {
            PhoneActionButton(title: "Open brief", tone: queue.quiet ? .quiet : .sun, arrow: true)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("open-brief")
        .padding(.top, queue.decisions.isEmpty ? 20 : 16)
        if !queue.tasks.isEmpty {
            phoneSection("Only you can do").padding(.top, 30).padding(.bottom, 3)
            rows(queue.tasks)
        }
    }

    private func rows(_ rows: [Cockpit.BriefDecision]) -> some View {
        ForEach(rows, id: \.id) { row in
            Button {
                workspace.questions.show(row.id)
                tabs.path.append(.decision(row.id))
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    Text(row.topicName).phoneSerif(18, italic: true, relativeTo: .body)
                        .foregroundStyle(PhoneColor.secondary)
                    Text(verbatim: row.title).phoneSans(17, weight: 600).foregroundStyle(PhoneColor.white)
                    if row.need == .task {
                        PhoneDue(due: row.dueAt, now: workspace.hub.hubNow ?? .now,
                                 compact: true, minutes: row.minutes, zone: workspace.officeZone)
                            .phoneSans(14).foregroundStyle(PhoneColor.warn)
                    }
                }
                .phoneWrap()
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .padding(.vertical, 9)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier((row.need == .task ? "task-" : "preview-") + row.id.rawValue)
            if row.need != .task || row.id != rows.last?.id { phoneRule }
        }
    }

    @ViewBuilder private func burns(_ sheet: Cockpit.OverviewSheet) -> some View {
        let rows = sheet.burns.filter { sheet.project(for: $0.project) != nil }
        ForEach(Array(rows.prefix(moreBurns ? rows.count : 1).enumerated()), id: \.offset) { _, burn in
            Button { tabs.projectID = burn.project } label: {
                HStack {
                    VStack(alignment: .leading, spacing: 5) {
                        if let name = sheet.project(for: burn.project)?.name {
                            Text(verbatim: name).phoneSerif(18, italic: true).foregroundStyle(PhoneColor.secondary)
                        }
                        Text(verbatim: together(burn.detail)).phoneSans(16).foregroundStyle(PhoneColor.warn)
                    }
                    .phoneWrap().frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    IconView(name: "right", size: 18).accessibilityHidden(true)
                }
                .padding(16)
                .background(PhoneColor.field, in: RoundedRectangle(cornerRadius: PhoneRadius.primary))
                .padding(.top, 20)
                .accessibilityLabel([sheet.project(for: burn.project)?.name, burn.title, burn.detail].compactMap { $0 }.joined(separator: ", "))
            }
            .buttonStyle(.plain)
        }
        if rows.count > 1 {
            Button(moreBurns ? "Show fewer" : "and \(rows.count - 1) more") { moreBurns.toggle() }
                .frame(minHeight: 44).phoneSans(16, weight: 600)
        }
    }

    @ViewBuilder private func folds(_ quiet: Bool, now: Date) -> some View {
        let year = Clock.wall(now, in: workspace.officeZone)?.year ?? 0
        if let sheet, !sheet.projects.isEmpty {
            fold("Projects", count: "\(sheet.projects.count)", quiet: quiet) {
                ForEach(sheet.projects, id: \.id) { project in
                    if project.id != sheet.projects.first?.id { phoneRule }
                    Button { tabs.projectID = project.id } label: {
                        PhoneProjectRow(project: project, year: year)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("project-\(project.id)")
                    #if DEBUG
                    .onGeometryChange(for: CGFloat.self) { area in
                        area.frame(in: .named("brief-content")).minY
                    } action: { offset in
                        if project.id == sheet.projects.first?.id { projectOffset = max(0, offset - 52) }
                    }
                    #endif
                }
            }
        }
        if let usage = workspace.usage.view {
            let accounts = PhoneUsage.ordered(usage)
            let total = accounts.count
            if total > 0 {
                let readings = accounts.map { PhoneWeek.used($0.meters) }
                fold("Usage", count: "\(total)", detail: PhoneWeek.summary(readings)) {
                    ForEach(Array(accounts.enumerated()), id: \.offset) { _, account in
                        let meter = account.meters.max { $0.used < $1.used }
                        let reading = meter.map { "\($0.what) · \(PhoneUsage.value($0))" } ?? "No reading yet"
                        usageRow(account.name, reading)
                    }
                    Button { tabs.select(.usage) } label: {
                        PhoneActionButton(title: "Open Usage", tone: .quiet, wide: false)
                    }
                    .buttonStyle(.plain).padding(.vertical, 8)
                }
            }
        }
        if let work = sheet?.work {
            let providers = work.providers.filter { !$0.days.isEmpty }
            if !providers.isEmpty {
                let city = work.zone.split(separator: "/").last.map { $0.replacingOccurrences(of: "_", with: " ") } ?? work.zone
                fold("When your agents work", detail: "Hour by hour, \(city) time") {
                    ForEach(Array(providers.enumerated()), id: \.offset) { _, provider in
                        PhoneWork(provider: provider, year: year)
                    }
                }
            }
        }
        if let sheet, !sheet.shipped.isEmpty {
            let since = PhoneDates.stamp(sheet.shippedSince, now: now, zone: workspace.officeZone)
            fold("Shipped", count: "\(sheet.shipped.count)", detail: "Since " + since) {
                ForEach(Array(sheet.shipped.enumerated()), id: \.offset) { _, item in
                    overviewLine(sheet.project(for: item.project)?.name ?? "", item.text)
                }
            }
        }
    }

    private func usageRow(_ name: String, _ reading: String) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack {
                Text(name).phoneSans(16, weight: 600).fixedSize()
                Spacer()
                Text(reading).phoneSans(15).foregroundStyle(PhoneColor.secondary).fixedSize()
            }
            overviewLine(name, reading)
        }
        .frame(minHeight: 44)
        .accessibilityElement(children: .combine)
    }

    private func fold<Content: View>(_ name: String, count: String? = nil, detail: String? = nil, quiet: Bool = false,
                                     @ViewBuilder content: () -> Content) -> some View {
        // Preserve the saved choice from the previous date-based heading.
        let key = name == "Shipped" ? "Shipped since yesterday" : name
        let office = workspace.foldScope + "/" + (workspace.office?.workspace.id ?? "")
        return PhoneFold(name: key, title: name, count: count, detail: detail, quiet: quiet, folds: PhoneFolds(office: office), content: content())
            .id(office + key)
    }
}

private struct PhoneFold<Content: View>: View {
    let name: String
    let title: String
    let count: String?
    let detail: String?
    let quiet: Bool
    let folds: PhoneFolds
    let content: Content
    @State private var choice: Bool?

    var body: some View {
        #if DEBUG
        let expand = ProcessInfo.processInfo.arguments.contains("--overview-expand")
        #else
        let expand = false
        #endif
        let open = choice ?? (expand || folds.open(name, quiet: quiet))
        phoneRule.padding(.top, 16)
        Button {
            choice = !open
            folds.save(name, open: !open)
        } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        phoneSection(together(title))
                        if let count { Text(count).phoneSans(16).foregroundStyle(PhoneColor.secondary).fixedSize() }
                    }
                    if let detail {
                        Text(verbatim: together(detail)).phoneSans(15).phoneWrap().foregroundStyle(PhoneColor.secondary)
                    }
                }
                Spacer(minLength: 0)
                IconView(name: "right", size: 18).rotationEffect(.degrees(open ? -90 : 90)).accessibilityHidden(true)
            }
            .padding(.top, 12).padding(.bottom, open ? 12 : 0).frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("fold-\(name)")
        .accessibilityValue(open ? "Expanded" : "Collapsed")
        .onChange(of: quiet) { choice = nil }
        if open { content }
    }
}

private func together(_ sentence: String) -> String {
    guard sentence.count < 150, let space = sentence.lastIndex(of: " ") else { return sentence }
    return sentence.replacingCharacters(in: space...space, with: "\u{00a0}")
}

@MainActor func overviewLine(_ title: String, _ detail: String) -> some View {
    VStack(alignment: .leading, spacing: 4) {
        if !title.isEmpty { Text(verbatim: title).phoneSans(17, weight: 600).foregroundStyle(PhoneColor.white) }
        if !detail.isEmpty { Text(verbatim: detail).phoneSans(16).foregroundStyle(PhoneColor.secondary) }
    }
    .phoneWrap()
    .padding(.vertical, 8)
    .accessibilityElement(children: .combine)
}

private struct PhoneWork: View {
    let provider: Cockpit.OverviewWorkProvider
    let year: Int

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(verbatim: provider.provider).phoneSans(17, weight: 600).phoneWrap()
            Grid(horizontalSpacing: 7, verticalSpacing: 3) {
                GridRow {
                    Color.clear.frame(width: 1, height: 1)
                    HStack(spacing: 2) {
                        ForEach([0, 6, 12, 18], id: \.self) { mark in
                            Text("\(mark)").phoneSans(12).frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
                ForEach(Array(provider.days.enumerated()), id: \.offset) { _, day in
                    GridRow {
                        let stamp = Cockpit.Timestamp(day.date + "T12:00:00Z")
                        let weekday = Clock.wall(stamp, here: .gmt).map { String(Clock.weekday($0).prefix(3)) } ?? ""
                        Text(weekday).phoneSans(13)
                        HStack(spacing: 2) {
                            ForEach(0..<24, id: \.self) { hour in
                                let level = day.percent(hour)
                                RoundedRectangle(cornerRadius: 2, style: .continuous)
                                    .fill(level.map { PhoneColor.ok.opacity($0 / 100) } ?? .clear)
                                    .background(PhoneColor.fill.opacity(level == nil ? 0.4 : 1),
                                                in: RoundedRectangle(cornerRadius: 2, style: .continuous))
                            }
                        }
                        .frame(height: 15)
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(day.spoken(year: year))
                }
            }
            .foregroundStyle(PhoneColor.secondary)
        }
        .padding(.bottom, 12)
    }
}
