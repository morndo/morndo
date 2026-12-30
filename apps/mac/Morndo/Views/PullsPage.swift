import SwiftUI

struct PullsPage: View {
    let model: AppModel

    private var pulls: PullsModel { model.pulls }

    var body: some View {
        let title = Page.pulls.title
        PageColumn(width: DecisionLayout.column, spacing: 26, id: "pulls.page", label: title) {
            PageHead(title: title, intro: pulls.view?.intro ?? pulls.failure, titleID: "pulls.title")
            if let view = pulls.view {
                if let summary = view.summary, !summary.isEmpty {
                    Prose(text: summary)
                }
                if view.items.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("No changes yet.").style(Styles.itemTitle)
                        Prose(text: "Changes appear here once an agent works on them with keryx.")
                    }
                } else {
                    let now = model.hub.hubNow ?? .now
                    AutoFillGrid(minimum: 320, hSpacing: 10, vSpacing: 10, stretch: true) {
                        ForEach(view.items, id: \.id) { pull in
                            PullCard(pull: pull, now: now, navigate: model.navigate(to:))
                        }
                    }
                }
            } else if pulls.failure == nil {
                ProgressView().controlSize(.small)
                    .accessibilityLabel("Loading pull requests")
            }
        }
    }
}

private struct PullCard: View {
    let pull: Cockpit.PullRequest
    let now: Date
    let navigate: (Page) -> Void
    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            metadata
            if internalLink != nil || githubURL != nil {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: Tokens.Space.sp5) {
                        words.frame(minWidth: 150, idealWidth: 150)
                        VStack(alignment: .trailing, spacing: Tokens.Space.sp2) { actions }
                            .fixedSize()
                    }
                    VStack(alignment: .leading, spacing: Tokens.Space.sp2) {
                        words
                        FlowLayout(spacing: Tokens.Space.sp2, wrapLabels: true) { actions }
                    }
                }
            } else {
                words
            }
            gates
        }
        .padding(.horizontal, Tokens.Space.sp5).padding(.vertical, 18)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(BoxGround())
        .opacity(pull.state == .released ? 0.6 : 1)
        .accessibilityElement(children: .contain)
    }

    private var metadata: some View {
        FlowLayout(spacing: 7, wrapLabels: true) {
            Text(pull.projectName).font(Fonts.sans(Tokens.FontSize.fsXs, weight: 500))
                .foregroundStyle(Palette.text2)
            Text("·").accessibilityHidden(true)
            Text("#\(pull.number)").font(Fonts.mono(Tokens.FontSize.fsXs))
            Text("·").accessibilityHidden(true)
            Text(PullWords.opened(pull, now: now)).fixedSize(horizontal: false, vertical: true)
        }
        .font(Fonts.sans(Tokens.FontSize.fsXs))
        .foregroundStyle(Palette.muted)
        .accessibilityElement(children: .combine)
    }

    private var words: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(pull.title).font(Fonts.serif(Tokens.FontSize.fsXl, weight: 500))
                .foregroundStyle(Palette.text).tracking(-0.13)
                .cssLine(size: Tokens.FontSize.fsXl, multiple: 1.25, serif: true)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("pulls.card.\(pull.id)")
            Text(pull.summary).font(Fonts.sans(Tokens.FontSize.fsMd))
                .foregroundStyle(Palette.text2)
                .cssLine(size: Tokens.FontSize.fsMd, multiple: Tokens.LineHeight.lhBody)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var internalLink: (title: String, page: Page, style: PillButtonStyle.Kind)? {
        if let target = pull.target {
            switch target.kind {
            case .decision where target.id != nil: return ("Open brief", Page(target: target), .ink)
            case .topic where target.id != nil: return ("Go to \(pull.projectName)", Page(target: target), .quiet)
            default: return nil
            }
        }
        return pull.laneId.map { ("Open lane", .lane($0), .quiet) }
    }

    private var githubURL: URL? {
        guard let url = URL(string: pull.url), url.scheme?.lowercased() == "https",
              let host = url.host(), !host.isEmpty else { return nil }
        return url
    }

    @ViewBuilder private var actions: some View {
        if let link = internalLink {
            Button(link.title) { navigate(link.page) }
                .buttonStyle(PillButtonStyle(kind: link.style, small: true))
        }
        if let githubURL {
            Button("Open on GitHub") { openURL(githubURL) }
                .buttonStyle(PillButtonStyle(kind: .quiet, small: true))
        }
    }

    private var gates: some View {
        FlowLayout(spacing: Tokens.Space.sp4, rowSpacing: 6, wrapLabels: true, trailingLast: true) {
            ForEach(Array(pull.gates.enumerated()), id: \.offset) { _, gate in
                PullGate(gate: gate)
            }
            Text(pull.verdict).font(Fonts.sans(Tokens.FontSize.fsXs, weight: 500))
                .foregroundStyle(Palette.text)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.top, Tokens.Space.sp3)
        .overlay(alignment: .top) {
            Rectangle().fill(Palette.lineSoft).frame(height: 1)
        }
        .padding(.top, 6)
    }
}

private struct PullGate: View {
    let gate: Cockpit.Gate

    var body: some View {
        HStack(spacing: 5) {
            mark.accessibilityHidden(true)
            Text(PullWords.gate(gate)).fixedSize(horizontal: false, vertical: true)
        }
        .font(Fonts.sans(Tokens.FontSize.fsXs))
        .foregroundStyle(tone)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(PullWords.voice(gate))
        .help(gate.detail ?? "")
    }

    private var tone: Color {
        switch gate.state {
        case .pass, .running, .fail: Palette.text2
        case .todo, .skipped, .unknown: Palette.muted
        }
    }

    @ViewBuilder private var mark: some View {
        switch gate.state {
        case .pass: IconView(name: "check", size: 13).foregroundStyle(Palette.ok)
        case .running: Spinner(color: Palette.muted)
        case .fail: IconView(name: "x", size: 13).foregroundStyle(Palette.bad)
        case .todo, .skipped, .unknown:
            Circle().strokeBorder(Palette.muted, lineWidth: 1.5).frame(width: 7, height: 7)
        }
    }
}
