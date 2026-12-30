import AppKit
import SwiftUI

/// A lane's page (look round 06, LD2a): every lane is the mock-up's overview. The header (the topic chip, the state
/// with its mark, who leads, when it opened, the serif title and the quiet "…" menu), then 01 What you asked, 02 Where
/// it stands, 03 Who is on it, in the mock-up's 760-point column. A lane run by a coding agent says all three from its
/// session, and its conversation lives in the chat panel (`LaneChat`); the page never answers an ask itself. A lane
/// without a session says what the hub says. A terminal lane keeps its terminal under the header.
struct LanePage: View {
    @Bindable var lane: LaneModel
    /// The topic the lane is filed under; none for a lane the Manager keeps.
    var topic: String?
    /// The person reading.
    var me: Cockpit.Actor?
    /// The workspace's people, to name who wrote a message.
    var people = PersonNames()
    /// Whether the chat shows this lane's conversation now: a failure in it is said there.
    var chatShowsLane = false
    /// "Answer in the chat": the chat opens at the open ask.
    var answer: () -> Void = {}
    var closeLane: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            if let detail = lane.failure, !chatShowsLane {
                FailureLine(words: detail, id: "lane.failure") { lane.dismissFailure() }
            }
            if lane.stepUpWaiting, !chatShowsLane { StepUpLine(lane: lane) }
            if let view = lane.view, view.session == nil {
                OverviewScroll { metrics in
                    LaneHeader(lane: lane, topic: topic, width: metrics.width, closeLane: closeLane)
                    PlannedLane(view: view, metrics: metrics)
                }
            } else if lane.view != nil, lane.terminal {
                TerminalLanePage(lane: lane, topic: topic, closeLane: closeLane)
            } else if lane.view != nil {
                let overview = lane.overview(me: me, people: people)
                OverviewScroll { metrics in
                    LaneHeader(lane: lane, topic: topic, overview: overview, width: metrics.width, closeLane: closeLane)
                    SessionOverview(overview: overview, metrics: metrics, answer: answer)
                }
            } else {
                VStack(spacing: 0) {
                    header
                        .padding(.horizontal, 36).padding(.top, Tokens.Space.sp8)
                        .frame(maxWidth: OverviewMetrics.column + 72, alignment: .leading)
                        .frame(maxWidth: .infinity)
                    connecting
                }
            }
        }
        .background(Palette.bg)
        .foregroundStyle(Palette.text)
        .landmark("lane.page", label: "Lane")
        .task { await lane.monitor() }
    }

    private var header: some View {
        LaneHeader(lane: lane, topic: topic, closeLane: closeLane)
    }

    private var connecting: some View {
        ProgressView().controlSize(.small)
            .accessibilityLabel("Connecting to session")
            .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    /// A person's id, as the relay names the client that sent a message ("lea-brandt"), and not a service's.
    static func looksLikePerson(_ id: String) -> Bool { PersonNames.looksLikePerson(id) }
}

/// The overview's sizes at the page's width. Under 860 points the mock-up's narrow page (`@container page
/// (max-width:860px)`): 18-point sides, a 28-point title, a step's who under its words. The docked chat of a coding-agent
/// lane leaves the page that narrow in most windows.
struct OverviewMetrics: Equatable {
    /// The mock-up's document (`.doc`, 832 with 36 at each side).
    static let column: CGFloat = 760

    var width: CGFloat

    var narrow: Bool { width > 0 && width <= 860 }
    var sides: CGFloat { narrow ? 18 : 36 }
    var top: CGFloat { narrow ? 22 : Tokens.Space.sp8 }
    var bottom: CGFloat { narrow ? 24 : Tokens.Space.sp7 }
    /// The column the sections fill.
    var columnWidth: CGFloat { width > 0 ? min(Self.column, width - 2 * sides) : Self.column }

    /// The cards of "Who is on it" that share a row: as many 200-point tracks with 10 between as fit (`.agents`,
    /// `repeat(auto-fit, minmax(200px, 1fr))`), and no more than there are cards.
    func cardColumns(_ count: Int) -> Int {
        max(1, min(count, Int((columnWidth + 10) / 210)))
    }

    /// The status card's button beside its words while the words keep their 300-point basis (`.wait p{flex:1 1 300px}`),
    /// else on a row of its own.
    var buttonBeside: Bool { columnWidth >= 18 + 16 + 7 + 14 + 300 + 16 + 150 }
}

/// The page's column in a scroll view that measures the page's width for the narrow rules.
private struct OverviewScroll<Content: View>: View {
    @ViewBuilder var content: (OverviewMetrics) -> Content
    @State private var width: CGFloat = 0

    var body: some View {
        let metrics = OverviewMetrics(width: width)
        ScrollView {
            VStack(alignment: .leading, spacing: 28) { content(metrics) }
                .padding(.horizontal, metrics.sides).padding(.top, metrics.top).padding(.bottom, metrics.bottom)
                .frame(maxWidth: OverviewMetrics.column + 2 * metrics.sides, alignment: .leading)
                .frame(maxWidth: .infinity)
                .background(NoBounce())
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
    }
}

/// Measure the strings independently of SwiftUI's layout passes. Only the column width varies during a resize.
struct LaneHeaderLayout: Equatable {
    let topic: String
    let state: String
    let mark: LaneOverview.Mark
    var lead: String?
    var engine: String?
    var program: String?
    var opened: String?
    var controls = true

    enum Shape { case oneLine, openedBelow, withoutLead, shortTopic }

    struct Fit: Equatable {
        let shape: Shape
        let programWidth: CGFloat
    }

    struct Measurements {
        let fixed: CGFloat
        let topic: CGFloat
        let lead: CGFloat
        let opened: CGFloat
        let programWidth: CGFloat
        let ellipsis: CGFloat

        func fit(width: CGFloat) -> Fit {
            guard width > 0 else { return Fit(shape: .oneLine, programWidth: programWidth) }
            let available = OverviewMetrics(width: width).columnWidth - fixed
            // The program yields first. Leave room for its middle ellipsis when other labels need the space.
            let minimum = min(ellipsis, programWidth)
            let shape: Shape
            if topic + lead + opened + minimum <= available {
                shape = .oneLine
            } else if topic + lead + minimum <= available {
                shape = .openedBelow
            } else if topic + minimum <= available {
                shape = .withoutLead
            } else {
                shape = .shortTopic
            }
            let remaining = available - topic - lead - (shape == .oneLine ? opened : 0)
            return Fit(shape: shape, programWidth: min(programWidth, max(minimum, remaining)))
        }
    }

    static let spacing: CGFloat = 7
    static let programSize = Tokens.FontSize.fsXs * 0.94
    static let tracking: CGFloat = -0.12

    func measured() -> Measurements {
        let size = Tokens.FontSize.fsXs
        let regular = Fonts.nsFont(Fonts.sansRegular, size: size, weight: 400, optical: false)
        let medium = Fonts.nsFont(Fonts.sansRegular, size: size, weight: 500, optical: false)
        let mono = NSFont.monospacedSystemFont(ofSize: Self.programSize, weight: .regular)
        func width(_ text: String, _ font: NSFont, tracking: CGFloat = 0) -> CGFloat {
            NSAttributedString(string: text, attributes: [.font: font, .kern: tracking]).size().width.rounded(.up)
        }
        let separator = 2 * Self.spacing + width("\u{B7}", regular)
        func field(_ text: String?) -> CGFloat {
            text.map { separator + width($0, regular) } ?? 0
        }

        // Small quiet pill: two 11-point sides, the xmark and its label gap. The menu is 26 wide.
        let symbol = NSImage(systemSymbolName: "xmark", accessibilityDescription: nil)?
            .withSymbolConfiguration(.init(pointSize: size, weight: .regular))
        let iconWidth = symbol?.size.width ?? CGFloat(size)
        let close = 22 + iconWidth + 6 + width("Close lane", medium)
        let actions = controls ? 3 * 8 + close + 26 : 0
        let markWidth: CGFloat = switch mark {
        case .dot, .hollow: 7
        case .ring: 9
        case .check, .flame: 14
        }
        let stateGroup = markWidth + 6 + width(state, regular)
        let fixed = actions + Self.spacing + stateGroup + field(engine) + (program == nil ? 0 : separator)
        return Measurements(fixed: fixed, topic: width(topic, medium) + 2 * 9, lead: field(lead), opened: field(opened),
                            programWidth: program.map { width($0, mono, tracking: Self.tracking) } ?? 0,
                            ellipsis: width("\u{2026}", mono, tracking: Self.tracking))
    }
}

/// The mock-up's lane header (`drawLane`): the topic chip, the state with its mark, who leads, when it opened, the quiet
/// Close button and lane actions, then the title in serif.
struct LaneHeader: View {
    let lane: LaneModel
    let topic: String?
    /// A coding-agent lane's overview: its state word and mark come from the session.
    var overview: LaneOverview?
    var width: CGFloat = 0
    let closeLane: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            HStack(alignment: .top, spacing: 8) {
                Metadata(labels: labels, width: width).equatable()
                Spacer(minLength: 0)
                if lane.view != nil {
                    Button(action: closeLane) { Label("Close lane", systemImage: "xmark") }
                        .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                        .fixedSize()
                        .accessibilityLabel("Close lane")
                        .accessibilityIdentifier("lane.close")
                    menu.frame(height: 22)
                }
            }
            .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
            PageTitle(text: lane.title, narrow: OverviewMetrics(width: width).narrow)
                .accessibilityIdentifier("lane.title")
        }
    }

    /// Terminal screen updates with the same labels and width can skip both measurement and layout selection.
    private struct Metadata: View, Equatable {
        let labels: LaneHeaderLayout
        let width: CGFloat

        var body: some View {
            let fit = labels.measured().fit(width: width)
            VStack(alignment: .leading, spacing: LaneHeaderLayout.spacing) {
                HStack(spacing: LaneHeaderLayout.spacing) {
                    Text(labels.topic)
                        .lineLimit(1).truncationMode(.tail).help(labels.topic)
                        .font(Fonts.sans(Tokens.FontSize.fsXs, weight: 500)).foregroundStyle(Palette.text)
                        .padding(.horizontal, 9).frame(height: 22)
                        .background(Capsule().fill(Palette.fill))
                    HStack(spacing: 6) {
                        StateMark(mark: labels.mark)
                        Text(labels.state).landmark("lane.state", label: labels.state)
                    }
                    .fixedSize()
                    if let lead = labels.lead, fit.shape == .oneLine || fit.shape == .openedBelow {
                        Text("\u{B7}")
                        Text(lead).lineLimit(1).accessibilityIdentifier("lane.lead")
                    }
                    if let engine = labels.engine {
                        Text("\u{B7}")
                        Text(engine).lineLimit(1).accessibilityIdentifier("lane.engine")
                    }
                    if let program = labels.program {
                        Text("\u{B7}")
                        Text(verbatim: program)
                            .font(Fonts.mono(LaneHeaderLayout.programSize)).tracking(LaneHeaderLayout.tracking)
                            .lineLimit(1).truncationMode(.middle)
                            .frame(maxWidth: fit.programWidth)
                            .help(program)
                            .accessibilityIdentifier("lane.terminal.title")
                    }
                    if let opened = labels.opened, fit.shape == .oneLine {
                        Text("\u{B7}")
                        openedText(opened)
                    }
                }
                if let opened = labels.opened, fit.shape != .oneLine {
                    openedText(opened).frame(height: 15, alignment: .leading)
                }
            }
        }

        private func openedText(_ opened: String) -> some View {
            Text(opened).lineLimit(1).accessibilityIdentifier("lane.opened")
        }
    }

    private var labels: LaneHeaderLayout {
        let engine = overview == nil ? self.engine : nil
        let leader = overview?.agent ?? (engine == nil ? lane.view?.lead.name : nil)
        return LaneHeaderLayout(topic: topic ?? "With the Manager", state: overview?.status.word ?? lane.stateWord,
                                mark: overview?.status.mark ?? .dot(tone),
                                lead: leader.flatMap { $0.isEmpty ? nil : "\($0) leads" },
                                engine: engine, program: terminalTitle, opened: opened, controls: lane.view != nil)
    }

    /// A terminal lane names its engine where a lane without a session names its lead.
    private var engine: String? {
        guard lane.attached else { return nil }
        return LaneOverview.engineName(lane.view?.session?.engine)
    }

    /// The title a terminal lane's program set, while its pane is live.
    private var terminalTitle: String? {
        guard lane.terminal, lane.attached, !lane.ending else { return nil }
        return lane.terminalTitle
    }

    private var opened: String? {
        guard let at = lane.view?.openedAt else { return nil }
        return Clock.openedWords(at, now: lane.hubNow).map { "Opened \($0)" }
    }

    /// The state's colour: working, waiting for someone, stopped; else what the hub says.
    private var tone: LaneOverview.Tone {
        if lane.attached, let state = lane.state {
            switch state {
            case .running: return .ok
            case .waiting: return lane.actions.isEmpty ? .ok : .warn
            case .exited, .failed: return .bad
            default: break
            }
        }
        switch lane.view?.state {
        case .ok?: return .ok
        case .warn?: return .warn
        case .bad?: return .bad
        default: return .muted
        }
    }

    private var menu: some View {
        Menu {
            Button("Close lane", action: closeLane)
            if lane.attached {
                if lane.ending {
                    Button("Restart") { Task { await lane.changeLife("restart") } }
                        .disabled(lane.lifecyclePending || lane.isOffline)
                } else {
                    Button("Stop lane") { Task { await lane.changeLife("stop") } }
                        .disabled(!lane.closeNeedsConfirmation || lane.lifecyclePending || lane.isOffline)
                }
            }
        } label: {
            Image(systemName: "ellipsis").font(.system(size: 13, weight: .medium)).foregroundStyle(Palette.muted)
                .frame(width: 26, height: 22)
                .contentShape(Rectangle())
                .accessibilityLabel("Lane actions")
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("Lane actions")
        .accessibilityIdentifier("lane.menu")
    }
}

extension View {
    @MainActor
    func laneCloseMenu(_ model: AppModel, id: Cockpit.LaneId, title: String, state: Cockpit.LaneState,
                       source: AppModel.LaneCloseSource = .page) -> some View {
        contentShape(Rectangle())
            .contextMenu {
                Button("Close lane") {
                    Task { await model.requestLaneClose(id: id, title: title, state: state, source: source) }
                }
                .accessibilityLabel("Close lane")
                .accessibilityIdentifier("lane.row.close")
            }
    }
}

/// A state's mark, as the mock-up's `sign` draws it: a dot in its colour, a check when done, a turning ring while it
/// starts, a hollow dot while it rests, a flame when it failed.
struct StateMark: View {
    let mark: LaneOverview.Mark

    var body: some View {
        switch mark {
        case .dot(let tone): Dot(color: Self.color(tone))
        case .check: IconView(name: "check", size: 14).foregroundStyle(Palette.ok)
        case .ring: Spinner(color: Palette.muted)
        case .hollow: Circle().strokeBorder(Palette.muted, lineWidth: 1.5).frame(width: 7, height: 7).accessibilityHidden(true)
        case .flame: IconView(name: "flame", size: 14).foregroundStyle(Palette.bad)
        }
    }

    static func color(_ tone: LaneOverview.Tone) -> Color {
        switch tone {
        case .ok: Palette.ok
        case .warn: Palette.warn
        case .bad: Palette.bad
        case .muted: Palette.muted
        }
    }
}

/// A coding-agent lane's sections, from its session.
struct SessionOverview: View {
    let overview: LaneOverview
    let metrics: OverviewMetrics
    let answer: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 28) {
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                SectionLabel(number: 1, title: "What you asked")
                AskedBox(text: overview.request.text)
                MetaLine(text: overview.request.meta).accessibilityIdentifier("lane.asked.meta")
            }
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                SectionLabel(number: 2, title: "Where it stands")
                StatusCard(status: overview.status, buttonBeside: metrics.buttonBeside,
                           button: overview.status.answers ? .init(title: "Answer in the chat", id: "lane.answer",
                                                                    help: "Open the chat at what \(overview.agent) asks", action: answer) : nil)
                if let checklist = overview.checklist {
                    if !checklist.rows.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(Array(checklist.rows.enumerated()), id: \.offset) { index, row in
                                CheckRow(mark: row.mark, text: row.text, who: row.who, nowTone: nowTone, narrow: metrics.narrow)
                                    .accessibilityIdentifier("lane.check.\(index)")
                            }
                        }
                        .padding(.horizontal, 2)
                    }
                    MetaLine(text: checklist.note).accessibilityIdentifier("lane.checklist.note")
                }
            }
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                SectionLabel(number: 3, title: "Who is on it")
                CardGrid(count: overview.cards.count, columns: metrics.cardColumns(overview.cards.count)) { index in
                    PersonCard(card: overview.cards[index])
                }
            }
        }
    }

    /// The step under way takes the lane's colour (`.steps .now .dot`): waiting, working, or quiet once it rests.
    private var nowTone: Color {
        switch overview.status.kind {
        case .waiting: Palette.warn
        case .working, .starting, .connecting: Palette.ok
        case .failed: Palette.bad
        case .done, .idle, .stopped: Palette.muted
        }
    }
}

/// A lane without a session, as the mock-up's lane page draws it: 01 what was asked, 02 where it stands, 03 who is on it.
struct PlannedLane: View {
    let view: Cockpit.LaneView
    var metrics = OverviewMetrics(width: 0)

    var body: some View {
        VStack(alignment: .leading, spacing: 28) {
            if let asked = PlannedLaneWords.asked(view) {
                VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                    SectionLabel(number: 1, title: "What you asked")
                    AskedBox(text: asked)
                    MetaLine(text: [view.askedMeta.source, view.askedMeta.note].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "  \u{B7}  "))
                }
            }
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                SectionLabel(number: PlannedLaneWords.asked(view) == nil ? 1 : 2, title: "Where it stands")
                if let line = PlannedLaneWords.plainStanding(view) {
                    Text(line).font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.prose)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("lane.standing")
                } else {
                    StatusCard(mark: .dot(Self.tone(view.state)), headline: view.standing.headline, detail: view.standing.detail,
                               buttonBeside: metrics.buttonBeside)
                }
                if !view.steps.isEmpty {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(Array(view.steps.enumerated()), id: \.offset) { _, step in
                            CheckRow(mark: Self.mark(step.kind), text: step.text, who: step.who,
                                     nowTone: StatusColor.color(forState: Self.word(view.state)), narrow: metrics.narrow)
                        }
                    }
                    .padding(.horizontal, 2)
                }
                if !view.doneNote.isEmpty { MetaLine(text: view.doneNote) }
            }
            if !view.crew.isEmpty {
                VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                    SectionLabel(number: PlannedLaneWords.asked(view) == nil ? 2 : 3, title: "Who is on it")
                    CardGrid(count: view.crew.count, columns: metrics.cardColumns(min(3, view.crew.count))) { index in
                        CrewCard(actor: view.crew[index])
                    }
                }
            }
        }
    }

    static func word(_ state: Cockpit.LaneState) -> String {
        switch state {
        case .ok: "ok"
        case .warn: "warn"
        case .bad: "bad"
        default: "idle"
        }
    }

    static func tone(_ state: Cockpit.LaneState) -> LaneOverview.Tone {
        switch state {
        case .ok: .ok
        case .warn: .warn
        case .bad: .bad
        default: .muted
        }
    }

    static func mark(_ kind: Cockpit.StepKind) -> LaneOverview.CheckMark {
        switch kind {
        case .ok: .done
        case .now: .now
        default: .open
        }
    }
}

/// A quiet line under a section's box (`p.meta`): 12 points at the page's 1.45, in the quiet grey.
private struct MetaLine: View {
    let text: String

    var body: some View {
        Text(text).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
            .lineBox(size: Tokens.FontSize.fsXs, multiple: Tokens.LineHeight.lhUi)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// What was asked, in the mock-up's quote box (`.asked`): serif 21 at 1.4 on the surface.
private struct AskedBox: View {
    let text: String

    var body: some View {
        Text(text)
            .font(Fonts.serif(Tokens.FontSize.fsXl)).tracking(-0.13).foregroundStyle(Palette.textHi)
            .lineBox(size: Tokens.FontSize.fsXl, multiple: 1.4, serif: true)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, Tokens.Space.sp6).padding(.vertical, Tokens.Space.sp5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
            .accessibilityIdentifier("lane.asked")
    }
}

/// Where it stands, in one box (`.wait`): the mark, the sentence (its first part bold), and an answer beside it, or under
/// it where the words would keep less than their 300 points.
struct StatusCard: View {
    struct Action {
        var title: String
        var id: String
        var help: String
        var action: () -> Void
    }

    let mark: LaneOverview.Mark
    let headline: String
    let detail: String?
    let buttonBeside: Bool
    var button: Action?
    var working = false

    var body: some View {
        Group {
            if let button, !buttonBeside {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(alignment: .center, spacing: 14) {
                        StateMark(mark: mark)
                        words
                    }
                    pill(button)
                }
            } else {
                HStack(alignment: .center, spacing: 14) {
                    StateMark(mark: mark)
                    words
                    if let button { pill(button).padding(.leading, 2) }
                }
            }
        }
        .padding(.leading, 18).padding(.trailing, 16).padding(.vertical, 14)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(fullText)
        .accessibilityIdentifier("lane.standing")
    }

    private func pill(_ button: Action) -> some View {
        Button(button.title, action: button.action)
            .buttonStyle(PillButtonStyle(kind: .ink))
            .fixedSize()
            .help(button.help)
            .accessibilityIdentifier(button.id)
    }

    private var fullText: String {
        [headline, detail].compactMap { $0 }.joined(separator: " ")
    }

    @ViewBuilder private var words: some View {
        let bold = Text(headline).font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600)).foregroundStyle(Palette.text)
        let rest = Text(detail ?? "").font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.prose)
        let sentence = Text(detail == nil ? "\(bold)" : "\(bold) \(rest)")
            .lineBox(size: Tokens.FontSize.fsMd, multiple: Tokens.LineHeight.lhBody)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("lane.standing.words")
        if working {
            sentence.lineLimit(1).truncationMode(.tail).help(fullText).accessibilityLabel(fullText)
        } else {
            sentence
        }
    }
}

extension StatusCard {
    init(status: LaneOverview.Status, buttonBeside: Bool, button: Action?) {
        self.init(mark: status.mark, headline: status.headline, detail: status.detail,
                  buttonBeside: buttonBeside, button: button, working: status.kind == .working)
    }
}

/// A step of a lane (`.steps li`): its mark, its words, and who does it (and when). On the narrow page who goes under
/// the words.
private struct CheckRow: View {
    let mark: LaneOverview.CheckMark
    let text: String
    let who: String
    /// The step under way's dot.
    let nowTone: Color
    var narrow = false

    var body: some View {
        Group {
            if narrow {
                HStack(alignment: .top, spacing: 11) {
                    // Centred on the words' first line (14 points on Schibsted Grotesk's own line height).
                    sign.frame(height: ceil(Tokens.FontSize.fsMd * 1.23))
                    VStack(alignment: .leading, spacing: 2) {
                        words
                        Text(who).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.vertical, 5)
            } else {
                HStack(spacing: 11) {
                    sign
                    words.frame(maxWidth: .infinity, alignment: .leading)
                    // The hub writes who and when ("Brand scout · 02:10", "Lea · by 11:00").
                    Text(who).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted).lineLimit(1)
                }
                .frame(minHeight: 38)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var sign: some View {
        Group {
            switch mark {
            case .done: IconView(name: "check", size: 14).foregroundStyle(Palette.ok)
            case .now: Dot(color: nowTone)
            case .open: Circle().strokeBorder(Palette.muted, lineWidth: 1.5).frame(width: 7, height: 7)
            }
        }
        .frame(width: 16)
    }

    private var words: some View {
        Text(text)
            .font(Fonts.sans(Tokens.FontSize.fsMd, weight: mark == .now ? 500 : 400))
            .foregroundStyle(mark == .now ? Palette.text : mark == .open ? Palette.muted : Palette.text2)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// Cards that share a row at one height, as many to a row as the mock-up's grid fits (`.grid.agents`).
private struct CardGrid<Card: View>: View {
    let count: Int
    let columns: Int
    @ViewBuilder var card: (Int) -> Card

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(stride(from: 0, to: count, by: columns)), id: \.self) { start in
                HStack(alignment: .top, spacing: 10) {
                    ForEach(start..<min(start + columns, count), id: \.self) { index in
                        card(index).frame(maxHeight: .infinity, alignment: .top)
                    }
                    // A short last row keeps the others' widths.
                    ForEach(0..<max(0, start + columns - count), id: \.self) { _ in Color.clear.frame(maxWidth: .infinity).frame(height: 0) }
                }
                .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// Someone on a coding-agent lane, as a card (`.agent`): who, their state, what they do now, the agent's engine and
/// model or a person's role.
struct PersonCard: View {
    let card: LaneOverview.Card

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 9) {
                ConversationAvatar(author: card.kind == .person ? .person(card.name, initial: card.initial) : .agent(card.name), size: 26)
                Text(card.name).font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600)).foregroundStyle(Palette.text).lineLimit(1)
                Spacer(minLength: 6)
                if let word = card.word {
                    HStack(spacing: 6) {
                        if let mark = card.mark { StateMark(mark: mark) }
                        Text(word).lineLimit(1)
                    }
                    .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.text2)
                }
            }
            if let text = card.text {
                let line = Text(text).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
                    .lineBox(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi)
                    .fixedSize(horizontal: false, vertical: true)
                if card.showsWorkingStep {
                    line.lineLimit(1).truncationMode(.tail).help(text).accessibilityLabel(text)
                } else {
                    line
                }
            }
            if let footer = card.footer, !footer.isEmpty {
                Text(footer).font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
                    .lineBox(size: Tokens.FontSize.fs2xs, multiple: Tokens.LineHeight.lhUi)
                    .accessibilityIdentifier(card.kind == .agent ? "lane.engine" : "lane.who.\(card.id).role")
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 14)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
        .accessibilityElement(children: .contain)
        .accessibilityLabel([card.name, card.word, card.text, card.footer].compactMap { $0 }.joined(separator: ", "))
        .accessibilityIdentifier("lane.who.\(card.id)")
    }
}

/// Someone on a lane without a session, as a card: who, their state, what they do now, and their skill and engine.
private struct CrewCard: View {
    let actor: Cockpit.Actor

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 9) {
                ConversationAvatar(author: actor.kind == .person ? .person(actor.name) : .agent(actor.name), size: 26)
                Text(actor.name).font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600)).foregroundStyle(Palette.text)
                Spacer(minLength: 6)
                if let word = actor.word {
                    HStack(spacing: 6) {
                        Dot(color: StatusColor.color(forState: actor.state.map(PlannedLane.word) ?? "idle"))
                        Text(word)
                    }
                    .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.text2)
                }
            }
            if let text = actor.text {
                Text(text).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
                    .lineBox(size: Tokens.FontSize.fsUi, multiple: Tokens.LineHeight.lhUi).fixedSize(horizontal: false, vertical: true)
            }
            let footer = (actor.kind == .person ? [actor.role] : [actor.skill, actor.engine]).compactMap { $0 }
            if !footer.isEmpty {
                Text(footer.joined(separator: " \u{B7} ")).font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
                    .lineBox(size: Tokens.FontSize.fs2xs, multiple: Tokens.LineHeight.lhUi)
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 14)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
        .accessibilityElement(children: .combine)
    }
}
