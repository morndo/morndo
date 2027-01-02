import SwiftUI

struct PhoneOverview: View {
    let workspace: PhoneWorkspace
    let brief: Cockpit.BriefView
    @Binding var tabs: PhoneTabs
    @State private var position = ScrollPosition()
    @State private var moreBurns = false

    private var sheet: PhoneOverviewSheet? { workspace.sheetRead.sheet }
    private var project: PhoneOverviewSheet.Project? { tabs.projectID.flatMap { sheet?.project(for: $0) } }

    var body: some View {
        ZStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    head
                    TimelineView(.everyMinute) { tick in
                        let now = workspace.hub.now(at: tick.date) ?? tick.date
                        let queue = PhoneQueue(workspace.decisionRows, now: now)
                        VStack(alignment: .leading, spacing: 0) {
                            introduction(now)
                            if let sheet { burns(sheet) }
                            questions(queue)
                            folds(queue.quiet)
                        }
                        .padding(.horizontal, 22)
                        .padding(.bottom, 24)
                    }
                }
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
                PhoneProjectPage(project: project, zone: workspace.officeZone) {
                    tabs.projectID = nil
                }
                .refreshable { await workspace.refresh() }
            }
        }
        #if DEBUG
        .task(id: sheet?.at) {
            let args = ProcessInfo.processInfo.arguments
            if args.contains("--overview-project") { tabs.projectID = sheet?.projects.first?.id }
            if args.contains("--overview-projects") {
                try? await Task.sleep(for: .milliseconds(500))
                position.scrollTo(id: sheet?.projects.first?.id ?? "", anchor: .top)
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
            Text(verbatim: sentence).phoneSerif(21, relativeTo: .body).phoneWrap()
                .foregroundStyle(PhoneColor.secondary).padding(.top, 10)
        }
        if let sheet, read.saved || read.old(now) {
            let time = Clock.dayMonthYear(sheet.at, zone: workspace.officeZone) ?? sheet.at.rawValue
            let hour = Clock.hourMinute(sheet.at, zone: workspace.officeZone) ?? ""
            let age = read.old(now) ? " · Over 24 hours old" : ""
            Text("Last update from \(time) \(hour)\(age)").phoneSans(15).phoneWrap().padding(.top, 8)
        }
    }

    @ViewBuilder private func questions(_ queue: PhoneQueue) -> some View {
        if !queue.decisions.isEmpty {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                phoneSection("Yours to decide")
                Spacer(minLength: 0)
                Text("\(queue.decisions.count)").phoneSans(15).foregroundStyle(PhoneColor.secondary)
            }
            .padding(.top, 18)
            rows(queue.preview)
            if queue.more > 0 {
                Text("and \(queue.more) more").phoneSans(15).foregroundStyle(PhoneColor.secondary)
            }
        }
        Button {
            workspace.questions.closeList()
            tabs.inBrief = true
        } label: {
            PhoneActionButton(title: "Open brief", arrow: true)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("open-brief")
        .padding(.vertical, 14)
        if !queue.tasks.isEmpty {
            phoneSection("Only you can do")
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
            phoneRule
        }
    }

    @ViewBuilder private func burns(_ sheet: PhoneOverviewSheet) -> some View {
        let rows = sheet.burns.filter { sheet.project(for: $0.project) != nil }
        ForEach(Array(rows.prefix(moreBurns ? rows.count : 1).enumerated()), id: \.offset) { _, burn in
            Button { tabs.projectID = burn.project } label: {
                VStack(alignment: .leading, spacing: 5) {
                    if let name = sheet.project(for: burn.project)?.name {
                        Text(verbatim: name).phoneSerif(18, italic: true).foregroundStyle(PhoneColor.secondary)
                    }
                    Text(verbatim: burn.title).phoneSans(17, weight: 600).foregroundStyle(PhoneColor.warn)
                    Text(verbatim: burn.detail).phoneSans(16)
                }
                .phoneWrap().frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .padding(.vertical, 8).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        if rows.count > 1 {
            Button(moreBurns ? "Show fewer" : "and \(rows.count - 1) more") { moreBurns.toggle() }
                .frame(minHeight: 44).phoneSans(16, weight: 600)
        }
    }

    @ViewBuilder private func folds(_ quiet: Bool) -> some View {
        if let sheet, !sheet.projects.isEmpty {
            fold("Projects", detail: "\(sheet.projects.count)", quiet: quiet) {
                ForEach(sheet.projects) { project in
                    Button { tabs.projectID = project.id } label: {
                        PhoneProjectRow(project: project)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("project-\(project.id)")
                    .id(project.id)
                    phoneRule
                }
            }
        }
        if let usage = workspace.usage.view {
            let accounts = usage.subscriptions + usage.keys
            let missing = PhoneUsage.missing(usage.missing)
            fold("Usage", detail: PhoneWeek.summary(accounts.map { PhoneWeek.used($0.meters) } + missing.map { _ in nil })) {
                ForEach(Array(accounts.enumerated()), id: \.offset) { _, account in
                    let week = PhoneWeek.used(account.meters)
                    overviewLine(account.name, week?.formatted(.percent) ?? "Week not known")
                }
                ForEach(missing, id: \.self) { name in
                    overviewLine(name, "No reading")
                }
                Button { tabs.select(.usage) } label: {
                    PhoneActionButton(title: "Open Usage", tone: .quiet, wide: false)
                }
                .buttonStyle(.plain).padding(.vertical, 8)
            }
        }
        if let work = sheet?.work, work.providers.contains(where: { !$0.days.isEmpty }) {
            fold("When your agents work", detail: "Hour by hour · \(work.zone)") {
                PhoneWork(work: work)
            }
        }
        if let sheet, !sheet.shipped.isEmpty {
            let since = sheet.shippedSince.flatMap { time -> String? in
                guard let date = Clock.dayMonthYear(time, zone: workspace.officeZone) else { return nil }
                let hour = Clock.hourMinute(time, zone: workspace.officeZone) ?? ""
                return "Since \(date) \(hour) · \(sheet.shipped.count)"
            }
            fold("Shipped since yesterday", detail: since ?? "\(sheet.shipped.count)") {
                ForEach(Array(sheet.shipped.enumerated()), id: \.offset) { _, item in
                    overviewLine(sheet.project(for: item.project)?.name ?? "", item.text)
                }
            }
        }
    }

    private func fold<Content: View>(_ name: String, detail: String, quiet: Bool = false,
                                     @ViewBuilder content: () -> Content) -> some View {
        let office = workspace.foldScope + "/" + (workspace.office?.workspace.id ?? "")
        return PhoneFold(name: name, detail: detail, quiet: quiet, folds: PhoneFolds(office: office), content: content())
            .id(office + name)
    }
}

private struct PhoneFold<Content: View>: View {
    let name: String
    let detail: String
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
        phoneRule
        Button {
            choice = !open
            folds.save(name, open: !open)
        } label: {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    phoneSection(name)
                    Text(verbatim: detail).phoneSans(15).phoneWrap().foregroundStyle(PhoneColor.secondary)
                }
                Spacer(minLength: 0)
                IconView(name: "right", size: 18).rotationEffect(.degrees(open ? -90 : 90)).accessibilityHidden(true)
            }
            .padding(.vertical, 13).frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("fold-\(name)")
        .accessibilityValue(open ? "Expanded" : "Collapsed")
        .onChange(of: quiet) { choice = nil }
        if open { content }
    }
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
    let work: PhoneOverviewSheet.Work

    var body: some View {
        ForEach(Array(work.providers.enumerated()), id: \.offset) { _, provider in
            if !provider.days.isEmpty {
                Text(verbatim: provider.name).phoneSans(17, weight: 600).phoneWrap().padding(.vertical, 8)
                ForEach(Array(provider.days.enumerated()), id: \.offset) { _, day in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: day.date).phoneSans(14).phoneWrap()
                        HStack(spacing: 1) {
                            ForEach(0..<24, id: \.self) { hour in
                                if let minutes = day.minutes(hour) {
                                    Rectangle().fill(PhoneColor.ok.opacity(Double(min(60, max(0, minutes))) / 60))
                                        .background(PhoneColor.fill)
                                } else {
                                    Rectangle().strokeBorder(PhoneColor.secondary, lineWidth: 1)
                                }
                            }
                        }
                        .frame(height: 12)
                    }
                    .padding(.bottom, 6)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(day.spoken)
                }
            }
        }
        Text("Midnight to midnight · Outlined hours are not known").phoneSans(14).phoneWrap()
            .foregroundStyle(PhoneColor.secondary).padding(.vertical, 10)
    }
}
