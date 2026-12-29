import SwiftUI

@MainActor enum WrittenBriefLinks {
    static func open(_ url: URL, model: AppModel) -> OpenURLAction.Result {
        if url.scheme == "https" { return .systemAction }
        guard let place = LinkPlace.parse(url: url) else { return .discarded }
        Task { await model.open(place: place) }
        return .handled
    }
}

struct WrittenBriefCard: View {
    let blocks: [Cockpit.WrittenBriefBlock]
    let model: AppModel

    var body: some View {
        BriefCard(first: true, title: blocks[0].heading, sub: "", icon: "brief", number: "") {
            VStack(alignment: .leading, spacing: Tokens.Space.sp5) {
                ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                    let markdown = index == 0 ? block.markdown : "## \(block.heading)\n\n\(block.markdown)"
                    LaneMarkdown(source: markdown, followLink: { WrittenBriefLinks.open($0, model: model) })
                }
            }
        }
        .accessibilityIdentifier("brief.written")
    }
}

struct EarlierBriefsPage: View {
    let model: AppModel
    @State private var archive: Cockpit.BriefArchive?
    @State private var failure: String?

    var body: some View {
        PageColumn(width: DecisionLayout.column, spacing: 26, id: "brief.archive", label: "Earlier briefs") {
            PageHead(title: "Earlier briefs", intro: failure, titleID: "brief.archive.title")
            if let archive {
                if archive.items.isEmpty { Prose(text: "There are no earlier briefs.") }
                ForEach(archive.items, id: \.slot) { edition in
                    BriefCard(first: true, title: Clock.longDay(edition.dueAt) ?? edition.slot,
                              sub: ScheduledBriefWords.stamp(edition), icon: "brief", number: "") {
                        if edition.state == .unknown || edition.state == .waiting {
                            Prose(text: ScheduledBriefWords.missing(edition))
                        } else {
                            lede(edition, model: model)
                            Button("Open brief") { model.navigate(to: .earlierBrief(edition.slot)) }
                                .buttonStyle(PillButtonStyle(kind: .quiet))
                        }
                    }
                }
            } else if failure == nil {
                Prose(text: "Loading earlier briefs…")
            }
        }
        .task {
            do { archive = try await model.hub.read(Cockpit.BriefArchive.self, "/briefs") }
            catch { failure = "Earlier briefs could not be opened." }
        }
    }
}

struct EarlierBriefPage: View {
    let model: AppModel
    let slot: String
    @State private var edition: Cockpit.WrittenBrief?
    @State private var failure: String?

    var body: some View {
        PageColumn(width: DecisionLayout.column, spacing: 26, id: "brief.earlier.page", label: "Earlier brief") {
            if let edition {
                PageHead(title: Clock.longDay(edition.dueAt) ?? slot,
                         intro: ScheduledBriefWords.stamp(edition), titleID: "brief.earlier.title")
                if edition.state == .unknown || edition.state == .waiting {
                    Prose(text: ScheduledBriefWords.missing(edition))
                } else {
                    lede(edition, model: model)
                    if !edition.blocks.isEmpty { WrittenBriefCard(blocks: edition.blocks, model: model) }
                }
            } else {
                PageHead(title: "Earlier brief", intro: failure ?? "Loading brief…", titleID: "brief.earlier.title")
            }
        }
        .task(id: slot) {
            edition = nil
            failure = nil
            do { edition = try await model.hub.read(Cockpit.WrittenBrief.self, "/briefs/\(slot)") }
            catch { failure = "This brief could not be opened." }
        }
    }
}

@MainActor private func lede(_ edition: Cockpit.WrittenBrief, model: AppModel) -> some View {
    Text(LaneMarkdown.inline(edition.lede))
        .style(Styles.prose)
        .environment(\.openURL, OpenURLAction { WrittenBriefLinks.open($0, model: model) })
}
