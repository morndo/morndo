import AppKit
import SwiftUI

/// A lane's page (look slice, LD2): the mock-up's header (the topic chip, the state with its dot, the engine, when it
/// opened, and a serif title), then the conversation in one column, with the open requests and the composer docked
/// under it. A lane without a session shows the mock-up's sections instead: what was asked, where it stands, who is on it.
struct LanePage: View {
    @Bindable var lane: LaneModel
    /// The topic the lane is filed under; none for a lane the Manager keeps.
    var topic: String?
    /// The person reading.
    var me: Cockpit.Actor?
    /// The workspace's people, to name who wrote a message.
    var people = PersonNames()

    var body: some View {
        VStack(spacing: 0) {
            if let detail = lane.failure {
                FailureLine(words: detail, id: "lane.failure") { lane.dismissFailure() }
            }
            if let view = lane.view, view.session == nil {
                ScrollView {
                    VStack(alignment: .leading, spacing: 28) {
                        header
                        PlannedLane(view: view)
                    }
                    .padding(.horizontal, 36).padding(.top, Tokens.Space.sp8).padding(.bottom, Tokens.Space.sp7)
                    .frame(maxWidth: ConversationMetrics.column + 72, alignment: .leading)
                    .frame(maxWidth: .infinity)
                    .background(NoBounce())
                }
            } else if lane.attached {
                if lane.terminal {
                    header
                        .padding(.horizontal, 36).padding(.vertical, Tokens.Space.sp5)
                        .frame(maxWidth: ConversationMetrics.column + 72, alignment: .leading)
                        .frame(maxWidth: .infinity)
                    LaneTerminal(lane: lane)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else {
                    LaneTimeline(lane: lane, conversation: conversation) { header }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .safeAreaInset(edge: .bottom, spacing: 0) { LaneDock(lane: lane, agent: agent.name) }
                }
            } else {
                VStack(spacing: 0) {
                    header
                        .padding(.horizontal, 36).padding(.top, Tokens.Space.sp8)
                        .frame(maxWidth: ConversationMetrics.column + 72, alignment: .leading)
                        .frame(maxWidth: .infinity)
                    ProgressView().controlSize(.small)
                        .accessibilityLabel("Connecting to session")
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .background(Palette.bg)
        .foregroundStyle(Palette.text)
        .landmark("lane.page", label: "Lane")
        .task { await lane.monitor() }
    }

    private var header: some View {
        LaneHeader(lane: lane, topic: topic)
    }

    private var conversation: LaneConversation {
        LaneConversation(lane.transcript.items, folder: lane.folder, agent: agent, person: author,
                         time: { entry in lane.time(of: entry).map(Clock.localTime) },
                         active: lane.state == .running || lane.state == .waiting)
    }

    /// Who writes the agent's words: the lane's lead when it is an agent, else Claude.
    private var agent: ConversationAuthor {
        if let lead = lane.view?.lead, lead.kind == .agent, !lead.name.isEmpty { return .agent(lead.name) }
        return .agent(lane.view?.session?.engine == .claude || lane.view?.session == nil ? "Claude" : "Agent")
    }

    /// Who sent a message, as the workspace names them (the reader reads "You"); someone the lane names; or for the
    /// hub's own first message the person who asked.
    private func author(_ by: String?) -> ConversationAuthor {
        let names = PersonNames(me: me, members: [], more: (lane.view?.crew ?? []) + [lane.view?.waitsFor].compactMap { $0 })
        if let by, people.knows(by) || names.knows(by) {
            let named = people.knows(by) ? people : names
            return .person(named.name(by), initial: named.initial(by), viewer: named.isViewer(by))
        }
        if let by, let actor = lane.view?.crew.first(where: { $0.id.rawValue == by }), actor.kind == .agent { return .agent(actor.name) }
        if let by, Self.looksLikePerson(by) { return .person(people.name(by)) }
        return requester
    }

    /// The person who asked, as the hub names them under the ask ("You to the Manager").
    private var requester: ConversationAuthor {
        let source = lane.view?.askedMeta.source ?? ""
        if source.hasPrefix("You") || source.isEmpty, let me {
            return .person(people.knows(me.id.rawValue) ? people.name(me.id.rawValue) : me.shortName,
                           initial: ConversationAuthor.initial(of: me.name), viewer: true)
        }
        if let range = source.range(of: " to ") { return .person(String(source[..<range.lowerBound])) }
        return .person(me?.shortName ?? "You", initial: me.map { ConversationAuthor.initial(of: $0.name) }, viewer: me != nil)
    }

    /// A person's id, as the relay names the client that sent a message ("lea-brandt"), and not a service's.
    static func looksLikePerson(_ id: String) -> Bool {
        let parts = id.split(separator: "-")
        guard parts.count >= 2, parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isLetter) }) else { return false }
        return !["hub", "standin", "cockpit", "morndo", "manager", "agent", "server", "node", "pool", "test"].contains { word in
            parts.contains { $0.lowercased() == word }
        }
    }
}

/// The mock-up's lane header (`drawLane`): the topic chip, the state with its dot, the engine, when it opened, then
/// the title in serif.
struct LaneHeader: View {
    let lane: LaneModel
    let topic: String?

    var body: some View {
        VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
            HStack(spacing: 7) {
                Text(topic ?? "With the Manager")
                    .font(Fonts.sans(Tokens.FontSize.fsXs, weight: 500)).foregroundStyle(Palette.text)
                    .padding(.horizontal, 9).frame(height: 22)
                    .background(Capsule().fill(Palette.fill))
                HStack(spacing: 6) {
                    Dot(color: tone)
                    Text(lane.stateWord).landmark("lane.state", label: lane.stateWord)
                }
                if let engine {
                    Text("\u{B7}")
                    Text(engine).accessibilityIdentifier("lane.engine")
                }
                if engine == nil, let lead = lane.view?.lead, !lead.name.isEmpty {
                    // A lane without a session says who leads it, as the mock-up's does ("Sender leads").
                    Text("\u{B7}")
                    Text("\(lead.name) leads")
                }
                if let opened {
                    Text("\u{B7}")
                    Text(opened).accessibilityIdentifier("lane.opened")
                }
                Spacer(minLength: 8)
                if lane.attached { menu }
            }
            .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
            Text(lane.title)
                .style(Styles.h1)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("lane.title")
        }
    }

    private var engine: String? {
        guard lane.attached, let engine = lane.view?.session?.engine else { return nil }
        return engine == .pty ? "Terminal" : engine == .claude ? "Claude Code" : "Session"
    }

    private var opened: String? {
        guard let at = lane.view?.openedAt else { return nil }
        return Clock.openedWords(at, now: lane.hubNow).map { "Opened \($0)" }
    }

    /// The state's colour: working, waiting for someone, stopped; else what the hub says.
    private var tone: Color {
        if lane.attached, let state = lane.state {
            switch state {
            case .running: return Palette.ok
            case .waiting: return lane.actions.isEmpty ? Palette.ok : Palette.warn
            case .exited, .failed: return Palette.bad
            default: break
            }
        }
        switch lane.view?.state {
        case .ok?: return Palette.ok
        case .warn?: return Palette.warn
        case .bad?: return Palette.bad
        default: return Palette.muted
        }
    }

    private var menu: some View {
        Menu {
            Button("Stop lane") { Task { await lane.changeLife("stop") } }.disabled(lane.ending)
            Button("Restart") { Task { await lane.changeLife("restart") } }.disabled(!lane.ending)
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
        .disabled(lane.lifecyclePending || lane.isOffline)
        .help("Stop or restart the lane")
        .accessibilityIdentifier("lane.menu")
    }
}

/// Under the conversation: the open requests in the decide bar's style, what the composer has to say, and the
/// composer.
struct LaneDock: View {
    @Bindable var lane: LaneModel
    let agent: String
    @State private var editorHeight: CGFloat = LaneEditor.minHeight
    @State private var focused = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !lane.actions.isEmpty {
                Bounded(height: 440) { actionStack }
            }
            if lane.ending {
                HStack(spacing: 12) {
                    Dot(color: Palette.bad)
                    Text("This lane stopped. Restart it to go on; the conversation stays.")
                        .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2)
                    Spacer(minLength: 8)
                    Button("Restart") { Task { await lane.changeLife("restart") } }
                        .buttonStyle(PillButtonStyle(kind: .ink, small: true))
                        .disabled(lane.lifecyclePending || lane.isOffline)
                        .accessibilityIdentifier("lane.restart")
                }
                .padding(.leading, 14).padding(.trailing, 8).padding(.vertical, 8)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
            }
            notes
            ComposerFrame(
                focused: focused,
                addID: "lane.add",
                onAddLink: { lane.draft.text = ComposerLink.appending($0, to: lane.draft.text) },
                button: ComposerButton.state(text: lane.draft.text, canType: lane.canType, sending: lane.draft.sending,
                                             running: lane.canInterrupt, offline: lane.isOffline),
                sendID: "lane.send", stopID: "lane.stop",
                onSend: { Task { await lane.send() } },
                onStop: { Task { await lane.interrupt() } }
            ) {
                LaneEditor(text: $lane.draft.text, height: $editorHeight, focused: $focused,
                           placeholder: lane.ending ? "This lane stopped" : "Message this lane",
                           enabled: lane.canType, focusNonce: lane.composerFocusNonce) {
                    Task { await lane.send() }
                }
                .frame(height: editorHeight)
            } engine: {
                EngineButton(name: lane.terminal ? "Terminal" : "Claude Code", id: "lane.model") {
                    if lane.models.isEmpty {
                        Text(lane.session?.claude?.model.map { "Model: \($0)" } ?? "Claude Code")
                    } else {
                        ForEach(lane.models, id: \.value) { model in
                            Button(model.displayName ?? model.value) { Task { await lane.setModel(model.value) } }
                        }
                    }
                }
            }
            .shadow(color: .black.opacity(0.45), radius: 18, y: 10)
        }
        .frame(maxWidth: ConversationMetrics.column, alignment: .leading)
        .padding(.horizontal, 36)
        .padding(.top, 18).padding(.bottom, 16)
        .frame(maxWidth: .infinity)
        .background(
            LinearGradient(stops: [.init(color: Palette.bg.opacity(0), location: 0), .init(color: Palette.bg, location: 0.12)],
                           startPoint: .top, endPoint: .bottom)
                .allowsHitTesting(false)
        )
    }

    private var actionStack: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(lane.actions, id: \.actionId) { action in
                LaneActionCard(lane: lane, action: action, agent: agent)
            }
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder private var notes: some View {
        if lane.draft.failed {
            HStack(spacing: 8) {
                Dot(color: Palette.warn)
                Text("The message did not go out. It is kept in the composer.").foregroundStyle(Palette.text2)
                Spacer(minLength: 8)
                Button("Retry") { Task { await lane.send() } }
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                    .disabled(!lane.canType || lane.isOffline)
                    .accessibilityIdentifier("lane.retry")
                Button("Dismiss") { lane.draft.dismiss() }
                    .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
                    .accessibilityIdentifier("lane.draft.dismiss")
            }
            .font(Fonts.sans(Tokens.FontSize.fsUi))
            .padding(.horizontal, 6)
        } else if lane.queued {
            HStack(spacing: 7) {
                Image(systemName: "clock").font(.system(size: 11)).accessibilityHidden(true)
                Text("Queued for the next turn")
            }
            .font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.muted)
            .padding(.horizontal, 6)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("lane.queued")
        }
    }
}

/// A lane without a session, as the mock-up's lane page draws it: 01 what was asked, 02 where it stands, 03 who is on it.
struct PlannedLane: View {
    let view: Cockpit.LaneView

    var body: some View {
        VStack(alignment: .leading, spacing: 28) {
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                SectionLabel(number: 1, title: "What you asked")
                Text(view.asked)
                    .font(Fonts.serif(Tokens.FontSize.fsXl)).tracking(-0.13).foregroundStyle(Palette.textHi)
                    .lineSpacing(Fonts.lineSpacing(size: Tokens.FontSize.fsXl, multiple: 1.4, serif: true))
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, Tokens.Space.sp6).padding(.vertical, Tokens.Space.sp5)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
                    .accessibilityIdentifier("lane.asked")
                Text([view.askedMeta.source, view.askedMeta.note].compactMap { $0 }.joined(separator: "  \u{B7}  "))
                    .style(Styles.meta)
            }
            VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                SectionLabel(number: 2, title: "Where it stands")
                HStack(alignment: .center, spacing: 14) {
                    Dot(color: StatusColor.color(forState: Self.word(view.state)))
                    let headline = Text(view.standing.headline).font(Fonts.sans(Tokens.FontSize.fsMd, weight: 600)).foregroundStyle(Palette.text)
                    let detail = Text(view.standing.detail).font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.prose)
                    Text("\(headline) \(detail)")
                        .lineSpacing(Fonts.lineSpacing(size: Tokens.FontSize.fsMd, multiple: Tokens.LineHeight.lhBody))
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.leading, 18).padding(.trailing, 16).padding(.vertical, 14)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("lane.standing")
                if !view.steps.isEmpty {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(Array(view.steps.enumerated()), id: \.offset) { _, step in StepRow(step: step, state: view.state) }
                    }
                    .padding(.horizontal, 2)
                }
                if !view.doneNote.isEmpty { Text(view.doneNote).style(Styles.meta) }
            }
            if !view.crew.isEmpty {
                VStack(alignment: .leading, spacing: Tokens.Space.sp3) {
                    SectionLabel(number: 3, title: "Who is on it")
                    // Up to three cards share a row at one height, as the mock-up's grid sets them.
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(Array(stride(from: 0, to: view.crew.count, by: 3)), id: \.self) { start in
                            HStack(alignment: .top, spacing: 10) {
                                ForEach(Array(view.crew[start..<min(start + 3, view.crew.count)].enumerated()), id: \.offset) { _, actor in
                                    CrewCard(actor: actor).frame(maxHeight: .infinity, alignment: .top)
                                }
                            }
                            .fixedSize(horizontal: false, vertical: true)
                        }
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
}

/// A step of a lane: its mark, its words, and who does it (and when it was done).
private struct StepRow: View {
    let step: Cockpit.Step
    let state: Cockpit.LaneState

    var body: some View {
        HStack(spacing: 11) {
            Group {
                switch step.kind {
                case .ok: IconView(name: "check", size: 14).foregroundStyle(Palette.ok)
                case .now: Dot(color: StatusColor.color(forState: PlannedLane.word(state)))
                default: Circle().strokeBorder(Palette.muted, lineWidth: 1.5).frame(width: 7, height: 7)
                }
            }
            .frame(width: 16)
            Text(step.text)
                .font(Fonts.sans(Tokens.FontSize.fsMd, weight: step.kind == .now ? 500 : 400))
                .foregroundStyle(step.kind == .now ? Palette.text : step.kind == .todo ? Palette.muted : Palette.text2)
                .frame(maxWidth: .infinity, alignment: .leading)
            // The hub writes who and when ("Brand scout · 02:10", "Lea · by 11:00").
            Text(step.who)
                .font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                .lineLimit(1)
        }
        .frame(minHeight: 38)
        .accessibilityElement(children: .combine)
    }
}

/// Someone on the lane, as a card: who, their state, what they do now, and their skill and engine.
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
                Text(text).font(Fonts.sans(Tokens.FontSize.fsUi)).foregroundStyle(Palette.text2).fixedSize(horizontal: false, vertical: true)
            }
            let footer = (actor.kind == .person ? [actor.role] : [actor.skill, actor.engine]).compactMap { $0 }
            if !footer.isEmpty {
                Text(footer.joined(separator: " \u{B7} ")).font(Fonts.sans(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 14)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
        .accessibilityElement(children: .combine)
    }
}
