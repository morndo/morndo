import Foundation

enum LetterText {
    /// The program's Unicode property rule, including the two blank glyphs
    /// outside Default_Ignorable_Code_Point.
    static func refuses(_ scalar: Unicode.Scalar, multiline: Bool) -> Bool {
        if multiline, scalar == "\n" || scalar == "\t" { return false }
        if scalar.properties.isDefaultIgnorableCodePoint || scalar.value == 0x2800 || scalar.value == 0x1D159 { return true }
        switch scalar.properties.generalCategory {
        case .control, .format, .privateUse, .lineSeparator, .paragraphSeparator: return true
        default: return false
        }
    }

    static func hasHiddenCharacters(_ text: String) -> Bool {
        text.hasSuffix("\n") || text.unicodeScalars.contains { $0 == "\t" || refuses($0, multiline: false) && $0 != "\n" }
            || text.split(separator: "\n", omittingEmptySubsequences: false).contains { $0.last == " " }
    }

    /// The inspection view is only a display. The original bytes remain in
    /// the snapshot and are the bytes the signer uses.
    static func inspection(_ text: String) -> String {
        text.unicodeScalars.map { scalar in
            switch scalar {
            case " ": "·"
            case "\t": "→"
            case "\n": "↵\n"
            default: scalar.value > 127 || refuses(scalar, multiline: false)
                ? String(format: "⟦U+%04X⟧", scalar.value) : String(scalar)
            }
        }.joined()
    }
}
