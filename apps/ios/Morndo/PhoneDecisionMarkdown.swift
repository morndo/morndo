import SwiftUI
import UIKit

struct PhoneDecisionMarkdown: View {
    let source: String
    var size: CGFloat = 16
    var color: Color = PhoneColor.prose
    var serif = false

    var blocks: [LaneMarkdownParser.Block] { LaneMarkdownParser.blocks(source) }

    var plainText: String {
        blocks.map { block in
            switch block {
            case .prose(let text), .heading(_, let text), .quote(let text):
                String(DecisionLinks.attributed(text).characters)
            case .list(let items):
                items.map { "\($0.marker) " + String(DecisionLinks.attributed($0.text).characters) }.joined(separator: "\n")
            case .table(let rows): PhoneMarkdownTable(rows).plainText
            case .code(_, let text): text
            case .rule: ""
            }
        }.joined(separator: "\n")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                content(block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
    }

    @ViewBuilder private func content(_ block: LaneMarkdownParser.Block) -> some View {
        switch block {
        case .prose(let words):
            if serif { inline(words).phoneSerif(size, relativeTo: .body) }
            else { inline(words).phoneSans(size) }
        case .heading(let level, let words):
            inline(words).phoneSans(level < 3 ? size + 3 : size, weight: 650)
                .foregroundStyle(PhoneColor.text)
                .accessibilityAddTraits(.isHeader)
        case .list(let items):
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(verbatim: item.marker).fixedSize().foregroundStyle(PhoneColor.muted)
                        inline(item.text)
                    }
                    .phoneSans(size)
                    .padding(.leading, CGFloat(min(item.depth, 4)) * 14)
                    .accessibilityElement(children: .combine)
                }
            }
        case .quote(let words):
            inline(words).phoneSans(size).padding(.leading, 14)
                .overlay(alignment: .leading) {
                    Capsule().fill(PhoneColor.line).frame(width: 3).accessibilityHidden(true)
                }
        case .code(let language, let words):
            PhoneDecisionCode(words: words, language: language)
        case .rule:
            Rectangle().fill(PhoneColor.line).frame(height: 1).accessibilityHidden(true)
        case .table(let rows):
            PhoneMarkdownTable(rows)
        }
    }

    private func inline(_ words: String) -> some View {
        Text(DecisionLinks.attributed(words)).foregroundStyle(color).lineSpacing(4).phoneWrap()
    }
}

struct PhoneDecisionCode: View {
    let words: String
    var language: String? = nil
    @ScaledMetric(relativeTo: .caption) private var fontSize: CGFloat = 13

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let language { Text(verbatim: language).phoneMono(12).foregroundStyle(PhoneColor.muted) }
            WrappingCodeText(words: words, fontSize: fontSize)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PhoneColor.surface, in: RoundedRectangle(cornerRadius: 10))
    }
}

private struct WrappingCodeText: UIViewRepresentable {
    let words: String
    let fontSize: CGFloat

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.backgroundColor = .clear
        view.isEditable = false
        view.isSelectable = true
        view.isScrollEnabled = false
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.textContainer.lineBreakMode = .byCharWrapping
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byCharWrapping
        let text = NSAttributedString(string: words, attributes: [
            .font: UIFont.monospacedSystemFont(ofSize: fontSize, weight: .regular),
            .foregroundColor: UIColor(PhoneColor.text),
            .paragraphStyle: paragraph,
        ])
        if view.attributedText != text { view.attributedText = text }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite else { return nil }
        let fit = uiView.sizeThatFits(CGSize(width: width, height: CGFloat.greatestFiniteMagnitude))
        return CGSize(width: width, height: ceil(fit.height))
    }
}

private struct PhoneMarkdownTable: View {
    private struct Column {
        let name: String
        let suggested: Bool

        init(_ text: String) {
            let suffix = " · recommended"
            suggested = text.hasSuffix(suffix)
            name = suggested ? String(text.dropLast(suffix.count)) : text
        }

        var plainText: String {
            String(DecisionLinks.attributed(name).characters) + (suggested ? " Suggested" : "")
        }
    }

    private let columns: [Column]
    private let rows: [[String]]

    init(_ input: [[String]]) {
        columns = (input.first ?? []).map(Column.init)
        rows = Array(input.dropFirst())
    }

    var plainText: String {
        let headings = columns.map(\.plainText)
        let values = rows.flatMap { $0 }.map { String(DecisionLinks.attributed($0).characters) }
        return (headings + values).joined(separator: "\n")
    }

    var body: some View {
        if max(columns.count, rows.map(\.count).max() ?? 0) <= 2 {
            ViewThatFits(in: .horizontal) {
                grid.fixedSize(horizontal: true, vertical: false)
                cards
            }
        } else {
            cards
        }
    }

    private var grid: some View {
        Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 8) {
            GridRow {
                ForEach(Array(columns.enumerated()), id: \.offset) { _, column in
                    columnLabel(column)
                }
            }
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                Divider().gridCellUnsizedAxes(.horizontal)
                GridRow(alignment: .top) {
                    ForEach(Array(row.enumerated()), id: \.offset) { index, text in
                        if index > 0, columns.indices.contains(index) {
                            let words = String(DecisionLinks.attributed(text).characters)
                            cell(text).accessibilityLabel(Text(verbatim: "\(columns[index].plainText), \(words)"))
                        } else {
                            cell(text, heading: index == 0)
                        }
                    }
                }
            }
        }
        .padding(12)
        .background(PhoneColor.surface, in: RoundedRectangle(cornerRadius: 10))
    }

    private var cards: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                VStack(alignment: .leading, spacing: 7) {
                    if let heading = row.first {
                        let words = String(DecisionLinks.attributed(heading).characters)
                        let label = columns.first.map { "\($0.plainText): \(words)" } ?? words
                        cell(heading, heading: true)
                            .accessibilityLabel(Text(verbatim: label))
                            .accessibilityAddTraits(.isHeader)
                    }
                    ForEach(Array(row.enumerated().dropFirst()), id: \.offset) { index, value in
                        if columns.indices.contains(index) {
                            pair(columns[index], value: value)
                        } else {
                            cell(value)
                        }
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PhoneColor.surface, in: RoundedRectangle(cornerRadius: 10))
            }
        }
    }

    private func pair(_ column: Column, value: String) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                columnLabel(column)
                cell(value)
            }
            .fixedSize(horizontal: true, vertical: false)
            VStack(alignment: .leading, spacing: 3) {
                columnLabel(column)
                cell(value)
            }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private func columnLabel(_ column: Column) -> some View {
        let name = Text(DecisionLinks.attributed(column.name)).phoneSans(13).foregroundStyle(PhoneColor.muted).phoneWrap()
        if column.suggested {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    name
                    PhoneSuggestedLabel()
                }
                .fixedSize(horizontal: true, vertical: false)
                VStack(alignment: .leading, spacing: 2) {
                    name
                    PhoneSuggestedLabel()
                }
            }
        } else {
            name
        }
    }

    private func cell(_ words: String, heading: Bool = false) -> some View {
        Text(DecisionLinks.attributed(words))
            .phoneSans(heading ? 16 : 15, weight: heading ? 600 : 400)
            .foregroundStyle(heading ? PhoneColor.text : PhoneColor.prose)
            .phoneWrap()
    }
}
