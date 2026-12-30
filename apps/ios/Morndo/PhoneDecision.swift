import SwiftUI

struct PhoneDecision: View {
    let workspace: PhoneWorkspace
    let id: Cockpit.DecisionId
    let captureScreen: Int?
    @State private var model: DecisionModel?
    @Environment(\.dismiss) private var dismiss
    @State private var pendingPictures = 0

    private enum Part {
        case shared(DecisionModel.Section)
        case options
    }

    var body: some View {
        VStack(spacing: 0) {
            PhoneTopLine(title: model?.view?.shortTitle ?? "Decision", back: { dismiss() })
            GeometryReader { geometry in
                VStack(spacing: 0) {
                    ScrollViewReader { proxy in
                        ScrollView {
                            if let model, let view = model.view {
                                document(model, view, viewport: geometry.size.height)
                                    .phoneCaptureReady(pendingPictures == 0 && [3, 4].contains(captureScreen ?? 0)
                                                       ? captureScreen : nil)
                            } else if let failure = model?.failure {
                                VStack(alignment: .leading, spacing: 12) {
                                    Text(failure).phoneSans(16).phoneWrap()
                                    Button {
                                        Task { await model?.load() }
                                    } label: { PhonePill(title: "Try again") }
                                    .buttonStyle(.plain)
                                }
                                .padding(16)
                            } else {
                                ProgressView("Reading the decision").padding(16)
                            }
                        }
                        .contentMargins(.top, captureScreen == 4 ? 14 : 0, for: .scrollContent)
                        .clipped()
                        .overlay(alignment: .bottom) {
                            if model?.view != nil {
                                LinearGradient(colors: [.clear, PhoneColor.background], startPoint: .top, endPoint: .bottom)
                                    .frame(height: PhoneSpacing.answerFade)
                                    .allowsHitTesting(false)
                                    .accessibilityHidden(true)
                            }
                        }
                        .onChange(of: model?.view?.id) { _, loaded in
                            if captureScreen == 4, loaded != nil { proxy.scrollTo("decision-lower", anchor: .top) }
                        }
                    }
                    if let model, let view = model.view {
                        answerBar(model, view, limit: geometry.size.height * 0.6)
                            .background(PhoneColor.background.ignoresSafeArea(edges: .bottom))
                    }
                }
            }
        }
        .background(PhoneColor.background.ignoresSafeArea())
        .background { PhoneBackSwipe().frame(width: 0, height: 0) }
        .toolbar(.hidden, for: .navigationBar)
        .onPreferenceChange(PhonePendingPictures.self) { pendingPictures = $0 }
        .task {
            let opened = workspace.decision(id)
            model = opened
            await opened.load()
        }
        .refreshable { await model?.load() }
    }

    private func answerBar(_ model: DecisionModel, _ view: Cockpit.DecisionView, limit: CGFloat) -> some View {
        let bar = PhoneAnswerBar(model: model, view: view, refreshBrief: workspace.refresh)
        return ViewThatFits(in: .vertical) {
            bar.fixedSize(horizontal: false, vertical: true)
            ScrollView { bar }.scrollBounceBehavior(.basedOnSize)
        }
        .frame(maxHeight: max(44, limit), alignment: .bottom)
        .padding(.horizontal, 16)
        .padding(.vertical, 5)
    }

    private func document(_ model: DecisionModel, _ view: Cockpit.DecisionView, viewport: CGFloat) -> some View {
        let sections = parts(model, view)
        return VStack(alignment: .leading, spacing: PhoneSpacing.decisionParts) {
            VStack(alignment: .leading, spacing: 12) {
                PhoneDecisionMetadata(view: view, at: workspace.brief.view?.at ?? view.dueAt)
                BalancedLines {
                    Text(view.title)
                        .phoneSerif(36, relativeTo: .largeTitle)
                        .foregroundStyle(PhoneColor.white)
                        .tracking(-0.65)
                        .phoneWrap()
                }
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("decision-title")
                if !view.contextLine.isEmpty {
                    Text(view.contextLine).phoneSans(17).foregroundStyle(PhoneColor.prose)
                        .lineSpacing(5).phoneWrap()
                }
                if let failure = model.failure, model.actionFailure == nil {
                    Text(failure).phoneSans(15).foregroundStyle(PhoneColor.muted).phoneWrap()
                }
            }
            if let first = sections.first { section(first, model: model, view: view, number: 1) }
            if sections.count > 1 {
                VStack(alignment: .leading, spacing: PhoneSpacing.decisionParts) {
                    ForEach(1..<sections.count, id: \.self) { index in
                        section(sections[index], model: model, view: view, number: index + 1)
                    }
                }
                .frame(minHeight: captureScreen == 4 ? max(0, viewport - 115) : 0, alignment: .top)
                .id("decision-lower")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.top, 20)
        .padding(.bottom, PhoneSpacing.answerFade)
    }

    private func parts(_ model: DecisionModel, _ view: Cockpit.DecisionView) -> [Part] {
        var result = model.sections.map(Part.shared)
        if view.options?.isEmpty == false {
            let index = model.sections.firstIndex { $0 == .suggestion || $0 == .nextSteps } ?? result.count
            result.insert(.options, at: index)
        }
        return result
    }

    @ViewBuilder private func section(_ part: Part, model: DecisionModel, view: Cockpit.DecisionView,
                                      number: Int) -> some View {
        switch part {
        case .options:
            group("Your options", number) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array((view.options ?? []).enumerated()), id: \.element.key) { index, option in
                        if index > 0 { Rectangle().fill(PhoneColor.line2).frame(height: 1) }
                        VStack(alignment: .leading, spacing: 4) {
                            ViewThatFits(in: .horizontal) {
                                HStack(alignment: .firstTextBaseline) {
                                    Text(option.label).phoneSans(16, weight: 600).fixedSize()
                                    Spacer(minLength: 8)
                                    if option.recommended { suggested.fixedSize() }
                                }
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(option.label).phoneSans(16, weight: 600).phoneWrap()
                                    if option.recommended { suggested.phoneWrap() }
                                }
                            }
                            if let reason = option.detail { prose(reason, size: 15) }
                        }
                        .padding(.vertical, 10)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 3)
                .background(PhoneColor.surface, in: RoundedRectangle(cornerRadius: 12))
            }
        case .shared(.context):
            group("Context", number) {
                if let text = view.context {
                    if view.contextKind == .markdown { markdown(text) }
                    else { Text(text).phoneMono(13).textSelection(.enabled).fixedSize(horizontal: false, vertical: true) }
                }
            }
        case .shared(.examples):
            let singleTitle = view.blocks?.count == 1 ? comparisonTitle(view.blocks?.first) : nil
            group(singleTitle ?? "Examples", number) {
                ForEach(Array(model.examples.enumerated()), id: \.offset) { _, block in
                    PhoneDecisionBlock(block).content(hub: workspace.hub, decision: id, includeTitle: singleTitle == nil)
                }
            }
        case .shared(.filed(let index)):
            if let part = view.sections?[index] {
                group(part.title, number) { markdown(part.text) }
            }
        case .shared(.proof):
            group("Proof", number) {
                if let proof = view.proof {
                    stats(proof.items)
                    ForEach(Array(proof.meta.enumerated()), id: \.offset) { _, text in
                        if DecisionModel.proofPartIsCode(text) { Text(text).phoneMono(12).phoneWrap() }
                        else { prose(text) }
                    }
                    if let text = proof.unchecked { prose(text) }
                }
            }
        case .shared(.numbers):
            // The reference fixture names its figures "The test". Live briefs keep the
            // generic heading because the numbers record has no title on the wire.
            group(captureScreen == nil ? "Numbers" : "The test", number) { stats(view.numbers) }
        case .shared(.scenarios):
            group("Opportunity and risk", number) {
                PhoneColumns {
                    if let opportunity = view.opportunity { scenario(opportunity) }
                    if let risk = view.risk { scenario(risk) }
                }
            }
        case .shared(.suggestion):
            group("Suggestion", number) {
                PhoneSuggestion(words: view.suggestion ?? "", guardrail: view.guardrail)
            }
        case .shared(.nextSteps):
            group("Next steps", number) {
                ForEach(Array(view.nextSteps.enumerated()), id: \.offset) { _, step in
                    VStack(alignment: .leading, spacing: 5) {
                        Text(step.step).phoneSans(16, weight: 600).phoneWrap()
                        Text(step.who).phoneSans(14).phoneWrap()
                        Text(model.dueWords(step, now: model.hubNow(at: .now))).phoneSans(14).phoneWrap()
                    }
                }
            }
        }
    }

    private var suggested: some View {
        Text("Suggested").phoneSans(13).foregroundStyle(PhoneColor.muted)
    }

    private func group<Content: View>(_ title: String, _ number: Int,
                                      @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 13) {
            HStack(alignment: .firstTextBaseline, spacing: 11) {
                Text(String(format: "%02d", number)).phoneMono(12).foregroundStyle(PhoneColor.muted)
                    .accessibilityHidden(true)
                Text(title).phoneSerif(22, italic: true).accessibilityAddTraits(.isHeader).phoneWrap()
            }
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func stats(_ items: [Cockpit.Stat]) -> some View {
        PhoneColumns {
            ForEach(Array(items.enumerated()), id: \.offset) { _, stat in
                VStack(alignment: .leading, spacing: 6) {
                    Text(stat.label).phoneSans(13).foregroundStyle(PhoneColor.muted).phoneWrap()
                    Text(stat.money.map(Money.text) ?? stat.value).phoneSerif(27).phoneWrap()
                    if let sub = stat.sub { Text(sub).phoneSans(13).foregroundStyle(PhoneColor.muted).phoneWrap() }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 15)
                .padding(.vertical, 16)
                .background(PhoneColor.surface, in: RoundedRectangle(cornerRadius: 12))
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
        .background(PhoneColor.surface, in: RoundedRectangle(cornerRadius: 12))
    }

    private func prose(_ text: String, size: CGFloat = 16) -> some View {
        Text(text).phoneSans(size).foregroundStyle(PhoneColor.prose)
            .lineSpacing(4).fixedSize(horizontal: false, vertical: true)
    }

    private func markdown(_ words: String) -> some View {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        let text = (try? AttributedString(markdown: words, options: options)) ?? AttributedString(words)
        return Text(text).phoneSans(16).foregroundStyle(PhoneColor.prose)
            .lineSpacing(4).textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func comparisonTitle(_ block: Cockpit.DecisionBlock?) -> String? {
        guard case .comparison(let comparison) = block else { return nil }
        return comparison.title
    }
}

private struct PhoneDecisionMetadata: View {
    let view: Cockpit.DecisionView
    let at: Cockpit.Timestamp

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 7) { labels }.fixedSize()
            VStack(alignment: .leading, spacing: 5) { labels }
        }
        .phoneSans(14)
        .foregroundStyle(PhoneColor.muted)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var labels: some View {
        Text(view.topicName).phoneWrap()
            .phoneSans(14, weight: 500)
            .foregroundStyle(PhoneColor.text)
            .padding(.horizontal, 11)
            .padding(.vertical, 4)
            .background(PhoneColor.fill, in: Capsule())
        PhoneDue(due: view.dueAt, at: at, compact: true, minutes: view.minutes)
    }
}

struct PhoneSuggestion: View {
    let words: String
    let guardrail: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(words).phoneSerif(21, relativeTo: .body).lineSpacing(5).phoneWrap()
            if let guardrail {
                HStack(alignment: .top, spacing: 9) {
                    IconView(name: "shield", size: 18).foregroundStyle(PhoneColor.muted)
                    Text(guardrail).phoneSans(15).foregroundStyle(PhoneColor.secondary)
                        .lineSpacing(4).phoneWrap()
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 18)
        .padding(.vertical, 17)
        .background(PhoneColor.surface, in: RoundedRectangle(cornerRadius: 12))
        .fixedSize(horizontal: false, vertical: true)
    }
}
