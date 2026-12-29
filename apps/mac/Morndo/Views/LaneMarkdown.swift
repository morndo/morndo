import AppKit
import SwiftUI

/// An agent's words, drawn the way the best chat apps draw them (look slice, LD2): paragraphs at the reading size,
/// headings, lists, quotes, tables, and code blocks in a monospaced face with a copy button. Never the markdown source.
struct LaneMarkdown: View {
    enum Block: Equatable {
        case prose(String)
        case heading(Int, String)
        case code(language: String?, text: String)
        case table([[String]])
        case list([ListItem])
        case quote(String)
        case rule
    }

    struct ListItem: Equatable {
        var marker: String
        var text: String
        var depth: Int
    }

    let source: String
    /// The reading size: 14 in the chat panel, where a lane's conversation lives; 16 is the page's reading size.
    var size: CGFloat = Tokens.FontSize.fsLg
    var color: Color = Palette.prose
    var readingWidth: CGFloat? = nil
    var allowsLink: (URL) -> Bool = { ["https", "http"].contains($0.scheme?.lowercased() ?? "") }

    var followLink: ((URL) -> OpenURLAction.Result)? = nil

    static func blocks(_ source: String) -> [Block] {
        let lines = source.components(separatedBy: .newlines)
        var blocks: [Block] = []
        var prose: [String] = []
        var index = 0
        func flush() {
            if !prose.isEmpty { blocks.append(.prose(prose.joined(separator: "\n"))); prose = [] }
        }
        while index < lines.count {
            let line = lines[index]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                flush()
                let fence = String(trimmed.prefix(3))
                let language = trimmed.dropFirst(3).trimmingCharacters(in: .whitespaces)
                index += 1
                var code: [String] = []
                while index < lines.count && !lines[index].trimmingCharacters(in: .whitespaces).hasPrefix(fence) {
                    code.append(lines[index])
                    index += 1
                }
                blocks.append(.code(language: language.isEmpty ? nil : language, text: code.joined(separator: "\n")))
            } else if let space = trimmed.firstIndex(of: " "), !trimmed[..<space].isEmpty,
                      trimmed[..<space].count <= 6, trimmed[..<space].allSatisfy({ $0 == "#" }) {
                flush()
                blocks.append(.heading(trimmed[..<space].count, String(trimmed[trimmed.index(after: space)...])))
            } else if index + 1 < lines.count, line.contains("|"), Self.divider(lines[index + 1]) {
                flush()
                var rows = [Self.cells(line)]
                index += 2
                while index < lines.count && lines[index].contains("|") && !lines[index].trimmingCharacters(in: .whitespaces).isEmpty {
                    rows.append(Self.cells(lines[index]))
                    index += 1
                }
                blocks.append(.table(rows))
                continue
            } else if Self.listItem(line) != nil {
                flush()
                var items: [ListItem] = []
                while index < lines.count {
                    if let item = Self.listItem(lines[index]) {
                        items.append(item)
                    } else if !lines[index].trimmingCharacters(in: .whitespaces).isEmpty, lines[index].hasPrefix("  "), !items.isEmpty {
                        items[items.count - 1].text += "\n" + lines[index].trimmingCharacters(in: .whitespaces)
                    } else {
                        break
                    }
                    index += 1
                }
                blocks.append(.list(items))
                continue
            } else if trimmed.hasPrefix(">") {
                flush()
                var quoted: [String] = []
                while index < lines.count, lines[index].trimmingCharacters(in: .whitespaces).hasPrefix(">") {
                    quoted.append(String(lines[index].trimmingCharacters(in: .whitespaces).dropFirst()).trimmingCharacters(in: .whitespaces))
                    index += 1
                }
                blocks.append(.quote(quoted.joined(separator: "\n")))
                continue
            } else if trimmed.count >= 3, ["-", "*", "_"].contains(where: { mark in trimmed.allSatisfy { String($0) == mark } }) {
                flush()
                blocks.append(.rule)
            } else if trimmed.isEmpty {
                flush()
            } else {
                prose.append(line)
            }
            index += 1
        }
        flush()
        return blocks
    }

    /// "- item", "* item", "+ item", "1. item", "2) item", with their depth from the indent.
    static func listItem(_ line: String) -> ListItem? {
        let indent = line.prefix { $0 == " " || $0 == "\t" }.reduce(0) { $0 + ($1 == "\t" ? 4 : 1) }
        let rest = line.drop { $0 == " " || $0 == "\t" }
        if let first = rest.first, "-*+".contains(first), rest.dropFirst().first == " " {
            let text = rest.dropFirst(2)
            if text.hasPrefix("[ ] ") { return ListItem(marker: "\u{25CB}", text: String(text.dropFirst(4)), depth: indent / 2) }
            if text.hasPrefix("[x] ") || text.hasPrefix("[X] ") { return ListItem(marker: "\u{2713}", text: String(text.dropFirst(4)), depth: indent / 2) }
            return ListItem(marker: "\u{2022}", text: String(text), depth: indent / 2)
        }
        let digits = rest.prefix { $0.isNumber }
        guard !digits.isEmpty, digits.count <= 3 else { return nil }
        let after = rest.dropFirst(digits.count)
        guard let dot = after.first, dot == "." || dot == ")", after.dropFirst().first == " " else { return nil }
        return ListItem(marker: digits + ".", text: String(after.dropFirst(2)), depth: indent / 3)
    }

    private static func cells(_ line: String) -> [String] {
        var cells = line.split(separator: "|", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
        if cells.first == "" { cells.removeFirst() }
        if cells.last == "" { cells.removeLast() }
        return cells
    }

    private static func divider(_ line: String) -> Bool {
        let cells = cells(line)
        return line.contains("|") && !cells.isEmpty && cells.allSatisfy {
            $0.filter { $0 == "-" }.count >= 3 && $0.allSatisfy { $0 == "-" || $0 == ":" }
        }
    }

    static func inline(_ source: String) -> AttributedString {
        (try? AttributedString(markdown: source, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(source)
    }

    /// The words without their markdown: what VoiceOver reads, and what the tests look for.
    var plainText: String {
        Self.blocks(source).map { block in
            switch block {
            case .prose(let text), .heading(_, let text), .quote(let text): String(Self.inline(text).characters)
            case .code(_, let text): text
            case .table(let rows): rows.map { $0.map { String(Self.inline($0).characters) }.joined(separator: " \u{2022} ") }.joined(separator: "\n")
            case .list(let items): items.map { "\($0.marker) " + String(Self.inline($0.text).characters) }.joined(separator: "\n")
            case .rule: ""
            }
        }.joined(separator: "\n")
    }

    private var lineSpacing: CGFloat { Fonts.lineSpacing(size: size, multiple: Tokens.LineHeight.lhBody) }

    var body: some View {
        let blocks = Self.blocks(source)
        VStack(alignment: .leading, spacing: size * 0.75) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                if readingWidth != nil, case .table(let rows) = block {
                    comparison(rows)
                } else {
                    view(block).frame(maxWidth: readingWidth, alignment: .leading)
                        .padding(.top, index > 0 && Self.isHeading(block) ? size * 0.4 : 0)
                }
            }
        }
        .textSelection(.enabled)
        .environment(\.openURL, OpenURLAction { url in
            if let followLink { return followLink(url) }
            return allowsLink(url) ? .systemAction : .discarded
        })
    }

    @State private var pageWidth: CGFloat = 0

    private func comparison(_ rows: [[String]]) -> some View {
        let font = Fonts.nsFont(Fonts.sansRegular, size: size - 2, weight: 600, optical: false)
        var natural = Array(repeating: CGFloat.zero, count: rows.map(\.count).max() ?? 0)
        for row in rows {
            for (index, cell) in row.enumerated() {
                let words = String(Self.inline(cell).characters) as NSString
                natural[index] = max(natural[index], ceil(words.size(withAttributes: [.font: font]).width))
            }
        }
        let columns = DecisionColumns(available: pageWidth, natural: natural)
        return ScrollView(.horizontal) {
            table(rows, widths: columns.widths)
        }
        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { pageWidth = $0 }
    }

    private func table(_ rows: [[String]], widths: [CGFloat]? = nil) -> some View {
        Grid(alignment: .leading, horizontalSpacing: 18, verticalSpacing: 8) {
            ForEach(Array(rows.enumerated()), id: \.offset) { row, cells in
                GridRow(alignment: widths == nil ? .center : .top) {
                    ForEach(Array(cells.enumerated()), id: \.offset) { column, cell in
                        let label = styled(cell, at: size - 2)
                            .font(Fonts.sans(size - 2, weight: row == 0 ? 600 : 400))
                            .foregroundStyle(row == 0 ? Palette.text : Palette.text2)
                        if let widths {
                            label.fixedSize(horizontal: false, vertical: true)
                                .frame(width: widths[column], alignment: .leading)
                        } else {
                            label
                        }
                    }
                }
                if row < rows.count - 1 {
                    Rectangle().fill(row == 0 ? Palette.line : Palette.lineSoft).frame(height: 1).gridCellUnsizedAxes(.horizontal)
                }
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 12)
        .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).stroke(Palette.line, lineWidth: 1).allowsHitTesting(false))
    }

    private static func isHeading(_ block: Block) -> Bool {
        if case .heading = block { return true }
        return false
    }

    @ViewBuilder private func view(_ block: Block) -> some View {
        switch block {
        case .prose(let text):
            styled(text).font(Fonts.sans(size)).foregroundStyle(color).lineSpacing(lineSpacing)
                .fixedSize(horizontal: false, vertical: true)
        case .heading(let level, let text):
            let heading: CGFloat = level == 1 ? Tokens.FontSize.fsXl : level == 2 ? Tokens.FontSize.fsTitle : size
            styled(text, at: heading).font(Fonts.sans(heading, weight: 650)).foregroundStyle(Palette.textHi)
                .tracking(-heading * 0.01)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
        case .code(let language, let text):
            CodeBlock(language: language, text: text, size: size)
        case .table(let rows):
            table(rows)
        case .list(let items):
            VStack(alignment: .leading, spacing: size * 0.35) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(item.marker)
                            .font(Fonts.sans(size, weight: item.marker.hasSuffix(".") ? 500 : 400))
                            .foregroundStyle(item.marker == "\u{2713}" ? Palette.ok : Palette.muted)
                            .frame(minWidth: 14, alignment: .trailing)
                        styled(item.text).font(Fonts.sans(size)).foregroundStyle(color).lineSpacing(lineSpacing)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.leading, CGFloat(min(item.depth, 4)) * 20)
                }
            }
        case .quote(let text):
            HStack(alignment: .top, spacing: 12) {
                Capsule().fill(Palette.edge).frame(width: 3)
                styled(text).font(Fonts.sans(size)).foregroundStyle(Palette.muted).lineSpacing(lineSpacing)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .fixedSize(horizontal: false, vertical: true)
        case .rule:
            Rectangle().fill(Palette.line).frame(height: 1).padding(.vertical, 4)
        }
    }

    /// Inline markdown with the design's faces: bold a step brighter, code in the monospaced face on a light fill,
    /// links underlined.
    private func styled(_ text: String, at fontSize: CGFloat? = nil) -> Text {
        let size = fontSize ?? self.size
        var attributed = Self.inline(text)
        for run in attributed.runs {
            let range = run.range
            if let intent = run.inlinePresentationIntent {
                if intent.contains(.code) {
                    attributed[range].font = Fonts.mono(size * 0.875)
                    attributed[range].backgroundColor = Palette.fill
                    attributed[range].foregroundColor = Palette.text
                } else if intent.contains(.stronglyEmphasized) {
                    attributed[range].font = Fonts.sans(size, weight: 650)
                    attributed[range].foregroundColor = Palette.textHi
                } else if intent.contains(.emphasized) {
                    attributed[range].font = Fonts.sans(size).italic()
                }
                if intent.contains(.strikethrough) { attributed[range].strikethroughStyle = .single }
            }
            if run.link != nil {
                attributed[range].foregroundColor = Palette.text
                attributed[range].underlineStyle = .single
            }
        }
        return Text(attributed)
    }
}

/// A code block: its language and a copy button above, the code in the monospaced face, scrolling sideways when wide.
struct CodeBlock: View {
    let language: String?
    let text: String
    var size: CGFloat = Tokens.FontSize.fsLg
    var title: String? = nil
    var literal = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(verbatim: literal ? (title ?? "Text") : (language?.lowercased() ?? "code"))
                    .font(Fonts.mono(Tokens.FontSize.fs2xs)).foregroundStyle(Palette.muted)
                Spacer(minLength: 8)
                CopyButton(text: text, label: literal ? "Copy " + (title ?? "text") : "Copy code")
            }
            .padding(.leading, 14).padding(.trailing, 6)
            .frame(minHeight: 34)
            Rectangle().fill(Palette.line).frame(height: 1)
            ScrollView(.horizontal) {
                Text(verbatim: text)
                    .font(Fonts.mono(size - 3))
                    .foregroundStyle(Palette.text)
                    .lineSpacing(Fonts.monoLineSpacing(size: size - 3, multiple: 1.55))
                    .fixedSize(horizontal: true, vertical: true)
                    .padding(.horizontal, 14).padding(.vertical, 12)
                    .textSelection(.enabled)
            }
            .scrollIndicators(.automatic)
        }
        .background(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).fill(Palette.surface))
        .overlay(RoundedRectangle(cornerRadius: Tokens.Radius.rLg).stroke(Palette.rim, lineWidth: 1).allowsHitTesting(false))
        .clipShape(RoundedRectangle(cornerRadius: Tokens.Radius.rLg))
    }
}

/// "Copy", then "Copied" for a moment: puts the text on the general pasteboard.
struct CopyButton: View {
    let text: String
    var label = "Copy"
    @State private var copied = false

    var body: some View {
        Button {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
            copied = true
            Task { try? await Task.sleep(for: .seconds(1.6)); copied = false }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.system(size: 11, weight: .medium))
                Text(copied ? "Copied" : "Copy").font(Fonts.sans(Tokens.FontSize.fsXs, weight: 500))
            }
            .foregroundStyle(copied ? Palette.ok : Palette.text2)
        }
        .buttonStyle(QuietChipStyle())
        .accessibilityLabel(copied ? "Copied" : label)
        .help(label)
    }
}

/// A small soft button that only shows its light when pointed at: Copy, the composer's tools.
struct QuietChipStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        HoverReader { hovering in
            configuration.label
                .padding(.horizontal, 8).frame(height: 24)
                .background(RoundedRectangle(cornerRadius: Tokens.Radius.rSm).fill(hovering || configuration.isPressed ? Palette.fill : .clear))
                .contentShape(Rectangle())
        }
    }
}

/// Keep the grid's 16-point insets and 18-point gutters. Leave a glimpse of the next choice when scrolling.
struct DecisionColumns {
    let widths: [CGFloat]
    var total: CGFloat { widths.reduce(32, +) + 18 * CGFloat(max(0, widths.count - 1)) }

    init(available: CGFloat, natural: [CGFloat]) {
        let count = natural.count - 1
        let space = available - 32 - CGFloat(count) * 18
        guard count > 0, natural.reduce(0, +) > space else {
            widths = natural
            return
        }
        let factor = min(natural[0], floor(available / 4), max(90, space - 150 * CGFloat(count)))
        let share = floor((space - factor) / CGFloat(count))
        var option = max(150, share)
        if share < 150 {
            // If the edge lands in a gutter, widen the visible cells a little.
            let room = available - 16 - factor
            let visible = floor(room / (option + 18))
            let peek = room - visible * (option + 18)
            if visible > 0 && peek < 32 { option += (peek + 48) / visible }
        }
        widths = [factor] + Array(repeating: option, count: count)
    }
}
