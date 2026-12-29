import AppKit
import SwiftUI

/// The brief: the day's artwork and masthead, the lede, and the cards (docs/design/cockpit/ui-inventory.md, the brief).
/// Every word comes from the hub; this view only sets it.
struct BriefPage: View {
    let model: AppModel
    /// The page's width. Up to 860 points the mock-up's narrow page applies (`@container page (max-width:860px)`).
    @State private var width: CGFloat = 0

    private var brief: BriefModel { model.brief }
    private var narrow: Bool { Self.isNarrow(width) }
    static func isNarrow(_ width: CGFloat) -> Bool { width > 0 && width <= 860 }

    var body: some View {
        Group {
            if let view = brief.view {
                sheet(view)
            } else if let failure = brief.failure {
                Prose(text: failure).padding(36).accessibilityIdentifier("brief.failure")
            } else {
                Color.clear.frame(height: 400)
            }
        }
        .landmark("brief.page", label: "Morning brief")
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }

    private func sheet(_ view: Cockpit.BriefView) -> some View {
        VStack(spacing: 0) {
            // The picture, between the date and the time set in vertical rails: the picture is 940 points at most and
            // each rail stands in the middle of the room left beside it, 72 points at least (`.sheet`).
            if BriefModel.hasPicture(view) {
                HStack(alignment: .center, spacing: 0) {
                    Rail(text: (Clock.dayMonthYear(view.at) ?? "").uppercased(), flipped: true)
                        .frame(minWidth: 72, maxWidth: .infinity)
                    Hero(view: view, model: model)
                        .frame(maxWidth: 940)
                        .layoutPriority(1)
                    Rail(text: Clock.twelveHour(view.at) ?? "", flipped: false)
                        .frame(minWidth: 72, maxWidth: .infinity)
                }
                .padding(.top, 14)
                .landmark("brief.masthead", label: "\(view.title), \(Clock.dayMonthYear(view.at) ?? "") \(Clock.twelveHour(view.at) ?? "")\(view.edition.map { ", edition \($0.used) of \($0.of)" } ?? "")")
            } else {
                // A hub with no picture for the day (phase 1): the day's name is the head, and no empty frame stands in.
                column {
                    PageTitle(text: Clock.longDay(view.at) ?? "Today")
                        .padding(.top, Tokens.Space.sp8)
                        .accessibilityIdentifier("brief.day")
                }
                .landmark("brief.masthead", label: Clock.longDay(view.at) ?? "Today")
            }

            column {
                if view.written != nil {
                    TimelineView(.periodic(from: .now, by: 60)) { context in
                        edition(view, now: brief.hubTime(at: context.date))
                    }
                } else {
                    edition(view, now: nil)
                }
                // The composer, where the mock-up's frame shows it at rest (its dock floats at the window's foot there,
                // under the summary): here it stands in the page, so it covers no card and moves with the page.
                composer
                VStack(alignment: .leading, spacing: Tokens.Space.sp9) {
                    // On a narrow page the decisions come first, as in the mock-up.
                    if !narrow && !view.topics.isEmpty { topicsStrip(view) }
                    decisionsCard(view)
                    if narrow && !view.topics.isEmpty { topicsStrip(view) }
                    if !view.burns.isEmpty { burnsCard(view) }
                    if !view.overnight.isEmpty || hasMissingOvernightFailure(view) { overnightCard(view) }
                    if view.drafts.count > 0 { draftsCard(view) }
                    footer(view)
                    if view.written != nil || (view.nextBriefAt != view.at && view.cadence.isEmpty) {
                        Button("Earlier briefs") { model.navigate(to: .earlierBriefs) }
                            .buttonStyle(PillButtonStyle(kind: .quiet))
                            .accessibilityIdentifier("brief.earlier")
                    }
                }
                .padding(.top, Tokens.Space.sp8)
                .padding(.bottom, Tokens.Space.sp9)
            }
        }
    }

    /// While the chat floats open the composer steps aside and keeps its room, so the page does not move (`.dock`,
    /// visibility hidden).
    private var composer: some View {
        let floating = model.chatOpen && !model.chatDocked
        return BriefComposer(model: model)
            .padding(.top, 56)
            .opacity(floating ? 0 : 1)
            .allowsHitTesting(!floating)
            .accessibilityHidden(floating)
    }

    /// The centred column the cards sit in: 940 points at most, with room at the sides.
    private func column<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        HStack(spacing: 0) {
            Spacer(minLength: 72)
            VStack(alignment: .leading, spacing: 0) { content() }
                .frame(maxWidth: 940, alignment: .leading)
            Spacer(minLength: 72)
        }
    }

    // MARK: Under the picture

    @ViewBuilder private func edition(_ view: Cockpit.BriefView, now: Date?) -> some View {
        let words = ScheduledBriefWords.home(view, zone: model.workspaceZone, now: now)
        under(view, words: words)
        if !words.blocks.isEmpty {
            WrittenBriefCard(blocks: words.blocks, model: model)
                .padding(.top, Tokens.Space.sp5)
        }
    }

    private func under(_ view: Cockpit.BriefView, words: ScheduledBriefWords.Home) -> some View {
        HStack(alignment: .top, spacing: 32) {
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                Text(words.live == nil ? AttributedString(words.lede) : LaneMarkdown.inline(words.lede))
                    .style(Styles.lede)
                    // Half the extra line space above the first line and below the last, as CSS sets a line box.
                    .padding(.vertical, Styles.lede.lineSpacing / 2)
                    .frame(maxWidth: 430, alignment: .leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("brief.lede")
                    .environment(\.openURL, OpenURLAction { WrittenBriefLinks.open($0, model: model) })
                if let live = words.live {
                    Prose(text: live).accessibilityIdentifier("brief.live")
                }
                if let line = words.line {
                    Text(line).style(Styles.meta).foregroundStyle(Palette.muted)
                        .accessibilityIdentifier("brief.time")
                }
                if let next = words.next {
                    HStack(spacing: 6) {
                        IconView(name: "sun", size: 13)
                        Text(next)
                            .font(Fonts.sans(Tokens.FontSize.fsSm))
                    }
                    .foregroundStyle(Palette.muted)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("brief.next")
                }
            }
            Spacer(minLength: 12)
            // The caption: the picture's title, then the hub's credit ("Generated for Morndo, in the manner of ..."),
            // which wraps in the 300-point column as the mock-up's does.
            if BriefModel.hasPicture(view) {
                VStack(alignment: .trailing, spacing: Styles.credit.lineSpacing) {
                    Text(view.artwork.title)
                    Text(view.artwork.credit)
                }
                .style(Styles.credit)
                .multilineTextAlignment(.trailing)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: 300, alignment: .trailing)
                .accessibilityHidden(true)
            }
        }
        .padding(.top, 12)
        .padding(.horizontal, 2)
    }

    // MARK: Cards

    /// Where each topic stands (`.tstrip`), in the hub's order: the worst first.
    private func topicsStrip(_ view: Cockpit.BriefView) -> some View {
        let title = BriefModel.topicsTitle(kindWord: model.sidebar.view?.kindWord ?? "", module: model.module)
        return VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            Text(title)
                .font(Fonts.serif(Tokens.FontSize.fs3xl, italic: true))
                .foregroundStyle(Palette.text)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            VStack(spacing: 0) {
                ForEach(Array(view.topics.enumerated()), id: \.element.id) { index, topic in
                    if index > 0 { Rectangle().fill(Palette.line).frame(height: 1) }
                    BriefTopicRow(topic: topic, narrow: narrow) { model.navigate(to: .topic(topic.id)) }
                }
            }
        }
        .landmark("brief.topics", label: title)
    }

    private func decisionsCard(_ view: Cockpit.BriefView) -> some View {
        BriefCard(first: true, title: "Yours to decide", sub: brief.headline, subId: "brief.decisions", icon: "decide", number: "\(brief.openCount)") {
            VStack(alignment: .leading, spacing: 0) {
                if view.decisions.isEmpty {
                    Text("Nothing waits for you.").style(Styles.prose)
                }
                if let refusal = brief.actionFailure, case .decision(let id) = refusal.place,
                   !view.decisions.contains(where: { $0.id == id }) {
                    BriefFailureLine(brief: brief, words: refusal.words)
                }
                ForEach(Array(view.decisions.enumerated()), id: \.element.id) { index, decision in
                    DecisionCard(model: model, decision: decision, now: view.at)
                        .padding(.top, index == 0 ? 0 : Tokens.Space.sp6)
                        .padding(.bottom, index == view.decisions.count - 1 ? 0 : Tokens.Space.sp6)
                }
            }
        }
        .landmark("brief.decisions.card")
    }

    private func burnsCard(_ view: Cockpit.BriefView) -> some View {
        BriefCard(first: false, title: "Where it burns", sub: view.burnsSub ?? "Something an agent could not finish", icon: "flame", number: "\(view.burns.count)") {
            VStack(alignment: .leading, spacing: Tokens.Space.sp5) {
                ForEach(view.burns, id: \.laneId) { burn in
                    VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                        VStack(alignment: .leading, spacing: Tokens.Space.sp1) {
                            HStack(spacing: 6) {
                                Text(burn.topicName).style(Styles.source)
                                Text("\u{B7}").foregroundStyle(Palette.muted)
                                HStack(spacing: 6) {
                                    IconView(name: "flame", size: 13).foregroundStyle(Palette.bad)
                                    Text("Stuck \(Clock.since(burn.stuckAt))")
                                }
                                if let blocks = burn.blocks {
                                    Text("\u{B7}").foregroundStyle(Palette.muted)
                                    Text(blocks)
                                }
                            }
                            .style(Styles.meta)
                            Text(burn.title).style(Styles.itemTitle).fixedSize(horizontal: false, vertical: true)
                            Text(burn.detail).style(Styles.prose).fixedSize(horizontal: false, vertical: true)
                        }
                        Button { model.navigate(to: Page(target: burn.target)) } label: {
                            HStack(spacing: 7) { Text(BriefModel.burnActionTitle(burn)); IconView(name: "go", size: 13) }
                        }
                        .buttonStyle(PillButtonStyle(kind: .quiet))
                    }
                    .landmark("brief.burn.\(burn.laneId)", label: burn.title)
                }
            }
        }
    }

    private func hasMissingOvernightFailure(_ view: Cockpit.BriefView) -> Bool {
        guard case .overnight(let id)? = brief.actionFailure?.place else { return false }
        return !view.overnight.contains(where: { $0.id == id })
    }

    private func overnightCard(_ view: Cockpit.BriefView) -> some View {
        BriefCard(first: false, title: "Done while you slept", sub: BriefModel.overnightSubtitle(rows: view.overnight, since: Clock.hourMinute(view.overnightSinceAt) ?? ""), icon: "moon", number: "\(view.overnight.count)") {
            VStack(alignment: .leading, spacing: 0) {
                if hasMissingOvernightFailure(view), let words = brief.actionFailure?.words {
                    BriefFailureLine(brief: brief, words: words)
                }
                ForEach(Array(view.overnight.enumerated()), id: \.element.id) { index, row in
                    OvernightRow(model: model, row: row, line: index + 1)
                }
            }
        }
        .landmark("brief.overnight")
    }

    private func draftsCard(_ view: Cockpit.BriefView) -> some View {
        BriefCard(first: false, title: "When you are done", sub: "Your summaries are already written", icon: "mail", number: "\(view.drafts.count)") {
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                Text(view.drafts.text).style(Styles.itemTitle)
                Text(view.drafts.detail).style(Styles.prose).fixedSize(horizontal: false, vertical: true)
                Button { model.navigate(to: .drafts) } label: {
                    HStack(spacing: 7) { Text("Open drafts"); IconView(name: "go", size: 13) }
                }
                .buttonStyle(PillButtonStyle(kind: .quiet))
            }
        }
    }

    private func footer(_ view: Cockpit.BriefView) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            if let spend = brief.spendLine {
                Text(spend).style(Styles.credit).accessibilityIdentifier("brief.spend")
            }
        }
        .padding(.leading, 34)
    }
}

// MARK: - Pieces

/// One topic in the strip (`.tstrip a`): its state's dot, its name, the verdict, how far it is and what it cost this week. The whole
/// row opens the topic. On a narrow page the verdict stands at the end of the line, the progress under the name, and the cost goes.
private struct BriefTopicRow: View {
    let topic: Cockpit.BriefTopic
    let narrow: Bool
    let open: () -> Void

    var body: some View {
        HoverReader { hovering in
            Button(action: open) {
                Group {
                    if narrow { stacked(hovering) } else { line(hovering) }
                }
                .frame(maxWidth: .infinity, minHeight: 46, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(BriefModel.topicAccessibilityLabel(topic))
            .accessibilityIdentifier("brief.topic.\(topic.id)")
        }
    }

    private func line(_ hovering: Bool) -> some View {
        HStack(spacing: Tokens.Space.sp4) {
            mark
            name(hovering).frame(width: 160, alignment: .leading)
            verdict.frame(width: 170, alignment: .leading)
            progress(Tokens.FontSize.fsMd)
            if let spend = BriefModel.topicSpend(topic) {
                Text(spend).font(Fonts.sans(Tokens.FontSize.fsSm)).foregroundStyle(Palette.muted).lineLimit(1).fixedSize()
            }
        }
    }

    private func stacked(_ hovering: Bool) -> some View {
        HStack(alignment: .top, spacing: Tokens.Space.sp4) {
            mark.padding(.top, 5)
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: Tokens.Space.sp4) {
                    name(hovering).frame(maxWidth: .infinity, alignment: .leading)
                    verdict.fixedSize()
                }
                if !topic.progress.isEmpty { progress(Tokens.FontSize.fsSm) }
            }
        }
        .padding(.vertical, 6)
    }

    private var mark: some View {
        Group {
            switch topic.state {
            case .ok: Dot(color: Palette.ok)
            case .warn: Dot(color: Palette.warn)
            case .bad: Dot(color: Palette.bad)
            default: Circle().strokeBorder(Palette.muted, lineWidth: 1.5).frame(width: 7, height: 7).accessibilityHidden(true)
            }
        }
        .frame(width: 14, alignment: .leading)
    }

    private func name(_ hovering: Bool) -> some View {
        Text(topic.name)
            .font(Fonts.sans(Tokens.FontSize.fsUi, weight: 600))
            .underline(hovering)
            .foregroundStyle(Palette.textHi)
            .lineLimit(1)
    }

    private var verdict: some View {
        Text(topic.verdict).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text).lineLimit(1)
    }

    private func progress(_ size: Double) -> some View {
        Text(topic.progress)
            .font(Fonts.sans(size))
            .foregroundStyle(Palette.text2)
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
            .help(topic.progress)
    }
}

/// The brief's composer (`.dock`): "Tell Morndo what to do", the words become a lane filed where it belongs; 720 points
/// wide at most, centred.
struct BriefComposer: View {
    @Bindable var model: AppModel
    /// The Manager's page asks in its own words, with the plus alone, under its own identifiers.
    var placeholder = "Tell Morndo what to do"
    var addWords: String? = "Add files or links"
    var prefix = "brief"
    @FocusState private var focused: Bool

    var body: some View {
        VStack(spacing: 8) {
            if let failure = model.directionFailure {
                FailureLine(words: failure, id: "\(prefix).composer.failure",
                            dismiss: { model.dismissDirectionFailure() },
                            signIn: model.directionSignIn == nil ? nil : { model.beginCliSignIn() })
                    .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
            }
            ComposerFrame(
                focused: focused,
                dock: true,
                addWords: addWords,
                plainAdd: addWords == nil,
                addID: "\(prefix).add",
                onAddLink: { model.directionDraft = ComposerLink.appending($0, to: model.directionDraft) },
                button: .send(enabled: !model.directionDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !model.filingDirection),
                sendID: "\(prefix).send", stopID: "\(prefix).stop",
                onSend: { Task { await model.fileDirection() } }
            ) {
                TextField(placeholder, text: $model.directionDraft, axis: .vertical)
                    .textFieldStyle(.plain)
                    .font(Fonts.sans(Tokens.FontSize.fsLg))
                    .foregroundStyle(Palette.text)
                    .lineLimit(1...4)
                    .focused($focused)
                    .caretAtEnd(focused: focused, text: model.directionDraft)
                    .onSubmit { Task { await model.fileDirection() } }
                    .padding(.vertical, 9)
                    .accessibilityIdentifier("\(prefix).composer")
            } engine: {
                DirectionEngineMenu(model: model)
            }
            .shadow(color: .black.opacity(0.45), radius: 18, y: 10)
        }
        .frame(maxWidth: 720)
        .background(alignment: .bottom) { DockGlow() }
        .frame(maxWidth: .infinity)
        .task { if model.chat.engines.isEmpty { await model.chat.loadEngines() } }
    }
}

struct BriefFailureLine: View {
    static let scrollID = "brief.failure.scroll"
    let brief: BriefModel
    let words: String

    var body: some View {
        FailureLine(words: words, id: "brief.failure") { brief.dismissFailure() }
            .id(Self.scrollID)
    }
}

/// The date or the time, set vertically beside the picture.
private struct Rail: View {
    let text: String
    let flipped: Bool

    var body: some View {
        Text(text)
            .font(Fonts.serif(Tokens.FontSize.fs3xl, weight: 500, italic: true))
            .tracking(0.5)
            .foregroundStyle(Palette.text)
            .lineLimit(1)
            .fixedSize()
            .rotationEffect(.degrees(flipped ? -90 : 90))
            .frame(width: 44)
            .frame(maxHeight: .infinity)
            .accessibilityHidden(true)
    }
}

/// The picture with the masthead over it.
private struct Hero: View {
    let view: Cockpit.BriefView
    let model: AppModel
    @State private var image: NSImage?

    var body: some View {
        Color.clear
            .aspectRatio(16 / 9.3, contentMode: .fit)
            .overlay {
                ZStack(alignment: .top) {
                    Palette.artWait
                        .overlay {
                            if let image {
                                Image(nsImage: image)
                                    .resizable()
                                    .scaledToFill()
                                    .motionTransition(.picture)
                            }
                        }
                        .clipped()
                    LinearGradient(colors: [Color(red: 9 / 255, green: 16 / 255, blue: 18 / 255).opacity(0.5), Color(red: 9 / 255, green: 16 / 255, blue: 18 / 255).opacity(0.12), .clear], startPoint: .top, endPoint: UnitPoint(x: 0.5, y: 0.55))
                    // Nothing else is written on the picture: the edition is said to VoiceOver with the masthead.
                    Masthead(title: view.title)
                        .padding(.top, 34)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rXs))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(view.artwork.alt)
            .accessibilityIdentifier("brief.artwork")
            .task(id: view.artwork.src) { image = await ArtworkLoader.load(view.artwork, hub: model.hub) }
    }
}

/// "The Monday Brief": the small "The" over the name, in the sunrise colour.
private struct Masthead: View {
    let title: String

    var body: some View {
        let words = title.split(separator: " ", maxSplits: 1).map(String.init)
        let article = words.count == 2 && words[0].lowercased() == "the" ? words[0] : nil
        let name = article == nil ? title : words[1]
        GeometryReader { proxy in
            let size = min(104, max(44, proxy.size.width * 0.11))
            VStack(spacing: 0) {
                if let article {
                    Text(article).font(Fonts.serif(size * 0.45, weight: 400, italic: true))
                }
                Text(name).font(Fonts.serif(size, weight: 500)).tracking(-size * 0.024)
            }
            .foregroundStyle(Palette.sun)
            .shadow(color: Color(red: 6 / 255, green: 12 / 255, blue: 14 / 255).opacity(0.5), radius: 14, y: 2)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        }
        .frame(height: 200)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityAddTraits(.isHeader)
        .accessibilityIdentifier("brief.title")
    }
}

/// Loads the day's artwork from the hub, and falls back to the bundled copy when the hub does not serve it.
enum ArtworkLoader {
    static func load(_ artwork: Cockpit.Artwork, hub: any Hub) async -> NSImage? {
        let prefix = "/api/cockpit"
        if artwork.src.hasPrefix(prefix), let data = try? await hub.get(String(artwork.src.dropFirst(prefix.count))), let image = NSImage(data: data) {
            return image
        }
        return bundled(index: Int(artwork.index))
    }

    static func bundled(index: Int) -> NSImage? {
        let prefix = String(format: "%02d-", index)
        let urls = Bundle.main.urls(forResourcesWithExtension: "webp", subdirectory: nil) ?? []
        guard let url = urls.first(where: { $0.lastPathComponent.hasPrefix(prefix) && $0.lastPathComponent.hasSuffix("-960.webp") }) else { return nil }
        return NSImage(contentsOf: url)
    }
}

/// A section of the brief: the first is the one card on the page; every later one stands on the page itself. The Decide
/// list is the brief's first card on a page of its own.
struct BriefCard<Content: View>: View {
    let first: Bool
    let title: String
    let sub: String
    var subId: String?
    let icon: String
    let number: String
    @ViewBuilder var content: Content

    var body: some View {
        HStack(alignment: .top, spacing: Tokens.Space.sp8) {
            VStack(alignment: .leading, spacing: 8) {
                Text(title).style(Styles.cardTitle).fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                Text(sub).style(Styles.sub).fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier(subId ?? "")
                Spacer(minLength: 14)
                HStack(alignment: .bottom, spacing: 12) {
                    IconView(name: icon, size: 30)
                        .padding(.bottom, 4)
                    Text(number).style(Styles.cardNumber)
                }
                .foregroundStyle(Palette.sun)
                .accessibilityHidden(true)
            }
            .frame(width: 240, alignment: .topLeading)
            content
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(first ? EdgeInsets(top: 32, leading: 34, bottom: 32, trailing: 32) : EdgeInsets())
        .background(first ? RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface) : nil)
    }
}

/// When a decision is due, in its meta row: the warning dot only when it is due today, as the mock-up marks it ("● Due
/// today, 14:00", then "Due tomorrow"), on the hub's clock, refreshed every 30 seconds.
struct DueWords: View {
    let due: Cockpit.Timestamp
    let zone: TimeZone
    var state: String? = nil
    let hubNow: (Date) -> Date

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            let display = Clock.dueDisplay(due, now: hubNow(context.date), zone: zone)
            HStack(spacing: 6) {
                if display.today { Dot(color: Palette.warn).accessibilityHidden(true) }
                Text(display.label)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel([state, display.label].compactMap { $0 }.joined(separator: ", "))
        }
    }

    /// Why the decision is the reader's ("Yours: over €500"); where the hub gives no reason, its reading time ("3 min"),
    /// as the development mock-up's cards say.
    nonisolated static func why(_ decision: Cockpit.BriefDecision) -> String {
        if !decision.whyYours.isEmpty { return decision.whyYours }
        return decision.minutes > 0 ? "\(decision.minutes) min" : ""
    }
}

/// One decision on the brief: what it is, who it is for, and Approve. Once settled: the hub's note, and Undo.
private struct DecisionCard: View {
    let model: AppModel
    let decision: Cockpit.BriefDecision
    let now: Cockpit.Timestamp

    private var settled: Bool { model.brief.isSettled(decision) }
    private var expired: Bool { model.brief.isExpired(decision) }

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            VStack(alignment: .leading, spacing: Tokens.Space.sp1) {
                HStack(spacing: 6) {
                    Text(decision.topicName).style(Styles.source)
                    Text("\u{B7}").foregroundStyle(Palette.muted)
                    DueWords(due: decision.dueAt, zone: model.workspaceZone) { device in
                        model.brief.hubTime(at: device) ?? device
                    }
                    let why = DueWords.why(decision)
                    if !why.isEmpty {
                        Text("\u{B7}").foregroundStyle(Palette.muted)
                        Text(why)
                    }
                }
                .style(Styles.meta)
                .lineBox(size: Tokens.FontSize.fsSm, multiple: Tokens.LineHeight.lhUi)
                Text(decision.title)
                    .style(Styles.itemTitle)
                    .lineBox(size: Tokens.FontSize.fsTitle, multiple: Tokens.LineHeight.lhSnug)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("brief.decision.\(decision.id).title")
                Text(decision.context).style(Styles.prose)
                    .lineBox(size: Tokens.FontSize.fsLg, multiple: Tokens.LineHeight.lhRead)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .opacity(settled || expired ? 0.5 : 1)
            if let words = model.brief.failure(at: .decision(decision.id)) {
                BriefFailureLine(brief: model.brief, words: words)
            }
            if expired {
                HStack(spacing: 8) {
                    IconView(name: "moon", size: 16).foregroundStyle(Palette.muted)
                    Text("Expired. It was due \(Clock.hourMinute(decision.dueAt, zone: model.workspaceZone) ?? "") and nobody decided.")
                        .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
                        .accessibilityIdentifier("brief.decision.\(decision.id).expired")
                    Button("Open") { model.navigate(to: .decision(decision.id)) }
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                        .accessibilityIdentifier("brief.decision.\(decision.id).open")
                }
            } else if settled {
                HStack(spacing: 8) {
                    IconView(name: "check", size: 16).foregroundStyle(Palette.ok)
                    Text(model.brief.doneNote(decision))
                        .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
                        .accessibilityIdentifier("brief.decision.\(decision.id).done")
                    if decision.canDecide {
                        Button("Undo") { Task { await model.brief.undo(decision.id) } }
                            .buttonStyle(LinkButtonStyle())
                            .accessibilityIdentifier("brief.decision.\(decision.id).undo")
                            .disabled(model.brief.acting)
                    }
                }
                .motionTransition(.briefNote)
            } else {
                // `.item > .acts`: 2 points further down.
                HStack(spacing: 8) {
                    Button("Open") { model.navigate(to: .decision(decision.id)) }
                        .buttonStyle(PillButtonStyle(kind: .quiet))
                        .accessibilityIdentifier("brief.decision.\(decision.id).open")
                    if let target = DecisionModel.laneTarget(canDecide: decision.canDecide, laneId: decision.laneId) {
                        Button("Open the lane") { model.navigate(to: target) }
                            .buttonStyle(PillButtonStyle(kind: .quiet))
                            .accessibilityIdentifier("brief.decision.\(decision.id).lane")
                    } else if decision.canDecide, !model.brief.approveLabel(for: decision.id).isEmpty {
                        Button(model.brief.approveLabel(for: decision.id)) { Task { await model.brief.approve(decision.id) } }
                            .buttonStyle(PillButtonStyle(kind: .ink))
                            .accessibilityIdentifier("brief.decision.\(decision.id).approve")
                            .disabled(model.brief.acting)
                    }
                }
                .padding(.top, 2)
            }
        }
        .motionAnimation(.briefNote, value: settled)
        .landmark("brief.decision.\(decision.id)", label: decision.title)
    }
}

/// A line of "Done while you slept": the work, when, and Undo (or Redo once undone) where the hub allows it.
private struct OvernightRow: View {
    let model: AppModel
    let row: Cockpit.OvernightAction
    let line: Int

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp2) {
            if let words = model.brief.failure(at: .overnight(row.id)) {
                BriefFailureLine(brief: model.brief, words: words)
            }
            controls
        }
        .padding(.vertical, Tokens.Space.sp2)
        .landmark("brief.overnight.\(row.id)", label: row.text)
    }

    private var controls: some View {
        HStack(alignment: .firstTextBaseline, spacing: Tokens.Space.sp3) {
            Text(String(format: "%02d", line)).style(Styles.labelNumber).frame(width: 22, alignment: .leading)
            text
                .style(Styles.prose)
                .strikethrough(row.undone, color: Palette.muted)
                .foregroundStyle(row.undone ? Palette.muted : Palette.prose)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
            // Judged by the hub's clock as time passes: the offer goes when its window closes, without a click.
            TimelineView(.periodic(from: .now, by: 1)) { context in
                if model.brief.canUndo(row, now: model.brief.hubTime(at: context.date)) {
                    Button("Undo") { Task { await model.brief.undoOvernight(row.id) } }
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                        .accessibilityIdentifier("brief.overnight.\(row.id).undo")
                } else if model.brief.canRedo(row) {
                    Button("Redo") { Task { await model.brief.redoOvernight(row.id) } }
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                        .accessibilityIdentifier("brief.overnight.\(row.id).redo")
                }
            }
            .disabled(model.brief.acting)
            Text(Clock.hourMinute(row.at) ?? "")
                .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
        }
    }

    /// The topic's name in bold, then the rest of the sentence.
    private var text: Text {
        var line = AttributedString(row.text)
        if row.text.hasPrefix(row.topicName), let range = line.range(of: row.topicName) {
            line[range].font = Fonts.sans(Tokens.FontSize.fsLg, weight: 600)
            line[range].foregroundColor = row.undone ? Palette.muted : Palette.textHi
        }
        return Text(line)
    }
}
