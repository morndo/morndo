import Foundation

enum ApprovalText {
    /// Model text on an approval card, with each link's target written out.
    static func plain(_ source: String) -> String {
        var result = ""
        var index = source.startIndex
        while index < source.endIndex {
            if source[index] == "[",
               let labelEnd = source[source.index(after: index)...].firstIndex(of: "]"),
               source.index(after: labelEnd) < source.endIndex,
               source[source.index(after: labelEnd)] == "(",
               let targetEnd = source[source.index(labelEnd, offsetBy: 2)...].firstIndex(of: ")") {
                let label = source[source.index(after: index)..<labelEnd]
                let target = source[source.index(labelEnd, offsetBy: 2)..<targetEnd]
                result += "\(label) (\(target))"
                index = source.index(after: targetEnd)
            } else {
                result.append(source[index])
                index = source.index(after: index)
            }
        }
        return result
    }
}
