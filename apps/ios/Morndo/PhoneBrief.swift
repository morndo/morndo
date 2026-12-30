import SwiftUI
import UIKit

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

    init(decisions: [Cockpit.BriefDecision], overnight: [Cockpit.OvernightAction]) {
        self.decisions = decisions
        self.overnight = overnight.enumerated().map { index, row in
            Overnight(id: row.id, number: String(format: "%02d", index + 1), project: row.topicName,
                      text: row.text, time: Clock.hourMinute(row.at) ?? row.at.rawValue)
        }
    }
}

enum PhoneBriefJump {
    static func offset(cardTop: CGFloat, lineBottom: CGFloat, viewportTop: CGFloat) -> CGFloat {
        max(0, cardTop - (lineBottom - viewportTop) - 12)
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
           let hour = Clock.hourMinute(brief.nextBriefAt, zone: Clock.zone(of: brief.nextBriefAt, here: zone)) {
            let cadence = brief.cadence.trimmingCharacters(in: .whitespacesAndNewlines)
            nextBriefLine = cadence.isEmpty ? "Next brief at \(hour)." : "Next brief at \(hour). \(cadence)"
        } else {
            nextBriefLine = nil
        }
    }
}

struct PhoneBrief: View {
    let workspace: PhoneWorkspace
    let session: PhoneSession
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var path: [Cockpit.DecisionId] = []
    @State private var scrolled = false
    @State private var sending: Set<Cockpit.DecisionId> = []
    @State private var failedRows: [Cockpit.DecisionId: String] = [:]
    @State private var capturePositioned = false
    @State private var position = ScrollPosition()
    @State private var decisionsCardTop: CGFloat?
    @State private var topLineBottom: CGFloat?
    @State private var jumpToDecisions = false

    private enum BriefSpace { case page }

    var body: some View {
        NavigationStack(path: $path) {
            GeometryReader { geometry in
                let viewportTop = geometry.frame(in: .global).minY - geometry.safeAreaInsets.top
                ScrollView {
                    if let brief = workspace.brief.view {
                        page(brief, height: geometry.size.height + geometry.safeAreaInsets.top + geometry.safeAreaInsets.bottom,
                             top: geometry.safeAreaInsets.top)
                            .phoneCaptureReady(captureScreenReady)
                    } else if workspace.brief.failure == nil {
                        ProgressView("Reading the brief")
                            .padding(.top, geometry.safeAreaInsets.top + 24)
                    }
                    if let failure = workspace.brief.readFailure {
                        connectionMessage(failure)
                            .padding(.top, workspace.brief.view == nil ? geometry.safeAreaInsets.top : 0)
                    }
                }
                .scrollPosition($position)
                .ignoresSafeArea(edges: .top)
                .onScrollGeometryChange(for: Bool.self) { scroll in
                    scroll.contentOffset.y + scroll.contentInsets.top > 45
                } action: { _, value in
                    scrolled = value
                }
                .overlay(alignment: .top) {
                    if let brief = workspace.brief.view {
                        PhoneTopLine(title: Clock.longDay(brief.at) ?? brief.at.rawValue)
                            .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).maxY } action: {
                                topLineBottom = $0
                            }
                            .opacity(scrolled ? 1 : 0)
                            .allowsHitTesting(scrolled)
                            .accessibilityHidden(!scrolled)
                            .accessibilitySortPriority(1)
                    }
                }
                .onChange(of: decisionsOffset(viewportTop: viewportTop), initial: true) { _, offset in
                    guard let offset else { return }
                    position.scrollTo(y: offset)
                    jumpToDecisions = false
                }
                .onChange(of: workspace.brief.view?.at, initial: true) { _, at in
                    guard at != nil, !capturePositioned else { return }
                    capturePositioned = true
                    if session.captureScreen == 2 { jumpToDecisions = true }
                    if session.captureScreen == 7, let rows = workspace.brief.view?.decisions, rows.count > 1 {
                        path = [rows[1].id]
                    } else if [3, 4, 6].contains(session.captureScreen ?? 0),
                       let first = workspace.brief.view?.decisions.first {
                        path = [first.id]
                    }
                }
            }
            .background(PhoneColor.background.ignoresSafeArea())
            .navigationTitle("Brief")
            .toolbar(.hidden, for: .navigationBar)
            .refreshable { await workspace.refresh() }
            .navigationDestination(for: Cockpit.DecisionId.self) { id in
                PhoneDecision(workspace: workspace, id: id, captureScreen: session.captureScreen)
            }
        }
        .tint(PhoneColor.white)
        .transaction { transaction in
            if reduceMotion { transaction.animation = nil }
        }
        .onChange(of: path) { _, path in
            if path.isEmpty { workspace.closeDecision() }
            else {
                workspace.leaveBrief()
                failedRows.removeAll()
            }
        }
    }

    private var captureScreenReady: Int? {
        guard path.isEmpty, let screen = session.captureScreen else { return nil }
        return [1, 5].contains(screen) || (screen == 2 && scrolled && !jumpToDecisions) ? screen : nil
    }

    private func decisionsOffset(viewportTop: CGFloat) -> CGFloat? {
        guard jumpToDecisions, let decisionsCardTop, let topLineBottom else { return nil }
        return PhoneBriefJump.offset(cardTop: decisionsCardTop, lineBottom: topLineBottom, viewportTop: viewportTop)
    }

    private func page(_ brief: Cockpit.BriefView, height: CGFloat, top: CGFloat) -> some View {
        let rows = PhoneBriefRows(decisions: workspace.decisionRows, overnight: brief.overnight)
        let masthead = PhoneBriefMasthead(brief)
        return VStack(alignment: .leading, spacing: 0) {
            PhoneBriefHero(brief: brief, masthead: masthead, hub: workspace.hub, height: height * 0.45, top: top)
            VStack(alignment: .leading, spacing: 9) {
                Text(brief.lede).phoneSerif(18, italic: true, relativeTo: .body)
                    .foregroundStyle(PhoneColor.prose)
                    .lineSpacing(6)
                    .accessibilityIdentifier("brief-lede")
                if BriefModel.hasPicture(brief), !brief.artwork.title.isEmpty {
                    Text(artCredit(brief.artwork))
                        .phoneMono(12).foregroundStyle(PhoneColor.muted).lineSpacing(3)
                }
                if let line = masthead.nextBriefLine {
                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        IconView(name: "sun", size: 15)
                        Text(line).phoneSans(14)
                    }
                    .foregroundStyle(PhoneColor.muted)
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 13)

            VStack(alignment: .leading, spacing: 0) {
                VStack(alignment: .leading, spacing: PhoneSpacing.firstDecision) {
                    sectionTitle("Yours to decide", caption: workspace.brief.headline, icon: "decide", count: brief.openCount)
                    VStack(alignment: .leading, spacing: PhoneSpacing.betweenDecisions) {
                        ForEach(rows.decisions, id: \.id) { row in
                            decisionRow(row)
                        }
                    }
                }
                .padding(20)
                .background(PhoneColor.surface, in: RoundedRectangle(cornerRadius: 12))
                .onGeometryChange(for: CGFloat.self) { $0.frame(in: .named(BriefSpace.page)).minY } action: {
                    decisionsCardTop = $0
                }
                .padding(.horizontal, 16)
                .padding(.top, 22)

                if !rows.overnight.isEmpty {
                    VStack(alignment: .leading, spacing: PhoneSpacing.firstOvernight) {
                        sectionTitle("What got done",
                                     caption: overnightCaption(brief),
                                     icon: "moon", count: Int64(rows.overnight.count))
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(rows.overnight, id: \.id) { row in
                                overnightRow(row)
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 30)
                }
            }
            .frame(minHeight: max(0, height - top - 48), alignment: .top)
        }
        .padding(.bottom, 16)
        .coordinateSpace(.named(BriefSpace.page))
    }

    private func sectionTitle(_ title: String, caption: String, icon: String, count: Int64) -> some View {
        HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: PhoneSpacing.briefSubtitle) {
                Text(title).phoneSerif(28, italic: true)
                    .accessibilityAddTraits(.isHeader)
                if !caption.isEmpty {
                    Text(caption).phoneSans(14).foregroundStyle(PhoneColor.muted)
                }
            }
            Spacer(minLength: 0)
            HStack(alignment: .lastTextBaseline, spacing: 9) {
                IconView(name: icon, size: 27)
                Text("\(count)").phoneSerif(40, italic: true)
            }
            .foregroundStyle(PhoneColor.sun)
            .accessibilityHidden(true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func decisionRow(_ row: Cockpit.BriefDecision) -> some View {
        let recommendation = recommendation(row)
        let refusal = workspace.quickAnswerRefusalTitle(row.id)
        return VStack(alignment: .leading, spacing: 4) {
            TimelineView(.periodic(from: .now, by: 30)) { tick in
                let now = workspace.brief.hubTime(at: tick.date) ?? tick.date
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 7) {
                        project(row.topicName)
                        Text("·").accessibilityHidden(true)
                        PhoneDue(due: row.dueAt, now: now)
                        if row.minutes > 0 {
                            Text("·").accessibilityHidden(true)
                            Text("\(row.minutes) min")
                        }
                    }
                    .fixedSize()
                    VStack(alignment: .leading, spacing: 4) {
                        project(row.topicName)
                        PhoneDue(due: row.dueAt, now: now, minutes: row.minutes)
                    }
                }
            }
            .phoneSans(14)
            .foregroundStyle(PhoneColor.muted)
            .accessibilityElement(children: .combine)

            Text(row.title).phoneSans(18, weight: 600).foregroundStyle(PhoneColor.white)
                .accessibilityAddTraits(.isHeader)
            if !row.context.isEmpty {
                Text(row.context).phoneSans(16).foregroundStyle(PhoneColor.prose)
                    .lineSpacing(4).fixedSize(horizontal: false, vertical: true)
            }
            if let refusal {
                Text(refusal).phoneSans(14, weight: 600).foregroundStyle(PhoneColor.muted).phoneWrap()
                Text(row.doneNote).phoneSans(15).foregroundStyle(PhoneColor.secondary).phoneWrap()
            } else if row.state != .open, !row.doneNote.isEmpty {
                Text(row.doneNote).phoneSans(15).foregroundStyle(PhoneColor.secondary)
            }
            if refusal == nil, let failure = failedRows[row.id] {
                Text(failure).phoneSans(14).foregroundStyle(PhoneColor.muted)
            }

            PhoneAnswerLayout {
                if refusal == nil || row.state != .expired {
                    Button {
                        path.append(row.id)
                    } label: {
                        PhoneOpenBriefLabel()
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Open brief, \(row.title)")
                    .accessibilityIdentifier("open-decision")
                    .layoutPriority(recommendation == nil && typeSize >= .xxxLarge ? 1 : 0)
                }

                if let recommendation {
                    Button {
                        Task { await answer(row, shownLabel: recommendation) }
                    } label: {
                        PhonePill(title: recommendation, emphasized: true, fullWidth: true, inset: 18)
                    }
                    .buttonStyle(.plain)
                    .disabled(sending.contains(row.id))
                } else if workspace.canUndoQuickAnswer(row.id) {
                    Button {
                        Task { await takeBack(row.id) }
                    } label: {
                        PhonePill(title: "Take back", inset: 18)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("brief-take-back")
                    .disabled(sending.contains(row.id))
                }
            }
            .padding(.top, 7)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func recommendation(_ row: Cockpit.BriefDecision) -> String? {
        guard row.canDecide, row.state == .open, row.rule == nil,
              let detail = workspace.brief.detail(for: row.id) else { return nil }
        return PhoneWorkspace.quickAnswerLabel(for: detail)
    }

    private func answer(_ row: Cockpit.BriefDecision, shownLabel: String) async {
        guard sending.insert(row.id).inserted else { return }
        defer { sending.remove(row.id) }
        failedRows[row.id] = nil
        failedRows[row.id] = await workspace.answerQuickly(row.id, shownLabel: shownLabel)
        await workspace.refresh()
    }

    private func takeBack(_ id: Cockpit.DecisionId) async {
        guard sending.insert(id).inserted else { return }
        defer { sending.remove(id) }
        failedRows[id] = nil
        failedRows[id] = await workspace.undoQuickAnswer(id)
    }

    private func overnightRow(_ row: PhoneBriefRows.Overnight) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: PhoneSpacing.overnightGap) {
            Text(row.number).phoneMono(12).foregroundStyle(PhoneColor.muted)
                .fixedSize()
                .frame(minWidth: PhoneSpacing.overnightNumber, alignment: .leading)
                .accessibilityHidden(true)
            if typeSize >= .xxLarge {
                VStack(alignment: .leading, spacing: 3) { overnightWords(row); overnightTime(row) }
            } else {
                overnightWords(row)
                Spacer(minLength: 0)
                overnightTime(row)
            }
        }
        .padding(.vertical, 5)
        .frame(minHeight: PhoneSpacing.overnightRow)
        .accessibilityElement(children: .combine)
    }

    private func overnightWords(_ row: PhoneBriefRows.Overnight) -> some View {
        let prefix = row.project + " "
        let title = Text(row.project).bold().foregroundStyle(PhoneColor.white)
        let rest = String(row.text.dropFirst(prefix.count))
        let words = row.text.hasPrefix(prefix) && !row.project.isEmpty ? Text("\(title) \(rest)") : Text(row.text)
        return words.phoneSans(16).foregroundStyle(PhoneColor.prose)
            .lineSpacing(4).fixedSize(horizontal: false, vertical: true)
    }

    private func overnightTime(_ row: PhoneBriefRows.Overnight) -> some View {
        Text(row.time).phoneSans(13).foregroundStyle(PhoneColor.muted).fixedSize()
    }

    private func project(_ text: String) -> some View {
        Text(text).phoneSerif(16, italic: true, relativeTo: .body).foregroundStyle(PhoneColor.secondary)
    }

    private func overnightCaption(_ brief: Cockpit.BriefView) -> String {
        let hour = Clock.hourMinute(brief.overnightSinceAt) ?? brief.overnightSinceAt.rawValue
        return "By your agents, since \(hour)"
    }

    private func artCredit(_ artwork: Cockpit.Artwork) -> String {
        let title = artwork.title.hasSuffix(".") ? artwork.title : artwork.title + "."
        return artwork.credit.isEmpty ? title : "\(title) \(artwork.credit)"
    }

    private func connectionMessage(_ failure: HubFailure) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if case .unreachable = failure { Text(session.unreachableMessage) }
            else { Text(failure.words(record: "brief")) }
            Button {
                Task { await workspace.refresh() }
            } label: { PhonePill(title: "Try again") }
            .buttonStyle(.plain)
            Button {
                session.changeAddress()
            } label: { PhonePill(title: "Change address") }
            .buttonStyle(.plain)
        }
        .phoneSans(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
    }
}

struct PhoneOpenBriefLabel: View {
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        PhonePill(title: "Open brief", fullWidth: typeSize >= .xxxLarge, inset: 18)
    }
}

private struct PhoneBriefHero: View {
    let brief: Cockpit.BriefView
    let masthead: PhoneBriefMasthead
    let hub: any Hub
    let height: CGFloat
    let top: CGFloat
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var image: UIImage?

    var body: some View {
        VStack(spacing: 3) {
            if typeSize >= .xxLarge {
                article
                headline
                sideDate
            } else if masthead.article != nil {
                ZStack {
                    sideDate
                    article
                }
                headline
            } else {
                sideDate
                headline
            }
        }
        .tracking(-0.4)
        .foregroundStyle(PhoneColor.sun)
        .multilineTextAlignment(.center)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(masthead.title), \(date), \(time)")
        .accessibilityAddTraits(.isHeader)
        .padding(.top, top + 6)
        .padding(.horizontal, 16)
        .padding(.bottom, 16)
        .frame(maxWidth: .infinity, minHeight: BriefModel.hasPicture(brief) ? height : nil, alignment: .top)
        .background {
            if BriefModel.hasPicture(brief) {
                GeometryReader { size in
                    ZStack(alignment: .trailing) {
                        PhoneColor.artWait
                        if let image {
                            let crop = PhoneArtworkCrop.frame(image: image.size, viewport: size.size)
                            Image(uiImage: image)
                                .resizable()
                                .frame(width: crop.width, height: crop.height)
                                .position(x: crop.midX, y: crop.midY)
                                .accessibilityHidden(true)
                        }
                        LinearGradient(stops: [
                            .init(color: .black.opacity(0.5), location: 0),
                            .init(color: .black.opacity(0.12), location: 0.38),
                            .init(color: .clear, location: 0.55)
                        ], startPoint: .top, endPoint: .bottom)
                    }
                    .clipped()
                }
            }
        }
        .task(id: brief.artwork.src) {
            guard BriefModel.hasPicture(brief) else { image = nil; return }
            let prefix = "/api/cockpit/"
            let artwork = brief.artwork
            let filePrefix = String(format: "%02d-", Int(artwork.index))
            let files = Bundle.main.urls(forResourcesWithExtension: "webp", subdirectory: nil) ?? []
            image = files.first { $0.lastPathComponent.hasPrefix(filePrefix) }
                .flatMap { UIImage(contentsOfFile: $0.path) }
            if artwork.src.hasPrefix(prefix),
               let data = try? await hub.get(String(artwork.src.dropFirst(prefix.count - 1))),
               let remote = UIImage(data: data), !Task.isCancelled {
                image = remote
            }
        }
    }

    private var sideDate: some View {
        HStack {
            Text(date)
            Spacer()
            Text(time)
        }
        .phoneSerif(18, weight: 500, italic: true, relativeTo: .subheadline)
        .foregroundStyle(PhoneColor.white)
    }

    private var date: String { Clock.dayMonthYear(brief.at)?.uppercased() ?? brief.at.rawValue }
    private var time: String { Clock.hourMinute(brief.at) ?? brief.at.rawValue }

    @ViewBuilder private var article: some View {
        if let article = masthead.article { Text(article).phoneSerif(26, italic: true) }
    }

    private var headline: some View {
        Text(masthead.name).phoneSerif(49, weight: 500, relativeTo: .largeTitle).phoneWrap()
    }
}

enum PhoneArtworkCrop {
    static func frame(image: CGSize, viewport: CGSize) -> CGRect {
        guard image.width > 0, image.height > 0 else { return .zero }
        // The reference draws a 410-point image across a 396-point hero, 4 points
        // above it and 14 points past its right edge.
        let scale = max((viewport.width + 14) / image.width, (viewport.height + 14) / image.height)
        let width = image.width * scale
        return CGRect(x: viewport.width + 14 - width, y: -4, width: width, height: image.height * scale)
    }
}
