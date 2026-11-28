import SwiftUI

struct LaneMarkdown: View {
    private enum Block {
        case prose(String)
        case heading(Int, String)
        case code(String)
        case table([[String]])
    }

    let source: String
    private var blocks: [Block] {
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
                index += 1
                var code: [String] = []
                while index < lines.count && !lines[index].trimmingCharacters(in: .whitespaces).hasPrefix(fence) {
                    code.append(lines[index])
                    index += 1
                }
                blocks.append(.code(code.joined(separator: "\n")))
            } else if let space = trimmed.firstIndex(of: " "), !trimmed[..<space].isEmpty,
                      trimmed[..<space].count <= 6, trimmed[..<space].allSatisfy({ $0 == "#" }) {
                flush()
                blocks.append(.heading(trimmed[..<space].count, String(trimmed[trimmed.index(after: space)...])))
            } else if index + 1 < lines.count, line.contains("|"), Self.divider(lines[index + 1]) {
                flush()
                var rows = [Self.cells(line)]
                index += 2
                while index < lines.count && lines[index].contains("|") {
                    rows.append(Self.cells(lines[index]))
                    index += 1
                }
                blocks.append(.table(rows))
                continue
            } else if trimmed.isEmpty {
                flush()
            } else {
                prose.append(line.hasPrefix("- ") || line.hasPrefix("* ") ? "• " + line.dropFirst(2) : line)
            }
            index += 1
        }
        flush()
        return blocks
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

    private func inline(_ source: String) -> AttributedString {
        (try? AttributedString(markdown: source, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(source)
    }

    var plainText: String {
        blocks.map { block in
            switch block {
            case .prose(let text), .heading(_, let text): String(inline(text).characters)
            case .code(let text): text
            case .table(let rows): rows.map { $0.map { String(inline($0).characters) }.joined(separator: " • ") }.joined(separator: "\n")
            }
        }.joined(separator: "\n")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .prose(let text):
                    Text(inline(text))
                case .heading(let level, let text):
                    Text(inline(text)).font(Fonts.sans(level == 1 ? 19 : 15, weight: 650)).accessibilityAddTraits(.isHeader)
                case .code(let text):
                    ScrollView(.horizontal) {
                        Text(verbatim: text).font(.system(size: 12, design: .monospaced)).padding(9)
                    }
                    .background(Palette.frame, in: RoundedRectangle(cornerRadius: 6))
                case .table(let rows):
                    Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 6) {
                        ForEach(Array(rows.enumerated()), id: \.offset) { row, cells in
                            GridRow {
                                ForEach(Array(cells.enumerated()), id: \.offset) { _, cell in
                                    Text(inline(cell)).fontWeight(row == 0 ? .semibold : .regular)
                                }
                            }
                            if row == 0 { Divider().gridCellUnsizedAxes(.horizontal) }
                        }
                    }
                    .padding(8)
                    .background(Palette.frame, in: RoundedRectangle(cornerRadius: 6))
                }
            }
        }
        .font(Fonts.sans(Tokens.FontSize.fsMd))
        .textSelection(.enabled)
        .environment(\.openURL, OpenURLAction { url in
            ["https", "http"].contains(url.scheme?.lowercased() ?? "") ? .systemAction : .discarded
        })
    }
}
