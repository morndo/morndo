import SwiftUI

/// Drafts (look round 09, the mock-up's `#v-drafts`, `.doc`): what Morndo wrote into the person's mail from the morning's
/// work, one box each: whom it is to and when it was written (with which skill), its subject in the serif, its first
/// lines, and Open in Mail. Nothing here sends anything: the hub's `/drafts` view.
struct DraftsPage: View {
    let model: AppModel
    @Environment(\.openURL) private var openURL

    private var drafts: DraftsModel { model.drafts }

    var body: some View {
        PageColumn(width: DecisionLayout.column, spacing: 26, id: "drafts.page", label: "Drafts") {
            PageHead(title: "Drafts", intro: drafts.view?.intro ?? drafts.failure, titleID: "drafts.title")
            if let view = drafts.view {
                if view.items.isEmpty {
                    Prose(text: "No drafts wait in your mail.")
                }
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(view.items, id: \.id) { draft in DraftCard(draft: draft) { open(draft) } }
                }
            }
        }
    }

    private func open(_ draft: Cockpit.Draft) {
        guard let url = URL(string: draft.openUrl), let scheme = url.scheme?.lowercased(), ["https", "http", "message", "mailto"].contains(scheme) else { return }
        openURL(url)
    }
}

/// One draft (`.box.draft`): the line of whom and when across the box, then the subject and the first lines with Open in
/// Mail beside them, centred on both.
private struct DraftCard: View {
    let draft: Cockpit.Draft
    let open: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 7) {
                Text(draft.to).font(Fonts.sans(Tokens.FontSize.fsXs, weight: 500)).foregroundStyle(Palette.text2)
                Text("\u{B7}").font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
                Text(DraftWords.written(draft)).font(Fonts.sans(Tokens.FontSize.fsXs)).foregroundStyle(Palette.muted)
            }
            .cssLine(size: Tokens.FontSize.fsXs, multiple: Tokens.LineHeight.lhUi)
            .accessibilityElement(children: .combine)
            HStack(alignment: .center, spacing: 20) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(draft.subject).font(Fonts.serif(Tokens.FontSize.fsXl, weight: 500)).foregroundStyle(Palette.text).tracking(-0.13)
                        .cssLine(size: Tokens.FontSize.fsXl, multiple: 1.25, serif: true)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                    Text(draft.body).font(Fonts.sans(Tokens.FontSize.fsMd)).foregroundStyle(Palette.text2)
                        .cssLine(size: Tokens.FontSize.fsMd, multiple: Tokens.LineHeight.lhBody)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: 640, alignment: .leading)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Button("Open in Mail", action: open)
                    .buttonStyle(PillButtonStyle(kind: .quiet))
                    .accessibilityIdentifier("drafts.\(draft.id).open")
            }
        }
        .padding(.horizontal, 21).padding(.vertical, 19)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(BoxGround())
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("drafts.\(draft.id)")
    }
}
