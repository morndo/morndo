import Foundation

/// The block grammar shared by the Mac and phone readers.
enum LaneMarkdownParser {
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
}
