import Foundation

/// Turns app places into links in text whose other words are shown verbatim.
@MainActor enum PageLinkWords {
    private static let links = #/\[([^\]\n]+)\]\((morndo://[^)\s]+)\)|(morndo://[^\s<>()\[\]`"']+)/#

    static func plain(_ source: String) -> AttributedString {
        guard source.contains("morndo://") else { return AttributedString(source) }
        var result = AttributedString()
        var start = source.startIndex
        for match in source.matches(of: links) {
            let (_, label, target, bare) = match.output
            let raw = String(target ?? bare ?? "")
            let address = bare == nil ? raw : bareAddress(raw)
            guard let url = URL(string: address), LinkPlace.parse(url: url) != nil else { continue }
            result += AttributedString(source[start..<match.range.lowerBound])
            var link = AttributedString(label.map(String.init) ?? address)
            link.link = url
            result += link
            result += AttributedString(raw.dropFirst(address.count))
            start = match.range.upperBound
        }
        result += AttributedString(source[start...])
        return result
    }

    private static func bareAddress(_ words: String) -> String {
        words.trimmingCharacters(in: CharacterSet(charactersIn: ".,!?;:"))
    }

    /// Keep Markdown's styling, its authored links and its literal code when adding links to plain place URLs.
    static func markdown(_ source: String) -> AttributedString {
        var text = LaneMarkdownParser.inline(source)
        guard source.contains("morndo://") else { return text }
        let plainRuns = text.runs.filter { $0.link == nil && $0.inlinePresentationIntent?.contains(.code) != true }
        var found: [(Range<AttributedString.Index>, URL)] = []
        for run in plainRuns {
            let words = String(text[run.range].characters)
            for match in words.matches(of: links) {
                guard let bare = match.output.3 else { continue }
                let address = bareAddress(String(bare))
                guard let url = URL(string: address), LinkPlace.parse(url: url) != nil else { continue }
                let offset = words.distance(from: words.startIndex, to: match.range.lowerBound)
                let start = text.characters.index(run.range.lowerBound, offsetBy: offset)
                let end = text.characters.index(start, offsetBy: address.count)
                found.append((start..<end, url))
            }
        }
        for (range, url) in found { text[range].link = url }
        return text
    }
}
