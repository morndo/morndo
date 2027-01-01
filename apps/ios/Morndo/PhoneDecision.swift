import SwiftUI

/// Reading, choosing, writing and the confirmation of one question.
struct PhoneDecision: View {
    let workspace: PhoneWorkspace
    let id: Cockpit.DecisionId
    let captureScreen: Int?
    var origin = "Brief"
    @State private var model: DecisionModel?
    @State private var step = Step.reading
    @State private var selected: PhoneAnswer?
    @State private var failure: String?
    @State private var sending = false
    @State private var pendingPictures = 0
    @State private var columnWidth: CGFloat = 386
    @FocusState private var writing: Bool
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var typeSize

    private enum Step { case reading, choosing, writing }

    private var large: Bool { typeSize.isAccessibilitySize }
    private var brief: Cockpit.BriefView? { workspace.brief.view }
    private var title: String {
        brief.map { PhoneBriefMasthead($0, zone: workspace.officeZone).name } ?? "Brief"
    }
    private var painting: PhonePainting {
        PhonePainting(index: workspace.questions.painting(id, briefIndex: Int(brief?.artwork.index ?? 0)),
                      artwork: brief?.artwork, hub: workspace.hub)
    }

    var body: some View {
        Group {
            if let saved = workspace.saved, saved.id == id {
                PhoneConfirmation(workspace: workspace, saved: saved, title: title, painting: painting,
                                  held: [10, 20].contains(captureScreen ?? 0) ? captureScreen : nil) {
                    workspace.finishSaved()
                    dismiss()
                } takenBack: {
                    step = .reading
                    selected = nil
                    Task { await model?.load() }
                }
            } else {
                questionPage
            }
        }
        .background(PhoneColor.background.ignoresSafeArea())
        .background { PhoneBackSwipe(pops: popsBySwipe).frame(width: 0, height: 0) }
        // Below the first step the swipe from the edge is the back button's, not the navigation's.
        .simultaneousGesture(DragGesture(minimumDistance: 20).onEnded { drag in
            if drag.startLocation.x < 24 && drag.translation.width > 60 { goBack() }
        }, including: popsBySwipe ? .subviews : .all)
        .toolbar(.hidden, for: .navigationBar)
        .sensoryFeedback(.selection, trigger: selected)
        .sensoryFeedback(.success, trigger: workspace.saved) { _, saved in saved != nil }
        .onPreferenceChange(PhonePendingPictures.self) { pendingPictures = $0 }
        .task {
            let opened = workspace.decision(id)
            model = opened
            await opened.load()
            await prepareCapture(opened)
        }
        .onDisappear {
            if workspace.saved?.id == id { workspace.finishSaved() }
        }
    }

    private var questionPage: some View {
        ZStack {
            PhoneBackdrop(painting: painting, height: large ? 220 : 420, veil: .question)
            VStack(spacing: 0) {
                PhonePathHeader(title: title) {
                    backButton
                } trailing: {
                    if workspace.questions.contains(id) {
                        PhoneCountButton(path: workspace.questions) {
                            workspace.questions.openList()
                            dismiss()
                        }
                    }
                }
                if workspace.questions.contains(id) { PhoneSegments(path: workspace.questions).padding(.top, 4).padding(.bottom, 8) }
                if let closedMessage {
                    closedQuestion(closedMessage)
                } else if let model, let view = model.view {
                    let choices = PhoneChoices(model: model)
                    if step == .writing && !large {
                        writingPage(model, view)
                    } else {
                    ScrollViewReader { proxy in
                        ScrollView {
                            VStack(spacing: 0) {
                                document(model, view, choices)
                                if large { actions(model, view, choices) }
                            }
                            .phoneCaptureReady(captureReady)
                        }
                        .scrollDismissesKeyboard(.interactively)
                        .refreshable { await model.load() }
                        .mask {
                            VStack(spacing: 0) {
                                LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom)
                                    .frame(height: 16)
                                Color.black
                            }
                        }
                        .onChange(of: model.view?.id, initial: true) {
                            if captureScreen == 4 { proxy.scrollTo("decision-lower", anchor: .top) }
                        }
                    }
                    }
                    if !large { actions(model, view, choices).layoutPriority(2) }
                } else if let failure = model?.failure {
                    VStack(spacing: 14) {
                        Text(failure).phoneSans(17).multilineTextAlignment(.center).phoneWrap()
                        Button { Task { await model?.load() } } label: {
                            PhoneActionButton(title: "Try again", tone: .ink)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(22)
                    .frame(maxHeight: .infinity)
                } else {
                    ProgressView("Reading the decision").frame(maxHeight: .infinity)
                }
            }
        }
        .foregroundStyle(PhoneColor.text)
    }

    private var closedMessage: String? {
        if model?.readFailureKind == .refused(status: 404) { return "This question is no longer available." }
        guard let view = model?.view else { return nil }
        switch view.state {
        case .expired: return "This question expired."
        case .answered, .approved, .declined:
            guard !workspace.answers.contains(where: { $0.id == id }) else { return nil }
            return PhoneWorkspace.closedMessage(view)
        default: return nil
        }
    }

    private func closedQuestion(_ message: String) -> some View {
        VStack(spacing: 16) {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if let title = workspace.row(id)?.title {
                        Text(title).phoneSerif(28).phoneWrap()
                    }
                    Text(message).phoneSans(17).phoneWrap()
                    let draft = workspace.words(for: id)
                    if !draft.isEmpty {
                        Text(verbatim: draft).phoneSans(18).phoneWrap()
                            .textSelection(.enabled)
                        Button {
                            UIPasteboard.general.string = draft
                        } label: {
                            PhoneActionButton(title: "Copy my answer", tone: .quiet)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 22)
            }
            Button {
                if workspace.questions.contains(id) {
                    workspace.questions.show(id)
                    workspace.questions.answered(id)
                    workspace.questions.advance()
                }
                dismiss()
            } label: {
                PhoneActionButton(title: "Next", arrow: true)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("next-question")
        }
        .padding(.horizontal, 22)
        .padding(.bottom, 12)
    }

    private var backWord: String {
        if closedMessage != nil { return origin }
        return switch step {
        case .reading: origin
        case .choosing: "Read"
        case .writing: model.map { PhoneChoices(model: $0).writesOnly } == true ? "Read" : "Choices"
        }
    }

    private var popsBySwipe: Bool { step == .reading || closedMessage != nil || workspace.saved?.id == id }

    private func goBack() {
        if closedMessage != nil { dismiss(); return }
        switch step {
        case .reading: dismiss()
        case .choosing: step = .reading
        case .writing:
            writing = false
            step = backWord == "Read" ? .reading : .choosing
        }
    }

    private var backButton: some View {
        Button(action: goBack) {
            HStack(spacing: 4) {
                IconView(name: "left", size: 25).accessibilityHidden(true)
                Text(backWord).phoneSans(16).fixedSize()
            }
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Back to \(backWord)")
        .accessibilityIdentifier("decision-back")
    }

    // MARK: The page

    private func document(_ model: DecisionModel, _ view: Cockpit.DecisionView,
                          _ choices: PhoneChoices) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            heading(view)
            switch step {
            case .reading: reading(model, view)
            case .choosing: options(choices)
            case .writing: editor(model, view)
            }
        }
        .padding(.horizontal, 22)
        .padding(.bottom, 20)
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { columnWidth = max(0, $0 - 44) }
        .phoneScrim(ramp: 80)
        .padding(.top, headingGap)
        .id(step)
        .phoneArrives()
    }

    /// Writing: the whole box stands above the sentence and the button, and long words scroll inside it. The painting
    /// above the title gives way first, then a long title scrolls.
    private func writingPage(_ model: DecisionModel, _ view: Cockpit.DecisionView) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Spacer(minLength: 0).frame(maxHeight: 60)
            VStack(alignment: .leading, spacing: 0) {
                ViewThatFits(in: .vertical) {
                    heading(view)
                    ScrollView { heading(view) }
                }
                // The title keeps its lines; the box gives way, and scrolls its own text.
                .layoutPriority(1)
                editor(model, view)
            }
            // From the title down, so the painting above it stays a clear strip (still p4).
            .phoneScrim(ramp: 24)
            .layoutPriority(1)
        }
        .padding(.horizontal, 22)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .phoneCaptureReady(captureReady)
        .phoneArrives()
    }

    /// Topic, due time and title: the only centred block.
    private func heading(_ view: Cockpit.DecisionView) -> some View {
        VStack(spacing: 10) {
            TimelineView(.periodic(from: .now, by: 30)) { tick in
                PhoneTopicLine(topic: view.topicName, due: view.state == .open ? view.dueAt : nil,
                               now: workspace.brief.hubTime(at: tick.date) ?? tick.date,
                               zone: workspace.officeZone,
                               note: view.state == .open ? nil : view.state == .expired ? "Expired" : "Answered")
            }
            PhoneCoverTitle(title: view.title, size: step == .writing ? 31 : 36)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("decision-title")
        }
        .frame(maxWidth: .infinity)
    }

    /// The painting that shows above the title.
    private var headingGap: CGFloat { large ? 16 : step == .choosing ? 128 : 110 }

    private func reading(_ model: DecisionModel, _ view: Cockpit.DecisionView) -> some View {
        let sections = PhoneReadingAlignment.order(model.sections)
        return VStack(alignment: .leading, spacing: 16) {
            if let lead = PhoneDecisionLead.text(for: view) {
                if PhoneReadingAlignment.centres(lead, width: columnWidth) { centred(lead) }
                else { prose(lead) }
            }
            if let failure = model.failure, model.actionFailure == nil {
                Text(failure).phoneSans(15).foregroundStyle(PhoneColor.muted).phoneWrap()
            }
            if let first = sections.first { section(first, model: model, view: view) }
            if sections.count > 1 {
                VStack(alignment: .leading, spacing: 16) {
                    ForEach(1..<sections.count, id: \.self) { index in
                        section(sections[index], model: model, view: view)
                    }
                }
                .id("decision-lower")
            }
            if let sentence = view.ifNoAnswer, view.state == .open, sentence.count > Self.longSentence {
                prose(sentence)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 20)
    }

    private static let longSentence = 140

    @ViewBuilder private func section(_ part: DecisionModel.Section, model: DecisionModel,
                                      view: Cockpit.DecisionView) -> some View {
        switch part {
        case .context:
            group("Context") {
                if let text = view.context {
                    if view.contextKind == .markdown { prose(text) }
                    else { PhoneDecisionCode(words: text) }
                }
            }
        case .examples:
            let single = view.blocks?.count == 1 ? comparisonTitle(view.blocks?.first) : nil
            group(single ?? "Examples",
                  centred: PhoneReadingAlignment.headsPair(part, comparison: startsWithComparison(view), figures: 0)) {
                ForEach(Array(model.examples.enumerated()), id: \.offset) { _, block in
                    PhoneDecisionBlock(block).content(hub: workspace.hub, decision: id, includeTitle: single == nil)
                }
            }
        case .filed(let index):
            if let part = view.sections?[index] {
                group(part.title) { prose(part.text) }
            }
        case .proof:
            group("Proof", centred: PhoneReadingAlignment.headsPair(part, comparison: false,
                                                                    figures: view.proof?.items.count ?? 0)) {
                if let proof = view.proof {
                    stats(proof.items)
                    ForEach(Array(proof.meta.enumerated()), id: \.offset) { _, text in
                        if DecisionModel.proofPartIsCode(text) { Text(text).phoneMono(12).phoneWrap() }
                        else { prose(text) }
                    }
                    if let text = proof.unchecked { prose(text) }
                }
            }
        case .numbers:
            group("Numbers", centred: PhoneReadingAlignment.headsPair(part, comparison: false,
                                                                      figures: view.numbers.count)) {
                stats(view.numbers)
            }
        case .scenarios:
            group("Opportunity and risk") {
                PhoneColumns {
                    if let opportunity = view.opportunity { scenario(opportunity) }
                    if let risk = view.risk { scenario(risk) }
                }
            }
        case .suggestion:
            let words = view.suggestion ?? ""
            let short = PhoneReadingAlignment.centres(words, width: columnWidth)
            group("Suggestion", color: PhoneColor.sun, centred: short) {
                PhoneSuggestion(words: words, guardrail: view.guardrail, centred: short)
            }
        case .nextSteps:
            group("Next steps") {
                ForEach(Array(view.nextSteps.enumerated()), id: \.offset) { _, step in
                    VStack(alignment: .leading, spacing: 5) {
                        prose(step.step)
                        Text(step.who).phoneSans(14).phoneWrap()
                        Text(model.dueWords(step, now: model.hubNow(at: .now), zone: workspace.officeZone))
                            .phoneSans(14).phoneWrap()
                    }
                }
            }
        }
    }

    private func group<Content: View>(_ title: String, color: Color = PhoneColor.white, centred: Bool = false,
                                      @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title).phoneSerif(25, italic: true).foregroundStyle(color)
                .accessibilityAddTraits(.isHeader)
                .multilineTextAlignment(centred ? .center : .leading).phoneWrap()
                .frame(maxWidth: .infinity, alignment: centred ? .center : .leading)
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func stats(_ items: [Cockpit.Stat]) -> some View {
        PhoneColumns {
            ForEach(Array(items.enumerated()), id: \.offset) { _, stat in
                VStack(alignment: .leading, spacing: 4) {
                    Text(stat.label).phoneSans(14).foregroundStyle(PhoneColor.muted).phoneWrap()
                    Text(stat.money.map(Money.text) ?? stat.value).phoneSerif(22).phoneWrap()
                    if let sub = stat.sub { Text(sub).phoneSans(14).foregroundStyle(PhoneColor.muted).phoneWrap() }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func scenario(_ scenario: Cockpit.Scenario) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(scenario.label).phoneSans(14, weight: 600).phoneWrap()
            Text(scenario.headline).phoneSerif(24).phoneWrap()
            prose(scenario.summary, size: 15)
            if !scenario.condition.isEmpty { prose(scenario.condition, size: 14) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(PhoneColor.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }

    private func centred(_ text: String) -> some View {
        Text(DecisionLinks.attributed(text)).phoneSans(PhoneReadingAlignment.size)
            .lineSpacing(3).multilineTextAlignment(.center).phoneWrap()
            .frame(maxWidth: .infinity)
    }

    private func prose(_ text: String, size: CGFloat = 17) -> some View {
        PhoneDecisionMarkdown(source: text, size: size, color: PhoneColor.text)
    }

    private func startsWithComparison(_ view: Cockpit.DecisionView) -> Bool {
        if case .comparison = view.blocks?.first { true } else { false }
    }

    private func comparisonTitle(_ block: Cockpit.DecisionBlock?) -> String? {
        guard case .comparison(let comparison) = block else { return nil }
        return comparison.title
    }

    // MARK: Choosing and writing

    private func pageName(_ words: String) -> some View {
        Text(words).phoneSerif(25, italic: true).foregroundStyle(PhoneColor.white)
            .multilineTextAlignment(.center).phoneWrap()
            .frame(maxWidth: .infinity)
            .padding(.top, 20)
            .padding(.bottom, 14)
            .accessibilityAddTraits(.isHeader)
    }

    private func options(_ choices: PhoneChoices) -> some View {
        VStack(spacing: 10) {
            pageName("Choose an answer").padding(.bottom, -10)
            ForEach(choices.rows, id: \.identifier) { row in
                let chosen = selected == row.choice
                Button {
                    if row.choice == .words {
                        step = .writing
                    } else {
                        selected = row.choice
                        failure = nil
                    }
                } label: {
                    HStack(alignment: .center, spacing: 16) {
                        mark(chosen)
                        VStack(alignment: .leading, spacing: 7) {
                            ViewThatFits(in: .horizontal) {
                                HStack(alignment: .firstTextBaseline) {
                                    Text(row.label).phoneSans(17, weight: 600).fixedSize()
                                    Spacer(minLength: 8)
                                    if row.suggested { suggested.fixedSize() }
                                }
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(row.label).phoneSans(17, weight: 600).phoneWrap()
                                    if row.suggested { suggested }
                                }
                            }
                            if let detail = row.detail {
                                Text(DecisionLinks.attributed(detail)).phoneSans(14)
                                    .foregroundStyle(PhoneColor.secondary).phoneWrap()
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .multilineTextAlignment(.leading)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 18)
                    .background(chosen ? PhoneColor.field : PhoneColor.surface,
                                in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .strokeBorder(chosen ? PhoneColor.sun : PhoneColor.edge))
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(sending)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier(row.identifier)
                .accessibilityAddTraits(chosen ? .isSelected : [])
            }
        }
    }

    private var suggested: some View {
        Text("Suggested").phoneSans(14).foregroundStyle(PhoneColor.sun)
    }

    private func mark(_ chosen: Bool) -> some View {
        Circle().strokeBorder(chosen ? PhoneColor.sun : PhoneColor.muted, lineWidth: 2)
            .frame(width: 24, height: 24)
            .overlay { if chosen { Circle().fill(PhoneColor.sun).padding(6) } }
            .accessibilityHidden(true)
    }

    private var draft: Binding<String> {
        Binding { workspace.words(for: id) } set: { workspace.write($0, for: id) }
    }

    private func editor(_ model: DecisionModel, _ view: Cockpit.DecisionView) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            pageName("Answer in my own words").padding(.bottom, -8)
            TextEditor(text: draft)
                .focused($writing)
                .accessibilityLabel("Your answer. \(workspace.recipient(for: view))")
                .accessibilityIdentifier("decision-draft")
                .phoneSans(18)
                .scrollContentBackground(.hidden)
                .frame(minHeight: large ? 124 : 72, maxHeight: large ? nil : 100)
                .padding(12)
                .background(PhoneColor.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .overlay(alignment: .topLeading) {
                    if workspace.words(for: id).isEmpty {
                        Text("What should we do?").phoneSans(18).foregroundStyle(PhoneColor.muted)
                            .padding(.horizontal, 17).padding(.vertical, 20)
                            .allowsHitTesting(false).accessibilityHidden(true)
                    }
                }
                .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(PhoneColor.sun))
                .disabled(sending)
            // Still p4 names no recipient; a question with no options to choose from says where the words go.
            if PhoneChoices(model: model).writesOnly {
                Text(workspace.recipient(for: view)).phoneSans(14)
                    .foregroundStyle(PhoneColor.muted).phoneWrap()
            }
            if let warning = workspace.draftWarning {
                Text(warning).phoneSans(14).foregroundStyle(PhoneColor.warn).phoneWrap()
            }
        }
        .onAppear { writing = true }
    }

    // MARK: The action at the bottom

    private func actions(_ model: DecisionModel, _ view: Cockpit.DecisionView,
                         _ choices: PhoneChoices) -> some View {
        VStack(spacing: 10) {
            if let failure = failure ?? model.actionFailure {
                Text(failure).phoneSans(15).foregroundStyle(PhoneColor.warn)
                    .multilineTextAlignment(.center).phoneWrap()
            }
            if let sentence = sentence(model, view), !sentence.isEmpty {
                Text(DecisionLinks.attributed(sentence)).phoneSans(14).foregroundStyle(PhoneColor.secondary)
                    .multilineTextAlignment(.center).phoneWrap()
                    .dynamicTypeSize(...DynamicTypeSize.accessibility2)
            }
            if view.state == .open, model.canDecide {
                switch step {
                case .reading:
                    if !choices.rows.isEmpty {
                        Button {
                            failure = nil
                            step = choices.writesOnly ? .writing : .choosing
                        } label: {
                            PhoneActionButton(title: choices.openTitle, arrow: true)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier(choices.writesOnly ? "write-answer" : "choose-answer")
                    }
                case .choosing:
                    Button {
                        if let selected { send(selected, choices.commitTitle(selected)) }
                    } label: {
                        PhoneActionButton(title: choices.commitTitle(selected), arrow: true)
                    }
                    .buttonStyle(.plain)
                    .disabled(sending || !choices.rows.contains { $0.choice == selected })
                    .accessibilityIdentifier("commit-answer")
                case .writing:
                    Button { send(.words, "") } label: {
                        PhoneActionButton(title: "Send my answer", arrow: true)
                    }
                    .buttonStyle(.plain)
                    .disabled(sending || workspace.words(for: id)
                        .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("send-written-answer")
                }
            } else {
                if model.actions.contains(.undo) {
                    Button {
                        Task {
                            failure = await workspace.takeBack(id)
                            await model.load()
                        }
                    } label: {
                        PhoneActionButton(title: "Take back", tone: .quiet)
                    }
                    .buttonStyle(.plain)
                    .disabled(model.acting)
                    .accessibilityIdentifier("take-back")
                }
                if view.state != .open, workspace.questions.contains(id) {
                    Button {
                        workspace.questions.show(id)
                        workspace.questions.advance()
                        dismiss()
                    } label: {
                        PhoneActionButton(title: "Next", arrow: true)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("next-question")
                }
            }
        }
        .padding(.horizontal, 22)
        .padding(.top, 10)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity)
        .background(PhoneColor.background.ignoresSafeArea(edges: .bottom))
    }

    private func sentence(_ model: DecisionModel, _ view: Cockpit.DecisionView) -> String? {
        switch view.state {
        case .open:
            if !model.canDecide { return model.whoDecides }
            return view.ifNoAnswer.flatMap { $0.count > Self.longSentence ? nil : $0 }
        case .answered, .approved, .declined:
            return view.doneNote.isEmpty ? model.stateWord : view.doneNote
        case .expired:
            return "This question expired."
        default:
            return model.stateWord
        }
    }

    private func send(_ answer: PhoneAnswer, _ label: String) {
        guard !sending else { return }
        sending = true
        failure = nil
        writing = false
        Task {
            failure = await workspace.answer(id, answer, shownLabel: label)
            await model?.load()
            await workspace.refresh()
            sending = false
        }
    }

    private var captureReady: Int? {
        guard pendingPictures == 0, let screen = captureScreen else { return nil }
        switch screen {
        case 3, 4, 7: return screen
        case 6, 9: return step == .choosing ? screen : nil
        case 8: return step == .writing ? screen : nil
        default: return nil
        }
    }

    private func prepareCapture(_ model: DecisionModel) async {
        #if DEBUG
        switch captureScreen {
        case 6: step = .choosing
        case 9:
            step = .choosing
            selected = PhoneChoices(model: model).rows.first?.choice
        case 8, 20:
            workspace.write("Show the price on Friday after we check the mobile page.", for: id)
            if captureScreen == 8 { step = .writing }
            else { send(.words, "") }
        case 10:
            if let row = PhoneChoices(model: model).rows.first { send(row.choice, row.label) }
        default: break
        }
        #endif
    }
}

/// Shown only after the hub accepted the answer.
private struct PhoneConfirmation: View {
    let workspace: PhoneWorkspace
    let saved: PhoneSaved
    let title: String
    let painting: PhonePainting
    /// A screenshot holds the page still.
    let held: Int?
    let finish: () -> Void
    let takenBack: () -> Void
    @State private var clock: PhoneSavedClock?
    @State private var failure: String?
    @State private var takingBack = false
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        GeometryReader { screen in
            ZStack {
                PhoneBackdrop(painting: painting, height: (screen.size.height + screen.safeAreaInsets.top)
                              * (typeSize.isAccessibilitySize ? 0.35 : 0.72))
                VStack(spacing: 0) {
                    PhonePathHeader(title: title) {
                        PhoneWorkspaceName(workspace: workspace)
                    } trailing: {
                        if workspace.questions.contains(saved.id) {
                            Text("\(workspace.questions.position) of \(workspace.questions.count)")
                                .phoneSans(15).foregroundStyle(PhoneColor.secondary)
                        }
                    }
                    if workspace.questions.contains(saved.id) {
                        PhoneSegments(path: workspace.questions).padding(.top, 4)
                    }
                    GeometryReader { room in
                        ScrollView {
                            VStack(spacing: 0) {
                                Spacer(minLength: 24)
                                page.phoneScrim().phoneArrives()
                            }
                            .frame(maxWidth: .infinity, minHeight: room.size.height)
                        }
                        .scrollBounceBehavior(.basedOnSize)
                    }
                }
            }
            .contentShape(Rectangle())
            .simultaneousGesture(DragGesture(minimumDistance: 0).onChanged { _ in clock?.stop() })
        }
        .foregroundStyle(PhoneColor.text)
        .onAppear {
            if clock == nil { clock = PhoneSavedClock(voiceOver: voiceOver, reduceMotion: reduceMotion) }
        }
        .onChange(of: voiceOver || reduceMotion) { if voiceOver || reduceMotion { clock?.stop() } }
        .task(id: clock?.runs) {
            guard clock?.runs == true, held == nil else { return }
            try? await Task.sleep(for: .seconds(PhoneSavedClock.seconds(showing: saved.words)))
            guard !Task.isCancelled, clock?.runs == true else { return }
            finish()
        }
        .phoneCaptureReady(held)
    }

    private var page: some View {
        VStack(spacing: 16) {
            IconView(name: "check", size: 52).foregroundStyle(PhoneColor.sun).accessibilityHidden(true)
            PhoneTopicLine(topic: saved.topic, due: nil, now: .now, zone: workspace.officeZone, note: "Answer saved")
            PhoneSavedWords(words: saved.words)
            if workspace.canTakeBack(saved.id) {
                Text("You can take this back in the brief.").phoneSans(17).multilineTextAlignment(.center).phoneWrap()
                Button {
                    clock?.stop()
                    takingBack = true
                    Task {
                        failure = await workspace.takeBack(saved.id)
                        takingBack = false
                        if failure == nil { takenBack() }
                    }
                } label: {
                    PhoneActionButton(title: "Take back", tone: .quiet, wide: false)
                }
                .buttonStyle(.plain)
                .disabled(takingBack)
                .accessibilityIdentifier("take-back")
            }
            if let failure {
                Text(failure).phoneSans(15).foregroundStyle(PhoneColor.warn).multilineTextAlignment(.center).phoneWrap()
            }
            if clock?.runs == false {
                Button(action: finish) { PhoneActionButton(title: "Next", arrow: true) }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("next-question")
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 24)
        .padding(.top, 8)
        .padding(.bottom, 40)
    }
}

enum PhoneDecisionLead {
    static func text(for view: Cockpit.DecisionView) -> String? {
        let line = view.contextLine
        let prefix = view.topicName + " · "
        if line.hasPrefix(prefix) {
            // The hub's fallback lead repeats the topic and an unlocalized deadline.
            let suffix = line.dropFirst(prefix.count)
            if suffix == "No deadline" || (suffix.hasPrefix("Due ") && suffix.hasSuffix(" UTC")) { return nil }
        }
        return line.isEmpty ? nil : line
    }
}

struct PhoneSuggestion: View {
    let words: String
    let guardrail: String?
    var centred = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if centred {
                Text(DecisionLinks.attributed(words)).phoneSans(PhoneReadingAlignment.size)
                    .lineSpacing(3).multilineTextAlignment(.center).phoneWrap()
                    .frame(maxWidth: .infinity)
            } else {
                PhoneDecisionMarkdown(source: words, size: PhoneReadingAlignment.size, color: PhoneColor.text)
            }
            if let guardrail {
                HStack(alignment: .top, spacing: 12) {
                    IconView(name: "shield", size: 20).foregroundStyle(PhoneColor.secondary).accessibilityHidden(true)
                    PhoneDecisionMarkdown(source: guardrail, size: 15, color: PhoneColor.secondary)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 8)
        .fixedSize(horizontal: false, vertical: true)
    }
}
